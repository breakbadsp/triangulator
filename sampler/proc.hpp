#pragma once

#include <vector>

#include "config.hpp"
#include "protocol.hpp"

namespace triangulator
{

struct TargetIdentity
{
  int pid_{};
  std::uint64_t starttime_{};
  bool operator==(const TargetIdentity&) const = default;
};

// Value: the target, or nullopt when it is confirmed gone. Error: errno when
// the read could not decide, such as a permission error, a short or
// unparseable stat, or no file descriptors left. The caller must then treat
// the target as neither gone nor present: skip the tick, keep the session.
using TargetLookup = std::expected<std::optional<TargetIdentity>, int>;

// Reads one stat file (either /proc/PID/stat or /proc/PID/task/PID/stat).
// Value: the parsed stat, or nullopt when gone or zombie/dead. Error: errno.
[[nodiscard]] inline std::expected<std::optional<ThreadStat>, int> ReadStatFile(
    const char* p_path)
{
  const auto descriptor = OpenReadonly(p_path);
  if (!descriptor)
  {
    if (errno == ENOENT || errno == ESRCH)
    {
      return std::nullopt;
    }
    return std::unexpected(errno);
  }
  std::array<char, 4096> buffer;
  errno = 0;
  const auto contents = ReadAtStart(descriptor, buffer);
  if (!contents)
  {
    if (errno == ESRCH)
    {
      return std::nullopt;
    }
    // Empty or longer than the buffer: a stat line is far shorter.
    return std::unexpected(errno != 0 ? errno : EIO);
  }
  const auto stat = ParseStat(*contents);
  if (!stat)
  {
    return std::unexpected(EBADMSG);
  }
  if (stat->state_ == 'Z' || stat->state_ == 'X')
  {
    return std::nullopt;
  }
  return stat;
}

// One stat read. Value: the parsed stat, or nullopt when the process is
// confirmed gone: no /proc entry (ENOENT, or ESRCH from a process that exited
// after the open), or a zombie or dead state. Error: see TargetLookup. p_root
// is /proc, or a test directory in the same layout.
[[nodiscard]] inline std::expected<std::optional<ThreadStat>, int>
ReadProcessStat(int p_pid, const char* p_root = "/proc")
{
  if (p_pid <= 0)
  {
    return std::nullopt;
  }
  return ReadStatFile(FixedString{"{}/{}/stat", p_root, p_pid}.CStr());
}

// Reads the main thread's task stat first: /proc/PID/stat aggregates every
// thread in the kernel (do_task_stat(whole=1)), which is 4x slower on a
// 500-thread process. Falls back to /proc/PID/stat if the main thread is
// zombie/missing (e.g. pthread_exit on the leader while other threads live,
// or a minimal test fixture without task/) so thread-group semantics match.
[[nodiscard]] inline TargetLookup FindTarget(int p_pid,
                                             const char* p_root = "/proc")
{
  if (p_pid <= 0)
  {
    return std::nullopt;
  }
  const auto main_thread = ReadStatFile(
      FixedString{"{}/{}/task/{}/stat", p_root, p_pid, p_pid}.CStr());
  if (main_thread && *main_thread) [[likely]]
  {
    return TargetIdentity{p_pid, (*main_thread)->starttime_};
  }
  return ReadProcessStat(p_pid, p_root)
      .transform(
          [p_pid](const std::optional<ThreadStat>& p_stat)
          {
            return p_stat.transform(
                [p_pid](const ThreadStat& p_found)
                {
                  return TargetIdentity{p_pid, p_found.starttime_};
                });
          });
}

struct DescriptorBudget
{
  std::size_t limit_ = 0;
  std::size_t kept_ = 0;
};

class Thread
{
 public:
  // Files read per thread each tick: schedstat or status, wchan, stat, io.
  static constexpr std::size_t kDescriptorsPerThread = 4;

