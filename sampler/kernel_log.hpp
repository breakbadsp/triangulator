#pragma once

// Why did the target end? The sampler is not the target's parent, so it
// cannot wait() for its exit status. When the kernel kills a process, it
// logs why: a segfault, a general protection fault, a divide error or the
// out-of-memory killer. This reads those messages from /dev/kmsg, the file
// dmesg reads, without starting dmesg: the sampler stays one static binary.
//
// The log is opened when a target is found and positioned at its end, so
// messages about an earlier process with the same PID are not read. When
// kernel.dmesg_restrict = 1 (the default on Ubuntu, Debian and Arch), only
// CAP_SYSLOG may read it; the report then says so and has no messages.
//
// The kernel names a process by its PID in the initial PID namespace. A
// sampler in a nested one, such as a WSL2 distribution or a container that
// can read /dev/kmsg, sees other PIDs and cannot learn the outer ones. There
// it matches messages by the process and thread names instead.

#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <expected>
#include <optional>
#include <ranges>
#include <span>
#include <string_view>

#include "../common/exit_wire.hpp"
#include "../common/fd.hpp"
#include "io.hpp"
#include "proc.hpp"

namespace triangulator
{

// The message text of one /dev/kmsg record, which is
// "PRIORITY,SEQUENCE,MICROSECONDS,FLAGS[,...];TEXT\n" and may be followed by
// " KEY=VALUE\n" lines. nullopt when the record has no ';'.
[[nodiscard]] constexpr std::optional<std::string_view> KmsgText(
    std::string_view p_record) noexcept
{
  const auto start = p_record.find(';');
  if (start == std::string_view::npos)
  {
    return std::nullopt;
  }
  const auto text = p_record.substr(start + 1);
  return text.substr(0, text.find('\n'));
}

// The whole number that starts p_text, when digits end it at a character in
// p_terminators (or at the end of the text). "1234 (app)" is 1234; "1234abc",
// "12.5" and an 11-digit number are nothing.
[[nodiscard]] constexpr std::optional<std::uint32_t> LeadingId(
    std::string_view p_text, std::string_view p_terminators)
{
  std::size_t length = 0;
  while (length < p_text.size() && p_text[length] >= '0' &&
         p_text[length] <= '9')
  {
    ++length;
  }
  if (length == 0 || length > 10 ||
      (length < p_text.size() && !p_terminators.contains(p_text[length])))
  {
    return std::nullopt;
  }
  return ParseNumber<std::uint32_t>(p_text.substr(0, length));
}

// Whether any occurrence of p_key in p_text is followed by an id from
// p_sorted_ids. p_word_start asks for a character that cannot belong to a
// longer name in front of the key, so "pid=" does not match inside "ppid=".
[[nodiscard]] constexpr bool KeyNamesId(
    std::string_view p_text, std::string_view p_key,
    std::string_view p_terminators, bool p_word_start,
    std::span<const std::uint32_t> p_sorted_ids)
{
  const auto is_name_char = [](char p_char)
  {
    return (p_char >= '0' && p_char <= '9') ||
           (p_char >= 'A' && p_char <= 'Z') ||
           (p_char >= 'a' && p_char <= 'z') || p_char == '_';
  };
  for (auto at = p_text.find(p_key); at != std::string_view::npos;
       at = p_text.find(p_key, at + 1))
  {
    if (p_word_start && at != 0 && is_name_char(p_text[at - 1]))
    {
      continue;
    }
    const auto id = LeadingId(p_text.substr(at + p_key.size()), p_terminators);
    if (id && std::ranges::binary_search(p_sorted_ids, *id))
    {
      return true;
    }
  }
  return false;
}

// Whether p_text has "comm[1234]" with an id from p_sorted_ids: the thread
// name and ID the kernel prints for a fault. A bracket at the start of the
// text or after a space is not a task.
[[nodiscard]] constexpr bool NamesBracketedId(
    std::string_view p_text, std::span<const std::uint32_t> p_sorted_ids)
{
  for (auto at = p_text.find('['); at != std::string_view::npos;
       at = p_text.find('[', at + 1))
  {
    if (at == 0 || p_text[at - 1] == ' ')
    {
      continue;
    }
    const auto id = LeadingId(p_text.substr(at + 1), "]");
    if (id && std::ranges::binary_search(p_sorted_ids, *id))
    {
      return true;
    }
  }
  return false;
}

// Whether p_text is the hung-task warning "INFO: task comm:1234 blocked" for
// an id from p_sorted_ids. The thread name may itself contain ':'.
[[nodiscard]] constexpr bool NamesHungTask(
    std::string_view p_text, std::span<const std::uint32_t> p_sorted_ids)
{
  constexpr std::string_view kKey = "task ";
  for (auto at = p_text.find(kKey); at != std::string_view::npos;
       at = p_text.find(kKey, at + 1))
  {
    auto name = p_text.substr(at + kKey.size());
    name = name.substr(0, name.find(' '));
    const auto colon = name.rfind(':');
    if (colon == std::string_view::npos)
    {
      continue;
    }
    const auto id = LeadingId(name.substr(colon + 1), "");
    if (id && std::ranges::binary_search(p_sorted_ids, *id))
    {
      return true;
    }
  }
  return false;
}

// Whether p_text names one of p_sorted_ids as a task, in the forms the
// kernel uses for one: "comm[1234]: segfault" and "traps: comm[1234] trap",
// "Killed process 1234 (comm)", "pid=1234," in the OOM killer's summary,
// "CPU: 1 PID: 1234 Comm: comm" and "INFO: task comm:1234 blocked". Other
// numbers that equal an id, such as a fault address or a user ID, do not
// count.
[[nodiscard]] constexpr bool NamesTask(
    std::string_view p_text, std::span<const std::uint32_t> p_sorted_ids)
{
  return KeyNamesId(p_text, "Killed process ", " )", false, p_sorted_ids) ||
         KeyNamesId(p_text, "Kill process ", " )", false, p_sorted_ids) ||
         KeyNamesId(p_text, "pid=", ", ", true, p_sorted_ids) ||
         KeyNamesId(p_text, "PID: ", " ", false, p_sorted_ids) ||
         NamesBracketedId(p_text, p_sorted_ids) ||
         NamesHungTask(p_text, p_sorted_ids);
}

// Whether p_text names a task called p_name in one of the forms NamesTask()
// reads, whatever its ID: "name[1234]: segfault", "traps: name[1234] trap",
// "Killed process 1234 (name)", "task=name,pid=1234," in the OOM killer's
// summary, "PID: 1234 Comm: name" and "INFO: task name:1234 blocked". For a
// sampler in a nested PID namespace, where the IDs in the log are not its own.
[[nodiscard]] constexpr bool NamesTaskCalled(std::string_view p_text,
                                             std::string_view p_name)
{
  if (p_name.empty())
  {
    return false;
  }
  for (auto at = p_text.find(p_name); at != std::string_view::npos;
       at = p_text.find(p_name, at + 1))
  {
    const auto before = p_text.substr(0, at);
    const auto after = p_text.substr(at + p_name.size());
    const auto bracketed = (before.empty() || before.ends_with(' ')) &&
                           after.starts_with('[') &&
                           LeadingId(after.substr(1), "]");
    auto process = before;
    if (process.ends_with(" ("))
    {
      process.remove_suffix(2);
      while (!process.empty() && process.back() >= '0' && process.back() <= '9')
      {
        process.remove_suffix(1);
      }
    }
    const auto killed = before.ends_with(" (") && after.starts_with(')') &&
                        process.ends_with("process ") &&
                        process.size() + 2 < before.size();
    const auto summary = (before == "task=" || before.ends_with(",task=")) &&
                         after.starts_with(",pid=");
    const auto header =
        before.ends_with("Comm: ") && (after.empty() || after.starts_with(' '));
    const auto hung = before.ends_with("task ") && after.starts_with(':') &&
                      LeadingId(after.substr(1), " ");
    if (bracketed || killed || summary || header || hung)
    {
      return true;
    }
  }
  return false;
}

static_assert(KmsgText("6,1,2,-;a b\n SUBSYSTEM=x\n") == "a b" &&
              !KmsgText("no separator"));
static_assert(LeadingId("1234 (app)", " ") == 1234 &&
              !LeadingId("1234abc", " ") && !LeadingId("12345678901", ""));
static_assert(
    []
    {
      constexpr std::array<std::uint32_t, 2> kIds{7, 1234};
      return NamesTask("app[1234]: segfault at 0", kIds) &&
             NamesTask("Killed process 7 (app)", kIds) &&
             NamesTask("oom: pid=1234, uid=0", kIds) &&
             NamesTask("CPU: 1 PID: 7 Comm: app", kIds) &&
             NamesTask("INFO: task a:b:1234 blocked", kIds) &&
             !NamesTask("oom: ppid=1234, uid=0", kIds) &&
             !NamesTask("segfault at 1234 ip 0", kIds);
    }());
static_assert(NamesTaskCalled("app[9]: segfault", "app") &&
              NamesTaskCalled("Killed process 9 (app)", "app") &&
              NamesTaskCalled("task=app,pid=9,uid=0", "app") &&
              !NamesTaskCalled("myapp[9]: segfault", "app") &&
              !NamesTaskCalled("app[9]: segfault", ""));

// Whether this process is in the initial PID namespace, whose PIDs the
// kernel log uses. p_path is /proc/self/ns/pid, a link to "pid:[INODE]";
// the initial namespace always has inode 0xEFFFFFFC. When the link cannot
// be read, the answer is yes, so messages are matched by ID as before.
[[nodiscard]] inline bool InInitialPidNamespace(const char* p_path)
{
  constexpr std::string_view kInitial = "pid:[4026531836]";
  std::array<char, 64> link{};
  const auto length = ::readlink(p_path, link.data(), link.size());
  return length < 0 ||
         std::string_view{link.data(), static_cast<std::size_t>(length)} ==
             kInitial;
}

// Keeps the newest kernel messages that name the ended process or one of
// its threads: a segfault names the thread that faulted, the OOM killer
// names the process.
class ExitMessages
{
 public:
  // The most distinct thread names matched in a nested PID namespace.
  static constexpr std::size_t kMaxNames = 16;
  // A thread name as in wire::Record::comm_: up to 15 bytes, NUL-padded.
  using ThreadName = decltype(wire::Record::comm_);

