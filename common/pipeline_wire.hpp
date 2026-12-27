#pragma once

// The pipeline milestone datagram format ("TPIP"), shared by the sampler and
// the collector. Follows the same WireStruct + multi-part pattern as TVMA
// (memory_wire.hpp) and TRES (resource_wire.hpp): fixed-size, little-endian,
// no padding, MTU-safe, zero heap allocation on encode/decode.

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <expected>
#include <span>
#include <string_view>
#include <utility>

#include "wire.hpp"

namespace triangulator::pipeline_wire
{

inline constexpr std::array<char, 4> kMagic{'T', 'P', 'I', 'P'};
inline constexpr std::uint8_t kVersion = 1;

inline constexpr std::size_t kMaxStages = 32;
inline constexpr std::size_t kStagesPerSchemaPart = 16;
inline constexpr std::size_t kNameBytes = 24;
inline constexpr std::size_t kMaxTailSpansPerPart = 16;

// Fixed logarithmic latency histogram:
//   Buckets 0..3:  linear 128 ns steps [0..128), [128..256), [256..384),
//   [384..512) ns Buckets 4..95: 23 power-of-2 octaves x 4 sub-buckets (~12%
//   max bin width),
//                  covering 512 ns up to ~4.29 seconds (bucket 95 catches
//                  >= 3.76 s).
inline constexpr std::size_t kBucketCount = 96;
inline constexpr std::uint64_t kLinearStepNs = 128;
inline constexpr std::size_t kLinearBuckets = 4;

[[nodiscard]] inline std::size_t BucketIndex(std::uint64_t p_ns) noexcept
{
  if (p_ns < kLinearStepNs * kLinearBuckets)
  {
    return static_cast<std::size_t>(p_ns / kLinearStepNs);
  }
  const unsigned highest_bit =
      63u - static_cast<unsigned>(std::countl_zero(p_ns));
  // 512 ns has highest_bit == 9 -> octave 0.
  const unsigned octave = highest_bit - 9u;
  const unsigned sub = static_cast<unsigned>((p_ns >> (highest_bit - 2u)) & 3u);
  const std::size_t index = kLinearBuckets +
                            static_cast<std::size_t>(octave) * 4u +
                            static_cast<std::size_t>(sub);
  return index < kBucketCount ? index : (kBucketCount - 1u);
}

struct BucketBounds
{
  std::uint64_t lo_ns_ = 0;
  std::uint64_t hi_ns_ = 0;
};

[[nodiscard]] constexpr BucketBounds BoundsForBucket(
    std::size_t p_index) noexcept
{
  if (p_index < kLinearBuckets)
  {
    return {p_index * kLinearStepNs, (p_index + 1u) * kLinearStepNs};
  }
  const std::size_t clamped =
      p_index < kBucketCount ? p_index : (kBucketCount - 1u);
  const std::size_t shifted = clamped - kLinearBuckets;
  const unsigned octave = static_cast<unsigned>(shifted / 4u);
  const unsigned sub = static_cast<unsigned>(shifted % 4u);
  const std::uint64_t base = std::uint64_t{512} << octave;
  const std::uint64_t step = base >> 2;
  return {base + static_cast<std::uint64_t>(sub) * step,
          base + static_cast<std::uint64_t>(sub + 1u) * step};
}

enum class PartKind : std::uint8_t
{
  None = 0,
  Schema = 1,
  StageHist = 2,
  TailSpans = 3
};

enum class SpanFlags : std::uint8_t
{
  None = 0,
  Dropped = 1,
  Substage = 2
};

struct Header
{
  std::array<char, 4> magic_ = kMagic;
  std::uint8_t version_ = kVersion;
  PartKind kind_ = PartKind::None;
  std::uint8_t part_ = 0;
  std::uint8_t parts_ = 1;
  std::uint64_t session_ = 0;
  std::uint32_t sequence_ = 0;
  std::uint32_t pid_ = 0;
  std::uint64_t monotonic_ns_ = 0;
  std::uint64_t wall_ns_ = 0;
  std::uint32_t interval_ms_ = 0;
  std::uint16_t count_ = 0;
  std::uint16_t reserved_ = 0;
};
static_assert(wire::WireStruct<Header> && sizeof(Header) == 48);

struct StageSchemaEntry
{
  std::uint16_t stage_id_ = 0;
  std::uint16_t parent_id_ = 0;
  std::uint8_t is_substage_ = 0;
  std::array<std::uint8_t, 3> reserved_{};
  std::uint32_t queue_capacity_ = 0;
  std::uint32_t pad_ = 0;
  std::uint64_t sla_ns_ = 0;
  std::array<char, kNameBytes> name_{};
};
static_assert(wire::WireStruct<StageSchemaEntry> &&
              sizeof(StageSchemaEntry) == 48);

struct SchemaPacket
{
  Header header_{};
  std::array<char, kNameBytes> pipeline_name_{};
  std::uint64_t tsc_hz_ = 0;
  std::uint32_t stage_total_ = 0;
  std::uint32_t reserved_ = 0;
  std::array<StageSchemaEntry, kStagesPerSchemaPart> stages_{};
};
static_assert(wire::WireStruct<SchemaPacket> && sizeof(SchemaPacket) == 856);

struct StageHistPacket
{
  Header header_{};
  std::uint16_t stage_id_ = 0;
  std::array<std::uint16_t, 3> reserved_{};
  std::uint64_t enqueued_ = 0;
  std::uint64_t dequeued_ = 0;
  std::uint64_t exited_ = 0;
  std::uint64_t dropped_ = 0;
  std::uint64_t queue_depth_ = 0;
  std::uint64_t max_queue_depth_ = 0;
  std::uint64_t in_service_ = 0;
  std::uint64_t ring_drops_ = 0;
  std::uint64_t wait_max_ns_ = 0;
  std::uint64_t svc_max_ns_ = 0;
  std::uint64_t wait_sum_ns_ = 0;
  std::uint64_t svc_sum_ns_ = 0;
  std::array<std::uint32_t, kBucketCount> wait_buckets_{};
  std::array<std::uint32_t, kBucketCount> svc_buckets_{};
};
static_assert(wire::WireStruct<StageHistPacket> &&
              sizeof(StageHistPacket) == 920);

struct TailSpan
{
  std::uint64_t msg_id_ = 0;
  std::uint64_t enqueue_ns_ = 0;
  std::uint64_t dequeue_ns_ = 0;
  std::uint64_t exit_ns_ = 0;
  std::uint64_t wait_ns_ = 0;
  std::uint64_t svc_ns_ = 0;
  std::uint32_t drop_reason_ = 0;
  std::uint32_t tid_ = 0;
  std::uint16_t stage_id_ = 0;
  std::uint8_t flags_ = 0;
  std::uint8_t msg_type_ = 0;
  std::uint32_t meta_ = 0;
};
static_assert(wire::WireStruct<TailSpan> && sizeof(TailSpan) == 64);

struct TailSpansPacket
{
  Header header_{};
  std::array<TailSpan, kMaxTailSpansPerPart> spans_{};
};
static_assert(wire::WireStruct<TailSpansPacket> &&
              sizeof(TailSpansPacket) == 1072);

[[nodiscard]] constexpr std::size_t SchemaDatagramSize(
    std::size_t p_entries) noexcept
{
  return offsetof(SchemaPacket, stages_) + p_entries * sizeof(StageSchemaEntry);
}

[[nodiscard]] constexpr std::size_t TailSpansDatagramSize(
    std::size_t p_spans) noexcept
{
  return offsetof(TailSpansPacket, spans_) + p_spans * sizeof(TailSpan);
}

[[nodiscard]] inline std::string_view Text(
    std::span<const char> p_bytes) noexcept
{
  const auto nul = std::ranges::find(p_bytes, '\0');
  return std::string_view{
      p_bytes.data(),
      static_cast<std::size_t>(std::distance(p_bytes.begin(), nul))};
}

[[nodiscard]] inline std::expected<Header, std::string_view> DecodeHeader(
    std::span<const std::byte> p_data) noexcept
{
  if (p_data.size() < sizeof(Header))
  {
    return std::unexpected("short pipeline header");
  }
  const auto header = wire::FromBytes<Header>(p_data);
  if (header.magic_ != kMagic || header.version_ != kVersion)
  {
    return std::unexpected("unsupported pipeline protocol");
  }
  if (header.reserved_ != 0 || header.parts_ == 0 ||
      header.part_ >= header.parts_)
  {
    return std::unexpected("invalid pipeline header");
  }
  if (header.kind_ == PartKind::Schema)
  {
    if (header.count_ > kStagesPerSchemaPart ||
        p_data.size() != SchemaDatagramSize(header.count_))
    {
      return std::unexpected("invalid pipeline schema size");
    }
  }
  else if (header.kind_ == PartKind::StageHist)
  {
    if (p_data.size() != sizeof(StageHistPacket))
    {
      return std::unexpected("invalid pipeline stage histogram size");
    }
  }
  else if (header.kind_ == PartKind::TailSpans)
  {
    if (header.count_ == 0 || header.count_ > kMaxTailSpansPerPart ||
        p_data.size() != TailSpansDatagramSize(header.count_))
    {
      return std::unexpected("invalid pipeline tail spans size");
    }
  }
  else
  {
    return std::unexpected("unknown pipeline packet kind");
  }
  return header;
}

[[nodiscard]] inline std::expected<SchemaPacket, std::string_view> DecodeSchema(
    std::span<const std::byte> p_data) noexcept
{
  const auto header = DecodeHeader(p_data);
  if (!header || header->kind_ != PartKind::Schema)
  {
    return std::unexpected(header ? "not a schema packet" : header.error());
  }
  SchemaPacket packet{};
  std::memcpy(&packet, p_data.data(), p_data.size());
  return packet;
}

[[nodiscard]] inline std::expected<StageHistPacket, std::string_view>
DecodeStageHist(std::span<const std::byte> p_data) noexcept
{
  const auto header = DecodeHeader(p_data);
  if (!header || header->kind_ != PartKind::StageHist)
  {
    return std::unexpected(header ? "not a stage histogram packet"
                                  : header.error());
  }
  return wire::FromBytes<StageHistPacket>(p_data);
}

[[nodiscard]] inline std::expected<TailSpansPacket, std::string_view>
DecodeTailSpans(std::span<const std::byte> p_data) noexcept
{
  const auto header = DecodeHeader(p_data);
  if (!header || header->kind_ != PartKind::TailSpans)
  {
    return std::unexpected(header ? "not a tail spans packet" : header.error());
  }
  TailSpansPacket packet{};
  std::memcpy(&packet, p_data.data(), p_data.size());
  return packet;
}

// Compute percentile (p_pct in [0.0, 100.0]) from a 96-bucket log histogram.
template <typename TCount>
[[nodiscard]] std::uint64_t PercentileFromBuckets(
    const std::array<TCount, kBucketCount>& p_buckets, std::uint64_t p_max_ns,
    double p_pct) noexcept
{
  std::uint64_t total = 0;
  for (const auto count : p_buckets)
  {
    total += count;
  }
  if (total == 0)
  {
    return 0;
  }
  if (p_pct <= 0.0)
  {
    for (std::size_t index = 0; index < kBucketCount; ++index)
    {
      if (p_buckets[index] > 0)
      {
        const auto bounds = BoundsForBucket(index);
        return bounds.lo_ns_;
      }
    }
    return 0;
  }
  if (p_pct >= 100.0)
  {
    return p_max_ns;
  }
  // The nearest rank: rounded up, or p99 of 50 values misses the largest one.
  std::uint64_t target = static_cast<std::uint64_t>(
      std::ceil((p_pct / 100.0) * static_cast<double>(total)));
  if (target < 1)
  {
    target = 1;
  }
  if (target > total)
  {
    target = total;
  }
  std::uint64_t running = 0;
  for (std::size_t index = 0; index < kBucketCount; ++index)
  {
    running += p_buckets[index];
    if (running >= target)
    {
      const auto bounds = BoundsForBucket(index);
      const std::uint64_t mid =
          bounds.lo_ns_ + (bounds.hi_ns_ - bounds.lo_ns_) / 2u;
      return p_max_ns > 0 ? std::min(mid, p_max_ns) : mid;
    }
  }
  return p_max_ns;
}

}  // namespace triangulator::pipeline_wire