  // keep_descriptors: hold the /proc files open between ticks (cheap pread
  // per tick). Otherwise every read opens and closes the file, so this thread
  // costs no descriptors between ticks. p_root is /proc, or a test directory
  // in the same layout.
  Thread(int p_tid, bool p_keep_descriptors, const char* p_root = "/proc")
      : root_(p_root), tid_(p_tid), keep_descriptors_(p_keep_descriptors)
  {
  }
  [[nodiscard]] int Tid() const noexcept
  {
    return tid_;
  }
  [[nodiscard]] bool KeepsDescriptors() const noexcept
  {
    return keep_descriptors_;
  }
  bool seen_ = false;

  struct Sample
  {
    wire::Record record_;
    bool wchan_hidden_;
    // The kept record of a thread that did not run: stat and io not read.
    bool reused_ = false;
  };

  // Reads schedstat first, so a run during the later reads changes it at the
  // next tick and forces another full read. A thread that did not run since
  // its kept full read sends that record again; see
  // docs/sampler-performance-optimisations.md.
  [[nodiscard]] std::optional<Sample> TakeSample(int p_pid, bool p_fallback,
                                                 RateLimitedLogger& p_logger)
  {
    std::array<char, 8192> buffer;
    auto counters = ReadCounters(p_pid, p_fallback, buffer);
    std::optional<WaitChannel> wchan;
    if (counters)
    {
      // Fast path for a sleeping thread whose scheduler counters did not move:
      // compare raw wchan bytes directly against kept_record_.wchan_ before
      // constructing a full WaitChannel.
      if (has_kept_ && kept_record_.state_ == 'S' &&
          SameKeptCounters(*counters)) [[likely]]
      {
        const auto raw_wchan = ReadFile(wchan_, p_pid, "wchan", buffer);
        if (raw_wchan && RawWchanMatchesKept(*raw_wchan, kept_record_.wchan_))
            [[likely]]
        {
          return Sample{kept_record_, kept_wchan_hidden_, true};
        }
        wchan = raw_wchan ? ParseWchan(*raw_wchan) : WaitChannel{};
        if (kept_record_.wchan_.front() != '\0' &&
            *wchan == kept_record_.wchan_)
        {
          return Sample{kept_record_, kept_wchan_hidden_, true};
        }
      }
      else
      {
        wchan = ReadWchan(p_pid, buffer);
      }
    }
    has_kept_ = false;
    auto contents = ReadFile(stat_, p_pid, "stat", buffer);
    if (!contents) [[unlikely]]
    {
      stat_.Reset();
      ResetCounterDescriptors();
      counters.reset();
      contents = ReadFile(stat_, p_pid, "stat", buffer);
    }
    const auto stat = contents.and_then(ParseStat);
    if (!stat) [[unlikely]]
    {
      return std::nullopt;
    }
    if (has_starttime_ && starttime_ != stat->starttime_) [[unlikely]]
    {
      ResetCounterDescriptors();
      counters.reset();
    }
    starttime_ = stat->starttime_;
    has_starttime_ = true;
    // Read after stat, the counters cannot show a run during the stat read,
    // so this record is not kept.
    const bool counters_first = counters.has_value();
    if (!counters)
    {
      counters = ReadCounters(p_pid, p_fallback, buffer);
      wchan.reset();
    }
    if (!counters) [[unlikely]]
    {
      p_logger.Warn("{}", p_fallback
                              ? "status counters unreadable; sample omitted"
                              : "schedstat unreadable; validate host support "
                                "or configure status_fallback = true");
      return std::nullopt;
    }
    const auto io = ReadFile(io_, p_pid, "io", buffer).and_then(ParseIo);
    if (!wchan)
    {
      wchan = ReadWchan(p_pid, buffer);
    }
    const bool sleeping = stat->state_ == 'S' || stat->state_ == 'D';
    const Sample sample{wire::EncodeSample(tid_, *stat, *counters, io, *wchan),
                        sleeping && wchan->front() == '\0'};
    // A descriptor held open stays on this task, so a reused tid cannot pass
    // for it. The status counters do not show every run.
    if (counters_first && keep_descriptors_ && !p_fallback)
    {
      kept_record_ = sample.record_;
      kept_runtime_ = counters->runtime_;
      kept_wchan_hidden_ = sample.wchan_hidden_;
      has_kept_ = true;
    }
    return sample;
  }

