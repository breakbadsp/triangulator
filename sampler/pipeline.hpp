#pragma once

// Opt-in pipeline reader for triangulator-sampler (--enable-pipeline).
//
// Reads the trace rings that an instrumented process writes in
// /dev/shm/pipemon_<pid>, and sends latency histograms and the longest spans
// as TPIP datagrams. Raw events do not go over UDP: at 50,000 messages/s they
// are 6 MB/s, and one lost datagram breaks the ENQUEUE/EXIT pairs in it.
//
// The rings have one reader. Run only one sampler with --enable-pipeline for
// each process.

#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <functional>
#include <optional>
#include <span>
#include <utility>

#include "../common/fd.hpp"
#include "../common/pipeline_wire.hpp"
#include "../common/pipemon_shm.hpp"
#include "io.hpp"

namespace triangulator
{

// RAII owner for an mmap'd POSIX shared-memory segment.
class ShmMapping final
{
 public:
  ShmMapping() noexcept = default;
  ShmMapping(void* p_addr, std::size_t p_size) noexcept
      : addr_(p_addr), size_(p_size)
  {
  }
  ~ShmMapping()
  {
    Reset();
  }
  ShmMapping(const ShmMapping&) = delete;
  ShmMapping& operator=(const ShmMapping&) = delete;
  ShmMapping(ShmMapping&& p_other) noexcept
      : addr_(std::exchange(p_other.addr_, nullptr)),
        size_(std::exchange(p_other.size_, 0))
  {
  }
  ShmMapping& operator=(ShmMapping&& p_other) noexcept
  {
    if (this != &p_other)
    {
      Reset();
      addr_ = std::exchange(p_other.addr_, nullptr);
      size_ = std::exchange(p_other.size_, 0);
    }
    return *this;
  }

  void Reset() noexcept
  {
    if (addr_ != nullptr)
    {
      ::munmap(addr_, size_);
      addr_ = nullptr;
      size_ = 0;
    }
  }

  [[nodiscard]] bool Valid() const noexcept
  {
    return addr_ != nullptr;
  }
  [[nodiscard]] pipemon_shm::ShmHeader* Header() const noexcept
  {
    return static_cast<pipemon_shm::ShmHeader*>(addr_);
  }

 private:
  void* addr_ = nullptr;
  std::size_t size_ = 0;
};

struct PipelineScratch final
{
  // At 5 Hz this is 327,680 events/s for one target, about 3 ms per full tick.
  static constexpr std::size_t kMaxEventsPerTick = 65536;
  static constexpr std::size_t kTailPerStage = 4;

  struct StageAccum
  {
    std::array<std::uint32_t, pipeline_wire::kBucketCount> wait_buckets_{};
    std::array<std::uint32_t, pipeline_wire::kBucketCount> svc_buckets_{};
    std::uint64_t wait_max_ns_ = 0;
    std::uint64_t svc_max_ns_ = 0;
    std::uint64_t wait_sum_ns_ = 0;
    std::uint64_t svc_sum_ns_ = 0;
    // Queue depth relative to the start of the batch, and its highest value.
    std::int64_t depth_ = 0;
    std::int64_t depth_peak_ = 0;
    // The longest spans of this tick, in no order.
    std::array<pipeline_wire::TailSpan, kTailPerStage> tail_{};
    std::size_t tail_count_ = 0;

    // The place for a span with this total time, or nullptr when the stage
    // already has kTailPerStage longer ones.
    [[nodiscard]] pipeline_wire::TailSpan* TailPlace(
        std::uint64_t p_total_ns) noexcept
    {
      if (tail_count_ < tail_.size())
      {
        return &tail_[tail_count_++];
      }
      auto& shortest = *std::ranges::min_element(tail_, {}, SpanTotal);
      return p_total_ns > SpanTotal(shortest) ? &shortest : nullptr;
    }
  };

  // One ring being merged. next_ and end_ are free-running event indexes.
  struct RingCursor
  {
    pipemon_shm::ThreadRing* ring_ = nullptr;
    const pipemon_shm::TraceEvent* slots_ = nullptr;
    std::uint64_t next_ = 0;
    std::uint64_t end_ = 0;
    std::uint64_t head_tsc_ = 0;
    std::uint32_t tid_ = 0;
  };