  // Matches by ID. p_tids: the sorted thread IDs to match, besides the
  // process ID.
  ExitMessages(int p_pid, std::span<const std::uint32_t> p_tids)
  {
    ids_[id_count_++] = static_cast<std::uint32_t>(p_pid);
    for (const auto tid :
         p_tids.first(std::min(p_tids.size(), ids_.size() - 1)))
    {
      ids_[id_count_++] = tid;
    }
    std::ranges::sort(std::span{ids_}.first(id_count_));
  }

  // Matches by the distinct thread names p_names, for a sampler in a nested
  // PID namespace. Two processes with the same name cannot be told apart.
  // The views refer to p_names, which must outlive this object.
  explicit ExitMessages(std::span<const ThreadName> p_names)
  {
    for (const auto& thread_name :
         p_names.first(std::min(p_names.size(), names_.size())))
    {
      const std::string_view name{
          thread_name.data(),
          ::strnlen(thread_name.data(), thread_name.size())};
      if (!name.empty())
      {
        names_[name_count_++] = name;
      }
    }
  }

  void Offer(std::string_view p_record)
  {
    const auto text = KmsgText(p_record);
    // Lines that start with '[' are rows of the OOM killer's task table,
    // which lists every process, not only the one it kills.
    if (!text || text->empty() || text->front() == '[' || !Names(*text))
    {
      return;
    }
    exit_wire::SetLine(lines_[matched_ % lines_.size()], *text);
    ++matched_;
  }

