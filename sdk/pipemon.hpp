#pragma once

// Auditable header-only C++17/20/23 producer SDK for Triangulator pipeline
// monitoring. Writes cache-line-aligned 32-byte TraceEvents and 64-byte
// StageCounters into /dev/shm/pipemon_<pid> with zero syscalls, zero locks,
// and zero heap allocations on the hot path.
//
// Compile with -DPIPEMON_DISABLED to strip all instrumentation to ((void)0).
//
// The types and functions are the same for each language version, so one
// program can include this file in C++17 and in C++20 sources.
//
// Limits: one Init() for each process. Do not call the hooks in a child of
// fork(): it shares the rings of its parent.

#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <iterator>
#include <type_traits>
#include <utility>

#include "../common/pipemon_shm.hpp"

namespace triangulator::pipemon
{

using pipemon_shm::EventKind;
using pipemon_shm::Mode;
using pipemon_shm::RingState;
using pipemon_shm::ShmHeader;
using pipemon_shm::StageCounters;
using pipemon_shm::StageDescriptor;
using pipemon_shm::ThreadRing;
using pipemon_shm::TraceEvent;

// Stages for code without designated initializers. A name longer than 23 bytes
// is cut.
//
// A step of the message. Pass the capacity of the queue in front of it, or 0
// when it has no queue. The limit is for the work, not for the wait.
[[nodiscard]] constexpr StageDescriptor MakeStage(
    std::uint16_t p_stage_id, const char* p_name,
    std::chrono::nanoseconds p_limit, std::uint32_t p_queue_capacity) noexcept
{
  StageDescriptor stage{};
  stage.stage_id_ = p_stage_id;
  stage.queue_capacity_ = p_queue_capacity;
  stage.sla_ns_ = static_cast<std::uint64_t>(p_limit.count());
  for (std::size_t i = 0;
       i + 1 < pipemon_shm::kMaxStageNameBytes && p_name[i] != '\0'; ++i)
  {
    stage.name_[i] = p_name[i];
  }
  return stage;
}

// A step inside the step p_parent. Its time is also in the time of the parent.
[[nodiscard]] constexpr StageDescriptor MakePart(
    std::uint16_t p_stage_id, const StageDescriptor& p_parent,
    const char* p_name, std::chrono::nanoseconds p_limit) noexcept
{
  StageDescriptor part = MakeStage(p_stage_id, p_name, p_limit, 0);
  part.parent_id_ = p_parent.stage_id_;
  part.is_substage_ = 1;
  return part;
}

// Work that no message waits for in a queue, such as a disk sync. The dashboard
// shows whether it ran during a slow message.
[[nodiscard]] constexpr StageDescriptor MakeBackground(
    std::uint16_t p_stage_id, const char* p_name) noexcept
{
  return MakeStage(p_stage_id, p_name, std::chrono::nanoseconds{0}, 0);
}

// A view of an array, std::array, std::vector or std::span of stages: C++17 has
// no std::span, and one type for all versions keeps InitConfig the same.
class StageList final
{
 public:
  constexpr StageList() noexcept = default;

  template <typename Stages,
            typename = std::enable_if_t<
                !std::is_same_v<Stages, StageList> &&
                std::is_convertible_v<
                    decltype(std::data(std::declval<const Stages&>())),
                    const StageDescriptor*>>>
  // NOLINTNEXTLINE(google-explicit-constructor): a view, like std::span.
  constexpr StageList(const Stages& p_stages) noexcept
      : data_(std::data(p_stages)), size_(std::size(p_stages))
  {
  }

  [[nodiscard]] constexpr const StageDescriptor* begin() const noexcept
  {
    return data_;
  }

  [[nodiscard]] constexpr const StageDescriptor* end() const noexcept
  {
    return data_ + size_;
  }

  [[nodiscard]] constexpr std::size_t size() const noexcept
  {
    return size_;
  }

