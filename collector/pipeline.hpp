#pragma once

// Zero-allocation pipeline milestone monitor for triangulator-collector.
//
// Ingests "TPIP" datagrams (Schema, StageHist, TailSpans), computes rates,
// Little's Law (L vs lambda*W), SLA breaches and a 3-second peak-hold, and
// builds live JSON snapshots and Perfetto-compatible Chrome Trace JSON.
//
// Storage gets one row for each active stage and second, not one for each
// tick, with only the used buckets. At 5 Hz with all 192 buckets, 8 stages
// needed 3 GB a day.

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "../common/pipeline_wire.hpp"
#include "json.hpp"
#include "text.hpp"

namespace triangulator::collector
{

// Set by the collector in the flags of a span, next to the
// pipeline_wire::SpanFlags of the sampler: the service time is over the SLA.
inline constexpr std::uint8_t kSpanOverSla = 128;

using PipelineTotals = std::array<std::uint64_t, pipeline_wire::kBucketCount>;
using PipelineCounts = std::array<std::uint32_t, pipeline_wire::kBucketCount>;

// Each used bucket is its index and a LEB128 count, so at most 6 bytes.
using PipelineBlob = std::array<std::byte, pipeline_wire::kBucketCount * 6>;

[[nodiscard]] inline std::span<const std::byte> EncodeBuckets(
    const PipelineCounts& p_buckets, PipelineBlob& p_out) noexcept
{
  std::size_t size = 0;
  for (std::size_t index = 0; index < p_buckets.size(); ++index)
  {
    auto count = p_buckets[index];
    if (count == 0)
    {
      continue;
    }
    p_out[size++] = static_cast<std::byte>(index);
    while (count >= 0x80)
    {
      p_out[size++] = static_cast<std::byte>((count & 0x7F) | 0x80);
      count >>= 7;
    }
    p_out[size++] = static_cast<std::byte>(count);
  }
  return std::span{p_out}.first(size);
}

// Adds the buckets of a stored blob. Ignores the rest of a damaged one.
inline void MergeBuckets(std::span<const std::byte> p_blob,
                         PipelineTotals& p_totals) noexcept
{
  std::size_t at = 0;
  while (at < p_blob.size())
  {
    const auto index = std::to_integer<std::size_t>(p_blob[at++]);
    std::uint64_t count = 0;
    bool complete = false;
    for (unsigned shift = 0; shift < 35 && at < p_blob.size() && !complete;
         shift += 7)
    {
      const auto byte = std::to_integer<std::uint64_t>(p_blob[at++]);
      count |= (byte & 0x7F) << shift;
      complete = (byte & 0x80) == 0;
    }
    if (!complete || index >= p_totals.size())
    {
      return;
    }
    p_totals[index] += count;
  }
}

// Service times over the SLA. A histogram gives a lower bound: the bucket that
// holds the SLA itself is not counted. The exact maximum proves one breach.
[[nodiscard]] inline std::uint32_t CountOverSla(const PipelineCounts& p_buckets,
                                                std::uint64_t p_max_ns,
                                                std::uint64_t p_sla_ns) noexcept
{
  if (p_sla_ns == 0 || p_max_ns <= p_sla_ns)
  {
    return 0;
  }
  std::uint32_t count = 0;
  for (std::size_t index = 0; index < p_buckets.size(); ++index)
  {
    if (pipeline_wire::BoundsForBucket(index).lo_ns_ >= p_sla_ns)
    {
      count += p_buckets[index];
    }
  }
  return std::max(count, 1u);
}

struct PipelineStageRow
{
  double ts_ = 0;
  FixedText<24> session_;
  std::uint16_t stage_id_ = 0;
  std::uint16_t parent_id_ = 0;
  bool is_substage_ = false;
  FixedText<pipeline_wire::kNameBytes> name_;
  FixedText<pipeline_wire::kNameBytes> pipeline_name_;
  std::uint64_t sla_ns_ = 0;
  std::uint32_t queue_capacity_ = 0;
  std::uint64_t enqueued_delta_ = 0;
  std::uint64_t dequeued_delta_ = 0;
  std::uint64_t exited_delta_ = 0;
  std::uint64_t dropped_delta_ = 0;
  std::uint64_t queue_depth_ = 0;
  std::uint64_t max_queue_depth_ = 0;
  std::uint64_t in_service_ = 0;
  std::uint64_t ring_drops_delta_ = 0;
  std::uint64_t sla_breaches_ = 0;
  std::uint64_t wait_max_ns_ = 0;
  std::uint64_t svc_max_ns_ = 0;
  std::uint64_t wait_sum_ns_ = 0;
  std::uint64_t svc_sum_ns_ = 0;
  std::array<std::uint32_t, pipeline_wire::kBucketCount> wait_buckets_{};
  std::array<std::uint32_t, pipeline_wire::kBucketCount> svc_buckets_{};
};

struct PipelineSpanRow
{
  double ts_ = 0;
  FixedText<24> session_;
  std::uint16_t stage_id_ = 0;
  FixedText<pipeline_wire::kNameBytes> stage_name_;
  std::uint64_t msg_id_ = 0;
  std::uint64_t enqueue_ns_ = 0;
  std::uint64_t dequeue_ns_ = 0;
  std::uint64_t exit_ns_ = 0;
  std::uint64_t wait_ns_ = 0;
  std::uint64_t svc_ns_ = 0;
  std::uint32_t drop_reason_ = 0;
  std::uint32_t tid_ = 0;
  std::uint8_t flags_ = 0;
  std::uint8_t msg_type_ = 0;
  std::uint32_t meta_ = 0;
};

template <typename TCount>
[[nodiscard]] Json HistogramJson(
    const std::array<TCount, pipeline_wire::kBucketCount>& p_buckets,
    std::uint64_t p_max_ns, std::uint64_t p_sum_ns)
{
  std::uint64_t count = 0;
  JsonArray buckets;
  buckets.reserve(pipeline_wire::kBucketCount);
  for (const auto value : p_buckets)
  {
    count += value;
    buckets.emplace_back(static_cast<std::int64_t>(value));
  }
  const double mean_ns =
      count > 0 ? static_cast<double>(p_sum_ns) / static_cast<double>(count)
                : 0.0;
  return JsonObject{
      {"count", static_cast<std::int64_t>(count)},
      {"p50_ns", static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
                     p_buckets, p_max_ns, 50.0))},
      {"p95_ns", static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
                     p_buckets, p_max_ns, 95.0))},
      {"p99_ns", static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
                     p_buckets, p_max_ns, 99.0))},
      {"p999_ns",
       static_cast<std::int64_t>(
           pipeline_wire::PercentileFromBuckets(p_buckets, p_max_ns, 99.9))},
      {"max_ns", static_cast<std::int64_t>(p_max_ns)},
      {"mean_ns", mean_ns},
      {"buckets", std::move(buckets)}};
}