  // Writes the kept messages into p_report, oldest first.
  void CopyTo(exit_wire::Report& p_report) const noexcept
  {
    const auto count = std::min(matched_, lines_.size());
    for (std::size_t index = 0; index < count; ++index)
    {
      p_report.lines_[index] =
          lines_[(matched_ - count + index) % lines_.size()];
    }
    p_report.line_count_ = static_cast<std::uint8_t>(count);
  }

 private:
  [[nodiscard]] bool Names(std::string_view p_text) const
  {
    if (id_count_ > 0)
    {
      return NamesTask(p_text, std::span{ids_}.first(id_count_));
    }
    return std::ranges::any_of(std::span{names_}.first(name_count_),
                               [p_text](std::string_view p_name)
                               {
                                 return NamesTaskCalled(p_text, p_name);
                               });
  }

  std::array<std::uint32_t, wire::kMaxThreads + 1> ids_{};
  std::size_t id_count_ = 0;
  std::array<std::string_view, kMaxNames> names_{};
  std::size_t name_count_ = 0;
  std::array<exit_wire::Line, exit_wire::kMaxLines> lines_{};
  std::size_t matched_ = 0;
};

// Scratch storage shared across targets for KernelLog::Note() and Collect().
// Single-threaded sampling uses it for one target at a time.
struct KernelLogScratch
{
  std::array<ExitMessages::ThreadName, ExitMessages::kMaxNames>
      current_names_{};
  std::array<std::uint32_t, wire::kMaxThreads> current_{};
  std::array<std::uint32_t, 2 * wire::kMaxThreads> merged_{};
  // One record per read(). The kernel limits a message to 1 KiB before
  // escaping; this leaves room for escapes and the KEY=VALUE lines.
  // Uninitialized on purpose: Collect() only reads bytes written by read().
  std::array<char, 8192> record_;
};

class KernelLog
{
 public:
  static constexpr const char* kPath = "/dev/kmsg";
  static constexpr const char* kPidNamespacePath = "/proc/self/ns/pid";
  // The longest the drain in Collect() may take when the caller gives no
  // budget. Reading is one read() per record and runs on the sampling
  // thread, so the time is bounded, not the number of records.
  static constexpr Nanoseconds kDefaultBudget = 50ms;

