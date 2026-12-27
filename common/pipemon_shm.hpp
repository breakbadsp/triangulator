#pragma once

// Shared-memory ABI for internal message-processing pipeline monitoring
// ("PIPEMON2"), shared between instrumented applications (C++/Rust) and
// triangulator-sampler (--enable-pipeline).
//
// All structs use fixed-width integers and explicit padding so any C-ABI
// producer (including Rust #[repr(C)]) produces identical bytes.

#if defined(__x86_64__)
#include <x86intrin.h>
#endif

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <ctime>
#include <type_traits>

namespace triangulator::pipemon_shm
{

inline constexpr std::uint64_t kShmMagic = 0x504950454D4F4E32ULL;  // PIPEMON2
inline constexpr std::uint32_t kAbiVersion = 1;
inline constexpr std::uint32_t kMaxStages = 32;
inline constexpr std::uint32_t kMaxThreads = 32;
inline constexpr std::size_t kMaxStageNameBytes = 24;
inline constexpr std::size_t kMaxPipelineNameBytes = 24;
inline constexpr std::size_t kMaxThreadNameBytes = 32;

enum class EventKind : std::uint8_t
{
  None = 0,
  Enqueue = 1,
  Dequeue = 2,
  Exit = 3,
  Drop = 4,
  Alias = 5,
  Fork = 6
};

enum class Mode : std::uint8_t
{
  Off = 0,
  CountersOnly = 1,
  FullTrace = 2
};

enum class RingState : std::uint32_t
{
  Free = 0,
  Active = 1,
  Retired = 2
};

// Self-describing stage metadata published in SHM by the producer at startup,
// so triangulator-sampler requires no per-application YAML configuration.
struct alignas(8) StageDescriptor
{
  std::uint16_t stage_id_{};
  std::uint16_t parent_id_{};
  std::uint8_t is_substage_{};
  std::uint8_t reserved_[3]{};
  std::uint32_t queue_capacity_{};
  std::uint32_t pad_{};
  std::uint64_t sla_ns_{};
  char name_[kMaxStageNameBytes]{};
};
static_assert(sizeof(StageDescriptor) == 48);
static_assert(std::is_standard_layout_v<StageDescriptor>);

// Exact 32-byte event: two events fit in one 64-byte cache line with no
// split-line writes.
struct alignas(32) TraceEvent
{
  std::uint64_t tsc_{};
  std::uint64_t msg_id_{};
  std::uint64_t aux_id_{};
  std::uint16_t stage_id_{};
  std::uint8_t kind_{};
  std::uint8_t msg_type_{};
  std::uint32_t meta_{};
};
static_assert(sizeof(TraceEvent) == 32 && alignof(TraceEvent) == 32);
static_assert(std::is_standard_layout_v<TraceEvent>);

// Dedicated 64-byte cache line per stage so concurrent stages never false-share
// counter lines.
struct alignas(64) StageCounters
{
  std::atomic<std::uint64_t> enqueued_{0};
  std::atomic<std::uint64_t> dequeued_{0};
  std::atomic<std::uint64_t> exited_{0};
  std::atomic<std::uint64_t> dropped_{0};
  std::uint64_t pad_[4]{};
};
static_assert(sizeof(StageCounters) == 64 && alignof(StageCounters) == 64);

// Per-thread SPSC ring header in SHM; followed immediately by
// TraceEvent slots[capacity_].
struct alignas(64) ThreadRing
{
  alignas(64) std::atomic<std::uint64_t> write_idx_{0};
  alignas(64) std::atomic<std::uint64_t> read_idx_{0};
  alignas(64) std::atomic<std::uint32_t> tid_{0};
  std::atomic<std::uint32_t> state_{0};
  std::atomic<std::uint64_t> dropped_events_{0};
  std::uint32_t mask_{0};
  std::uint32_t capacity_{0};
  char thread_name_[kMaxThreadNameBytes]{};
  std::uint8_t pad_[8]{};

  [[nodiscard]] TraceEvent* Slots() noexcept
  {
    return reinterpret_cast<TraceEvent*>(reinterpret_cast<std::uint8_t*>(this) +
                                         sizeof(ThreadRing));
  }

  [[nodiscard]] const TraceEvent* Slots() const noexcept
  {
    return reinterpret_cast<const TraceEvent*>(
        reinterpret_cast<const std::uint8_t*>(this) + sizeof(ThreadRing));
  }

  [[nodiscard]] static constexpr std::size_t StrideBytes(
      std::uint32_t p_ring_capacity) noexcept
  {
    const std::size_t raw =
        sizeof(ThreadRing) +
        static_cast<std::size_t>(p_ring_capacity) * sizeof(TraceEvent);
    return (raw + 63u) & ~std::size_t{63u};
  }
};
static_assert(sizeof(ThreadRing) == 192 && alignof(ThreadRing) == 64);
static_assert(offsetof(ThreadRing, write_idx_) == 0);
static_assert(offsetof(ThreadRing, read_idx_) == 64);
static_assert(offsetof(ThreadRing, tid_) == 128);

struct alignas(64) ShmHeader
{
  // Cache line 0 (bytes 0..63): static header metadata. magic_ is written last
  // with release ordering so an attaching sampler never reads partial init.
  std::uint64_t magic_{0};
  std::uint32_t abi_version_{kAbiVersion};
  std::uint32_t producer_pid_{0};
  std::uint64_t tsc_hz_{0};
  std::int64_t epoch_offset_ns_{0};
  std::uint32_t stage_count_{0};
  std::uint32_t max_stages_{kMaxStages};
  std::uint32_t max_threads_{0};
  std::uint32_t ring_capacity_{0};
  std::uint32_t counters_offset_bytes_{0};
  std::uint32_t rings_offset_bytes_{0};
  std::uint32_t ring_stride_bytes_{0};
  std::uint32_t total_shm_bytes_{0};

