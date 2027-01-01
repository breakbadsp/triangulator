// Tests for common/wire.hpp, common/resource_wire.hpp,
// common/memory_wire.hpp, common/process_wire.hpp and common/exit_wire.hpp
// alone: encoding then decoding gives back the same values, and the decoders
// reject data that is not their format.

#include "../common/wire.hpp"

#include <array>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "../common/exit_wire.hpp"
#include "../common/memory_wire.hpp"
#include "../common/pipeline_wire.hpp"
#include "../common/process_wire.hpp"
#include "../common/resource_wire.hpp"
#include "../common/target_wire.hpp"

namespace
{

using namespace triangulator;

void Require(bool p_condition, std::string_view p_message)
{
  if (!p_condition)
  {
    throw std::runtime_error(std::string{p_message});
  }
}

// Sends a record with distinct values (and the largest 64-bit value) as bytes
// and checks that reading the bytes returns every field unchanged.
void TestRecordRoundTrip()
{
  wire::Record record{.tid_ = 0x01020304,
                      .state_ = 'S',
                      .flags_ = wire::RecordFlags::IoUnavailable,
                      .processor_ = 0x0506,
                      .utime_ = std::numeric_limits<std::uint64_t>::max(),
                      .stime_ = 2,
                      .run_delay_ = 3,
                      .timeslices_ = 4,
                      .major_faults_ = 5,
                      .read_bytes_ = 6,
                      .write_bytes_ = 7};
  std::ranges::copy(std::string_view{"worker"}, record.comm_.begin());
  std::ranges::copy(std::string_view{"futex_do_wait"}, record.wchan_.begin());
  const auto decoded = wire::FromBytes<wire::Record>(wire::AsBytes(record));
  Require(decoded.tid_ == record.tid_ && decoded.state_ == record.state_ &&
              decoded.flags_ == record.flags_ &&
              decoded.processor_ == record.processor_ &&
              decoded.utime_ == record.utime_ &&
              decoded.stime_ == record.stime_ &&
              decoded.run_delay_ == record.run_delay_ &&
              decoded.timeslices_ == record.timeslices_ &&
              decoded.major_faults_ == record.major_faults_ &&
              decoded.read_bytes_ == record.read_bytes_ &&
              decoded.write_bytes_ == record.write_bytes_,
          "record numbers survive a round trip");
  Require(decoded.comm_ == record.comm_ && decoded.wchan_ == record.wchan_,
          "record names survive a round trip");
}

// Same as the record test, for the header.
void TestHeaderRoundTrip()
{
  const wire::Header header{
      .flags_ = wire::Flags::TargetAbsent | wire::Flags::StatusFallback,
      .chunk_ = 1,
      .chunks_ = 3,
      .session_ = std::numeric_limits<std::uint64_t>::max(),
      .sequence_ = 0x090a0b0c,
      .records_ = 10,
      .monotonic_ns_ = 12,
      .wall_ns_ = 13,
      .interval_ms_ = 1000,
      .pid_ = 0x01020304};
  const auto decoded = wire::DecodeHeader(wire::AsBytes(header));
  Require(decoded.has_value(), "an encoded header decodes");
  Require(decoded->flags_ == header.flags_ && decoded->chunk_ == 1 &&
              decoded->chunks_ == 3 && decoded->session_ == header.session_ &&
              decoded->sequence_ == header.sequence_ &&
              decoded->records_ == 10 && decoded->monotonic_ns_ == 12 &&
              decoded->wall_ns_ == 13 && decoded->interval_ms_ == 1000 &&
              decoded->pid_ == header.pid_,
          "header fields survive a round trip");
}

// Damages a valid header one way at a time (too short, wrong magic, wrong
// version) and checks that DecodeHeader refuses each.
void TestHeaderRejectsOtherData()
{
  std::array<std::byte, wire::kHeaderSize> bytes{};
  std::ranges::copy(wire::AsBytes(wire::Header{}), bytes.begin());
  Require(!wire::DecodeHeader(std::span{bytes}.first(wire::kHeaderSize - 1)),
          "a short header is rejected");
  auto bad_magic = bytes;
  bad_magic[0] = std::byte{'X'};
  Require(!wire::DecodeHeader(bad_magic), "wrong magic is rejected");
  auto bad_version = bytes;
  bad_version[4] = std::byte{wire::kVersion + 1};
  Require(!wire::DecodeHeader(bad_version), "wrong version is rejected");
}

resource_wire::Header ResourceHeader(std::uint8_t p_parts)
{
  return resource_wire::Header{
      .parts_ = p_parts,
      .session_ = std::numeric_limits<std::uint64_t>::max(),
      .sequence_ = 0x01020304,
      .monotonic_ns_ = 11,
      .wall_ns_ = 12,
      .interval_ms_ = 5000,
      .pid_ = 0x05060708,
      .process_start_ = 13,
      .flags_ = resource_wire::Flags::DescriptorsHidden |
                resource_wire::Flags::SocketsTruncated};
}

// Every summary value, the unavailable marker and the cgroup path survive;
// the parts of one sample share their header.
void TestResourceSummaryRoundTrip()
{
  auto values = resource_wire::EmptySummary();
  for (std::size_t index = 0; index < values.size(); index += 2)
  {
    values[index] = index * 1000;
  }
  std::array<std::byte, resource_wire::kMaxPartSize> bytes{};
  const auto length = resource_wire::EncodeSummary(
      bytes, ResourceHeader(2), values, "/system.slice/app.service");
  Require(length == resource_wire::kSummaryPartSize, "summary length");
  const auto decoded = resource_wire::Decode(std::span{bytes}.first(length));
  Require(decoded.has_value(), "an encoded summary decodes");
  Require(decoded->header_.kind_ == resource_wire::PartKind::Summary &&
              decoded->header_.part_ == 0 && decoded->header_.parts_ == 2 &&
              decoded->header_.SameSample(ResourceHeader(2)),
          "summary header survives a round trip");
  Require(decoded->values_ == values, "summary values survive a round trip");
  Require(
      std::string_view{decoded->cgroup_.data()} == "/system.slice/app.service",
      "cgroup path survives a round trip");
  Require(
      values[resource_wire::Field("fd_open")] == resource_wire::kUnavailable ||
          values[resource_wire::Field("fd_open")] ==
              resource_wire::Field("fd_open") * 1000,
      "field names index the wire order");
  // A long cgroup path is cut, never left without its terminating NUL.
  const auto long_length = resource_wire::EncodeSummary(
      bytes, ResourceHeader(1), values, std::string(300, 'x'));
  const auto cut = resource_wire::Decode(std::span{bytes}.first(long_length));
  Require(cut && std::string_view{cut->cgroup_.data()}.size() ==
                     resource_wire::kCgroupSize - 1,
          "a long cgroup path is truncated");
}

void TestResourceSocketsRoundTrip()
{
  std::vector<resource_wire::Socket> sockets(8);
  for (std::size_t index = 0; index < sockets.size(); ++index)
  {
    auto& socket = sockets[index];
    socket.kind_ = index % 2 ? resource_wire::SocketKind::Tcp6
                             : resource_wire::SocketKind::UnixStream;
    socket.state_ = 1;
    socket.flags_ = 15;
    socket.fd_ = static_cast<std::uint32_t>(index + 3);
    socket.inode_ = std::numeric_limits<std::uint64_t>::max() - index;
    if (index % 2)
    {
      socket.local_address_.fill(0xab);
      socket.remote_address_.fill(0xcd);
    }
    else
    {
      resource_wire::Socket::UnixPathBytes path{};
      std::ranges::copy(std::string_view{"/run/app.sock"}, path.begin());
      socket.SetUnixPath(path);
    }
    socket.local_port_ = 443;
    socket.remote_port_ = 65535;
    socket.rx_queue_ = 1;
    socket.tx_queue_ = 2;
    socket.rmem_alloc_ = 3;
    socket.rcvbuf_ = 4;
    socket.wmem_alloc_ = 5;
    socket.wmem_queued_ = 6;
    socket.sndbuf_ = 7;
    socket.drops_ = 8;
    socket.rtt_us_ = 9;
    socket.rttvar_us_ = 10;
    socket.total_retrans_ = 11;
    socket.unacked_ = 12;
    socket.lost_ = 13;
    socket.notsent_bytes_ = 14;
    socket.peer_window_ = 15;
    socket.retransmits_ = 16;
    socket.probes_ = 17;
    socket.backoff_ = 18;
    socket.ca_state_ = 19;
    socket.last_data_recv_ms_ = 20;
    socket.last_data_sent_ms_ = 21;
    socket.busy_us_ = 22;
    socket.rwnd_limited_us_ = std::numeric_limits<std::uint64_t>::max();
    socket.sndbuf_limited_us_ = 24;
    if (index % 3 == 0)
    {
      socket.SetPeerProcess(static_cast<std::uint32_t>(4000 + index),
                            "postgres");
    }
  }
  const auto parts = resource_wire::PartCount(sockets.size());
  Require(parts == 3, "eight sockets take two socket parts");
  std::vector<resource_wire::Socket> decoded;
  for (std::uint8_t part = 1; part < parts; ++part)
  {
    std::array<std::byte, resource_wire::kMaxPartSize> bytes{};
    const auto length = resource_wire::EncodeSockets(
        bytes, ResourceHeader(parts), sockets, part);
    const auto value = resource_wire::Decode(std::span{bytes}.first(length));
    Require(value.has_value(), "an encoded socket part decodes");
    Require(value->header_.part_ == part &&
                value->header_.kind_ == resource_wire::PartKind::Sockets,
            "socket part numbering");
    std::ranges::copy(value->Sockets(), std::back_inserter(decoded));
  }
  Require(decoded == sockets, "socket rows survive a round trip");
  Require(resource_wire::PartCount(0) == 1 &&
              resource_wire::PartCount(1000) == resource_wire::kMaxParts,
          "a sample has a summary part and at most kMaxSockets rows");
}

// Damages valid parts one way at a time and checks Decode refuses each.
void TestResourceRejectsOtherData()
{
  std::array<std::byte, resource_wire::kMaxPartSize> bytes{};
  const auto length = resource_wire::EncodeSummary(
      bytes, ResourceHeader(1), resource_wire::EmptySummary(), "/");
  const auto valid = std::span{bytes}.first(length);
  Require(resource_wire::Decode(valid).has_value(), "the base part is valid");
  const auto rejects =
      [&](std::size_t p_offset, std::byte p_value, std::string_view p_message)
  {
    auto copy = bytes;
    copy[p_offset] = p_value;
    Require(!resource_wire::Decode(std::span{copy}.first(length)), p_message);
  };
  rejects(0, std::byte{'X'}, "wrong magic is rejected");
  rejects(4, std::byte{resource_wire::kVersion + 1},
          "wrong version is rejected");
  rejects(5, std::byte{9}, "unknown part kind is rejected");
  rejects(6, std::byte{1}, "a part number past the count is rejected");
  rejects(7, std::byte{0}, "a zero part count is rejected");
  rejects(7, std::byte{6}, "too many parts are rejected");
  rejects(22, std::byte{1}, "reserved header bytes must be zero");
  rejects(59, std::byte{0x80}, "unknown flags are rejected");
  rejects(41, std::byte{0}, "an interval under a second is rejected");
  auto no_pid = bytes;
  std::ranges::fill(std::span{no_pid}.subspan(44, 4), std::byte{0});
  Require(!resource_wire::Decode(std::span{no_pid}.first(length)),
          "pid zero is rejected");
  rejects(length - 1, std::byte{'x'}, "an unterminated cgroup is rejected");
  Require(!resource_wire::Decode(valid.first(length - 1)),
          "a short summary is rejected");
  Require(!wire::DecodeHeader(valid), "a resource part is not a thread tick");

  std::vector<resource_wire::Socket> sockets(1);
  sockets[0].kind_ = resource_wire::SocketKind::Tcp4;
  const auto socket_length =
      resource_wire::EncodeSockets(bytes, ResourceHeader(2), sockets, 1);
  Require(
      resource_wire::Decode(std::span{bytes}.first(socket_length)).has_value(),
      "the base socket part is valid");
  for (const auto& [offset, value] :
       {std::pair{std::size_t{64}, std::byte{0}},
        std::pair{std::size_t{64}, std::byte{8}},
        std::pair{std::size_t{66}, std::byte{32}},
        std::pair{std::size_t{66}, std::byte{16}},
        std::pair{std::size_t{64 + 124}, std::byte{1}},
        std::pair{std::size_t{64 + 152}, std::byte{1}},
        std::pair{std::size_t{64 + 156}, std::byte{'x'}},
        std::pair{std::size_t{64 + 172}, std::byte{1}}})
  {
    auto copy = bytes;
    copy[offset] = value;
    Require(!resource_wire::Decode(std::span{copy}.first(socket_length)),
            "an invalid socket row is rejected");
  }
  sockets[0].SetPeerProcess(99, "redis-server");
  const auto peer_length =
      resource_wire::EncodeSockets(bytes, ResourceHeader(2), sockets, 1);
  Require(
      resource_wire::Decode(std::span{bytes}.first(peer_length)).has_value(),
      "socket with valid peer process decodes");
  auto unterminated_peer = bytes;
  unterminated_peer[64 + 171] = std::byte{'z'};
  Require(
      !resource_wire::Decode(std::span{unterminated_peer}.first(peer_length)),
      "unterminated peer_comm is rejected");
}

memory_wire::Header MemoryHeader(std::uint8_t p_parts)
{
  return memory_wire::Header{.parts_ = p_parts,
                             .session_ = 7,
                             .sequence_ = 3,
                             .monotonic_ns_ = 1,
                             .wall_ns_ = 2,
                             .interval_ms_ = 30000,
                             .pid_ = 42,
                             .process_start_ = 9,
                             .flags_ = memory_wire::Flags::RegionsTruncated};
}

// Encodes a summary and two region parts (20 and 5 regions) and decodes
// them; then changes one byte at a time and checks that the decoder rejects
// it.
void TestMemoryRoundTrip()
{
  std::vector<memory_wire::Region> regions(25);
  for (std::size_t index = 0; index < regions.size(); ++index)
  {
    regions[index] =
        memory_wire::Region{.start_ = 0x1000 * (2 * index + 1),
                            .end_ = 0x1000 * (2 * index + 2),
                            .vma_count_ = static_cast<std::uint32_t>(index + 1),
                            .kind_ = memory_wire::RegionKind::File,
                            .permissions_ = 5,
                            .name_ = {'l', 'i', 'b'}};
  }
  const auto header = MemoryHeader(memory_wire::PartCount(regions.size()));
  Require(header.parts_ == 3, "two region parts");
  std::array<std::byte, memory_wire::kMaxPartSize> bytes{};
  auto values = memory_wire::EmptySummary();
  values[memory_wire::Field("vma_count")] = 77;
  const auto summary_length = memory_wire::EncodeSummary(bytes, header, values);
  const auto summary =
      memory_wire::Decode(std::span{bytes}.first(summary_length));
  Require(summary && summary->header_.kind_ == memory_wire::PartKind::Summary &&
              summary->header_.SameSample(header) && summary->values_ == values,
          "summary round trip");
  Require(!memory_wire::Decode(std::span{bytes}.first(summary_length - 1)),
          "a short summary is rejected");
  std::vector<memory_wire::Region> decoded;
  for (std::uint8_t part = 1; part < header.parts_; ++part)
  {
    const auto length =
        memory_wire::EncodeRegions(bytes, header, regions, part);
    const auto value = memory_wire::Decode(std::span{bytes}.first(length));
    Require(value && value->header_.part_ == part, "region part decodes");
    decoded.insert(decoded.end(), value->Regions().begin(),
                   value->Regions().end());
  }
  Require(decoded == regions, "regions round trip");

  const auto length = memory_wire::EncodeRegions(bytes, header, regions, 2);
  for (const auto& [offset, value] :
       {std::pair{std::size_t{0}, std::byte{'X'}},         // magic
        std::pair{std::size_t{4}, std::byte{2}},           // version
        std::pair{std::size_t{5}, std::byte{9}},           // kind
        std::pair{std::size_t{6}, std::byte{3}},           // part >= parts
        std::pair{std::size_t{22}, std::byte{1}},          // reserved
        std::pair{std::size_t{56}, std::byte{64}},         // unknown flag
        std::pair{std::size_t{64 + 20}, std::byte{9}},     // region kind
        std::pair{std::size_t{64 + 21}, std::byte{16}},    // permission
        std::pair{std::size_t{64 + 63}, std::byte{'x'}}})  // unterminated name
  {
    auto copy = bytes;
    copy[offset] = value;
    Require(!memory_wire::Decode(std::span{copy}.first(length)),
            "an invalid memory-map part is rejected");
  }
  // Part 1 of 3 with one region: only the last region part may be short.
  auto short_part = bytes;
  const auto full_length =
      memory_wire::EncodeRegions(short_part, header, regions, 1);
  Require(
      memory_wire::Decode(std::span{short_part}.first(full_length)).has_value(),
      "a full first part decodes");
  short_part[20] = std::byte{1};  // count_
  short_part[21] = std::byte{0};
  Require(!memory_wire::Decode(std::span{short_part}.first(
              memory_wire::kHeaderSize + memory_wire::kRegionSize)),
          "a short region part before the last is rejected");
  auto empty = MemoryHeader(1);
  empty.pid_ = 0;
  const auto empty_length = memory_wire::EncodeSummary(bytes, empty, values);
  Require(!memory_wire::Decode(std::span{bytes}.first(empty_length)),
          "a sample without a PID is rejected");
}

// Sends an exit report as bytes and reads it back, then checks that the
// decoder rejects reports with a bad size, status, padding or line count.
void TestExitReportRoundTrip()
{
  exit_wire::Report report{
      .kernel_log_ = exit_wire::KernelLog::Read,
      .line_count_ = 2,
      .pid_ = 1234,
      .process_start_ = 0x0102030405060708,
      .wall_ns_ = 1'700'000'000'000'000'000,
      .ended_session_ = 11,
      .next_session_ = 12,
      .comm_ = {'w', 'o', 'r', 'k', 'e', 'r'},
      // SIGSEGV with a core dump, as waitpid(2) reports it.
      .wait_status_ = 0x8b,
      .exit_status_ = exit_wire::ExitStatus::Known,
  };
  exit_wire::SetLine(report.lines_[0], "worker[1240]: segfault at 0");
  exit_wire::SetLine(report.lines_[1], std::string(500, 'x'));
  const auto bytes = wire::AsBytes(report);
  Require(bytes.size() == 1224, "an exit report is one 1,224-byte datagram");
  const auto decoded = exit_wire::Decode(bytes);
  Require(decoded.has_value(), "a valid exit report decodes");
  Require(decoded->pid_ == 1234 &&
              decoded->process_start_ == 0x0102030405060708 &&
              decoded->ended_session_ == 11 && decoded->next_session_ == 12 &&
              exit_wire::FieldText(decoded->comm_) == "worker" &&
              decoded->wait_status_ == 0x8b &&
              decoded->exit_status_ == exit_wire::ExitStatus::Known &&
              exit_wire::FieldText(decoded->lines_[0]) ==
                  "worker[1240]: segfault at 0" &&
              exit_wire::FieldText(decoded->lines_[1]).size() ==
                  exit_wire::kLineSize - 1,
          "the identity, the status and the lines survive; a long line is "
          "cut");

  const auto rejects = [](exit_wire::Report p_report, std::string_view p_why)
  {
    Require(!exit_wire::Decode(wire::AsBytes(p_report)), p_why);
  };
  Require(!exit_wire::Decode(bytes.first(bytes.size() - 1)),
          "a short report is rejected");
  auto changed = report;
  changed.version_ = 1;
  rejects(changed, "another version is rejected");
  changed = report;
  changed.exit_status_ = static_cast<exit_wire::ExitStatus>(2);
  rejects(changed, "an unknown exit-status kind is rejected");
  changed = report;
  changed.exit_status_ = exit_wire::ExitStatus::Unknown;
  rejects(changed, "an unknown status must be zero");
  changed.wait_status_ = 0;
  Require(exit_wire::Decode(wire::AsBytes(changed)).has_value(),
          "a report without the exit status decodes");
  changed = report;
  changed.wait_status_ = 0x10000;
  rejects(changed, "a status past 16 bits is rejected");
  changed = report;
  changed.wait_status_ = -1;
  rejects(changed, "a negative status is rejected");
  changed = report;
  changed.padding_[1] = 1;
  rejects(changed, "padding must be zero");
  changed = report;
  changed.kernel_log_ = static_cast<exit_wire::KernelLog>(3);
  rejects(changed, "an unknown kernel-log status is rejected");
  changed = report;
  changed.kernel_log_ = exit_wire::KernelLog::Unreadable;
  changed.error_ = 1;
  rejects(changed, "an unreadable log has no lines");
  changed.line_count_ = 0;
  changed.lines_ = {};
  Require(exit_wire::Decode(wire::AsBytes(changed)).has_value(),
          "an unreadable log with its errno and no lines decodes");
  changed = report;
  changed.line_count_ = 1;
  rejects(changed, "a line past line_count must be zero");
  changed = report;
  changed.line_count_ = 3;
  rejects(changed, "a counted line must not be empty");
  changed = report;
  changed.pid_ = 0;
  rejects(changed, "a report needs a pid");
  changed = report;
  changed.ended_session_ = 0;
  rejects(changed, "a report needs the session of the ended target");
  changed = report;
  changed.next_session_ = 0;
  rejects(changed, "a report needs the session that follows");
  changed = report;
  changed.reserved_ = 1;
  rejects(changed, "reserved bytes must be zero");
}

// Sends a process-identity datagram as bytes and reads it back, then checks
// that the decoder rejects a bad size, version, flag, mode or terminator.
void TestProcessRoundTrip()
{
  process_wire::Packet packet{.session_ = 5,
                              .monotonic_ns_ = 6,
                              .wall_ns_ = 1'700'000'000'000'000'000,
                              .process_start_ = 12345,
                              .started_wall_ns_ = 1'699'999'000'000'000'000,
                              .pid_ = 321,
                              .parent_pid_ = 1,
                              .uid_real_ = 1000,
                              .uid_effective_ = 0,
                              .gid_real_ = 1000,
                              .gid_effective_ = 1000,
                              .cap_effective_ = 0x3000,
                              .oom_score_adj_ = -500,
                              .flags_ = process_wire::Flags::ExeDeleted};
  packet.seccomp_ = 2;
  packet.no_new_privs_ = 1;
  Require(!process_wire::CopyStart(packet.command_, std::string(500, 'a')),
          "a long command line is cut");
  Require(process_wire::CopyEnd(packet.exe_, "/usr/bin/app") &&
              process_wire::CopyStart(packet.cwd_, "/srv"),
          "short text fits");
  const auto bytes = process_wire::Encode(packet);
  Require(bytes.size() == process_wire::kPacketSize, "one datagram");
  const auto decoded = process_wire::Decode(bytes);
  Require(decoded.has_value(), "a valid datagram decodes");
  Require(decoded->session_ == 5 && decoded->pid_ == 321 &&
              decoded->process_start_ == 12345 &&
              decoded->started_wall_ns_ == 1'699'999'000'000'000'000 &&
              decoded->parent_pid_ == 1 && decoded->uid_effective_ == 0 &&
              decoded->cap_effective_ == 0x3000 &&
              decoded->oom_score_adj_ == -500 && decoded->seccomp_ == 2 &&
              decoded->no_new_privs_ == 1 &&
              process_wire::HasFlag(decoded->flags_,
                                    process_wire::Flags::ExeDeleted) &&
              process_wire::Text(decoded->exe_) == "/usr/bin/app" &&
              process_wire::Text(decoded->cwd_) == "/srv" &&
              process_wire::Text(decoded->command_).size() ==
                  process_wire::kCommandSize - 1,
          "every field survives");

  std::array<char, 8> end{};
  Require(!process_wire::CopyEnd(end, "/usr/bin/application") &&
              process_wire::Text(end) == "ication",
          "a long path keeps its end");

  const auto rejects = [](process_wire::Packet p_packet, std::string_view p_why)
  {
    Require(!process_wire::Decode(process_wire::Encode(p_packet)), p_why);
  };
  Require(!process_wire::Decode(bytes.first(bytes.size() - 1)),
          "a short datagram is rejected");
  Require(!process_wire::Decode(wire::AsBytes(wire::Header{})),
          "another format is rejected");
  auto changed = packet;
  changed.version_ = 2;
  rejects(changed, "another version is rejected");
  changed = packet;
  changed.flags_ = static_cast<process_wire::Flags>(128);
  rejects(changed, "an unknown flag is rejected");
  changed = packet;
  changed.seccomp_ = 3;
  rejects(changed, "an unknown seccomp mode is rejected");
  changed = packet;
  changed.no_new_privs_ = 2;
  rejects(changed, "an unknown no_new_privs value is rejected");
  changed = packet;
  changed.reserved_ = 1;
  rejects(changed, "reserved bytes must be zero");
  changed = packet;
  changed.reserved_end_ = {0, 1};
  rejects(changed, "trailing reserved bytes must be zero");
  changed = packet;
  changed.pid_ = 0;
  rejects(changed, "a datagram needs a PID");
  changed = packet;
  changed.wall_ns_ = 0;
  rejects(changed, "a datagram needs a clock");
  changed = packet;
  changed.cwd_.back() = 'x';
  rejects(changed, "text must end with NUL");
}

// Announcements accept full and limited access and reject malformed keys.
void TestTargetAnnouncement()
{
  target_wire::Packet packet;
  packet.session_ = std::numeric_limits<std::uint64_t>::max();
  packet.effective_millihz_ = 5000;
  packet.configured_millihz_ = 5000;
  target_wire::SetText(packet.host_, "host-a");
  target_wire::SetText(packet.target_, "orders");
  const auto decoded = target_wire::Decode(wire::AsBytes(packet));
  Require(decoded && decoded->session_ == packet.session_,
          "target session round trip");
  for (int test = 0; test < 6; ++test)
  {
    auto invalid = packet;
    switch (test)
    {
      case 0:
        invalid.version_ = 2;
        break;
      case 1:
        invalid.flags_ = 1 << target_wire::kOrdinalShift;
        break;
      case 2:
        invalid.effective_millihz_ = 0;
        break;
      case 3:
        invalid.pid_ = 1;
        break;
      case 4:
        target_wire::SetText(invalid.target_, "../escape");
        break;
      case 5:
        invalid.host_.fill('x');
        break;
    }
    Require(!target_wire::Decode(wire::AsBytes(invalid)),
            "invalid announcement rejected");
  }
  const auto legacy = wire::AsBytes(packet);
  Require(legacy[6] == std::byte{0} && legacy[7] == std::byte{0},
          "legacy reserved bytes remain zero");
  packet.flags_ = target_wire::kReleased | target_wire::kNameSelected |
                  (2 << target_wire::kOrdinalShift);
  packet.excluded_ = 255;
  target_wire::SetText(packet.target_, "orders.2");
  const auto discovered = target_wire::Decode(wire::AsBytes(packet));
  Require(discovered && discovered->flags_ == packet.flags_ &&
              discovered->excluded_ == 255 &&
              target_wire::RuleName("orders.2", packet.flags_) == "orders",
          "discovery flags, capacity, release and suffix round trip");
  packet.access_ = target_wire::Access::Limited;
  Require(target_wire::Decode(wire::AsBytes(packet)).has_value(),
          "limited access is valid");
}

void TestPipelineRoundTrip()
{
  // Schema round-trip
  pipeline_wire::SchemaPacket schema{};
  schema.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::Schema,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 42,
                            .sequence_ = 1,
                            .pid_ = 999,
                            .monotonic_ns_ = 1000,
                            .wall_ns_ = 2000,
                            .interval_ms_ = 200,
                            .count_ = 1};
  std::memcpy(schema.pipeline_name_.data(), "oms_host", 8);
  schema.tsc_hz_ = 3'000'000'000ULL;
  schema.stage_total_ = 1;
  schema.stages_[0].stage_id_ = 2;
  schema.stages_[0].sla_ns_ = 200'000;
  schema.stages_[0].queue_capacity_ = 4096;
  std::memcpy(schema.stages_[0].name_.data(), "oms_core", 8);
  const auto schema_bytes =
      wire::AsBytes(schema).first(pipeline_wire::SchemaDatagramSize(1));
  const auto dec_schema = pipeline_wire::DecodeSchema(schema_bytes);
  Require(dec_schema && dec_schema->header_.session_ == 42 &&
              pipeline_wire::Text(dec_schema->pipeline_name_) == "oms_host" &&
              pipeline_wire::Text(dec_schema->stages_[0].name_) == "oms_core",
          "pipeline schema round trip");

