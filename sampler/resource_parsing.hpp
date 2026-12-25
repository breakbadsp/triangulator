#pragma once

// Parsers for the process-, cgroup- and namespace-wide files the resource
// probe reads. They take file contents and do no I/O, so tests can feed them
// text. Each returns nullopt (or kUnavailable) for a field it cannot find:
// fields come and go between kernel versions, and a missing one must stay
// unknown rather than become zero.

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <optional>
#include <string_view>
#include <tuple>
#include <utility>

#include "../common/resource_wire.hpp"
#include "parsing.hpp"

namespace triangulator
{

// Calls p_visit(line) for each line of p_text, without the newline.
template <typename TVisit>
constexpr void ForEachLine(std::string_view p_text, TVisit&& p_visit)
{
  while (!p_text.empty())
  {
    const auto end = p_text.find('\n');
    p_visit(p_text.substr(0, end));
    p_text = end == std::string_view::npos ? std::string_view{}
                                           : p_text.substr(end + 1);
  }
}

// One line of a pressure file: "some avg10=1.51 avg60=2.41 avg300=1.57
// total=520879556". avg10 is kept in hundredths of a percent.
struct PressureLine
{
  std::uint64_t avg10_hundredths_{};
  std::uint64_t total_us_{};
};

struct Pressure
{
  std::optional<PressureLine> some_;
  // Absent for CPU before Linux 5.13; host-wide CPU "full" is always zero.
  std::optional<PressureLine> full_;
};

[[nodiscard]] inline std::optional<std::uint64_t> ParseHundredths(
    std::string_view p_text)
{
  const auto value = ParseNumber<double>(p_text);
  if (!value || !std::isfinite(*value) || *value < 0 || *value > 100)
  {
    return std::nullopt;
  }
  return static_cast<std::uint64_t>(std::llround(*value * 100));
}

[[nodiscard]] inline Pressure ParsePressure(std::string_view p_text)
{
  Pressure result;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                auto rest = p_line;
                const auto kind = NextToken(rest);
                std::optional<std::uint64_t> avg10;
                std::optional<std::uint64_t> total;
                for (auto token = NextToken(rest); !token.empty();
                     token = NextToken(rest))
                {
                  if (token.starts_with("avg10="))
                  {
                    avg10 = ParseHundredths(token.substr(6));
                  }
                  else if (token.starts_with("total="))
                  {
                    total = ParseNumber<std::uint64_t>(token.substr(6));
                  }
                }
                if (!avg10 || !total)
                {
                  return;
                }
                if (kind == "some")
                {
                  result.some_ = PressureLine{*avg10, *total};
                }
                else if (kind == "full")
                {
                  result.full_ = PressureLine{*avg10, *total};
                }
              });
  return result;
}

struct DescriptorLimits
{
  std::uint64_t soft_ = resource_wire::kUnavailable;
  std::uint64_t hard_ = resource_wire::kUnavailable;
};

// The "Max open files" row of /proc/PID/limits. "unlimited" stays
// kUnavailable: there is no headroom to report.
[[nodiscard]] constexpr std::optional<DescriptorLimits> ParseDescriptorLimits(
    std::string_view p_text)
{
  constexpr std::string_view kRow = "Max open files";
  std::optional<DescriptorLimits> result;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                if (!p_line.starts_with(kRow))
                {
                  return;
                }
                auto rest = p_line.substr(kRow.size());
                const auto soft = NextToken(rest);
                const auto hard = NextToken(rest);
                if (soft.empty() || hard.empty())
                {
                  return;
                }
                result =
                    DescriptorLimits{ParseNumber<std::uint64_t>(soft).value_or(
                                         resource_wire::kUnavailable),
                                     ParseNumber<std::uint64_t>(hard).value_or(
                                         resource_wire::kUnavailable)};
              });
  return result;
}

// The value after p_key in "key: value" or "key value" lines (/proc/PID/io,
// /proc/net/snmp6), or nullopt when the key is missing or not a number.
[[nodiscard]] constexpr std::optional<std::uint64_t> FindKeyValue(
    std::string_view p_text, std::string_view p_key)
{
  std::optional<std::uint64_t> result;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                if (result || !p_line.starts_with(p_key) ||
                    p_line.size() == p_key.size())
                {
                  return;
                }
                auto rest = p_line.substr(p_key.size());
                if (rest.front() == ':')
                {
                  rest.remove_prefix(1);
                }
                else if (rest.front() != ' ' && rest.front() != '\t')
                {
                  return;  // a longer key that starts with p_key
                }
                result = ParseNumber<std::uint64_t>(Trim(rest));
              });
  return result;
}