  // Cache line 1 (bytes 64..127): pipeline identity.
  alignas(64) char pipeline_name_[kMaxPipelineNameBytes]{};
  std::uint64_t schema_hash_{0};
  std::uint8_t identity_pad_[32]{};

  // Cache line 2 (bytes 128..191): runtime kill-switch / mode control.
  alignas(64) std::atomic<std::uint8_t> mode_{
      static_cast<std::uint8_t>(Mode::CountersOnly)};

  // Cache line 3 (bytes 192..255): cross-thread correlation ID prefix seed.
  alignas(64) std::atomic<std::uint64_t> corr_prefix_seq_{1};

  // Bytes 256..1791: self-describing stage schema table.
  alignas(64) StageDescriptor stages_[kMaxStages]{};

  ShmHeader() noexcept = default;
  explicit ShmHeader(Mode p_initial_mode) noexcept
      : mode_(static_cast<std::uint8_t>(p_initial_mode))
  {
  }
};
static_assert(sizeof(ShmHeader) == 1792 && alignof(ShmHeader) == 64);
static_assert(offsetof(ShmHeader, pipeline_name_) == 64);
static_assert(offsetof(ShmHeader, mode_) == 128);
static_assert(offsetof(ShmHeader, corr_prefix_seq_) == 192);
static_assert(offsetof(ShmHeader, stages_) == 256);

struct ShmLayout
{
  std::size_t counters_offset_ = 0;
  std::size_t rings_offset_ = 0;
  std::size_t ring_stride_ = 0;
  std::size_t total_bytes_ = 0;
};

[[nodiscard]] constexpr bool IsPowerOfTwo(std::uint32_t p_value) noexcept
{
  return p_value >= 2 && (p_value & (p_value - 1u)) == 0;
}

[[nodiscard]] constexpr ShmLayout ComputeLayout(
    std::uint32_t p_max_stages, std::uint32_t p_max_threads,
    std::uint32_t p_ring_capacity) noexcept
{
  ShmLayout layout{};
  layout.counters_offset_ = sizeof(ShmHeader);
  layout.rings_offset_ =
      layout.counters_offset_ +
      static_cast<std::size_t>(p_max_stages) * sizeof(StageCounters);
  layout.ring_stride_ = ThreadRing::StrideBytes(p_ring_capacity);
  layout.total_bytes_ =
      layout.rings_offset_ +
      static_cast<std::size_t>(p_max_threads) * layout.ring_stride_;
  return layout;
}

[[nodiscard]] inline StageCounters* ShmCounters(ShmHeader* p_header) noexcept
{
  return reinterpret_cast<StageCounters*>(
      reinterpret_cast<std::uint8_t*>(p_header) +
      p_header->counters_offset_bytes_);
}

[[nodiscard]] inline const StageCounters* ShmCounters(
    const ShmHeader* p_header) noexcept
{
  return reinterpret_cast<const StageCounters*>(
      reinterpret_cast<const std::uint8_t*>(p_header) +
      p_header->counters_offset_bytes_);
}

[[nodiscard]] inline ThreadRing* ShmRing(ShmHeader* p_header,
                                         std::uint32_t p_index) noexcept
{
  return reinterpret_cast<ThreadRing*>(
      reinterpret_cast<std::uint8_t*>(p_header) +
      p_header->rings_offset_bytes_ +
      static_cast<std::size_t>(p_index) * p_header->ring_stride_bytes_);
}

[[nodiscard]] inline std::uint64_t TscToNs(std::uint64_t p_ticks,
                                           std::uint64_t p_tsc_hz) noexcept
{
  if (p_tsc_hz == 0)
  {
    return p_ticks;
  }
  const unsigned __int128 num =
      static_cast<unsigned __int128>(p_ticks) * 1'000'000'000ULL;
  return static_cast<std::uint64_t>(num / p_tsc_hz);
}

[[nodiscard]] inline std::uint64_t NsToTsc(std::uint64_t p_ns,
                                           std::uint64_t p_tsc_hz) noexcept
{
  return static_cast<std::uint64_t>(static_cast<unsigned __int128>(p_ns) *
                                    p_tsc_hz / 1'000'000'000ULL);
}

// The clock of TraceEvent::tsc_. The producer and the sampler must read the
// same one.
[[nodiscard]] inline std::uint64_t NowTicks() noexcept
{
#if defined(__x86_64__)
  return __rdtsc();
#else
  timespec now{};
  ::clock_gettime(CLOCK_MONOTONIC_RAW, &now);
  return static_cast<std::uint64_t>(now.tv_sec) * 1'000'000'000ULL +
         static_cast<std::uint64_t>(now.tv_nsec);
#endif
}

}  // namespace triangulator::pipemon_shm