[[nodiscard]] inline Json BucketEdgesJson()
{
  JsonArray edges;
  edges.reserve(pipeline_wire::kBucketCount);
  for (std::size_t index = 0; index < pipeline_wire::kBucketCount; ++index)
  {
    const auto bounds = pipeline_wire::BoundsForBucket(index);
    edges.emplace_back(
        JsonObject{{"lo_ns", static_cast<std::int64_t>(bounds.lo_ns_)},
                   {"hi_ns", static_cast<std::int64_t>(bounds.hi_ns_)}});
  }
  return edges;
}

// Moves the spans that go to disk to the front, and returns them. The sampler
// sends the longest first. All 16 of each tick would need more space than the
// histograms, so a tick stores 4, or 8 when it has slow spans. The longest slow
// span of each stage goes first: the dashboard shows what else ran during a
// stall, and one full queue must not push that out.
[[nodiscard]] inline std::span<const PipelineSpanRow> SelectStoredSpans(
    std::span<PipelineSpanRow> p_spans) noexcept
{
  constexpr std::size_t kQuiet = 4;
  constexpr std::size_t kSlow = 8;
  constexpr std::uint64_t kSlowNs = 1'000'000;
  std::array<bool, pipeline_wire::kMaxStages> seen{};
  const auto slow = [](const PipelineSpanRow& p_span)
  {
    return p_span.wait_ns_ + p_span.svc_ns_ >= kSlowNs ||
           (p_span.flags_ & kSpanOverSla) != 0;
  };
  std::size_t firsts = 0;
  std::size_t slow_count = 0;
  for (std::size_t index = 0; index < p_spans.size(); ++index)
  {
    if (!slow(p_spans[index]))
    {
      continue;
    }
    ++slow_count;
    const auto stage = p_spans[index].stage_id_ % pipeline_wire::kMaxStages;
    if (!std::exchange(seen[stage], true))
    {
      // Keeps the order of the others. std::stable_partition can allocate.
      const auto part = p_spans.subspan(firsts, index + 1 - firsts);
      std::ranges::rotate(part, part.end() - 1);
      ++firsts;
    }
  }
  return p_spans.first(
      std::min(p_spans.size(), std::clamp(slow_count, kQuiet, kSlow)));
}

// Renders the stored spans for the dashboard. A JSON number in JavaScript has
// 53 bits, so the times are offsets from base_ns, and base_ns is text.
[[nodiscard]] inline Json PipelineSpansJson(
    const std::vector<PipelineSpanRow>& p_spans, bool p_truncated)
{
  const auto start = [](const PipelineSpanRow& p_span)
  {
    return p_span.enqueue_ns_ != 0 ? p_span.enqueue_ns_ : p_span.dequeue_ns_;
  };
  const std::uint64_t base =
      p_spans.empty() ? 0
                      : start(*std::ranges::min_element(p_spans, {}, start));
  JsonArray rows;
  rows.reserve(p_spans.size());
  for (const auto& span : p_spans)
  {
    rows.emplace_back(
        JsonObject{{"stage_id", static_cast<std::int64_t>(span.stage_id_)},
                   {"msg_id", std::to_string(span.msg_id_)},
                   {"start_ns", static_cast<std::int64_t>(start(span) - base)},
                   {"wait_ns", static_cast<std::int64_t>(span.wait_ns_)},
                   {"svc_ns", static_cast<std::int64_t>(span.svc_ns_)},
                   {"tid", static_cast<std::int64_t>(span.tid_)},
                   {"flags", static_cast<std::int64_t>(span.flags_)}});
  }
  return JsonObject{{"base_ns", std::to_string(base)},
                    {"truncated", p_truncated},
                    {"spans", std::move(rows)}};
}