// Parses a "1234 kB" value right after the colon on a /proc status/meminfo
// line, returning bytes.
[[nodiscard]] constexpr std::optional<std::uint64_t> ParseKilobytesValue(
    std::string_view p_rest)
{
  const auto kilobytes = ParseNumber<std::uint64_t>(NextToken(p_rest));
  if (kilobytes && NextToken(p_rest) == "kB" &&
      *kilobytes <= std::numeric_limits<std::uint64_t>::max() / 1024)
  {
    return *kilobytes * 1024;
  }
  return std::nullopt;
}

// Kernel counters of a network namespace, found by section and name, not by
// position: the kernel may add or reorder columns.
namespace resource_counters
{
struct Counter
{
  std::string_view section_;
  std::string_view name_;
  std::size_t field_;
  // The matching key in /proc/PID/net/snmp6, or empty when the counter has
  // none. IPv6 is added to the IPv4 value.
  std::string_view ipv6_key_ = {};
};

inline constexpr std::array<Counter, 16> kSnmp{{
    {"Tcp", "ActiveOpens", resource_wire::Field("net_tcp_active_opens")},
    {"Tcp", "PassiveOpens", resource_wire::Field("net_tcp_passive_opens")},
    {"Tcp", "AttemptFails", resource_wire::Field("net_tcp_attempt_fails")},
    {"Tcp", "EstabResets", resource_wire::Field("net_tcp_estab_resets")},
    {"Tcp", "InSegs", resource_wire::Field("net_tcp_in_segs")},
    {"Tcp", "OutSegs", resource_wire::Field("net_tcp_out_segs")},
    {"Tcp", "RetransSegs", resource_wire::Field("net_tcp_retrans_segs")},
    {"Tcp", "InErrs", resource_wire::Field("net_tcp_in_errs")},
    {"Tcp", "OutRsts", resource_wire::Field("net_tcp_out_rsts")},
    {"Udp", "InDatagrams", resource_wire::Field("net_udp_in_datagrams"),
     "Udp6InDatagrams"},
    {"Udp", "NoPorts", resource_wire::Field("net_udp_no_ports"), "Udp6NoPorts"},
    {"Udp", "InErrors", resource_wire::Field("net_udp_in_errors"),
     "Udp6InErrors"},
    {"Udp", "OutDatagrams", resource_wire::Field("net_udp_out_datagrams"),
     "Udp6OutDatagrams"},
    {"Udp", "RcvbufErrors", resource_wire::Field("net_udp_rcvbuf_errors"),
     "Udp6RcvbufErrors"},
    {"Udp", "SndbufErrors", resource_wire::Field("net_udp_sndbuf_errors"),
     "Udp6SndbufErrors"},
    {"Udp", "MemErrors", resource_wire::Field("net_udp_mem_errors"),
     "Udp6MemErrors"},
}};

inline constexpr std::array<Counter, 14> kNetstat{{
    {"TcpExt", "ListenOverflows", resource_wire::Field("net_listen_overflows")},
    {"TcpExt", "ListenDrops", resource_wire::Field("net_listen_drops")},
    {"TcpExt", "TCPBacklogDrop", resource_wire::Field("net_tcp_backlog_drop")},
    {"TcpExt", "TCPRcvQDrop", resource_wire::Field("net_tcp_rcvq_drop")},
    {"TcpExt", "TCPZeroWindowDrop",
     resource_wire::Field("net_tcp_zero_window_drop")},
    {"TcpExt", "PruneCalled", resource_wire::Field("net_prune_called")},
    {"TcpExt", "RcvPruned", resource_wire::Field("net_rcv_pruned")},
    {"TcpExt", "OfoPruned", resource_wire::Field("net_ofo_pruned")},
    {"TcpExt", "TCPTimeouts", resource_wire::Field("net_tcp_timeouts")},
    {"TcpExt", "TCPAbortOnMemory",
     resource_wire::Field("net_tcp_abort_on_memory")},
    {"TcpExt", "TCPAbortOnTimeout",
     resource_wire::Field("net_tcp_abort_on_timeout")},
    {"TcpExt", "TCPMemoryPressures",
     resource_wire::Field("net_tcp_memory_pressures")},
    {"TcpExt", "TCPReqQFullDrop",
     resource_wire::Field("net_tcp_req_q_full_drop")},
    {"TcpExt", "SyncookiesSent", resource_wire::Field("net_syncookies_sent")},
}};

// Every UDP counter, and only UDP, has an IPv6 key, "Udp6" plus its name.
[[nodiscard]] consteval bool Ipv6KeysMatch()
{
  for (const auto& counter : kSnmp)
  {
    const bool udp = counter.section_ == "Udp";
    if (counter.ipv6_key_.empty() == udp ||
        (udp && (!counter.ipv6_key_.starts_with("Udp6") ||
                 counter.ipv6_key_.substr(4) != counter.name_)))
    {
      return false;
    }
  }
  for (const auto& counter : kNetstat)
  {
    if (!counter.ipv6_key_.empty())
    {
      return false;
    }
  }
  return true;
}
static_assert(Ipv6KeysMatch());

// No two counters write one summary field, which would hide the first.
[[nodiscard]] consteval bool FieldsAreDistinct()
{
  std::array<bool, resource_wire::kSummaryFields.size()> used{};
  for (const auto& counter : kSnmp)
  {
    if (std::exchange(used[counter.field_], true))
    {
      return false;
    }
  }
  for (const auto& counter : kNetstat)
  {
    if (std::exchange(used[counter.field_], true))
    {
      return false;
    }
  }
  return true;
}
static_assert(FieldsAreDistinct());
}  // namespace resource_counters

