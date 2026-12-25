#pragma once

#include <algorithm>
#include <array>
#include <charconv>
#include <cstdint>
#include <limits>
#include <optional>
#include <string_view>
#include <type_traits>

namespace triangulator
{

[[nodiscard]] constexpr bool IsAsciiWhitespace(char p_character) noexcept
{
  return p_character == ' ' || p_character == '\t' || p_character == '\r' ||
         p_character == '\n';
}

[[nodiscard]] constexpr std::string_view Trim(std::string_view p_text) noexcept
{
  const char* begin = p_text.data();
  const char* end = begin + p_text.size();
  while (begin < end && IsAsciiWhitespace(*begin))
  {
    ++begin;
  }
  while (end > begin && IsAsciiWhitespace(*(end - 1)))
  {
    --end;
  }
  return {begin, static_cast<std::size_t>(end - begin)};
}

[[nodiscard]] constexpr std::string_view NextToken(
    std::string_view& p_text) noexcept
{
  const char* cursor = p_text.data();
  const char* const end = cursor + p_text.size();
  while (cursor < end && IsAsciiWhitespace(*cursor))
  {
    ++cursor;
  }
  const char* const start = cursor;
  while (cursor < end && !IsAsciiWhitespace(*cursor))
  {
    ++cursor;
  }
  p_text = {cursor, static_cast<std::size_t>(end - cursor)};
  return {start, static_cast<std::size_t>(cursor - start)};
}

template <typename Number>
[[nodiscard]] constexpr std::optional<Number> ParseNumber(
    std::string_view p_text)
{
  if (p_text.empty())
  {
    return std::nullopt;
  }
  if constexpr (std::is_same_v<Number, std::uint64_t>)
  {
    // Up to digits10 digits fit in uint64_t without an overflow check.
    if (p_text.size() <= std::numeric_limits<Number>::digits10)
    {
      Number value{};
      for (const char character : p_text)
      {
        const auto digit =
            static_cast<unsigned>(static_cast<unsigned char>(character)) -
            static_cast<unsigned>('0');
        if (digit > 9)
        {
          return std::nullopt;
        }
        value = value * 10 + digit;
      }
      return value;
    }
  }
  Number value{};
  const auto [end, error] =
      std::from_chars(p_text.data(), p_text.data() + p_text.size(), value);
  if (error != std::errc{} || end != p_text.data() + p_text.size())
  {
    return std::nullopt;
  }
  return value;
}

inline constexpr std::array<std::uint8_t, 256> kHexDigit = []() consteval
{
  std::array<std::uint8_t, 256> table{};
  table.fill(0xFF);
  for (std::size_t digit = 0; digit < 10; ++digit)
  {
    table[static_cast<std::size_t>('0') + digit] =
        static_cast<std::uint8_t>(digit);
  }
  for (std::size_t letter = 0; letter < 6; ++letter)
  {
    table[static_cast<std::size_t>('a') + letter] =
        static_cast<std::uint8_t>(10 + letter);
    table[static_cast<std::size_t>('A') + letter] =
        static_cast<std::uint8_t>(10 + letter);
  }
  return table;
}();

[[nodiscard]] constexpr std::optional<std::uint64_t> ParseHex(
    std::string_view p_text)
{
  if (p_text.starts_with("0x") || p_text.starts_with("0X"))
  {
    p_text.remove_prefix(2);
  }
  if (p_text.empty())
  {
    return std::nullopt;
  }
  // Up to 16 hex digits always fit in uint64_t without an overflow check.
  if (p_text.size() <= 16) [[likely]]
  {
    std::uint64_t value = 0;
    for (const char character : p_text)
    {
      const auto digit = kHexDigit[static_cast<unsigned char>(character)];
      if (digit == 0xFF) [[unlikely]]
      {
        return std::nullopt;
      }
      value = (value << 4) | digit;
    }
    return value;
  }
  std::uint64_t value{};
  const auto [end, error] =
      std::from_chars(p_text.data(), p_text.data() + p_text.size(), value, 16);
  if (error != std::errc{} || end != p_text.data() + p_text.size())
  {
    return std::nullopt;
  }
  return value;
}

struct ThreadStat
{
  std::array<char, 16> name_{};
  char state_{};
  std::uint64_t major_faults_{};
  std::uint64_t utime_{};
  std::uint64_t stime_{};
  std::uint64_t starttime_{};
  std::uint16_t processor_{};
};

[[nodiscard]] constexpr std::optional<ThreadStat> ParseStat(
    std::string_view p_text)
{
  const auto first = p_text.find('(');
  const auto last = p_text.rfind(')');
  if (first == std::string_view::npos || last == std::string_view::npos ||
      last <= first || last + 2 >= p_text.size() || p_text[last + 1] != ' ')
      [[unlikely]]
  {
    return std::nullopt;
  }
  ThreadStat result;
  std::ranges::copy(
      p_text.substr(first + 1, std::min(last - first - 1, std::size_t{15})),
      result.name_.begin());
  const char* cursor = p_text.data() + last + 2;
  const char* const end = p_text.data() + p_text.size();

  // Real /proc/stat lines separate fields with a single ASCII space; keep full
  // whitespace handling for arbitrary input while fast-pathing single spaces.
  const auto next_field = [&cursor, end]() noexcept -> std::string_view
  {
    if (cursor < end && *cursor == ' ') [[likely]]
    {
      ++cursor;
    }
    while (cursor < end && IsAsciiWhitespace(*cursor)) [[unlikely]]
    {
      ++cursor;
    }
    const char* const start = cursor;
    while (cursor < end && !IsAsciiWhitespace(*cursor))
    {
      ++cursor;
    }
    return {start, static_cast<std::size_t>(cursor - start)};
  };
  const auto skip_fields = [&cursor, end](int p_count) noexcept -> bool
  {
    for (int skipped = 0; skipped < p_count; ++skipped)
    {
      if (cursor < end && *cursor == ' ') [[likely]]
      {
        ++cursor;
      }
      while (cursor < end && IsAsciiWhitespace(*cursor)) [[unlikely]]
      {
        ++cursor;
      }
      if (cursor >= end) [[unlikely]]
      {
        return false;
      }
      while (cursor < end && !IsAsciiWhitespace(*cursor))
      {
        ++cursor;
      }
    }
    return true;
  };

  // Field 3: state (single byte).
  const auto state_token = next_field();
  if (state_token.size() != 1) [[unlikely]]
  {
    return std::nullopt;
  }
  result.state_ = state_token.front();

  // Skip fields 4..11 (8 fields), then read field 12 (majflt).
  if (!skip_fields(8)) [[unlikely]]
  {
    return std::nullopt;
  }
  const auto major_faults = ParseNumber<std::uint64_t>(next_field());
  if (!major_faults) [[unlikely]]
  {
    return std::nullopt;
  }
  result.major_faults_ = *major_faults;

  // Skip field 13 (cmajflt), then read fields 14 (utime) and 15 (stime).
  if (!skip_fields(1)) [[unlikely]]
  {
    return std::nullopt;
  }
  const auto utime = ParseNumber<std::uint64_t>(next_field());
  const auto stime = ParseNumber<std::uint64_t>(next_field());
  if (!utime || !stime) [[unlikely]]
  {
    return std::nullopt;
  }
  result.utime_ = *utime;
  result.stime_ = *stime;

  // Skip fields 16..21 (6 fields), then read field 22 (starttime).
  if (!skip_fields(6)) [[unlikely]]
  {
    return std::nullopt;
  }
  const auto starttime = ParseNumber<std::uint64_t>(next_field());
  if (!starttime) [[unlikely]]
  {
    return std::nullopt;
  }
  result.starttime_ = *starttime;

  // Skip fields 23..38 (16 fields), then read field 39 (processor).
  if (!skip_fields(16)) [[unlikely]]
  {
    return std::nullopt;
  }
  const auto processor = ParseNumber<std::uint16_t>(next_field());
  if (!processor) [[unlikely]]
  {
    return std::nullopt;
  }
  result.processor_ = *processor;
  return result;
}

// Kernel function a sleeping thread waits in. "0" means running, or no access.
// Compiler suffixes such as ".constprop.0" or ".isra.0" are dropped.
using WaitChannel = std::array<char, 32>;

[[nodiscard]] constexpr WaitChannel ParseWchan(std::string_view p_text) noexcept
{
  WaitChannel result{};
  const auto trimmed = Trim(p_text);
  const auto dot = trimmed.find('.');
  const auto name =
      dot == std::string_view::npos ? trimmed : trimmed.substr(0, dot);
  if (name == "0")
  {
    return result;
  }
  std::ranges::copy(name.substr(0, result.size()), result.begin());
  return result;
}

struct IoCounters
{
  std::uint64_t read_bytes_{};
  std::uint64_t write_bytes_{};
};

// rchar and wchar from /proc/<pid>/task/<tid>/io: bytes moved by read- and
// write-family syscalls, including sockets and pipes.
[[nodiscard]] constexpr std::optional<IoCounters> ParseIo(
    std::string_view p_text)
{
  std::optional<std::uint64_t> read;
  std::optional<std::uint64_t> written;
  while (!p_text.empty())
  {
    const auto end = p_text.find('\n');
    const auto line = p_text.substr(0, end);
    p_text = end == std::string_view::npos ? std::string_view{}
                                           : p_text.substr(end + 1);
    constexpr std::string_view kReadKey = "rchar:";
    constexpr std::string_view kWriteKey = "wchar:";
    if (line.starts_with(kReadKey))
    {
      read = ParseNumber<std::uint64_t>(Trim(line.substr(kReadKey.size())));
    }
    else if (line.starts_with(kWriteKey))
    {
      written = ParseNumber<std::uint64_t>(Trim(line.substr(kWriteKey.size())));
    }
  }
  if (!read || !written)
  {
    return std::nullopt;
  }
  return IoCounters{*read, *written};
}

struct SchedulerCounters
{
  std::uint64_t run_delay_{};
  std::uint64_t timeslices_{};
  // Nanoseconds on a CPU, from schedstat only; not sent. A thread alone on a
  // core runs on without new timeslices or run delay, so only this shows it
  // ran.
  std::uint64_t runtime_{};
  bool operator==(const SchedulerCounters&) const = default;
};

[[nodiscard]] constexpr std::optional<SchedulerCounters> ParseSchedstat(
    std::string_view p_text)
{
  const char* cursor = p_text.data();
  const char* const end = cursor + p_text.size();
  const auto next = [&cursor, end]() noexcept -> std::string_view
  {
    while (cursor < end && IsAsciiWhitespace(*cursor))
    {
      ++cursor;
    }
    const char* const start = cursor;
    while (cursor < end && !IsAsciiWhitespace(*cursor))
    {
      ++cursor;
    }
    return {start, static_cast<std::size_t>(cursor - start)};
  };
  const auto runtime = ParseNumber<std::uint64_t>(next());
  const auto delay = ParseNumber<std::uint64_t>(next());
  const auto slices = ParseNumber<std::uint64_t>(next());
  if (!runtime || !delay || !slices) [[unlikely]]
  {
    return std::nullopt;
  }
  return SchedulerCounters{*delay, *slices, *runtime};
}

[[nodiscard]] constexpr std::optional<SchedulerCounters> ParseStatus(
    std::string_view p_text)
{
  std::optional<std::uint64_t> voluntary;
  std::optional<std::uint64_t> nonvoluntary;
  while (!p_text.empty())
  {
    const auto end = p_text.find('\n');
    const auto line = p_text.substr(0, end);
    p_text = end == std::string_view::npos ? std::string_view{}
                                           : p_text.substr(end + 1);
    const auto separator = line.find(':');
    if (separator == std::string_view::npos)
    {
      continue;
    }
    const auto key = line.substr(0, separator);
    if (key == "voluntary_ctxt_switches")
    {
      voluntary = ParseNumber<std::uint64_t>(Trim(line.substr(separator + 1)));
    }
    if (key == "nonvoluntary_ctxt_switches")
    {
      nonvoluntary =
          ParseNumber<std::uint64_t>(Trim(line.substr(separator + 1)));
    }
  }
  if (!voluntary || !nonvoluntary)
  {
    return std::nullopt;
  }
  return SchedulerCounters{*nonvoluntary, *voluntary};
}

// These helpers read /proc text and do no I/O. The checks below make the
// compiler run them on fixed input.
static_assert(Trim(" \t a b\n") == "a b" && Trim(" \n").empty());
static_assert(
    []
    {
      std::string_view text = " ab cd";
      return NextToken(text) == "ab" && text == " cd";
    }());
static_assert(ParseNumber<int>("-12") == -12 && !ParseNumber<int>("12x") &&
              !ParseNumber<std::uint64_t>("-1"));
static_assert(ParseHex("0x1F") == 0x1F && !ParseHex("0x") && !ParseHex("g"));
static_assert(
    []
    {
      const auto stat = ParseStat(
          "42 (a b) S 41 0 0 0 0 0 0 0 7 0 100 50 0 0 0 0 0 0 12345 0 0 0 0 0 "
          "0 0 0 0 0 0 0 0 0 0 0 3");
      return stat && std::string_view{stat->name_.data()} == "a b" &&
             stat->state_ == 'S' && stat->major_faults_ == 7 &&
             stat->utime_ == 100 && stat->stime_ == 50 &&
             stat->starttime_ == 12345 && stat->processor_ == 3;
    }());
static_assert(!ParseStat("42 (a) S 41"));
static_assert(std::string_view{ParseWchan(" do_wait.isra.0\n").data()} ==
                  "do_wait" &&
              ParseWchan("0")[0] == '\0');
static_assert(ParseIo("rchar: 5\nwchar: 7\n")->read_bytes_ == 5 &&
              ParseIo("rchar: 5\nwchar: 7\n")->write_bytes_ == 7 &&
              !ParseIo("rchar: 5\n"));
static_assert(ParseSchedstat("1 2 3\n")->runtime_ == 1 &&
              ParseSchedstat("1 2 3\n")->run_delay_ == 2 &&
              ParseSchedstat("1 2 3\n")->timeslices_ == 3 &&
              !ParseSchedstat("1 2"));
static_assert(ParseStatus("voluntary_ctxt_switches:\t4\n"
                          "nonvoluntary_ctxt_switches:\t5\n")
                      ->run_delay_ == 5 &&
              !ParseStatus("voluntary_ctxt_switches:\t4\n"));

}  // namespace triangulator