// Renders a Perfetto-compatible Chrome Trace JSON document from stored or live
// PipelineSpanRow records (executed on HTTP worker threads, never on the
// datagram hot path).
[[nodiscard]] inline std::string RenderPerfettoTraceJson(
    std::string_view p_pipeline_name, std::uint32_t p_pid,
    const std::vector<PipelineSpanRow>& p_spans)
{
  std::uint64_t base_ns = 0;
  for (const auto& span : p_spans)
  {
    const std::uint64_t start =
        span.enqueue_ns_ != 0 ? span.enqueue_ns_ : span.dequeue_ns_;
    if (start != 0 && (base_ns == 0 || start < base_ns))
    {
      base_ns = start;
    }
  }
  auto to_us = [base_ns](std::uint64_t p_ns) -> double
  {
    return p_ns >= base_ns ? static_cast<double>(p_ns - base_ns) / 1000.0 : 0.0;
  };

  JsonArray events;
  events.reserve(p_spans.size() * 4 + 1);
  events.emplace_back(JsonObject{
      {"ph", "M"},
      {"pid", static_cast<std::int64_t>(p_pid)},
      {"tid", 0},
      {"name", "process_name"},
      {"args", JsonObject{{"name", p_pipeline_name.empty()
                                       ? std::string{"pipeline"}
                                       : std::string{p_pipeline_name}}}}});

  // Messages overlap in one stage: many wait at the same time, and several
  // threads can serve it. Perfetto drops slices that partly overlap on one
  // thread track, so each span is an async pair with its own ID.
  std::int64_t next_id = 1;
  const auto add_pair = [&](std::string_view p_category, std::string p_name,
                            std::uint64_t p_start_ns,
                            std::uint64_t p_duration_ns,
                            std::string_view p_color, JsonObject p_args)
  {
    const std::string id = std::to_string(next_id++);
    const auto pid = static_cast<std::int64_t>(p_pid);
    const double start = to_us(p_start_ns);
    events.emplace_back(JsonObject{{"ph", "b"},
                                   {"cat", p_category},
                                   {"id", id},
                                   {"pid", pid},
                                   {"ts", start},
                                   {"name", p_name},
                                   {"cname", p_color},
                                   {"args", std::move(p_args)}});
    events.emplace_back(
        JsonObject{{"ph", "e"},
                   {"cat", p_category},
                   {"id", id},
                   {"pid", pid},
                   {"ts", start + static_cast<double>(p_duration_ns) / 1000.0},
                   {"name", std::move(p_name)}});
  };
  for (const auto& span : p_spans)
  {
    const bool dropped =
        (span.flags_ &
         static_cast<std::uint8_t>(pipeline_wire::SpanFlags::Dropped)) != 0;
    const bool breach = (span.flags_ & kSpanOverSla) != 0;
    const bool substage =
        (span.flags_ &
         static_cast<std::uint8_t>(pipeline_wire::SpanFlags::Substage)) != 0;
    if (!substage && span.wait_ns_ > 0 && span.enqueue_ns_ > 0)
    {
      add_pair("queue_wait", "WAIT:" + std::string{span.stage_name_.View()},
               span.enqueue_ns_, span.wait_ns_, breach ? "terrible" : "yellow",
               JsonObject{{"msg_id", static_cast<std::int64_t>(span.msg_id_)},
                          {"wait_ns", static_cast<std::int64_t>(span.wait_ns_)},
                          {"os_tid", static_cast<std::int64_t>(span.tid_)}});
    }
    if (span.dequeue_ns_ > 0)
    {
      add_pair(
          substage ? "substage" : "service",
          std::string{span.stage_name_.View()}, span.dequeue_ns_, span.svc_ns_,
          dropped ? "bad" : (breach ? "terrible" : "good"),
          JsonObject{
              {"msg_id", static_cast<std::int64_t>(span.msg_id_)},
              {"service_ns", static_cast<std::int64_t>(span.svc_ns_)},
              {"wait_ns", static_cast<std::int64_t>(span.wait_ns_)},
              {"dropped", dropped},
              {"drop_reason", static_cast<std::int64_t>(span.drop_reason_)},
              {"os_tid", static_cast<std::int64_t>(span.tid_)},
              {"meta", static_cast<std::int64_t>(span.meta_)}});
    }
  }
  return DumpJson(JsonObject{{"displayTimeUnit", "ns"},
                             {"traceEvents", std::move(events)}});
}

class PipelineMonitor final
{
 public:
  static constexpr std::size_t kTickSlots = 15;       // 3 s at 5 Hz
  static constexpr std::size_t kRateWindowSlots = 5;  // 1 s at 5 Hz
  static constexpr std::size_t kMaxSeenThreads = 32;
  static constexpr double kThreadActiveWindowSecs = 10.0;
  static constexpr std::size_t kLiveTailCap = 128;

  std::uint64_t bad_packets_ = 0;

  void Clear() noexcept
  {
    has_data_ = false;
    session_ = 0;
    pid_ = 0;
    tsc_hz_ = 0;
    session_start_s_ = 0.0;
    last_seen_ = 0;
    ring_drops_ = 0;
    pipeline_name_.Clear();
    stages_ = {};
    tail_count_ = 0;
    tail_cursor_ = 0;
  }

  [[nodiscard]] bool HasData() const noexcept
  {
    return has_data_;
  }

  [[nodiscard]] std::uint32_t Pid() const noexcept
  {
    return pid_;
  }

  [[nodiscard]] std::string_view PipelineName() const noexcept
  {
    return pipeline_name_.View();
  }

  void AcceptSchema(const pipeline_wire::SchemaPacket& p_packet,
                    double p_now) noexcept
  {
    if (IsNewSession(p_packet.header_.session_))
    {
      Clear();
    }
    if (!has_data_)
    {
      session_start_s_ = p_now;
    }
    session_ = p_packet.header_.session_;
    pid_ = p_packet.header_.pid_;
    tsc_hz_ = p_packet.tsc_hz_;
    last_seen_ = p_now;
    pipeline_name_ = FixedText<pipeline_wire::kNameBytes>{
        pipeline_wire::Text(p_packet.pipeline_name_)};
    for (std::uint16_t i = 0; i < p_packet.header_.count_; ++i)
    {
      const auto& entry = p_packet.stages_[i];
      if (entry.stage_id_ >= pipeline_wire::kMaxStages)
      {
        continue;
      }
      auto& st = stages_[entry.stage_id_];
      st.defined_ = true;
      st.stage_id_ = entry.stage_id_;
      st.parent_id_ = entry.parent_id_;
      st.is_substage_ = entry.is_substage_ != 0;
      st.sla_ns_ = entry.sla_ns_;
      st.queue_capacity_ = entry.queue_capacity_;
      st.name_ = FixedText<pipeline_wire::kNameBytes>{
          pipeline_wire::Text(entry.name_)};
    }
    has_data_ = true;
  }