// The process I/O fields of /proc/PID/io, in a single pass.
constexpr void ParseProcessIo(std::string_view p_text,
                              resource_wire::SummaryValues& p_summary)
{
  using resource_wire::Field;
  constexpr std::array<std::pair<std::string_view, std::size_t>, 7> kKeys{{
      {"rchar", Field("io_rchar")},
      {"wchar", Field("io_wchar")},
      {"syscr", Field("io_syscr")},
      {"syscw", Field("io_syscw")},
      {"read_bytes", Field("io_read_bytes")},
      {"write_bytes", Field("io_write_bytes")},
      {"cancelled_write_bytes", Field("io_cancelled_write_bytes")},
  }};
  for (const auto& [key, field] : kKeys)
  {
    p_summary[field] = resource_wire::kUnavailable;
  }
  std::array<bool, kKeys.size()> seen{};
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                const auto colon = p_line.find(':');
                if (colon == std::string_view::npos)
                {
                  return;
                }
                const auto key = p_line.substr(0, colon);
                for (std::size_t index = 0; index < kKeys.size(); ++index)
                {
                  if (!seen[index] && key == kKeys[index].first)
                  {
                    if (const auto value = ParseNumber<std::uint64_t>(
                            Trim(p_line.substr(colon + 1))))
                    {
                      p_summary[kKeys[index].second] = *value;
                      seen[index] = true;
                    }
                    return;
                  }
                }
              });
}

// The process memory fields of /proc/PID/status, in bytes, in a single pass.
// A missing line stays unavailable.
constexpr void ParseProcessMemory(std::string_view p_text,
                                  resource_wire::SummaryValues& p_summary)
{
  using resource_wire::Field;
  constexpr std::array<std::pair<std::string_view, std::size_t>, 10> kKeys{{
      {"VmRSS", Field("rss_bytes")},
      {"RssAnon", Field("rss_anon_bytes")},
      {"RssFile", Field("rss_file_bytes")},
      {"RssShmem", Field("rss_shmem_bytes")},
      {"VmHWM", Field("rss_peak_bytes")},
      {"VmSwap", Field("swap_bytes")},
      {"VmSize", Field("vm_size_bytes")},
      {"VmData", Field("vm_data_bytes")},
      {"VmStk", Field("vm_stack_bytes")},
      {"VmExe", Field("vm_exe_bytes")},
  }};
  for (const auto& [key, field] : kKeys)
  {
    p_summary[field] = resource_wire::kUnavailable;
  }
  std::array<bool, kKeys.size()> seen{};
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                const auto colon = p_line.find(':');
                if (colon == std::string_view::npos)
                {
                  return;
                }
                const auto key = p_line.substr(0, colon);
                if (key.size() < 5 || (key[0] != 'V' && key[0] != 'R'))
                {
                  return;
                }
                for (std::size_t index = 0; index < kKeys.size(); ++index)
                {
                  if (!seen[index] && key == kKeys[index].first)
                  {
                    if (const auto bytes =
                            ParseKilobytesValue(p_line.substr(colon + 1)))
                    {
                      p_summary[kKeys[index].second] = *bytes;
                      seen[index] = true;
                    }
                    return;
                  }
                }
              });
}