  // Starts watching a newly found target: later Collect() calls read only
  // the messages logged from now on. p_pid_namespace tells whether the
  // messages are matched by ID or, in a nested PID namespace, by name.
  void Watch(RateLimitedLogger& p_logger, const char* p_path = kPath,
             const char* p_pid_namespace = kPidNamespacePath)
  {
    tid_count_ = 0;
    tids_dirty_ = true;
    name_count_ = 0;
    by_name_ = !InInitialPidNamespace(p_pid_namespace);
    log_ = FileDescriptor{::open(p_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)};
    error_ = log_ ? 0 : errno;
    if (log_ && ::lseek(log_.Get(), 0, SEEK_END) < 0)
    {
      error_ = errno;
      log_.Reset();
    }
    if (error_ == EPERM || error_ == EACCES)
    {
      p_logger.Warn(
          "kernel log ({}) not readable (errno {}); exit reports will have no "
          "kernel messages. Set kernel.dmesg_restrict = 0 to allow it",
          p_path, error_);
    }
  }

  // Remembers the thread IDs of one tick's records. A segfault names the
  // thread that faulted, and that thread is the first to die, so it can be
  // missing from the last tick. The IDs seen since Watch() are kept, up to
  // wire::kMaxThreads. Threads come and go on a long-running process, so
  // when the union would not fit, only this tick's IDs stay: the threads
  // alive now are always kept. In a nested PID namespace, the thread names
  // are kept the same way. Allocates nothing.
  void Note(std::span<const wire::Record> p_records,
            KernelLogScratch& p_scratch, bool p_threads_added = true,
            std::optional<std::size_t> p_cached_threads = std::nullopt) noexcept
  {
    if (by_name_)
    {
      NoteNames(p_records, p_scratch);
    }
    if (p_threads_added)
    {
      tids_dirty_ = true;
    }
    // When no new threads appeared since the last complete merge, this tick's
    // TIDs are a subset of tids_ and need no sort/merge.
    if (!tids_dirty_ && tid_count_ > 0)
    {
      return;
    }
    const auto count = std::min(p_records.size(), p_scratch.current_.size());
    for (std::size_t index = 0; index < count; ++index)
    {
      p_scratch.current_[index] = p_records[index].tid_;
    }
    const auto now = std::span{p_scratch.current_}.first(count);
    std::ranges::sort(now);
    const auto merged_end = std::ranges::set_union(
        std::span{tids_}.first(tid_count_), now, p_scratch.merged_.begin());
    const auto merged_count =
        static_cast<std::size_t>(merged_end.out - p_scratch.merged_.begin());
    if (merged_count <= tids_.size())
    {
      std::copy_n(p_scratch.merged_.begin(), merged_count, tids_.begin());
      tid_count_ = merged_count;
    }
    else
    {
      std::ranges::copy(now, tids_.begin());
      tid_count_ = count;
    }
    // Clear dirty only when every cached thread was sampled in this tick;
    // if a newly added thread failed TakeSample(), keep merging on later
    // ticks until it appears in p_records.
    if (!p_cached_threads || p_records.size() >= *p_cached_threads)
    {
      tids_dirty_ = false;
    }
  }