  // True if the datagram starts another session. The caller must first store
  // the pending rows of the old one: Accept...() then clears them.
  [[nodiscard]] bool IsNewSession(std::uint64_t p_session) const noexcept
  {
    return session_ != 0 && p_session != session_;
  }

  // Removes and returns one pending row that started before p_before.
  [[nodiscard]] std::optional<PipelineStageRow> TakePending(
      double p_before) noexcept
  {
    for (auto& st : stages_)
    {
      if (st.has_pending_ && st.pending_.ts_ < p_before)
      {
        st.has_pending_ = false;
        return st.pending_;
      }
    }
    return std::nullopt;
  }

  // Updates the live state and the pending row of the stage. No heap
  // allocation.
  void AcceptStageHist(const pipeline_wire::StageHistPacket& p_packet,
                       double p_now) noexcept
  {
    if (p_packet.stage_id_ >= pipeline_wire::kMaxStages)
    {
      ++bad_packets_;
      return;
    }
    if (IsNewSession(p_packet.header_.session_))
    {
      Clear();
    }
    auto& st = stages_[p_packet.stage_id_];
    if (st.have_prev_ &&
        p_packet.header_.monotonic_ns_ <= st.prev_monotonic_ns_)
    {
      return;  // A repeated or late datagram. Its counts would go in twice.
    }
    if (!has_data_)
    {
      session_start_s_ = p_now;
    }
    session_ = p_packet.header_.session_;
    pid_ = p_packet.header_.pid_;
    last_seen_ = p_now;
    has_data_ = true;
    st.defined_ = true;
    st.stage_id_ = p_packet.stage_id_;

    // The first datagram has only a starting point: its counters go back to
    // the start of the process, which can be days before this collector.
    const auto delta = [&st](std::uint64_t p_new, std::uint64_t p_old)
    {
      return st.have_prev_ && p_new > p_old ? p_new - p_old : 0;
    };
    const auto enq_delta = delta(p_packet.enqueued_, st.enqueued_);
    const auto deq_delta = delta(p_packet.dequeued_, st.dequeued_);
    const auto ex_delta = delta(p_packet.exited_, st.exited_);
    const auto drp_delta = delta(p_packet.dropped_, st.dropped_);
    const auto ring_delta = delta(p_packet.ring_drops_, st.ring_drops_);
    const double dt_s =
        st.have_prev_ ? static_cast<double>(p_packet.header_.monotonic_ns_ -
                                            st.prev_monotonic_ns_) /
                            1e9
                      : 0.0;
    const auto breaches =
        CountOverSla(p_packet.svc_buckets_, p_packet.svc_max_ns_, st.sla_ns_);
    ring_drops_ = p_packet.ring_drops_;
    st.have_prev_ = true;
    st.prev_monotonic_ns_ = p_packet.header_.monotonic_ns_;
    st.enqueued_ = p_packet.enqueued_;
    st.dequeued_ = p_packet.dequeued_;
    st.exited_ = p_packet.exited_;
    st.dropped_ = p_packet.dropped_;
    st.ring_drops_ = p_packet.ring_drops_;
    st.queue_depth_ = p_packet.queue_depth_;
    st.max_queue_depth_ = p_packet.max_queue_depth_;
    st.in_service_ = p_packet.in_service_;
    st.sla_breaches_total_ += breaches;
    st.wait_max_ns_ = p_packet.wait_max_ns_;
    st.svc_max_ns_ = p_packet.svc_max_ns_;
    st.wait_sum_ns_ = p_packet.wait_sum_ns_;
    st.svc_sum_ns_ = p_packet.svc_sum_ns_;
    st.wait_buckets_ = p_packet.wait_buckets_;
    st.svc_buckets_ = p_packet.svc_buckets_;

    // Merge into cumulative session histograms.
    std::uint64_t tick_wait_count = 0;
    std::uint64_t tick_svc_count = 0;
    for (std::size_t b = 0; b < pipeline_wire::kBucketCount; ++b)
    {
      tick_wait_count += p_packet.wait_buckets_[b];
      tick_svc_count += p_packet.svc_buckets_[b];
      st.session_wait_buckets_[b] += p_packet.wait_buckets_[b];
      st.session_svc_buckets_[b] += p_packet.svc_buckets_[b];
    }
    st.session_wait_sum_ns_ += p_packet.wait_sum_ns_;
    st.session_svc_sum_ns_ += p_packet.svc_sum_ns_;
    if (p_packet.wait_max_ns_ > st.session_wait_max_ns_)
    {
      st.session_wait_max_ns_ = p_packet.wait_max_ns_;
    }
    if (p_packet.svc_max_ns_ > st.session_svc_max_ns_)
    {
      st.session_svc_max_ns_ = p_packet.svc_max_ns_;
    }

    // Compute rate & Little's Law (L = lambda * W) on the collector.
    const std::uint64_t done_delta = ex_delta + drp_delta;
    st.rate_hz_ = dt_s > 0.0 ? static_cast<double>(done_delta) / dt_s : 0.0;
    const double mean_wait_s =
        tick_wait_count > 0 ? (static_cast<double>(p_packet.wait_sum_ns_) /
                               static_cast<double>(tick_wait_count)) /
                                  1e9
                            : 0.0;
    const double mean_svc_s = tick_svc_count > 0
                                  ? (static_cast<double>(p_packet.svc_sum_ns_) /
                                     static_cast<double>(tick_svc_count)) /
                                        1e9
                                  : 0.0;
    st.little_l_ = st.rate_hz_ * (mean_wait_s + mean_svc_s);
    st.util_rho_ = st.rate_hz_ * mean_svc_s;

    // 3-second tick ring (drives sticky peaks, 1 s rolling rates, and 5 Hz
    // live sparklines even when the browser polls at 1 Hz).
    const double tick_ts =
        p_packet.header_.wall_ns_ > 0
            ? static_cast<double>(p_packet.header_.wall_ns_) / 1e9
            : p_now;
    const auto wait_p50 = pipeline_wire::PercentileFromBuckets(
        p_packet.wait_buckets_, p_packet.wait_max_ns_, 50.0);
    const auto wait_p99 = pipeline_wire::PercentileFromBuckets(
        p_packet.wait_buckets_, p_packet.wait_max_ns_, 99.0);
    const auto wait_p999 = pipeline_wire::PercentileFromBuckets(
        p_packet.wait_buckets_, p_packet.wait_max_ns_, 99.9);
    const auto svc_p50 = pipeline_wire::PercentileFromBuckets(
        p_packet.svc_buckets_, p_packet.svc_max_ns_, 50.0);
    const auto svc_p99 = pipeline_wire::PercentileFromBuckets(
        p_packet.svc_buckets_, p_packet.svc_max_ns_, 99.0);
    const auto svc_p999 = pipeline_wire::PercentileFromBuckets(
        p_packet.svc_buckets_, p_packet.svc_max_ns_, 99.9);
    st.ticks_[st.tick_cursor_] =
        TickSlot{.ts_ = tick_ts,
                 .dt_s_ = dt_s,
                 .rate_hz_ = st.rate_hz_,
                 .queue_depth_ = p_packet.queue_depth_,
                 .max_qdepth_ = p_packet.max_queue_depth_,
                 .in_service_ = p_packet.in_service_,
                 .exited_delta_ = ex_delta,
                 .dropped_delta_ = drp_delta,
                 .timed_ = tick_svc_count,
                 .wait_p50_ns_ = wait_p50,
                 .wait_p99_ns_ = wait_p99,
                 .wait_p999_ns_ = wait_p999,
                 .svc_p50_ns_ = svc_p50,
                 .svc_p99_ns_ = svc_p99,
                 .svc_p999_ns_ = svc_p999,
                 .max_svc_ns_ = p_packet.svc_max_ns_,
                 .breach_ = breaches > 0};
    st.tick_cursor_ = (st.tick_cursor_ + 1u) % kTickSlots;
    if (st.tick_count_ < kTickSlots)
    {
      ++st.tick_count_;
    }

    // An idle stage needs no row. A stage that holds a message and does not
    // move is not idle.
    if (tick_wait_count + tick_svc_count + enq_delta + deq_delta + done_delta +
            ring_delta + p_packet.queue_depth_ + p_packet.in_service_ ==
        0)
    {
      return;
    }
    auto& row = st.pending_;
    if (!st.has_pending_)
    {
      st.has_pending_ = true;
      row = PipelineStageRow{};
      row.ts_ = p_packet.header_.wall_ns_ > 0
                    ? static_cast<double>(p_packet.header_.wall_ns_) / 1e9
                    : p_now;
      AppendUnsigned(row.session_, session_);
      row.stage_id_ = st.stage_id_;
    }
    row.parent_id_ = st.parent_id_;
    row.is_substage_ = st.is_substage_;
    row.name_ = st.name_;
    row.pipeline_name_ = pipeline_name_;
    row.sla_ns_ = st.sla_ns_;
    row.queue_capacity_ = st.queue_capacity_;
    row.enqueued_delta_ += enq_delta;
    row.dequeued_delta_ += deq_delta;
    row.exited_delta_ += ex_delta;
    row.dropped_delta_ += drp_delta;
    row.ring_drops_delta_ += ring_delta;
    row.sla_breaches_ += breaches;
    row.queue_depth_ = p_packet.queue_depth_;
    row.in_service_ = p_packet.in_service_;
    row.max_queue_depth_ =
        std::max(row.max_queue_depth_, p_packet.max_queue_depth_);
    row.wait_max_ns_ = std::max(row.wait_max_ns_, p_packet.wait_max_ns_);
    row.svc_max_ns_ = std::max(row.svc_max_ns_, p_packet.svc_max_ns_);
    row.wait_sum_ns_ += p_packet.wait_sum_ns_;
    row.svc_sum_ns_ += p_packet.svc_sum_ns_;
    for (std::size_t b = 0; b < pipeline_wire::kBucketCount; ++b)
    {
      row.wait_buckets_[b] += p_packet.wait_buckets_[b];
      row.svc_buckets_[b] += p_packet.svc_buckets_[b];
    }
  }