// The host memory fields of /proc/meminfo, in bytes, in a single pass.
// A missing line stays unavailable.
constexpr void ParseHostMemory(std::string_view p_text,
                               resource_wire::SummaryValues& p_summary)
{
  using resource_wire::Field;
  constexpr std::array<std::pair<std::string_view, std::size_t>, 6> kKeys{{
      {"MemTotal", Field("host_mem_total_bytes")},
      {"MemAvailable", Field("host_mem_available_bytes")},
      {"MemFree", Field("host_mem_free_bytes")},
      {"Cached", Field("host_mem_cached_bytes")},
      {"SwapTotal", Field("host_swap_total_bytes")},
      {"SwapFree", Field("host_swap_free_bytes")},
  }};
  for (const auto& [key, field] : kKeys)
  {
    p_summary[field] = resource_wire::kUnavailable;
  }
  std::array<bool, kKeys.size()> seen{};
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                const auto colon = p_line.find(':');
                if (colon == std::string_view::npos)
                {
                  return;
                }
                const auto key = p_line.substr(0, colon);
                for (std::size_t index = 0; index < kKeys.size(); ++index)
                {
                  if (!seen[index] && key == kKeys[index].first)
                  {
                    if (const auto bytes =
                            ParseKilobytesValue(p_line.substr(colon + 1)))
                    {
                      p_summary[kKeys[index].second] = *bytes;
                      seen[index] = true;
                    }
                    return;
                  }
                }
              });
}

// A cgroup file holding one number or "max". "max" means no limit, which has
// no headroom to report, so it is nullopt like an unreadable file.
[[nodiscard]] constexpr std::optional<std::uint64_t> ParseCgroupNumber(
    std::string_view p_text)
{
  return ParseNumber<std::uint64_t>(Trim(p_text));
}

struct CpuMax
{
  std::optional<std::uint64_t> quota_us_;  // nullopt: no quota ("max")
  std::uint64_t period_us_{};
};

// cpu.max: "max 100000" or "50000 100000".
[[nodiscard]] constexpr std::optional<CpuMax> ParseCpuMax(
    std::string_view p_text)
{
  const auto quota = NextToken(p_text);
  const auto period = ParseNumber<std::uint64_t>(NextToken(p_text));
  if (!period || *period == 0 || quota.empty())
  {
    return std::nullopt;
  }
  return CpuMax{ParseNumber<std::uint64_t>(quota), *period};
}

struct InterfaceCounters
{
  std::uint64_t rx_errors_{};
  std::uint64_t rx_dropped_{};
  std::uint64_t tx_errors_{};
  std::uint64_t tx_dropped_{};
};

// /proc/PID/net/dev, summed over every interface but lo. nullopt when no
// interface line parses. Bridges and veth pairs are counted once each, so a
// packet dropped on a veth and on its bridge counts twice: read the sum as
// "this namespace is dropping", not as an exact packet count.
[[nodiscard]] constexpr std::optional<InterfaceCounters> ParseNetDev(
    std::string_view p_text)
{
  InterfaceCounters total;
  bool any = false;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                const auto colon = p_line.find(':');
                if (colon == std::string_view::npos)
                {
                  return;
                }
                if (Trim(p_line.substr(0, colon)) == "lo")
                {
                  return;
                }
                auto rest = p_line.substr(colon + 1);
                std::array<std::uint64_t, 16> values{};
                for (auto& value : values)
                {
                  const auto parsed =
                      ParseNumber<std::uint64_t>(NextToken(rest));
                  if (!parsed)
                  {
                    return;
                  }
                  value = *parsed;
                }
                // Receive: bytes packets errs drop ...; transmit starts at 8.
                total.rx_errors_ += values[2];
                total.rx_dropped_ += values[3];
                total.tx_errors_ += values[10];
                total.tx_dropped_ += values[11];
                any = true;
              });
  if (!any)
  {
    return std::nullopt;
  }
  return total;
}