 private:
  const StageDescriptor* data_ = nullptr;
  std::size_t size_ = 0;
};

struct InitConfig
{
  const char* pipeline_name_ = "app";
  StageList stages_{};
  std::uint32_t max_threads_ = 16;
  std::uint32_t ring_capacity_ = 65536;
  Mode initial_mode_ = Mode::FullTrace;
  std::uint32_t calib_ms_ = 10;
};

[[nodiscard]] inline std::int64_t ClockNs(clockid_t p_clock) noexcept
{
  timespec ts{};
  ::clock_gettime(p_clock, &ts);
  return static_cast<std::int64_t>(ts.tv_sec) * 1'000'000'000LL +
         static_cast<std::int64_t>(ts.tv_nsec);
}

[[nodiscard]] inline std::uint32_t CurrentTid() noexcept
{
  return static_cast<std::uint32_t>(::syscall(SYS_gettid));
}

inline void CalibrateTsc(std::uint32_t p_calib_ms, std::uint64_t& p_tsc_hz,
                         std::int64_t& p_epoch_offset_ns) noexcept
{
  auto sample_pair = [](std::uint64_t& p_tsc, std::int64_t& p_mono) noexcept
  {
    std::int64_t best_span = INT64_MAX;
    for (int i = 0; i < 8; ++i)
    {
      const std::int64_t t0 = ClockNs(CLOCK_MONOTONIC_RAW);
      const std::uint64_t c = pipemon_shm::NowTicks();
      const std::int64_t t1 = ClockNs(CLOCK_MONOTONIC_RAW);
      if (t1 - t0 < best_span)
      {
        best_span = t1 - t0;
        p_tsc = c;
        p_mono = t0 + (t1 - t0) / 2;
      }
    }
  };

  const std::uint32_t wait_ms = p_calib_ms == 0 ? 1u : p_calib_ms;
  std::uint64_t c0 = 0;
  std::uint64_t c1 = 0;
  std::int64_t m0 = 0;
  std::int64_t m1 = 0;
  sample_pair(c0, m0);
  timespec req{};
  req.tv_sec = static_cast<time_t>(wait_ms / 1000u);
  req.tv_nsec = static_cast<long>((wait_ms % 1000u) * 1'000'000u);
  ::nanosleep(&req, nullptr);
  sample_pair(c1, m1);

  const std::int64_t dm = m1 - m0;
  const std::uint64_t dc = c1 > c0 ? (c1 - c0) : 1ULL;
  if (dm > 0)
  {
    p_tsc_hz = static_cast<std::uint64_t>(
        (static_cast<unsigned __int128>(dc) * 1'000'000'000ULL) /
        static_cast<std::uint64_t>(dm));
  }
  else
  {
    p_tsc_hz = 3'000'000'000ULL;
  }
  const std::int64_t rt_ns = ClockNs(CLOCK_REALTIME);
  const std::uint64_t tsc_c = pipemon_shm::NowTicks();
  p_epoch_offset_ns =
      rt_ns - static_cast<std::int64_t>(pipemon_shm::TscToNs(tsc_c, p_tsc_hz));
}

namespace detail
{

inline ShmHeader g_null_header{Mode::Off};
inline ShmHeader* g_header = &g_null_header;
inline StageCounters* g_counters = nullptr;
inline std::uint32_t g_max_stages = 0;
inline std::uint32_t g_max_threads = 0;
inline char g_shm_name[64]{};
inline std::atomic<std::uint64_t> g_init_epoch{0};

inline void CopyText(char* p_dst, std::size_t p_cap, const char* p_src) noexcept
{
  if (p_dst == nullptr || p_cap == 0)
  {
    return;
  }
  if (p_src == nullptr)
  {
    p_dst[0] = '\0';
    return;
  }
  const std::size_t len = std::strlen(p_src);
  const std::size_t copy_len = len < p_cap - 1 ? len : p_cap - 1;
  std::memcpy(p_dst, p_src, copy_len);
  p_dst[copy_len] = '\0';
}

struct HotTls
{
  ThreadRing* ring_ = nullptr;
  TraceEvent* slots_ = nullptr;
  std::uint64_t cached_write_idx_ = 0;
  std::uint64_t cached_read_idx_ = 0;
  std::uint64_t bound_epoch_ = 0;
  std::uint64_t corr_prefix_ = 0;
  std::uint64_t corr_seq_ = 1;
  std::uint32_t mask_ = 0;
  std::uint32_t capacity_ = 0;
};

inline thread_local HotTls g_hot_tls{};

class ThreadSlotReclaimer final
{
 public:
  void Arm() noexcept
  {
    armed_ = true;
  }

  void Release() noexcept
  {
    if (g_hot_tls.ring_ == nullptr)
    {
      return;
    }
    if (g_hot_tls.bound_epoch_ ==
            g_init_epoch.load(std::memory_order_acquire) &&
        g_header != &g_null_header)
    {
      const std::uint64_t w =
          g_hot_tls.ring_->write_idx_.load(std::memory_order_relaxed);
      const std::uint64_t r =
          g_hot_tls.ring_->read_idx_.load(std::memory_order_acquire);
      if (w == r)
      {
        g_hot_tls.ring_->tid_.store(0, std::memory_order_relaxed);
        g_hot_tls.ring_->state_.store(
            static_cast<std::uint32_t>(RingState::Free),
            std::memory_order_release);
      }
      else
      {
        g_hot_tls.ring_->state_.store(
            static_cast<std::uint32_t>(RingState::Retired),
            std::memory_order_release);
      }
    }
    g_hot_tls.ring_ = nullptr;
    g_hot_tls.slots_ = nullptr;
    g_hot_tls.bound_epoch_ = 0;
    armed_ = false;
  }

  ~ThreadSlotReclaimer()
  {
    if (armed_)
    {
      Release();
    }
  }

 private:
  bool armed_ = false;
};

[[nodiscard]] inline ThreadSlotReclaimer& TlsReclaimer() noexcept
{
  thread_local ThreadSlotReclaimer reclaimer;
  return reclaimer;
}

__attribute__((noinline)) inline bool BindTlsSlow(
    const char* p_name = nullptr) noexcept
{
  const std::uint64_t ep = g_init_epoch.load(std::memory_order_acquire);
  if (ep == 0 || g_header == &g_null_header)
  {
    return false;
  }
  if (g_hot_tls.ring_ != nullptr && g_hot_tls.bound_epoch_ == ep)
  {
    if (p_name != nullptr)
    {
      CopyText(g_hot_tls.ring_->thread_name_,
               sizeof(g_hot_tls.ring_->thread_name_), p_name);
    }
    return true;
  }
  // Even a thread that gets no ring needs unique correlation IDs.
  const std::uint64_t prefix =
      g_header->corr_prefix_seq_.fetch_add(1, std::memory_order_relaxed);
  g_hot_tls.corr_prefix_ = (prefix & 0xFFFFFFULL) << 40;
  g_hot_tls.corr_seq_ = 1;
  // Set also when no ring is free, so the thread does not search all rings
  // again for each event.
  g_hot_tls.bound_epoch_ = ep;
  ThreadRing* claimed = nullptr;
  for (std::uint32_t pass = 0; pass < 2 && claimed == nullptr; ++pass)
  {
    for (std::uint32_t i = 0; i < g_max_threads; ++i)
    {
      ThreadRing* cand = pipemon_shm::ShmRing(g_header, i);
      if (pass == 0)
      {
        std::uint32_t expected = static_cast<std::uint32_t>(RingState::Free);
        if (cand->state_.compare_exchange_strong(
                expected, static_cast<std::uint32_t>(RingState::Active),
                std::memory_order_acq_rel, std::memory_order_relaxed))
        {
          claimed = cand;
          break;
        }
      }
      else if (cand->state_.load(std::memory_order_acquire) ==
                   static_cast<std::uint32_t>(RingState::Retired) &&
               cand->write_idx_.load(std::memory_order_acquire) ==
                   cand->read_idx_.load(std::memory_order_acquire))
      {
        std::uint32_t expected = static_cast<std::uint32_t>(RingState::Retired);
        if (cand->state_.compare_exchange_strong(
                expected, static_cast<std::uint32_t>(RingState::Active),
                std::memory_order_acq_rel, std::memory_order_relaxed))
        {
          claimed = cand;
          break;
        }
      }
    }
  }
  if (claimed == nullptr)
  {
    return false;
  }
  const std::uint32_t tid = CurrentTid();
  claimed->tid_.store(tid, std::memory_order_relaxed);
  std::memset(claimed->thread_name_, 0, sizeof(claimed->thread_name_));
  if (p_name != nullptr)
  {
    CopyText(claimed->thread_name_, sizeof(claimed->thread_name_), p_name);
  }
  else
  {
    std::snprintf(claimed->thread_name_, sizeof(claimed->thread_name_),
                  "tid_%u", tid);
  }
  g_hot_tls.ring_ = claimed;
  g_hot_tls.slots_ = claimed->Slots();
  g_hot_tls.cached_write_idx_ =
      claimed->write_idx_.load(std::memory_order_relaxed);
  g_hot_tls.cached_read_idx_ =
      claimed->read_idx_.load(std::memory_order_acquire);
  g_hot_tls.mask_ = claimed->mask_;
  g_hot_tls.capacity_ = claimed->capacity_;
  TlsReclaimer().Arm();
  return true;
}

inline void WriteTraceEvent(std::uint16_t p_stage_id, EventKind p_kind,
                            std::uint64_t p_msg_id, std::uint64_t p_aux_id,
                            std::uint8_t p_msg_type,
                            std::uint32_t p_meta) noexcept
{
  const std::uint64_t ep = g_init_epoch.load(std::memory_order_relaxed);
  if (__builtin_expect(g_hot_tls.bound_epoch_ != ep, 0))
  {
    BindTlsSlow();
  }
  if (__builtin_expect(g_hot_tls.ring_ == nullptr, 0))
  {
    // More threads than rings. The loss must show in the drop count.
    if (g_header != &g_null_header)
    {
      pipemon_shm::ShmRing(g_header, 0)
          ->dropped_events_.fetch_add(1, std::memory_order_relaxed);
    }
    return;
  }
  const std::uint64_t w = g_hot_tls.cached_write_idx_;
  if (__builtin_expect((w - g_hot_tls.cached_read_idx_) >= g_hot_tls.capacity_,
                       0))
  {
    g_hot_tls.cached_read_idx_ =
        g_hot_tls.ring_->read_idx_.load(std::memory_order_acquire);
    if (__builtin_expect(
            (w - g_hot_tls.cached_read_idx_) >= g_hot_tls.capacity_, 0))
    {
      g_hot_tls.ring_->dropped_events_.fetch_add(1, std::memory_order_relaxed);
      return;
    }
  }
  TraceEvent& ev = g_hot_tls.slots_[w & g_hot_tls.mask_];
  ev.tsc_ = pipemon_shm::NowTicks();
  ev.msg_id_ = p_msg_id;
  ev.aux_id_ = p_aux_id;
  ev.stage_id_ = p_stage_id;
  ev.kind_ = static_cast<std::uint8_t>(p_kind);
  ev.msg_type_ = p_msg_type;
  ev.meta_ = p_meta;
  g_hot_tls.cached_write_idx_ = w + 1;
  g_hot_tls.ring_->write_idx_.store(w + 1, std::memory_order_release);
}

// Removes the segments of processes that a signal ended before Shutdown(). Each
// one holds up to 2 MB of memory for each ring.
inline void RemoveDeadSegments() noexcept
{
  DIR* directory = ::opendir("/dev/shm");
  if (directory == nullptr)
  {
    return;
  }
  while (const dirent* entry = ::readdir(directory))
  {
    int pid = 0;
    int length = 0;
    if (std::sscanf(entry->d_name, "pipemon_%d%n", &pid, &length) == 1 &&
        entry->d_name[length] == '\0' && pid > 0 && ::kill(pid, 0) != 0 &&
        errno == ESRCH)
    {
      // Fails for the file of another user, which is correct.
      ::unlinkat(::dirfd(directory), entry->d_name, 0);
    }
  }
  ::closedir(directory);
}

}  // namespace detail

[[nodiscard]] inline bool Init(const InitConfig& p_cfg) noexcept
{
  if (p_cfg.max_threads_ == 0 ||
      p_cfg.max_threads_ > pipemon_shm::kMaxThreads ||
      !pipemon_shm::IsPowerOfTwo(p_cfg.ring_capacity_) ||
      p_cfg.stages_.size() > pipemon_shm::kMaxStages)
  {
    return false;
  }
  if (detail::g_header != &detail::g_null_header)
  {
    return true;
  }
  const std::uint32_t pid = static_cast<std::uint32_t>(::getpid());
  char shm_name[64]{};
  std::snprintf(shm_name, sizeof(shm_name), "/dev/shm/pipemon_%u", pid);

  const auto layout = pipemon_shm::ComputeLayout(
      pipemon_shm::kMaxStages, p_cfg.max_threads_, p_cfg.ring_capacity_);
  detail::RemoveDeadSegments();
  // A file with this name is from an earlier process that had the same PID.
  // O_EXCL makes a new one, which the kernel fills with zeros on demand.
  ::unlink(shm_name);
  // Not shm_open: older glibc has it in librt, which nothing else needs.
  const int fd = ::open(shm_name, O_CREAT | O_EXCL | O_RDWR | O_CLOEXEC, 0600);
  if (fd < 0)
  {
    return false;
  }
  if (::ftruncate(fd, static_cast<off_t>(layout.total_bytes_)) != 0)
  {
    ::close(fd);
    ::unlink(shm_name);
    return false;
  }
  void* mem = ::mmap(nullptr, layout.total_bytes_, PROT_READ | PROT_WRITE,
                     MAP_SHARED, fd, 0);
  ::close(fd);
  if (mem == MAP_FAILED)
  {
    ::unlink(shm_name);
    return false;
  }
  auto* hdr = new (mem) ShmHeader{};
  hdr->magic_ = 0;
  hdr->abi_version_ = pipemon_shm::kAbiVersion;
  hdr->producer_pid_ = pid;
  hdr->stage_count_ = static_cast<std::uint32_t>(p_cfg.stages_.size());
  hdr->max_stages_ = pipemon_shm::kMaxStages;
  hdr->max_threads_ = p_cfg.max_threads_;
  hdr->ring_capacity_ = p_cfg.ring_capacity_;
  hdr->counters_offset_bytes_ =
      static_cast<std::uint32_t>(layout.counters_offset_);
  hdr->rings_offset_bytes_ = static_cast<std::uint32_t>(layout.rings_offset_);
  hdr->ring_stride_bytes_ = static_cast<std::uint32_t>(layout.ring_stride_);
  hdr->total_shm_bytes_ = static_cast<std::uint32_t>(layout.total_bytes_);
  detail::CopyText(hdr->pipeline_name_, sizeof(hdr->pipeline_name_),
                   p_cfg.pipeline_name_);
  std::copy(p_cfg.stages_.begin(), p_cfg.stages_.end(), hdr->stages_);
  CalibrateTsc(p_cfg.calib_ms_, hdr->tsc_hz_, hdr->epoch_offset_ns_);
  hdr->mode_.store(static_cast<std::uint8_t>(p_cfg.initial_mode_),
                   std::memory_order_relaxed);
  hdr->corr_prefix_seq_.store(1, std::memory_order_relaxed);

  auto* counters = pipemon_shm::ShmCounters(hdr);
  for (std::uint32_t i = 0; i < pipemon_shm::kMaxStages; ++i)
  {
    new (&counters[i]) StageCounters{};
  }
  for (std::uint32_t i = 0; i < p_cfg.max_threads_; ++i)
  {
    auto* ring = new (pipemon_shm::ShmRing(hdr, i)) ThreadRing{};
    ring->capacity_ = p_cfg.ring_capacity_;
    ring->mask_ = p_cfg.ring_capacity_ - 1u;
    ring->state_.store(static_cast<std::uint32_t>(RingState::Free),
                       std::memory_order_relaxed);
  }
  // std::atomic_ref needs C++20. This is the same store.
  __atomic_store_n(&hdr->magic_, pipemon_shm::kShmMagic, __ATOMIC_RELEASE);

  detail::g_max_stages = pipemon_shm::kMaxStages;
  detail::g_max_threads = p_cfg.max_threads_;
  detail::g_counters = counters;
  detail::CopyText(detail::g_shm_name, sizeof(detail::g_shm_name), shm_name);
  detail::g_header = hdr;
  detail::g_init_epoch.fetch_add(1, std::memory_order_release);
  return true;
}

// Stops the recording and removes the file. The memory stays mapped: other
// threads can still be in a hook, and an unmap would crash them.
inline void Shutdown() noexcept
{
  if (detail::g_header == &detail::g_null_header)
  {
    return;
  }
  detail::g_header->mode_.store(static_cast<std::uint8_t>(Mode::Off),
                                std::memory_order_release);
  ::unlink(detail::g_shm_name);
}

inline void SetMode(Mode p_mode) noexcept
{
  if (detail::g_header != &detail::g_null_header)
  {
    detail::g_header->mode_.store(static_cast<std::uint8_t>(p_mode),
                                  std::memory_order_release);
  }
}

// Takes a ring for this thread. Without this call the first hook does it, and
// that hook makes system calls and one heap allocation.
inline bool RegisterThread(const char* p_name) noexcept
{
  return detail::BindTlsSlow(p_name);
}

[[nodiscard]] inline std::uint64_t NextCorrId() noexcept
{
  const std::uint64_t ep = detail::g_init_epoch.load(std::memory_order_relaxed);
  if (__builtin_expect(detail::g_hot_tls.bound_epoch_ != ep, 0))
  {
    detail::BindTlsSlow();
  }
  return detail::g_hot_tls.corr_prefix_ |
         (detail::g_hot_tls.corr_seq_++ & 0xFFFFFFFFFFULL);
}

inline void RecordEnqueue(std::uint16_t p_stage_id, std::uint64_t p_msg_id,
                          std::uint8_t p_msg_type = 0,
                          std::uint32_t p_meta = 0) noexcept
{
  const std::uint8_t m =
      detail::g_header->mode_.load(std::memory_order_relaxed);
  if (__builtin_expect(m == 0, 0))
  {
    return;
  }
  if (__builtin_expect(p_stage_id < detail::g_max_stages, 1))
  {
    detail::g_counters[p_stage_id].enqueued_.fetch_add(
        1, std::memory_order_relaxed);
  }
  if (m >= static_cast<std::uint8_t>(Mode::FullTrace))
  {
    detail::WriteTraceEvent(p_stage_id, EventKind::Enqueue, p_msg_id, 0,
                            p_msg_type, p_meta);
  }
}

inline void RecordAlias(std::uint16_t p_stage_id, std::uint64_t p_corr_id,
                        std::uint64_t p_real_id,
                        std::uint8_t p_msg_type = 0) noexcept
{
  const std::uint8_t m =
      detail::g_header->mode_.load(std::memory_order_relaxed);
  if (__builtin_expect(m < static_cast<std::uint8_t>(Mode::FullTrace), 0))
  {
    return;
  }
  detail::WriteTraceEvent(p_stage_id, EventKind::Alias, p_corr_id, p_real_id,
                          p_msg_type, 0);
}

class StageGuard final
{
 public:
  StageGuard(std::uint16_t p_stage_id, std::uint64_t p_msg_id,
             std::uint8_t p_msg_type = 0, std::uint32_t p_meta = 0) noexcept
      : msg_id_(p_msg_id),
        meta_(p_meta),
        stage_id_(p_stage_id),
        msg_type_(p_msg_type)
  {
    const std::uint8_t m =
        detail::g_header->mode_.load(std::memory_order_relaxed);
    if (__builtin_expect(m == 0, 0))
    {
      return;
    }
    active_ = true;
    if (__builtin_expect(stage_id_ < detail::g_max_stages, 1))
    {
      detail::g_counters[stage_id_].dequeued_.fetch_add(
          1, std::memory_order_relaxed);
    }
    if (m >= static_cast<std::uint8_t>(Mode::FullTrace))
    {
      detail::WriteTraceEvent(stage_id_, EventKind::Dequeue, msg_id_, 0,
                              msg_type_, meta_);
    }
  }

  StageGuard(const StageGuard&) = delete;
  StageGuard& operator=(const StageGuard&) = delete;
  StageGuard(StageGuard&& p_other) noexcept
      : msg_id_(p_other.msg_id_),
        meta_(p_other.meta_),
        stage_id_(p_other.stage_id_),
        msg_type_(p_other.msg_type_),
        active_(p_other.active_)
  {
    p_other.active_ = false;
  }
  StageGuard& operator=(StageGuard&&) = delete;

  void Drop(std::uint64_t p_reason) noexcept
  {
    if (!active_)
    {
      return;
    }
    active_ = false;
    if (__builtin_expect(stage_id_ < detail::g_max_stages, 1))
    {
      detail::g_counters[stage_id_].dropped_.fetch_add(
          1, std::memory_order_relaxed);
    }
    const std::uint8_t m =
        detail::g_header->mode_.load(std::memory_order_relaxed);
    if (m >= static_cast<std::uint8_t>(Mode::FullTrace))
    {
      detail::WriteTraceEvent(stage_id_, EventKind::Drop, msg_id_, p_reason,
                              msg_type_, meta_);
    }
  }

  ~StageGuard()
  {
    if (!active_)
    {
      return;
    }
    if (__builtin_expect(stage_id_ < detail::g_max_stages, 1))
    {
      detail::g_counters[stage_id_].exited_.fetch_add(
          1, std::memory_order_relaxed);
    }
    const std::uint8_t m =
        detail::g_header->mode_.load(std::memory_order_relaxed);
    if (m >= static_cast<std::uint8_t>(Mode::FullTrace))
    {
      detail::WriteTraceEvent(stage_id_, EventKind::Exit, msg_id_, 0, msg_type_,
                              meta_);
    }
  }

 private:
  std::uint64_t msg_id_ = 0;
  std::uint32_t meta_ = 0;
  std::uint16_t stage_id_ = 0;
  std::uint8_t msg_type_ = 0;
  bool active_ = false;
};

// Without the hooks there is nothing that can fail.
[[nodiscard]] constexpr bool DisabledInit() noexcept
{
  return true;
}

struct DisabledGuard
{
  constexpr void Drop(std::uint64_t) const noexcept
  {
  }
};

}  // namespace triangulator::pipemon

#if defined(PIPEMON_DISABLED)
#define PIPE_INIT(cfg) (::triangulator::pipemon::DisabledInit())
#define PIPE_SHUTDOWN() ((void)0)
#define PIPE_SET_MODE(mode) ((void)0)
#define PIPE_REGISTER_THREAD(name) ((void)0)
#define PIPE_NEXT_CORR_ID() (0ULL)
#define PIPE_ENQUEUE(stage_id, msg_id, msg_type, meta) ((void)0)
#define PIPE_STAGE_GUARD(var, stage_id, msg_id, msg_type, meta) \
  [[maybe_unused]] ::triangulator::pipemon::DisabledGuard var   \
  {                                                             \
  }
#define PIPE_DROP(guard, reason) ((void)0)
#define PIPE_ALIAS(stage_id, corr_id, real_id, msg_type) ((void)0)
#else
#define PIPE_INIT(cfg) (::triangulator::pipemon::Init(cfg))
#define PIPE_SHUTDOWN() (::triangulator::pipemon::Shutdown())
#define PIPE_SET_MODE(mode) (::triangulator::pipemon::SetMode(mode))
#define PIPE_REGISTER_THREAD(name) \
  (::triangulator::pipemon::RegisterThread(name))
#define PIPE_NEXT_CORR_ID() (::triangulator::pipemon::NextCorrId())
#define PIPE_ENQUEUE(stage_id, msg_id, msg_type, meta) \
  (::triangulator::pipemon::RecordEnqueue(             \
      static_cast<std::uint16_t>(stage_id), (msg_id),  \
      static_cast<std::uint8_t>(msg_type), (meta)))
#define PIPE_STAGE_GUARD(var, stage_id, msg_id, msg_type, meta) \
  ::triangulator::pipemon::StageGuard var(                      \
      static_cast<std::uint16_t>(stage_id), (msg_id),           \
      static_cast<std::uint8_t>(msg_type), (meta))
#define PIPE_DROP(guard, reason) \
  ((guard).Drop(static_cast<std::uint64_t>(reason)))
#define PIPE_ALIAS(stage_id, corr_id, real_id, msg_type)                      \
  (::triangulator::pipemon::RecordAlias(static_cast<std::uint16_t>(stage_id), \
                                        (corr_id), (real_id),                 \
                                        static_cast<std::uint8_t>(msg_type)))
#endif