  // Stores incoming tail spans in bounded ring and returns count written into
  // p_out_rows (zero heap allocation).
  [[nodiscard]] std::size_t AcceptTailSpans(
      const pipeline_wire::TailSpansPacket& p_packet, double p_now,
      std::span<PipelineSpanRow> p_out_rows) noexcept
  {
    if (IsNewSession(p_packet.header_.session_))
    {
      Clear();
    }
    if (!has_data_)
    {
      session_start_s_ = p_now;
    }
    const float rel_s =
        static_cast<float>(std::max(0.0, p_now - session_start_s_));
    session_ = p_packet.header_.session_;
    pid_ = p_packet.header_.pid_;
    last_seen_ = p_now;
    has_data_ = true;

    const double wall_s =
        p_packet.header_.wall_ns_ > 0
            ? static_cast<double>(p_packet.header_.wall_ns_) / 1e9
            : p_now;
    std::size_t out_count = 0;
    const std::size_t limit = std::min<std::size_t>(
        p_packet.header_.count_, pipeline_wire::kMaxTailSpansPerPart);
    for (std::size_t i = 0; i < limit; ++i)
    {
      const auto& span = p_packet.spans_[i];
      PipelineSpanRow row{};
      row.ts_ = wall_s;
      AppendUnsigned(row.session_, session_);
      row.stage_id_ = span.stage_id_;
      row.flags_ = span.flags_;
      if (span.stage_id_ < pipeline_wire::kMaxStages)
      {
        auto& st = stages_[span.stage_id_];
        row.stage_name_ = st.name_;
        if (st.sla_ns_ > 0 && span.svc_ns_ > st.sla_ns_)
        {
          row.flags_ |= kSpanOverSla;
        }
        // Skip tid 0: the SDK zeroes a ring's tid when a thread exits.
        if (span.tid_ != 0)
        {
          const bool dropped =
              (span.flags_ & static_cast<std::uint8_t>(
                                 pipeline_wire::SpanFlags::Dropped)) != 0;
          RecordStageThread(st, span.tid_, dropped, rel_s);
        }
      }
      row.msg_id_ = span.msg_id_;
      row.enqueue_ns_ = span.enqueue_ns_;
      row.dequeue_ns_ = span.dequeue_ns_;
      row.exit_ns_ = span.exit_ns_;
      row.wait_ns_ = span.wait_ns_;
      row.svc_ns_ = span.svc_ns_;
      row.drop_reason_ = span.drop_reason_;
      row.tid_ = span.tid_;
      row.msg_type_ = span.msg_type_;
      row.meta_ = span.meta_;

      tail_ring_[tail_cursor_] = row;
      tail_cursor_ = (tail_cursor_ + 1u) % kLiveTailCap;
      if (tail_count_ < kLiveTailCap)
      {
        ++tail_count_;
      }
      if (out_count < p_out_rows.size())
      {
        p_out_rows[out_count++] = row;
      }
    }
    return out_count;
  }