  void Note(std::span<const wire::Record> p_records) noexcept
  {
    KernelLogScratch scratch;
    Note(p_records, scratch, true);
  }

  // The thread IDs remembered by Note(), sorted.
  [[nodiscard]] std::span<const std::uint32_t> Threads() const noexcept
  {
    return std::span{tids_}.first(tid_count_);
  }

  // The distinct thread names remembered by Note() in a nested PID
  // namespace, at most ExitMessages::kMaxNames.
  [[nodiscard]] std::span<const ExitMessages::ThreadName> Names() const noexcept
  {
    return std::span{names_}.first(name_count_);
  }

  // The report for p_target, which has ended. p_main_comm is the main
  // thread's last observed comm name. Ends the watch. Reads the log for at
  // most p_budget; a backlog that takes longer is cut off, oldest records
  // first, so the report can miss the newest messages. The sampler's tick
  // cadence matters more than a complete report, and the cut is logged.
  [[nodiscard]] exit_wire::Report Collect(const TargetIdentity& p_target,
                                          std::string_view p_main_comm,
                                          Nanoseconds p_wall,
                                          RateLimitedLogger& p_logger,
                                          KernelLogScratch& p_scratch,
                                          Nanoseconds p_budget = kDefaultBudget)
  {
    exit_wire::Report report{
        .pid_ = static_cast<std::uint32_t>(p_target.pid_),
        .process_start_ = p_target.starttime_,
        .wall_ns_ = static_cast<std::uint64_t>(p_wall.count()),
    };
    if (!p_main_comm.empty())
    {
      std::ranges::copy(p_main_comm.substr(0, 15), report.comm_.begin());
    }
    if (!log_)
    {
      report.kernel_log_ = error_ == EPERM || error_ == EACCES
                               ? exit_wire::KernelLog::Unreadable
                               : exit_wire::KernelLog::Unavailable;
      report.error_ = static_cast<std::uint32_t>(error_ ? error_ : EBADF);
      return report;
    }
    auto messages = by_name_ ? ExitMessages{Names()}
                             : ExitMessages{p_target.pid_, Threads()};
    const auto deadline = ClockNow(CLOCK_MONOTONIC) + p_budget;
    bool drained = false;
    while (!drained)
    {
      if (ClockNow(CLOCK_MONOTONIC) >= deadline)
      {
        p_logger.Warn(
            "kernel log backlog not fully read in {} ms; the exit report "
            "of PID {} may miss the newest messages",
            std::chrono::duration_cast<std::chrono::milliseconds>(p_budget)
                .count(),
            p_target.pid_);
        break;
      }
      const auto length = ::read(log_.Get(), p_scratch.record_.data(),
                                 p_scratch.record_.size());
      if (length > 0)
      {
        messages.Offer(
            {p_scratch.record_.data(), static_cast<std::size_t>(length)});
        continue;
      }
      // EPIPE: the kernel overwrote records we had not read yet; the next
      // read continues with the oldest one left. EAGAIN: no more records.
      drained = !(length < 0 && (errno == EINTR || errno == EPIPE));
    }
    messages.CopyTo(report);
    log_.Reset();
    error_ = EBADF;
    return report;
  }