// Parses all requested counters from /proc/PID/net/{snmp,netstat}, where each
// section is a line of names followed by a line of values with the same prefix,
// in a single pass. Missing or signed values stay kUnavailable.
template <std::size_t kCount>
constexpr void ParseTableCounters(
    std::string_view p_text,
    const std::array<resource_counters::Counter, kCount>& p_counters,
    resource_wire::SummaryValues& p_summary)
{
  for (const auto& counter : p_counters)
  {
    p_summary[counter.field_] = resource_wire::kUnavailable;
  }
  std::array<bool, kCount> seen{};
  std::string_view pending_section;
  std::string_view pending_names;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                const auto colon = p_line.find(':');
                if (colon == std::string_view::npos)
                {
                  return;
                }
                const auto section = p_line.substr(0, colon);
                const auto fields = p_line.substr(colon + 1);
                if (pending_section.empty() || section != pending_section)
                {
                  const bool wanted = std::ranges::any_of(
                      p_counters,
                      [section](const resource_counters::Counter& p_counter)
                      {
                        return p_counter.section_ == section;
                      });
                  if (wanted)
                  {
                    pending_section = section;
                    pending_names = fields;
                  }
                  else
                  {
                    pending_section = {};
                    pending_names = {};
                  }
                  return;
                }
                auto name_tokens = pending_names;
                auto value_tokens = fields;
                for (auto name = NextToken(name_tokens); !name.empty();
                     name = NextToken(name_tokens))
                {
                  const auto value = NextToken(value_tokens);
                  for (std::size_t index = 0; index < kCount; ++index)
                  {
                    if (!seen[index] && p_counters[index].section_ == section &&
                        p_counters[index].name_ == name)
                    {
                      // Tcp MaxConn is -1; no counter we read is signed.
                      if (const auto parsed = ParseNumber<std::uint64_t>(value))
                      {
                        p_summary[p_counters[index].field_] = *parsed;
                        seen[index] = true;
                      }
                      break;
                    }
                  }
                }
                pending_section = {};
                pending_names = {};
              });
}

// Adds IPv6 UDP counters from /proc/PID/net/snmp6 to the IPv4 values already
// in p_summary, in a single pass.
template <std::size_t kCount>
constexpr void ParseSnmp6(
    std::string_view p_text,
    const std::array<resource_counters::Counter, kCount>& p_counters,
    resource_wire::SummaryValues& p_summary)
{
  std::array<bool, kCount> seen{};
  ForEachLine(
      p_text,
      [&](std::string_view p_line)
      {
        auto rest = p_line;
        const auto key = NextToken(rest);
        if (!key.starts_with("Udp6"))
        {
          return;
        }
        for (std::size_t index = 0; index < kCount; ++index)
        {
          const auto& counter = p_counters[index];
          if (!seen[index] && key == counter.ipv6_key_)
          {
            if (const auto ipv6 = ParseNumber<std::uint64_t>(Trim(rest)))
            {
              seen[index] = true;
              auto& value = p_summary[counter.field_];
              if (value != resource_wire::kUnavailable)
              {
                value += *ipv6;
              }
            }
            return;
          }
        }
      });
}

// Parses /proc/PID/net/sockstat ("TCP: inuse 23 orphan 0 tw 773 ...") in a
// single pass. Missing protocols or keys stay kUnavailable.
constexpr void ParseSockstat(std::string_view p_text,
                             resource_wire::SummaryValues& p_summary)
{
  using resource_wire::Field;
  constexpr std::array<
      std::tuple<std::string_view, std::string_view, std::size_t>, 7>
      kSockstat{{
          {"TCP", "inuse", Field("sockstat_tcp_inuse")},
          {"TCP", "orphan", Field("sockstat_tcp_orphan")},
          {"TCP", "tw", Field("sockstat_tcp_tw")},
          {"TCP", "alloc", Field("sockstat_tcp_alloc")},
          {"TCP", "mem", Field("sockstat_tcp_mem")},
          {"UDP", "inuse", Field("sockstat_udp_inuse")},
          {"UDP", "mem", Field("sockstat_udp_mem")},
      }};
  for (const auto& [protocol, name, field] : kSockstat)
  {
    p_summary[field] = resource_wire::kUnavailable;
  }
  std::array<bool, kSockstat.size()> seen{};
  ForEachLine(
      p_text,
      [&](std::string_view p_line)
      {
        const auto colon = p_line.find(':');
        if (colon == std::string_view::npos)
        {
          return;
        }
        const auto protocol = p_line.substr(0, colon);
        if (protocol != "TCP" && protocol != "UDP")
        {
          return;
        }
        auto rest = p_line.substr(colon + 1);
        for (auto name = NextToken(rest); !name.empty(); name = NextToken(rest))
        {
          const auto value = NextToken(rest);
          for (std::size_t index = 0; index < kSockstat.size(); ++index)
          {
            if (!seen[index] && std::get<0>(kSockstat[index]) == protocol &&
                std::get<1>(kSockstat[index]) == name)
            {
              if (const auto parsed = ParseNumber<std::uint64_t>(value))
              {
                p_summary[std::get<2>(kSockstat[index])] = *parsed;
                seen[index] = true;
              }
              break;
            }
          }
        }
      });
}