  std::array<StageAccum, pipemon_shm::kMaxStages> stages_{};
  // A copy of the stage table: the producer can write the shared one while
  // the sampler uses it.
  std::array<pipemon_shm::StageDescriptor, pipemon_shm::kMaxStages> descs_{};
  // Index in descs_ for each stage ID, or -1.
  std::array<std::int8_t, pipemon_shm::kMaxStages> desc_index_{};
  std::array<RingCursor, pipemon_shm::kMaxThreads> cursors_{};
  std::array<pipeline_wire::TailSpan, pipemon_shm::kMaxStages * kTailPerStage>
      tail_spans_{};
  pipeline_wire::SchemaPacket schema_packet_{};
  pipeline_wire::StageHistPacket hist_packet_{};
  pipeline_wire::TailSpansPacket tail_packet_{};

  [[nodiscard]] static std::uint64_t SpanTotal(
      const pipeline_wire::TailSpan& p_span) noexcept
  {
    return p_span.wait_ns_ + p_span.svc_ns_;
  }
};

// A single producer session owns these tables. Aliases apply across stages,
// while each stage can have a separate open span for the same message.
class PipelineCorrelation final
{
 public:
  static constexpr std::size_t kInflightCap = 8192;  // power of 2
  static constexpr std::size_t kAliasCap = 4096;     // power of 2
  static constexpr std::size_t kProbeLimit = 16;

  struct InflightEntry
  {
    std::uint64_t msg_id_ = 0;
    std::uint64_t enqueue_tsc_ = 0;
    std::uint64_t dequeue_tsc_ = 0;
    std::uint64_t last_tsc_ = 0;
    std::uint16_t stage_id_ = 0;
    bool used_ = false;
  };

  [[nodiscard]] static std::uint64_t MixKey(std::uint16_t p_stage,
                                            std::uint64_t p_msg_id) noexcept
  {
    std::uint64_t hash = (static_cast<std::uint64_t>(p_stage) << 16) ^ p_msg_id;
    hash ^= hash >> 33;
    hash *= 0xFF51AFD7ED558CCDULL;
    hash ^= hash >> 33;
    hash *= 0xC4CEB9FE1A85EC53ULL;
    hash ^= hash >> 33;
    return hash;
  }

  // Looks at the whole probe window. An erased slot in the middle does not end
  // the search, so an erase needs no tombstone.
  [[nodiscard]] InflightEntry* FindInflight(std::uint16_t p_stage,
                                            std::uint64_t p_msg_id) noexcept
  {
    const auto hash = MixKey(p_stage, p_msg_id);
    for (std::size_t step = 0; step < kProbeLimit; ++step)
    {
      auto& slot = inflight_[(hash + step) & (kInflightCap - 1u)];
      if (slot.used_ && slot.stage_id_ == p_stage && slot.msg_id_ == p_msg_id)
      {
        return &slot;
      }
    }
    return nullptr;
  }

  [[nodiscard]] InflightEntry& UpsertInflight(std::uint16_t p_stage,
                                              std::uint64_t p_msg_id,
                                              std::uint64_t p_tsc) noexcept
  {
    if (auto* found = FindInflight(p_stage, p_msg_id))
    {
      found->last_tsc_ = p_tsc;
      return *found;
    }
    // Takes a free slot, or the oldest one: a message that never finished must
    // not hold its slot for ever.
    const auto hash = MixKey(p_stage, p_msg_id);
    InflightEntry* target = nullptr;
    for (std::size_t step = 0; step < kProbeLimit; ++step)
    {
      auto& slot = inflight_[(hash + step) & (kInflightCap - 1u)];
      if (!slot.used_)
      {
        target = &slot;
        break;
      }
      if (target == nullptr || slot.last_tsc_ < target->last_tsc_)
      {
        target = &slot;
      }
    }
    *target = InflightEntry{.msg_id_ = p_msg_id,
                            .last_tsc_ = p_tsc,
                            .stage_id_ = p_stage,
                            .used_ = true};
    return *target;
  }

  void PutAlias(std::uint64_t p_raw_id, std::uint64_t p_canon_id) noexcept
  {
    const std::uint64_t key = MixKey(0, p_raw_id);
    // With a full window, raw IDs that follow each other replace different
    // slots.
    std::size_t index = (key + p_raw_id % kProbeLimit) & (kAliasCap - 1u);
    for (std::size_t step = 0; step < kProbeLimit; ++step)
    {
      const std::size_t probe = (key + step) & (kAliasCap - 1u);
      const auto& slot = aliases_[probe];
      if (!slot.used_ || slot.raw_id_ == p_raw_id)
      {
        index = probe;
        break;
      }
    }
    aliases_[index] =
        AliasEntry{.raw_id_ = p_raw_id, .canon_id_ = p_canon_id, .used_ = true};
  }