  [[nodiscard]] Json Snapshot(double p_now) const
  {
    if (!has_data_)
    {
      return JsonObject{{"available", false}};
    }
    const double rel_now = std::max(0.0, p_now - session_start_s_);
    JsonArray stages_json;
    for (const auto& st : stages_)
    {
      if (!st.defined_)
      {
        continue;
      }
      TickSlot sticky{};
      const std::size_t tick_start =
          st.tick_count_ == kTickSlots ? st.tick_cursor_ : 0u;
      const std::size_t rate_window_start =
          st.tick_count_ > kRateWindowSlots ? st.tick_count_ - kRateWindowSlots
                                            : 0u;
      double sum_dt_s = 0.0;
      std::uint64_t sum_exited = 0;
      std::uint64_t sum_dropped = 0;
      std::uint64_t sum_timed = 0;

      JsonArray recent_ts;
      JsonArray recent_rate;
      JsonArray recent_qdepth;
      JsonArray recent_max_qdepth;
      JsonArray recent_in_service;
      JsonArray recent_exited;
      JsonArray recent_dropped;
      JsonArray recent_timed;
      JsonArray recent_wait_p50;
      JsonArray recent_wait_p99;
      JsonArray recent_svc_p50;
      JsonArray recent_svc_p99;
      JsonArray recent_svc_max;
      recent_ts.reserve(st.tick_count_);
      recent_rate.reserve(st.tick_count_);
      recent_qdepth.reserve(st.tick_count_);
      recent_max_qdepth.reserve(st.tick_count_);
      recent_in_service.reserve(st.tick_count_);
      recent_exited.reserve(st.tick_count_);
      recent_dropped.reserve(st.tick_count_);
      recent_timed.reserve(st.tick_count_);
      recent_wait_p50.reserve(st.tick_count_);
      recent_wait_p99.reserve(st.tick_count_);
      recent_svc_p50.reserve(st.tick_count_);
      recent_svc_p99.reserve(st.tick_count_);
      recent_svc_max.reserve(st.tick_count_);

      for (std::size_t i = 0; i < st.tick_count_; ++i)
      {
        const auto& tk = st.ticks_[(tick_start + i) % kTickSlots];
        sticky.max_qdepth_ = std::max(sticky.max_qdepth_, tk.max_qdepth_);
        sticky.wait_p999_ns_ = std::max(sticky.wait_p999_ns_, tk.wait_p999_ns_);
        sticky.svc_p999_ns_ = std::max(sticky.svc_p999_ns_, tk.svc_p999_ns_);
        sticky.max_svc_ns_ = std::max(sticky.max_svc_ns_, tk.max_svc_ns_);
        sticky.breach_ = sticky.breach_ || tk.breach_;
        if (i >= rate_window_start && tk.dt_s_ > 0.0)
        {
          sum_dt_s += tk.dt_s_;
          sum_exited += tk.exited_delta_;
          sum_dropped += tk.dropped_delta_;
          sum_timed += tk.timed_;
        }
        recent_ts.emplace_back(tk.ts_);
        recent_rate.emplace_back(tk.rate_hz_);
        recent_qdepth.emplace_back(static_cast<std::int64_t>(tk.queue_depth_));
        recent_max_qdepth.emplace_back(
            static_cast<std::int64_t>(tk.max_qdepth_));
        recent_in_service.emplace_back(
            static_cast<std::int64_t>(tk.in_service_));
        recent_exited.emplace_back(static_cast<std::int64_t>(tk.exited_delta_));
        recent_dropped.emplace_back(
            static_cast<std::int64_t>(tk.dropped_delta_));
        recent_timed.emplace_back(static_cast<std::int64_t>(tk.timed_));
        recent_wait_p50.emplace_back(
            static_cast<std::int64_t>(tk.wait_p50_ns_));
        recent_wait_p99.emplace_back(
            static_cast<std::int64_t>(tk.wait_p99_ns_));
        recent_svc_p50.emplace_back(static_cast<std::int64_t>(tk.svc_p50_ns_));
        recent_svc_p99.emplace_back(static_cast<std::int64_t>(tk.svc_p99_ns_));
        recent_svc_max.emplace_back(static_cast<std::int64_t>(tk.max_svc_ns_));
      }
      const std::uint64_t done_1s = sum_exited + sum_dropped;
      const double rate_1s_hz = sum_dt_s > 0.0
                                    ? static_cast<double>(done_1s) / sum_dt_s
                                    : st.rate_hz_;
      const double drop_rate_1s_hz =
          sum_dt_s > 0.0 ? static_cast<double>(sum_dropped) / sum_dt_s : 0.0;

      // Active threads seen finishing tail spans for this stage (lower bound).
      std::array<SeenThread, kMaxSeenThreads> active_threads{};
      std::size_t active_count = 0;
      for (std::size_t i = 0; i < st.thread_count_; ++i)
      {
        const auto& seen = st.threads_[i];
        const double age =
            std::max(0.0, rel_now - static_cast<double>(seen.last_s_));
        if (age <= kThreadActiveWindowSecs)
        {
          active_threads[active_count++] = seen;
        }
      }
      std::sort(
          active_threads.begin(),
          active_threads.begin() + static_cast<std::ptrdiff_t>(active_count),
          [](const SeenThread& p_a, const SeenThread& p_b)
          {
            if (p_a.spans_ != p_b.spans_)
            {
              return p_a.spans_ > p_b.spans_;
            }
            return p_a.tid_ < p_b.tid_;
          });
      JsonArray threads_json;
      threads_json.reserve(active_count);
      for (std::size_t i = 0; i < active_count; ++i)
      {
        const auto& seen = active_threads[i];
        const double age =
            std::max(0.0, rel_now - static_cast<double>(seen.last_s_));
        threads_json.emplace_back(
            JsonObject{{"tid", static_cast<std::int64_t>(seen.tid_)},
                       {"spans", static_cast<std::int64_t>(seen.spans_)},
                       {"drops", static_cast<std::int64_t>(seen.drops_)},
                       {"age_s", age}});
      }

      JsonObject recent_json{{"ts", std::move(recent_ts)},
                             {"rate_hz", std::move(recent_rate)},
                             {"queue_depth", std::move(recent_qdepth)},
                             {"max_queue_depth", std::move(recent_max_qdepth)},
                             {"in_service", std::move(recent_in_service)},
                             {"exited_delta", std::move(recent_exited)},
                             {"dropped_delta", std::move(recent_dropped)},
                             {"timed", std::move(recent_timed)},
                             {"wait_p50_ns", std::move(recent_wait_p50)},
                             {"wait_p99_ns", std::move(recent_wait_p99)},
                             {"svc_p50_ns", std::move(recent_svc_p50)},
                             {"svc_p99_ns", std::move(recent_svc_p99)},
                             {"svc_max_ns", std::move(recent_svc_max)}};

      stages_json.emplace_back(JsonObject{
          {"id", static_cast<std::int64_t>(st.stage_id_)},
          {"parent_id", static_cast<std::int64_t>(st.parent_id_)},
          {"is_substage", st.is_substage_},
          {"name", st.name_.View()},
          {"sla_ns", static_cast<std::int64_t>(st.sla_ns_)},
          {"queue_capacity", static_cast<std::int64_t>(st.queue_capacity_)},
          {"enqueued", static_cast<std::int64_t>(st.enqueued_)},
          {"dequeued", static_cast<std::int64_t>(st.dequeued_)},
          {"exited", static_cast<std::int64_t>(st.exited_)},
          {"dropped", static_cast<std::int64_t>(st.dropped_)},
          {"queue_depth", static_cast<std::int64_t>(st.queue_depth_)},
          {"max_queue_depth", static_cast<std::int64_t>(st.max_queue_depth_)},
          {"peak_3s_queue_depth",
           static_cast<std::int64_t>(sticky.max_qdepth_)},
          {"in_service", static_cast<std::int64_t>(st.in_service_)},
          {"rate_hz", st.rate_hz_},
          {"rate_1s_hz", rate_1s_hz},
          {"drop_rate_1s_hz", drop_rate_1s_hz},
          {"timed_1s", static_cast<std::int64_t>(sum_timed)},
          {"done_1s", static_cast<std::int64_t>(done_1s)},
          {"little_l", st.little_l_},
          {"util_rho", st.util_rho_},
          {"sla_breaches", static_cast<std::int64_t>(st.sla_breaches_total_)},
          {"peak_3s_sla_breach", sticky.breach_},
          {"peak_3s_wait_p999_ns",
           static_cast<std::int64_t>(sticky.wait_p999_ns_)},
          {"peak_3s_svc_p999_ns",
           static_cast<std::int64_t>(sticky.svc_p999_ns_)},
          {"threads", std::move(threads_json)},
          {"recent", std::move(recent_json)},
          {"wait",
           HistogramJson(st.wait_buckets_, st.wait_max_ns_, st.wait_sum_ns_)},
          {"svc",
           HistogramJson(st.svc_buckets_, st.svc_max_ns_, st.svc_sum_ns_)},
          {"session_wait",
           HistogramJson(st.session_wait_buckets_, st.session_wait_max_ns_,
                         st.session_wait_sum_ns_)},
          {"session_svc",
           HistogramJson(st.session_svc_buckets_, st.session_svc_max_ns_,
                         st.session_svc_sum_ns_)}});
    }

    JsonArray spans_json;
    spans_json.reserve(tail_count_);
    const std::size_t start = tail_count_ == kLiveTailCap ? tail_cursor_ : 0u;
    for (std::size_t i = 0; i < tail_count_; ++i)
    {
      const auto& row = tail_ring_[(start + i) % kLiveTailCap];
      spans_json.emplace_back(JsonObject{
          {"ts", row.ts_},
          {"stage_id", static_cast<std::int64_t>(row.stage_id_)},
          {"stage_name", row.stage_name_.View()},
          {"msg_id", std::to_string(row.msg_id_)},
          {"wait_ns", static_cast<std::int64_t>(row.wait_ns_)},
          {"svc_ns", static_cast<std::int64_t>(row.svc_ns_)},
          {"drop_reason", static_cast<std::int64_t>(row.drop_reason_)},
          {"tid", static_cast<std::int64_t>(row.tid_)},
          {"flags", static_cast<std::int64_t>(row.flags_)}});
    }

    return JsonObject{{"available", true},
                      {"pipeline_name", pipeline_name_.View()},
                      {"session", std::to_string(session_)},
                      {"pid", static_cast<std::int64_t>(pid_)},
                      {"updated", last_seen_},
                      {"stale", (p_now - last_seen_) > 5.0},
                      {"ring_drops", static_cast<std::int64_t>(ring_drops_)},
                      {"bucket_edges", BucketEdgesJson()},
                      {"stages", std::move(stages_json)},
                      {"tail_spans", std::move(spans_json)}};
  }