  [[nodiscard]] exit_wire::Report Collect(
      const TargetIdentity& p_target, std::span<const wire::Record> p_threads,
      Nanoseconds p_wall, RateLimitedLogger& p_logger,
      Nanoseconds p_budget = kDefaultBudget)
  {
    std::string_view main_comm;
    const auto main_thread =
        std::ranges::find(p_threads, static_cast<std::uint32_t>(p_target.pid_),
                          &wire::Record::tid_);
    if (main_thread != p_threads.end())
    {
      const auto& comm = main_thread->comm_;
      main_comm = {comm.data(), ::strnlen(comm.data(), comm.size())};
    }
    KernelLogScratch scratch;
    return Collect(p_target, main_comm, p_wall, p_logger, scratch, p_budget);
  }

 private:
  // Note() for the thread names: the distinct names seen since Watch(), or,
  // when they would not fit, the first ones of this tick.
  void NoteNames(std::span<const wire::Record> p_records,
                 KernelLogScratch& p_scratch) noexcept
  {
    std::size_t count = 0;
    for (const auto& record : p_records)
    {
      if (count == p_scratch.current_names_.size())
      {
        break;
      }
      if (record.comm_.front() != '\0' &&
          !std::ranges::contains(
              std::span{p_scratch.current_names_}.first(count), record.comm_))
      {
        p_scratch.current_names_[count++] = record.comm_;
      }
    }
    const auto now = std::span{p_scratch.current_names_}.first(count);
    const auto known = std::span{names_}.first(name_count_);
    auto merged_count = name_count_;
    for (const auto& name : now)
    {
      if (std::ranges::contains(known, name))
      {
        continue;
      }
      if (merged_count == names_.size())
      {
        std::ranges::copy(now, names_.begin());
        name_count_ = count;
        return;
      }
      names_[merged_count++] = name;
    }
    name_count_ = merged_count;
  }

  FileDescriptor log_;
  int error_ = EBADF;
  bool by_name_ = false;
  // Distinct thread names seen since Watch(), in a nested PID namespace.
  std::array<ExitMessages::ThreadName, ExitMessages::kMaxNames> names_{};
  std::size_t name_count_ = 0;
  // Sorted thread IDs seen since Watch().
  std::array<std::uint32_t, wire::kMaxThreads> tids_{};
  std::size_t tid_count_ = 0;
  bool tids_dirty_ = true;
};

// Whether p_target has ended: its /proc entry is gone, it is a zombie, or
// the PID now belongs to another process. The error is errno when the check
// could not decide (see FindTarget); the caller must not take that as an
// answer either way.
[[nodiscard]] inline std::expected<bool, int> ProcessEnded(
    const TargetIdentity& p_target, const char* p_root = "/proc")
{
  const auto found = FindTarget(p_target.pid_, p_root);
  if (!found)
  {
    return std::unexpected(found.error());
  }
  return !*found || (*found)->starttime_ != p_target.starttime_;
}

}  // namespace triangulator