  [[nodiscard]] std::uint64_t ResolveAlias(
      std::uint64_t p_raw_id) const noexcept
  {
    const std::uint64_t key = MixKey(0, p_raw_id);
    for (std::size_t step = 0; step < kProbeLimit; ++step)
    {
      const auto& slot = aliases_[(key + step) & (kAliasCap - 1u)];
      if (!slot.used_)
      {
        return p_raw_id;  // Aliases are never erased, so the chain ends here.
      }
      if (slot.raw_id_ == p_raw_id)
      {
        return slot.canon_id_;
      }
    }
    return p_raw_id;
  }

 private:
  struct AliasEntry
  {
    std::uint64_t raw_id_ = 0;
    std::uint64_t canon_id_ = 0;
    bool used_ = false;
  };

  std::array<InflightEntry, kInflightCap> inflight_{};
  std::array<AliasEntry, kAliasCap> aliases_{};
};

// The attachment of one target to its shared-memory segment. Only temporary
// per-tick storage is shared between targets.
//
// Trust: the producer can write the whole segment at any time. The layout is
// checked once at attach and kept here, and each index into the segment uses
// that copy. The segment must belong to the user of the sampler, because its
// owner can truncate it, and a read past the end then stops the sampler with
// SIGBUS.
class PipelineTarget final
{
 public:
  static constexpr Nanoseconds kAttachRetryInterval{2'000'000'000LL};
  static constexpr Nanoseconds kSchemaRefreshInterval{10'000'000'000LL};
  // Events younger than this stay for the next tick. A thread can take a
  // timestamp and publish the event later, so the newest events of different
  // rings are not complete yet.
  static constexpr std::uint64_t kSettleNs = 1'000'000;

  void Reset() noexcept
  {
    mapping_.Reset();
    correlation_.reset();
    attached_pid_ = 0;
    session_ = 0;
    sequence_ = 0;
    next_attach_try_ = {};
    next_schema_send_ = {};
  }

  // Drains the segment of p_pid and sends TPIP datagrams through p_send. With
  // p_pid 0 the target ended: sends what it left, then detaches. No heap
  // allocation.
  template <typename TSend>
  void Step(std::uint32_t p_pid, std::uint64_t p_session,
            Nanoseconds p_monotonic, Nanoseconds p_wall,
            std::uint32_t p_interval_ms, PipelineScratch& p_scratch,
            TSend&& p_send) noexcept
  {
    const bool ended = p_pid == 0;
    if (session_ != p_session || (!ended && attached_pid_ != p_pid))
    {
      Reset();
    }
    if (ended && !mapping_.Valid())
    {
      return;
    }
    if (!mapping_.Valid())
    {
      if (p_monotonic < next_attach_try_)
      {
        return;
      }
      next_attach_try_ = p_monotonic + kAttachRetryInterval;
      if (!TryAttach(p_pid))
      {
        return;
      }
      session_ = p_session;
      correlation_.emplace();
    }

    pipeline_wire::Header header{
        .session_ = p_session,
        .sequence_ = ++sequence_,
        .pid_ = attached_pid_,
        .monotonic_ns_ = static_cast<std::uint64_t>(p_monotonic.count()),
        .wall_ns_ = static_cast<std::uint64_t>(p_wall.count()),
        .interval_ms_ = p_interval_ms};
    LoadStages(p_scratch);
    if (p_monotonic >= next_schema_send_)
    {
      next_schema_send_ = p_monotonic + kSchemaRefreshInterval;
      SendSchema(header, p_scratch, p_send);
    }
    const Clock clock = ReadClock();
    OpenCursors(p_scratch);
    Drain(p_scratch, clock,
          ended ? UINT64_MAX
                : clock.ticks_ - pipemon_shm::NsToTsc(kSettleNs, tsc_hz_));
    SendStages(header, p_scratch, p_send);
    SendTail(header, p_scratch, p_send);
    if (ended)
    {
      Reset();
    }
  }

 private:
  // The same moment on the producer clock and on the wall clock.
  struct Clock
  {
    std::uint64_t ticks_ = 0;
    std::uint64_t wall_ns_ = 0;
  };

  [[nodiscard]] static Clock ReadClock() noexcept
  {
    timespec now{};
    ::clock_gettime(CLOCK_REALTIME, &now);
    return {.ticks_ = pipemon_shm::NowTicks(),
            .wall_ns_ = static_cast<std::uint64_t>(now.tv_sec) * 1'000'000'000 +
                        static_cast<std::uint64_t>(now.tv_nsec)};
  }

  // Counts back from now. The offset that the producer measured at its start
  // drifts by seconds in a process that runs for days.
  [[nodiscard]] std::uint64_t WallNs(const Clock& p_clock,
                                     std::uint64_t p_ticks) const noexcept
  {
    if (p_ticks >= p_clock.ticks_)
    {
      return p_clock.wall_ns_;
    }
    const auto age = pipemon_shm::TscToNs(p_clock.ticks_ - p_ticks, tsc_hz_);
    return age < p_clock.wall_ns_ ? p_clock.wall_ns_ - age : 0;
  }

  [[nodiscard]] pipemon_shm::ThreadRing* Ring(
      std::uint32_t p_index) const noexcept
  {
    return reinterpret_cast<pipemon_shm::ThreadRing*>(
        reinterpret_cast<std::byte*>(mapping_.Header()) +
        layout_.rings_offset_ + p_index * layout_.ring_stride_);
  }

  [[nodiscard]] const pipemon_shm::StageCounters& Counters(
      std::uint16_t p_stage) const noexcept
  {
    return reinterpret_cast<const pipemon_shm::StageCounters*>(
        reinterpret_cast<const std::byte*>(mapping_.Header()) +
        layout_.counters_offset_)[p_stage];
  }

  [[nodiscard]] std::uint64_t RingDrops() const noexcept
  {
    std::uint64_t total = 0;
    for (std::uint32_t index = 0; index < max_threads_; ++index)
    {
      total += Ring(index)->dropped_events_.load(std::memory_order_relaxed);
    }
    return total;
  }

  void LoadStages(PipelineScratch& p_scratch) const noexcept
  {
    p_scratch.desc_index_.fill(-1);
    for (std::uint32_t index = 0; index < stage_count_; ++index)
    {
      auto& desc = p_scratch.descs_[index];
      desc = mapping_.Header()->stages_[index];
      // Keeps the later index expressions in range for any stage ID.
      desc.stage_id_ %= pipemon_shm::kMaxStages;
      p_scratch.desc_index_[desc.stage_id_] = static_cast<std::int8_t>(index);
      p_scratch.stages_[desc.stage_id_] = PipelineScratch::StageAccum{};
    }
  }

  void OpenCursors(PipelineScratch& p_scratch) noexcept
  {
    cursor_count_ = 0;
    for (std::uint32_t index = 0; index < max_threads_; ++index)
    {
      auto* ring = Ring(index);
      const auto state = ring->state_.load(std::memory_order_acquire);
      if (state == static_cast<std::uint32_t>(pipemon_shm::RingState::Free))
      {
        continue;
      }
      const auto next = ring->read_idx_.load(std::memory_order_relaxed);
      const auto end = ring->write_idx_.load(std::memory_order_acquire);
      if (end == next)
      {
        FreeRetired(*ring, state);
        continue;
      }
      if (end - next > ring_capacity_)
      {
        // The producer never gets this far ahead, so the indexes are damaged.
        ring->read_idx_.store(end, std::memory_order_release);
        continue;
      }
      const auto* slots = ring->Slots();
      p_scratch.cursors_[cursor_count_++] = PipelineScratch::RingCursor{
          .ring_ = ring,
          .slots_ = slots,
          .next_ = next,
          .end_ = end,
          .head_tsc_ = slots[next & (ring_capacity_ - 1u)].tsc_,
          .tid_ = ring->tid_.load(std::memory_order_relaxed)};
    }
  }

  static void FreeRetired(pipemon_shm::ThreadRing& p_ring,
                          std::uint32_t p_state) noexcept
  {
    if (p_state != static_cast<std::uint32_t>(pipemon_shm::RingState::Retired))
    {
      return;
    }
    // The thread ended and its ring is empty: another thread can take it.
    p_ring.state_.compare_exchange_strong(
        p_state, static_cast<std::uint32_t>(pipemon_shm::RingState::Free),
        std::memory_order_acq_rel, std::memory_order_relaxed);
  }

  // Merges the rings by timestamp up to p_cutoff. Each ring is already in
  // time order. The merge matters when the event limit stops the drain: what
  // stays is then newer than all that was read, so no DEQUEUE is seen before
  // the ENQUEUE of another ring.
  void Drain(PipelineScratch& p_scratch, const Clock& p_clock,
             std::uint64_t p_cutoff) noexcept
  {
    std::size_t budget = PipelineScratch::kMaxEventsPerTick;
    const auto cursors = std::span{p_scratch.cursors_}.first(cursor_count_);
    while (budget > 0)
    {
      PipelineScratch::RingCursor* first = nullptr;
      std::uint64_t limit = p_cutoff;
      for (auto& cursor : cursors)
      {
        if (cursor.next_ == cursor.end_ || cursor.head_tsc_ > p_cutoff)
        {
          continue;
        }
        if (first == nullptr || cursor.head_tsc_ < first->head_tsc_)
        {
          limit = first == nullptr ? limit : first->head_tsc_;
          first = &cursor;
        }
        else
        {
          limit = std::min(limit, cursor.head_tsc_);
        }
      }
      if (first == nullptr)
      {
        break;
      }
      // Reads this ring until another ring has an older event.
      do
      {
        const auto event = first->slots_[first->next_ & (ring_capacity_ - 1u)];
        Replay(p_scratch, p_clock, event, first->tid_);
        ++first->next_;
        --budget;
        if (first->next_ != first->end_)
        {
          first->head_tsc_ =
              first->slots_[first->next_ & (ring_capacity_ - 1u)].tsc_;
        }
      } while (budget > 0 && first->next_ != first->end_ &&
               first->head_tsc_ <= limit);
    }
    for (auto& cursor : cursors)
    {
      cursor.ring_->read_idx_.store(cursor.next_, std::memory_order_release);
    }
  }

  void Replay(PipelineScratch& p_scratch, const Clock& p_clock,
              const pipemon_shm::TraceEvent& p_event,
              std::uint32_t p_tid) noexcept
  {
    using pipemon_shm::EventKind;
    if (p_event.stage_id_ >= pipemon_shm::kMaxStages ||
        p_scratch.desc_index_[p_event.stage_id_] < 0)
    {
      return;
    }
    const auto kind = static_cast<EventKind>(p_event.kind_);
    if (kind == EventKind::Alias)
    {
      Rename(p_event);
      return;
    }
    auto& accum = p_scratch.stages_[p_event.stage_id_];
    const auto msg_id = correlation_->ResolveAlias(p_event.msg_id_);
    if (kind == EventKind::Enqueue)
    {
      auto& entry =
          correlation_->UpsertInflight(p_event.stage_id_, msg_id, p_event.tsc_);
      entry.enqueue_tsc_ = p_event.tsc_;
      entry.dequeue_tsc_ = 0;
      accum.depth_peak_ = std::max(accum.depth_peak_, ++accum.depth_);
    }
    else if (kind == EventKind::Dequeue)
    {
      auto& entry =
          correlation_->UpsertInflight(p_event.stage_id_, msg_id, p_event.tsc_);
      entry.dequeue_tsc_ = p_event.tsc_;
      --accum.depth_;
      if (entry.enqueue_tsc_ != 0 && p_event.tsc_ >= entry.enqueue_tsc_)
      {
        const auto wait_ns =
            pipemon_shm::TscToNs(p_event.tsc_ - entry.enqueue_tsc_, tsc_hz_);
        ++accum.wait_buckets_[pipeline_wire::BucketIndex(wait_ns)];
        accum.wait_sum_ns_ += wait_ns;
        accum.wait_max_ns_ = std::max(accum.wait_max_ns_, wait_ns);
      }
    }
    else if (kind == EventKind::Exit || kind == EventKind::Drop)
    {
      if (auto* entry = correlation_->FindInflight(p_event.stage_id_, msg_id))
      {
        Finish(p_scratch, p_clock, p_event, *entry, msg_id, p_tid);
        entry->used_ = false;
      }
    }
  }

  // Moves an open message to its new ID.
  void Rename(const pipemon_shm::TraceEvent& p_event) noexcept
  {
    correlation_->PutAlias(p_event.msg_id_, p_event.aux_id_);
    auto* open = correlation_->FindInflight(p_event.stage_id_, p_event.msg_id_);
    if (open == nullptr)
    {
      return;
    }
    const auto copy = *open;
    open->used_ = false;
    auto& renamed = correlation_->UpsertInflight(p_event.stage_id_,
                                                 p_event.aux_id_, p_event.tsc_);
    renamed.enqueue_tsc_ = copy.enqueue_tsc_;
    renamed.dequeue_tsc_ = copy.dequeue_tsc_;
  }

  void Finish(PipelineScratch& p_scratch, const Clock& p_clock,
              const pipemon_shm::TraceEvent& p_event,
              const PipelineCorrelation::InflightEntry& p_entry,
              std::uint64_t p_msg_id, std::uint32_t p_tid) noexcept
  {
    if (p_entry.dequeue_tsc_ == 0 || p_event.tsc_ < p_entry.dequeue_tsc_)
    {
      return;
    }
    const auto svc_ns =
        pipemon_shm::TscToNs(p_event.tsc_ - p_entry.dequeue_tsc_, tsc_hz_);
    auto& accum = p_scratch.stages_[p_event.stage_id_];
    ++accum.svc_buckets_[pipeline_wire::BucketIndex(svc_ns)];
    accum.svc_sum_ns_ += svc_ns;
    accum.svc_max_ns_ = std::max(accum.svc_max_ns_, svc_ns);

    const bool queued = p_entry.enqueue_tsc_ != 0 &&
                        p_entry.dequeue_tsc_ >= p_entry.enqueue_tsc_;
    const auto start = queued ? p_entry.enqueue_tsc_ : p_entry.dequeue_tsc_;
    const auto wait_ns =
        pipemon_shm::TscToNs(p_entry.dequeue_tsc_ - start, tsc_hz_);
    auto* const place = accum.TailPlace(wait_ns + svc_ns);
    if (place == nullptr)
    {
      return;
    }
    const bool dropped = p_event.kind_ == static_cast<std::uint8_t>(
                                              pipemon_shm::EventKind::Drop);
    const auto& desc = p_scratch.descs_[static_cast<std::size_t>(
        p_scratch.desc_index_[p_event.stage_id_])];
    std::uint8_t flags = 0;
    if (dropped)
    {
      flags |= static_cast<std::uint8_t>(pipeline_wire::SpanFlags::Dropped);
    }
    if (desc.is_substage_ != 0)
    {
      flags |= static_cast<std::uint8_t>(pipeline_wire::SpanFlags::Substage);
    }
    *place = pipeline_wire::TailSpan{
        .msg_id_ = p_msg_id,
        .enqueue_ns_ = WallNs(p_clock, start),
        .dequeue_ns_ = WallNs(p_clock, p_entry.dequeue_tsc_),
        .exit_ns_ = WallNs(p_clock, p_event.tsc_),
        .wait_ns_ = wait_ns,
        .svc_ns_ = svc_ns,
        .drop_reason_ =
            dropped ? static_cast<std::uint32_t>(p_event.aux_id_) : 0u,
        .tid_ = p_tid,
        .stage_id_ = p_event.stage_id_,
        .flags_ = flags,
        .msg_type_ = p_event.msg_type_,
        .meta_ = p_event.meta_};
  }

  template <typename TSend>
  void SendStages(pipeline_wire::Header p_header, PipelineScratch& p_scratch,
                  TSend&& p_send) const noexcept
  {
    const auto drops = RingDrops();
    // A producer that starts its counters again must not give a huge number.
    const auto new_drops =
        drops >= drops_at_attach_ ? drops - drops_at_attach_ : 0;
    p_header.kind_ = pipeline_wire::PartKind::StageHist;
    p_header.parts_ = static_cast<std::uint8_t>(stage_count_);
    p_header.count_ = 1;
    for (std::uint32_t index = 0; index < stage_count_; ++index)
    {
      const auto stage = p_scratch.descs_[index].stage_id_;
      const auto& counters = Counters(stage);
      const auto& accum = p_scratch.stages_[stage];
      // The counters change while they are read. In this order, exited <=
      // dequeued <= enqueued stays true.
      const auto dropped = counters.dropped_.load(std::memory_order_acquire);
      const auto exited = counters.exited_.load(std::memory_order_acquire);
      const auto dequeued = counters.dequeued_.load(std::memory_order_acquire);
      const auto enqueued = counters.enqueued_.load(std::memory_order_acquire);
      // A stage without a queue has no ENQUEUE.
      const auto depth = enqueued > dequeued ? enqueued - dequeued : 0;
      const auto done = exited + dropped;
      // The events give the depth relative to the start of the batch. The
      // counters give the real depth at its end.
      const auto peak_over_end =
          static_cast<std::uint64_t>(accum.depth_peak_ - accum.depth_);
      p_header.part_ = static_cast<std::uint8_t>(index);
      auto& packet = p_scratch.hist_packet_;
      packet = pipeline_wire::StageHistPacket{
          .header_ = p_header,
          .stage_id_ = stage,
          .enqueued_ = enqueued,
          .dequeued_ = dequeued,
          .exited_ = exited,
          .dropped_ = dropped,
          .queue_depth_ = depth,
          .max_queue_depth_ = enqueued == 0 ? 0 : depth + peak_over_end,
          .in_service_ = dequeued > done ? dequeued - done : 0,
          .ring_drops_ = new_drops,
          .wait_max_ns_ = accum.wait_max_ns_,
          .svc_max_ns_ = accum.svc_max_ns_,
          .wait_sum_ns_ = accum.wait_sum_ns_,
          .svc_sum_ns_ = accum.svc_sum_ns_,
          .wait_buckets_ = accum.wait_buckets_,
          .svc_buckets_ = accum.svc_buckets_};
      p_send(wire::AsBytes(packet), "pipeline stage histogram");
    }
  }

  // Sends the longest span of each stage, then the longest of the others. By
  // length alone, one stage with a full queue takes all places, and the work of
  // another stage at that moment stays unknown.
  template <typename TSend>
  void SendTail(pipeline_wire::Header p_header, PipelineScratch& p_scratch,
                TSend&& p_send) const noexcept
  {
    auto& spans = p_scratch.tail_spans_;
    std::size_t firsts = 0;
    std::size_t count = 0;
    for (std::uint32_t index = 0; index < stage_count_; ++index)
    {
      const auto& accum = p_scratch.stages_[p_scratch.descs_[index].stage_id_];
      const auto tail = std::span{accum.tail_}.first(accum.tail_count_);
      const auto longest =
          std::ranges::max_element(tail, {}, PipelineScratch::SpanTotal);
      for (auto it = tail.begin(); it != tail.end(); ++it)
      {
        spans[count] = *it;
        if (it == longest)
        {
          std::swap(spans[firsts++], spans[count]);
        }
        ++count;
      }
    }
    if (count == 0)
    {
      return;
    }
    const auto longest_first = [](std::span<pipeline_wire::TailSpan> p_spans)
    {
      std::ranges::sort(p_spans, std::ranges::greater{},
                        PipelineScratch::SpanTotal);
    };
    longest_first(std::span{spans}.first(firsts));
    longest_first(std::span{spans}.subspan(firsts, count - firsts));
    const auto sent = std::span{spans}.first(
        std::min(count, pipeline_wire::kMaxTailSpansPerPart));
    longest_first(sent);
    p_header.kind_ = pipeline_wire::PartKind::TailSpans;
    p_header.count_ = static_cast<std::uint16_t>(sent.size());
    auto& packet = p_scratch.tail_packet_;
    packet.header_ = p_header;
    std::ranges::copy(sent, packet.spans_.begin());
    p_send(wire::AsBytes(packet).first(
               pipeline_wire::TailSpansDatagramSize(sent.size())),
           "pipeline tail spans");
  }

  template <typename TSend>
  void SendSchema(pipeline_wire::Header p_header, PipelineScratch& p_scratch,
                  TSend&& p_send) const noexcept
  {
    constexpr auto kPerPart = pipeline_wire::kStagesPerSchemaPart;
    p_header.kind_ = pipeline_wire::PartKind::Schema;
    p_header.parts_ =
        static_cast<std::uint8_t>((stage_count_ + kPerPart - 1u) / kPerPart);
    for (std::size_t start = 0; start < stage_count_; start += kPerPart)
    {
      const auto count = std::min<std::size_t>(kPerPart, stage_count_ - start);
      p_header.part_ = static_cast<std::uint8_t>(start / kPerPart);
      p_header.count_ = static_cast<std::uint16_t>(count);
      auto& packet = p_scratch.schema_packet_;
      packet = pipeline_wire::SchemaPacket{.header_ = p_header,
                                           .tsc_hz_ = tsc_hz_,
                                           .stage_total_ = stage_count_};
      std::memcpy(packet.pipeline_name_.data(),
                  mapping_.Header()->pipeline_name_,
                  packet.pipeline_name_.size());
      for (std::size_t index = 0; index < count; ++index)
      {
        const auto& source = p_scratch.descs_[start + index];
        auto& entry = packet.stages_[index];
        entry = pipeline_wire::StageSchemaEntry{
            .stage_id_ = source.stage_id_,
            .parent_id_ = source.parent_id_,
            .is_substage_ = source.is_substage_,
            .queue_capacity_ = source.queue_capacity_,
            .sla_ns_ = source.sla_ns_};
        std::memcpy(entry.name_.data(), source.name_, entry.name_.size());
      }
      p_send(
          wire::AsBytes(packet).first(pipeline_wire::SchemaDatagramSize(count)),
          "pipeline schema");
    }
  }

  [[nodiscard]] bool TryAttach(std::uint32_t p_pid) noexcept
  {
    std::array<char, 48> name{};
    std::snprintf(name.data(), name.size(), "/dev/shm/pipemon_%u", p_pid);
    // Not shm_open: older glibc has it in librt, which nothing else needs.
    const FileDescriptor file{
        ::open(name.data(), O_RDWR | O_CLOEXEC | O_NOFOLLOW)};
    struct stat status{};
    if (!file || ::fstat(file.Get(), &status) != 0 ||
        status.st_uid != ::geteuid() ||
        status.st_size < static_cast<off_t>(sizeof(pipemon_shm::ShmHeader)))
    {
      return false;
    }
    const auto size = static_cast<std::size_t>(status.st_size);
    void* memory = ::mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED,
                          file.Get(), 0);
    if (memory == MAP_FAILED)
    {
      return false;
    }
    ShmMapping mapping{memory, size};
    auto* shared = mapping.Header();
    const auto magic = std::atomic_ref<std::uint64_t>(shared->magic_)
                           .load(std::memory_order_acquire);
    // One copy, so the values that are checked are the values that are used.
    const std::uint32_t stage_count = shared->stage_count_;
    const std::uint32_t max_threads = shared->max_threads_;
    const std::uint32_t capacity = shared->ring_capacity_;
    const std::uint64_t tsc_hz = shared->tsc_hz_;
    if (magic != pipemon_shm::kShmMagic ||
        shared->abi_version_ != pipemon_shm::kAbiVersion ||
        shared->producer_pid_ != p_pid ||
        shared->max_stages_ != pipemon_shm::kMaxStages || stage_count == 0 ||
        stage_count > pipemon_shm::kMaxStages || max_threads == 0 ||
        max_threads > pipemon_shm::kMaxThreads || tsc_hz == 0 ||
        !pipemon_shm::IsPowerOfTwo(capacity))
    {
      return false;
    }
    const auto layout = pipemon_shm::ComputeLayout(pipemon_shm::kMaxStages,
                                                   max_threads, capacity);
    if (layout.total_bytes_ > size ||
        shared->counters_offset_bytes_ != layout.counters_offset_ ||
        shared->rings_offset_bytes_ != layout.rings_offset_ ||
        shared->ring_stride_bytes_ != layout.ring_stride_)
    {
      return false;
    }
    mapping_ = std::move(mapping);
    layout_ = layout;
    stage_count_ = stage_count;
    max_threads_ = max_threads;
    ring_capacity_ = capacity;
    tsc_hz_ = tsc_hz;
    attached_pid_ = p_pid;
    DiscardBacklog();
    return true;
  }

  // The rings can hold events from hours ago, and a full ring has a gap after
  // them. Starts with new events only.
  void DiscardBacklog() noexcept
  {
    for (std::uint32_t index = 0; index < max_threads_; ++index)
    {
      auto* ring = Ring(index);
      ring->read_idx_.store(ring->write_idx_.load(std::memory_order_acquire),
                            std::memory_order_release);
    }
    drops_at_attach_ = RingDrops();
  }

  // Reserve space at startup, but touch the table pages only on attachment.
  std::optional<PipelineCorrelation> correlation_;
  std::uint64_t session_ = 0;
  ShmMapping mapping_;
  pipemon_shm::ShmLayout layout_{};
  std::uint64_t tsc_hz_ = 0;
  std::uint64_t drops_at_attach_ = 0;
  std::uint32_t stage_count_ = 0;
  std::uint32_t max_threads_ = 0;
  std::uint32_t ring_capacity_ = 0;
  std::uint32_t attached_pid_ = 0;
  std::uint32_t sequence_ = 0;
  std::size_t cursor_count_ = 0;
  Nanoseconds next_attach_try_{0};
  Nanoseconds next_schema_send_{0};
};

}  // namespace triangulator