 private:
  struct SeenThread
  {
    std::uint32_t tid_ = 0;
    std::uint32_t spans_ = 0;
    std::uint32_t drops_ = 0;
    float last_s_ = 0.0f;
  };

  struct TickSlot
  {
    double ts_ = 0.0;
    double dt_s_ = 0.0;
    double rate_hz_ = 0.0;
    std::uint64_t queue_depth_ = 0;
    std::uint64_t max_qdepth_ = 0;
    std::uint64_t in_service_ = 0;
    std::uint64_t exited_delta_ = 0;
    std::uint64_t dropped_delta_ = 0;
    std::uint64_t timed_ = 0;
    std::uint64_t wait_p50_ns_ = 0;
    std::uint64_t wait_p99_ns_ = 0;
    std::uint64_t wait_p999_ns_ = 0;
    std::uint64_t svc_p50_ns_ = 0;
    std::uint64_t svc_p99_ns_ = 0;
    std::uint64_t svc_p999_ns_ = 0;
    std::uint64_t max_svc_ns_ = 0;
    bool breach_ = false;
  };

  struct StageState
  {
    bool defined_ = false;
    bool has_pending_ = false;
    bool have_prev_ = false;
    std::uint16_t stage_id_ = 0;
    std::uint16_t parent_id_ = 0;
    bool is_substage_ = false;
    std::uint64_t sla_ns_ = 0;
    std::uint32_t queue_capacity_ = 0;
    FixedText<pipeline_wire::kNameBytes> name_;
    std::uint64_t prev_monotonic_ns_ = 0;
    std::uint64_t enqueued_ = 0;
    std::uint64_t dequeued_ = 0;
    std::uint64_t exited_ = 0;
    std::uint64_t dropped_ = 0;
    std::uint64_t ring_drops_ = 0;
    std::uint64_t queue_depth_ = 0;
    std::uint64_t max_queue_depth_ = 0;
    std::uint64_t in_service_ = 0;
    std::uint64_t sla_breaches_total_ = 0;
    double rate_hz_ = 0.0;
    double little_l_ = 0.0;
    double util_rho_ = 0.0;
    std::uint64_t wait_max_ns_ = 0;
    std::uint64_t svc_max_ns_ = 0;
    std::uint64_t wait_sum_ns_ = 0;
    std::uint64_t svc_sum_ns_ = 0;
    std::array<std::uint32_t, pipeline_wire::kBucketCount> wait_buckets_{};
    std::array<std::uint32_t, pipeline_wire::kBucketCount> svc_buckets_{};
    std::uint64_t session_wait_max_ns_ = 0;
    std::uint64_t session_svc_max_ns_ = 0;
    std::uint64_t session_wait_sum_ns_ = 0;
    std::uint64_t session_svc_sum_ns_ = 0;
    PipelineTotals session_wait_buckets_{};
    PipelineTotals session_svc_buckets_{};
    PipelineStageRow pending_;
    std::array<TickSlot, kTickSlots> ticks_{};
    std::size_t tick_count_ = 0;
    std::size_t tick_cursor_ = 0;
    std::array<SeenThread, kMaxSeenThreads> threads_{};
    std::uint8_t thread_count_ = 0;
  };

