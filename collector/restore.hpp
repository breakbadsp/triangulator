#pragma once

#include <algorithm>
#include <charconv>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <fstream>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

#include "config.hpp"
#include "json.hpp"
#include "replay.hpp"
#include "shared_state.hpp"

namespace triangulator::collector
{

// The time at which the user removed a target from Targets, stored next to
// its recordings. Frames up to that time must not bring the tile back when the
// collector restarts; a frame after it shows that the target returned.
inline constexpr std::string_view kRemovedMarker = "removed";

[[nodiscard]] inline std::expected<void, std::string> MarkTargetRemoved(
    const std::filesystem::path& p_data_dir, std::string_view p_key,
    double p_now)
{
  const auto root = TargetDataRoot(p_data_dir, p_key);
  std::error_code error;
  if (!std::filesystem::is_directory(root, error))
  {
    return {};  // Nothing is recorded, so nothing can come back.
  }
  const auto path = root / kRemovedMarker;
  std::ofstream file{path, std::ios::trunc};
  file << std::format("{}\n", p_now);
  file.close();
  if (!file)
  {
    return std::unexpected(std::format("cannot write {}", path.string()));
  }
  return {};
}

[[nodiscard]] inline std::optional<double> TargetRemovedAt(
    const std::filesystem::path& p_target_root)
{
  std::ifstream file{p_target_root / kRemovedMarker};
  double removed_at = 0;
  if (!(file >> removed_at))
  {
    return std::nullopt;
  }
  return removed_at;
}

struct RecordedTarget
{
  PublishedTarget target_;
  Json description_;
  double recorded_at_ = 0;
};

// The recording of the last live view that an absent target's health names.
// The name holds the time, so this is one indexed read, not a search. nullopt:
// there is none, or the frame at that time is of another session.
[[nodiscard]] inline std::optional<std::string> LastLiveView(
    const std::filesystem::path& p_root, const Json& p_health)
{
  const auto* last = p_health.Find("last_target");
  const auto* at = last ? last->Find("recorded_at") : nullptr;
  const auto* session = last ? last->Find("session") : nullptr;
  if (!at || !at->IsNumber() || !session || !session->IsString())
  {
    return std::nullopt;
  }
  auto frame = Replay(p_root, {at->AsNumber()}).snapshot_;
  if (!frame)
  {
    return std::nullopt;
  }
  const auto view = ParseJson(*frame);
  const auto* health = view ? view->Find("health") : nullptr;
  const auto* found = health ? health->Find("session") : nullptr;
  const auto* threads = view ? view->Find("threads") : nullptr;
  if (!found || !found->IsString() ||
      found->AsString() != session->AsString() || !threads ||
      !threads->IsArray() || threads->AsArray().empty())
  {
    return std::nullopt;
  }
  return frame;
}

// Rebuilds a target's final view from its newest recording. nullopt: there is
// no usable recording, or the user removed the target after it was made.
[[nodiscard]] inline std::optional<RecordedTarget> ReadRecordedTarget(
    const Config& p_config, const std::filesystem::path& p_root)
{
  constexpr double kEndOfTime = 253402214400.0;  // 9999-12-31, as the HTTP API.
  const std::string_view kNoView = R"({"available":false})";
  const auto newest = Replay(p_root, {kEndOfTime});
  if (!newest.snapshot_)
  {
    return std::nullopt;
  }
  auto view = ParseJson(*newest.snapshot_);
  const auto* key = view ? view->Find("target") : nullptr;
  const auto* recorded_at = view ? view->Find("recorded_at") : nullptr;
  auto* health = view ? view->Find("health") : nullptr;
  const auto* session = health ? health->Find("session") : nullptr;
  const auto* pid = health ? health->Find("pid") : nullptr;
  const auto* absent = health ? health->Find("target_absent") : nullptr;
  if (!key || !key->IsString() || !recorded_at || !recorded_at->IsNumber() ||
      !session || !session->IsString() || !pid || !pid->IsInt() || !absent ||
      TargetDataRoot(p_config.data_dir_, key->AsString()) != p_root)
  {
    return std::nullopt;
  }
  const std::string name = key->AsString();
  const auto slash = name.find('/');
  const std::string digits = session->AsString();
  std::uint64_t session_id = 0;
  const auto parsed =
      std::from_chars(digits.data(), digits.data() + digits.size(), session_id);
  if (slash == std::string::npos || parsed.ec != std::errc{})
  {
    return std::nullopt;
  }
  const double at = recorded_at->AsNumber();
  const auto removed_at = TargetRemovedAt(p_root);
  if (removed_at && at <= *removed_at)
  {
    return std::nullopt;
  }

  const std::int64_t process = pid->AsInt();
  const bool is_absent = absent->IsBool() && absent->AsBool();
  std::string last_view{kNoView};
  if (!is_absent)
  {
    last_view = *newest.snapshot_;
    // The collector stopped while this target ran. Nothing has reported it
    // since then, so its view must not look live.
    health->Set("sampler_silent", true);
  }
  else if (auto last_live = LastLiveView(p_root, *health))
  {
    last_view = std::move(*last_live);
  }

  const std::string host = name.substr(0, slash);
  const std::string id = name.substr(slash + 1);
  const auto* summary = view->Find("process");
  Json description{JsonObject{
      {"key", name},
      {"host", host},
      {"id", id},
      {"pid", process},
      {"session", digits},
      {"process", summary ? *summary : Json(nullptr)},
      {"status", is_absent ? "absent" : "silent"},
      {"access", "full"},
      {"sampler_cpu_pct", Json(nullptr)},
      {"effective_rate_hz", 0.0},
      {"configured_rate_hz", 0.0},
      {"throttled", false},
      {"cpu_budget_pct", 0.0},
      {"throttle_reason", Json(nullptr)},
      {"local", false},
      {"name_selected", false},
      {"other_rule_selected", false},
      {"rule", Json(nullptr)},
      {"excluded", std::int64_t{0}},
      {"archived", true},
      // Read from disk: a target that still runs can register again within
      // seconds, so clients must not treat this entry as an exit yet.
      {"restored", true},
  }};
  return RecordedTarget{
      .target_ =
          {
              .key_ = name,
              .host_ = host,
              .id_ = id,
              .session_ = session_id,
              .replay_root_ = p_root,
              .live_ = std::make_shared<const std::string>(DumpJson(*view)),
              .last_target_ =
                  std::make_shared<const std::string>(std::move(last_view)),
              .memory_map_ = std::make_shared<const std::string>(kNoView),
              .watches_ = nullptr,
              .replay_interval_s_ = ReplayInterval(p_config, host, id),
              .legacy_replay_ = false,
              .pid_ = static_cast<std::uint32_t>(
                  std::max<std::int64_t>(0, process)),
              .peer_ = {},
              .flags_ = 0,
              .local_ = false,
              .restored_ = true,
          },
      .description_ = std::move(description),
      .recorded_at_ = at};
}

// The most recently recorded targets, oldest first, for SharedState to list
// until their sampler registers them again. Read once at startup: without
// them, a collector restart hides every target that is down at that moment.
[[nodiscard]] inline std::vector<RecordedTarget> ReadRecordedTargets(
    const Config& p_config)
{
  constexpr std::size_t kMaxDirectories = 4096;
  std::vector<std::pair<std::filesystem::file_time_type, std::filesystem::path>>
      candidates;
  std::error_code error;
  std::size_t visited = 0;
  for (std::filesystem::directory_iterator
           entry{std::filesystem::path{p_config.data_dir_} / "targets", error},
       end;
       !error && entry != end && visited < kMaxDirectories;
       entry.increment(error), ++visited)
  {
    const auto files = DayFiles(ReplayDirectory(entry->path()));
    if (files.empty())
    {
      continue;
    }
    std::error_code time_error;
    const auto modified =
        std::filesystem::last_write_time(files.back(), time_error);
    if (!time_error)
    {
      candidates.emplace_back(modified, entry->path());
    }
  }
  // Only the newest are opened, so startup time does not grow with history.
  std::ranges::sort(candidates, std::ranges::greater{});
  candidates.resize(
      std::min(candidates.size(), SharedState::kMaxArchivedTargets));
  std::vector<RecordedTarget> targets;
  for (const auto& candidate : candidates)
  {
    if (auto target = ReadRecordedTarget(p_config, candidate.second))
    {
      targets.push_back(std::move(*target));
    }
  }
  std::ranges::sort(targets, {}, &RecordedTarget::recorded_at_);
  return targets;
}

}  // namespace triangulator::collector