// The cgroup v2 path from /proc/PID/cgroup ("0::/system.slice/x.service").
// nullopt on a cgroup v1-only host.
[[nodiscard]] constexpr std::optional<std::string_view> ParseCgroupPath(
    std::string_view p_text)
{
  std::optional<std::string_view> result;
  ForEachLine(p_text,
              [&](std::string_view p_line)
              {
                if (!result && p_line.starts_with("0::/"))
                {
                  result = p_line.substr(3);
                }
              });
  return result;
}

// Three numbers separated by blanks, as in net.ipv4.tcp_mem.
[[nodiscard]] constexpr std::optional<std::array<std::uint64_t, 3>> ParseTriple(
    std::string_view p_text)
{
  std::array<std::uint64_t, 3> result{};
  for (auto& value : result)
  {
    const auto parsed = ParseNumber<std::uint64_t>(NextToken(p_text));
    if (!parsed)
    {
      return std::nullopt;
    }
    value = *parsed;
  }
  return result;
}

// The checks below make the compiler run the parsers on fixed input.
static_assert(FindKeyValue("rchar: 5\nwchar_x: 6\nwchar: 7\n", "wchar") == 7 &&
              !FindKeyValue("rchar: 5\n", "wchar"));
static_assert(ParseKilobytesValue("\t  12 kB\n") == 12 * 1024 &&
              !ParseKilobytesValue("\t  12\n") &&
              !ParseKilobytesValue("\t  12 MB\n"));
static_assert(ParseDescriptorLimits("Max open files  1024  4096  files\n")
                      ->soft_ == 1024 &&
              !ParseDescriptorLimits("Max cpu time\n"));
static_assert(ParseCgroupNumber("42\n") == 42 && !ParseCgroupNumber("max\n"));
static_assert(!ParseCpuMax("max 100000\n")->quota_us_ &&
              ParseCpuMax("50000 100000\n")->quota_us_ == 50000 &&
              !ParseCpuMax("max 0\n"));
static_assert(
    []
    {
      const auto total = ParseNetDev(
          "  lo: 0 0 9 9 0 0 0 0 0 0 9 9 0 0 0 0\n"
          "eth0: 0 0 1 2 0 0 0 0 0 0 3 4 0 0 0 0\n");
      return total && total->rx_errors_ == 1 && total->rx_dropped_ == 2 &&
             total->tx_errors_ == 3 && total->tx_dropped_ == 4;
    }());
static_assert(
    []
    {
      auto summary = resource_wire::SummaryValues{};
      summary.fill(resource_wire::kUnavailable);
      ParseTableCounters(
          "TcpExt: SyncookiesSent ListenOverflows\nTcpExt: 1 2\n",
          resource_counters::kNetstat, summary);
      ParseSockstat("TCP: inuse 23 orphan 4\nUDP: inuse 7 mem 9\n", summary);
      return summary[resource_wire::Field("net_syncookies_sent")] == 1 &&
             summary[resource_wire::Field("net_listen_overflows")] == 2 &&
             summary[resource_wire::Field("net_tcp_rcvq_drop")] ==
                 resource_wire::kUnavailable &&
             summary[resource_wire::Field("sockstat_tcp_orphan")] == 4 &&
             summary[resource_wire::Field("sockstat_udp_mem")] == 9;
    }());
static_assert(ParseCgroupPath("0::/a.slice/b\n") == "/a.slice/b" &&
              !ParseCgroupPath("1:name=x:/\n"));
static_assert(ParseTriple("1 2 3\n") == std::array<std::uint64_t, 3>{1, 2, 3} &&
              !ParseTriple("1 2\n"));

}  // namespace triangulator