  static void RecordStageThread(StageState& p_stage, std::uint32_t p_tid,
                                bool p_dropped, float p_rel_s) noexcept
  {
    for (std::size_t i = 0; i < p_stage.thread_count_; ++i)
    {
      auto& seen = p_stage.threads_[i];
      if (seen.tid_ == p_tid)
      {
        ++seen.spans_;
        if (p_dropped)
        {
          ++seen.drops_;
        }
        seen.last_s_ = p_rel_s;
        return;
      }
    }
    const SeenThread entry{.tid_ = p_tid,
                           .spans_ = 1,
                           .drops_ = p_dropped ? 1u : 0u,
                           .last_s_ = p_rel_s};
    if (p_stage.thread_count_ < kMaxSeenThreads)
    {
      p_stage.threads_[p_stage.thread_count_++] = entry;
      return;
    }
    // Evict the oldest seen thread so restarted threads replace dead ones.
    std::size_t oldest = 0;
    for (std::size_t i = 1; i < kMaxSeenThreads; ++i)
    {
      if (p_stage.threads_[i].last_s_ < p_stage.threads_[oldest].last_s_)
      {
        oldest = i;
      }
    }
    p_stage.threads_[oldest] = entry;
  }

  bool has_data_ = false;
  std::uint64_t session_ = 0;
  std::uint32_t pid_ = 0;
  std::uint64_t tsc_hz_ = 0;
  double session_start_s_ = 0.0;
  double last_seen_ = 0;
  std::uint64_t ring_drops_ = 0;
  FixedText<pipeline_wire::kNameBytes> pipeline_name_;
  std::array<StageState, pipeline_wire::kMaxStages> stages_{};
  std::array<PipelineSpanRow, kLiveTailCap> tail_ring_{};
  std::size_t tail_count_ = 0;
  std::size_t tail_cursor_ = 0;
};

}  // namespace triangulator::collector