  // StageHist round-trip & bucket percentile monotonicity
  pipeline_wire::StageHistPacket hist{};
  hist.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::StageHist,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 42,
                            .sequence_ = 2,
                            .pid_ = 999,
                            .monotonic_ns_ = 2000,
                            .wall_ns_ = 3000,
                            .interval_ms_ = 200,
                            .count_ = 1};
  hist.stage_id_ = 2;
  hist.enqueued_ = 100;
  hist.dequeued_ = 98;
  hist.exited_ = 98;
  hist.queue_depth_ = 2;
  hist.max_queue_depth_ = 5;
  hist.svc_buckets_[pipeline_wire::BucketIndex(1'500)] = 90;
  hist.svc_buckets_[pipeline_wire::BucketIndex(500'000)] = 8;
  hist.svc_max_ns_ = 500'000;
  const auto dec_hist = pipeline_wire::DecodeStageHist(wire::AsBytes(hist));
  Require(dec_hist && dec_hist->stage_id_ == 2 && dec_hist->exited_ == 98,
          "pipeline stage hist round trip");
  const auto p50 = pipeline_wire::PercentileFromBuckets(
      dec_hist->svc_buckets_, dec_hist->svc_max_ns_, 50.0);
  const auto p99 = pipeline_wire::PercentileFromBuckets(
      dec_hist->svc_buckets_, dec_hist->svc_max_ns_, 99.0);
  Require(p50 >= 1'000 && p50 <= 2'000 && p99 >= 400'000 && p99 <= 500'000,
          "pipeline histogram percentiles");

  // TailSpans round-trip & rejection of bad magic/size
  pipeline_wire::TailSpansPacket tail{};
  tail.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::TailSpans,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 42,
                            .sequence_ = 2,
                            .pid_ = 999,
                            .monotonic_ns_ = 2000,
                            .wall_ns_ = 3000,
                            .interval_ms_ = 200,
                            .count_ = 1};
  tail.spans_[0] = pipeline_wire::TailSpan{.msg_id_ = 777,
                                           .enqueue_ns_ = 1000,
                                           .dequeue_ns_ = 2000,
                                           .exit_ns_ = 52000,
                                           .wait_ns_ = 1000,
                                           .svc_ns_ = 50000,
                                           .tid_ = 1234,
                                           .stage_id_ = 2,
                                           .flags_ = 2};
  const auto tail_bytes =
      wire::AsBytes(tail).first(pipeline_wire::TailSpansDatagramSize(1));
  const auto dec_tail = pipeline_wire::DecodeTailSpans(tail_bytes);
  Require(dec_tail && dec_tail->spans_[0].msg_id_ == 777,
          "pipeline tail spans round trip");
  Require(!pipeline_wire::DecodeHeader(tail_bytes.first(10)),
          "short pipeline header rejected");
}

}  // namespace

int main()
{
  try
  {
    TestTargetAnnouncement();
    TestRecordRoundTrip();
    TestHeaderRoundTrip();
    TestHeaderRejectsOtherData();
    TestResourceSummaryRoundTrip();
    TestResourceSocketsRoundTrip();
    TestResourceRejectsOtherData();
    TestMemoryRoundTrip();
    TestProcessRoundTrip();
    TestExitReportRoundTrip();
    TestPipelineRoundTrip();
    std::puts(
        "wire tests passed (thread, resource, memory-map, process-identity and "
        "exit-report round trips, rejection)");
  }
  catch (const std::exception& error)
  {
    std::fprintf(stderr, "%s\n", error.what());
    return 1;
  }
}