 private:
  [[nodiscard]] bool SameKeptCounters(
      const SchedulerCounters& p_counters) const noexcept
  {
    return p_counters.runtime_ == kept_runtime_ &&
           p_counters.run_delay_ == kept_record_.run_delay_ &&
           p_counters.timeslices_ == kept_record_.timeslices_ &&
           p_counters != SchedulerCounters{};
  }

  // Linux proc_pid_wchan prints the kernel symbol with no whitespace or
  // newline. When the raw bytes have no '.' suffix and match the kept
  // WaitChannel directly, skip Trim + WaitChannel zero-fill + copy.
  [[nodiscard]] static bool RawWchanMatchesKept(
      std::string_view p_raw, const WaitChannel& p_kept) noexcept
  {
    const auto length = p_raw.size();
    if (length == 0 || length > p_kept.size() || p_kept.front() == '\0')
    {
      return false;
    }
    if (length < p_kept.size() && p_kept[length] != '\0')
    {
      return false;
    }
    return std::memcmp(p_raw.data(), p_kept.data(), length) == 0;
  }

  [[nodiscard]] std::optional<SchedulerCounters> ReadCounters(
      int p_pid, bool p_fallback, std::span<char> p_buffer)
  {
    return p_fallback ? ReadFile(status_, p_pid, "status", p_buffer)
                            .and_then(ParseStatus)
                      : ReadFile(schedstat_, p_pid, "schedstat", p_buffer)
                            .and_then(ParseSchedstat);
  }

  [[nodiscard]] WaitChannel ReadWchan(int p_pid, std::span<char> p_buffer)
  {
    return ReadFile(wchan_, p_pid, "wchan", p_buffer)
        .transform(ParseWchan)
        .value_or(WaitChannel{});
  }

  void ResetCounterDescriptors() noexcept
  {
    schedstat_.Reset();
    status_.Reset();
    io_.Reset();
    wchan_.Reset();
  }

  [[nodiscard]] std::optional<std::string_view> ReadFile(
      FileDescriptor& p_descriptor, int p_pid, std::string_view p_name,
      std::span<char> p_buffer) const
  {
    if (p_descriptor) [[likely]]
    {
      return ReadAtStart(p_descriptor, p_buffer);
    }
    auto opened = OpenReadonly(
        FixedString{"{}/{}/task/{}/{}", root_, p_pid, tid_, p_name}.CStr());
    const auto contents = ReadAtStart(opened, p_buffer);
    if (keep_descriptors_)
    {
      p_descriptor = std::move(opened);
    }
    return contents;
  }

  // Packed layout keeps sizeof(Thread) compact for cache locality across
  // large thread tables.
  wire::Record kept_record_{};
  std::uint64_t starttime_ = 0;
  std::uint64_t kept_runtime_ = 0;
  const char* root_;
  FileDescriptor stat_;
  FileDescriptor schedstat_;
  FileDescriptor status_;
  FileDescriptor io_;
  FileDescriptor wchan_;
  int tid_;
  bool keep_descriptors_;
  bool has_starttime_ = false;
  bool has_kept_ = false;
  bool kept_wchan_hidden_ = false;
};

class ThreadCache
{
 public:
  // Descriptors left for everything else: stdio, the UDP socket, the /proc
  // and task/ directory scans, the target lookup and per-tick reopens.
  static constexpr std::size_t kReservedDescriptors = 32;

  explicit ThreadCache(std::size_t p_descriptor_limit)
      : max_kept_(p_descriptor_limit > kReservedDescriptors
                      ? (p_descriptor_limit - kReservedDescriptors) /
                            Thread::kDescriptorsPerThread
                      : 0)
  {
    threads_.reserve(wire::kMaxThreads);  // the only allocation; at startup
  }
  explicit ThreadCache(DescriptorBudget& p_budget)
      : ThreadCache(p_budget.limit_)
  {
    shared_budget_ = &p_budget;
  }
  ~ThreadCache()
  {
    Clear();
  }
  ThreadCache(const ThreadCache&) = delete;
  ThreadCache& operator=(const ThreadCache&) = delete;
  ThreadCache(ThreadCache&&) = delete;
  ThreadCache& operator=(ThreadCache&&) = delete;

  void Clear() noexcept
  {
    threads_.clear();
    if (shared_budget_)
    {
      shared_budget_->kept_ -= kept_;
    }
    kept_ = 0;
  }
  [[nodiscard]] std::size_t MaxKept() const noexcept
  {
    return max_kept_;
  }
  [[nodiscard]] std::span<Thread> Threads() noexcept
  {
    return threads_;
  }

  bool Rescan(int p_pid, RateLimitedLogger& p_logger)
  {
    Directory directory{FixedString{"/proc/{}/task", p_pid}.CStr()};
    if (!directory)
    {
      // The process is gone. Any other failure, such as running out of
      // descriptors, keeps the cache, and the next tick tries again.
      if (errno == ENOENT || errno == ESRCH)
      {
        Clear();
      }
      return false;
    }
    return Rescan(directory, p_logger);
  }

  // Reconciles the cache with the entries of p_directory, a task directory.
  // A read error keeps the cache: the entries seen are incomplete. Returns
  // true when at least one new thread was added to the cache.
  bool Rescan(Directory& p_directory, RateLimitedLogger& p_logger)
  {
    // 4096 uint16_t slots (8 KiB) fit in L1d cache and hold up to kMaxThreads
    // (2550, load factor <= 0.62) with 1-based indices.
    constexpr std::size_t kTableSize = 4096;
    static_assert(wire::kMaxThreads < kTableSize &&
                  wire::kMaxThreads <
                      std::numeric_limits<std::uint16_t>::max());
    std::array<std::uint16_t, kTableSize> lookup{};
    const auto slot_for = [&lookup, this](int p_tid)
    {
      auto slot = static_cast<std::size_t>(
          (static_cast<std::uint32_t>(p_tid) * 2654435761U) &
          (kTableSize - 1U));
      while (lookup[slot] && threads_[lookup[slot] - 1].Tid() != p_tid)
      {
        slot = (slot + 1) & (kTableSize - 1U);
      }
      return slot;
    };
    for (std::size_t index = 0; index < threads_.size(); ++index)
    {
      threads_[index].seen_ = false;
      lookup[slot_for(threads_[index].Tid())] =
          static_cast<std::uint16_t>(index + 1);
    }
    bool added = false;
    for (;;)
    {
      const auto entry = p_directory.Next();
      if (!entry)
      {
        // An incomplete scan does not show which threads ended.
        if (entry.error() == ENOENT || entry.error() == ESRCH)
        {
          Clear();
        }
        return added;
      }
      if (!*entry)
      {
        break;
      }
      const auto tid = ParseNumber<int>(**entry);
      if (!tid || *tid <= 0)
      {
        continue;
      }
      const auto slot = slot_for(*tid);
      if (!lookup[slot])
      {
        if (threads_.size() == wire::kMaxThreads)
        {
          p_logger.Warn("thread limit (2550) exceeded; excess threads omitted");
          continue;
        }
        const bool keep =
            (shared_budget_ ? shared_budget_->kept_ : kept_) < max_kept_;
        if (!keep)
        {
          p_logger.Warn(
              "descriptor limit allows keeping files open for {} threads; "
              "others reopen their /proc files every tick",
              max_kept_);
        }
        kept_ += static_cast<std::size_t>(keep);
        if (shared_budget_)
        {
          shared_budget_->kept_ += static_cast<std::size_t>(keep);
        }
        threads_.emplace_back(*tid, keep);
        lookup[slot] = static_cast<std::uint16_t>(threads_.size());
        added = true;
      }
      threads_[lookup[slot] - 1].seen_ = true;
    }
    std::erase_if(threads_,
                  [this](const Thread& p_thread)
                  {
                    if (p_thread.seen_)
                    {
                      return false;
                    }
                    const auto released =
                        static_cast<std::size_t>(p_thread.KeepsDescriptors());
                    kept_ -= released;
                    if (shared_budget_)
                    {
                      shared_budget_->kept_ -= released;
                    }
                    return true;
                  });
    return added;
  }

 private:
  DescriptorBudget* shared_budget_ = nullptr;
  std::size_t max_kept_;
  std::size_t kept_ = 0;
  std::vector<Thread> threads_;
};

}  // namespace triangulator
