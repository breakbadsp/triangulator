#pragma once

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

#include "json.hpp"
#include "watch.hpp"

namespace triangulator::collector
{

inline constexpr std::string_view kBaselinesDirectory = "baselines";
inline constexpr std::size_t kMaxBaselines = 100;
inline constexpr std::size_t kMaxBaselineBytes = 256 * 1024;
inline constexpr std::size_t kMaxBaselineNameBytes = 120;
inline constexpr std::size_t kMaxTargetKeyBytes = 256;
inline constexpr std::size_t kMaxBaselineIdBytes = 64;
inline constexpr std::size_t kMaxScannedBaselineFiles = 512;

enum class BaselineErrorKind
{
  Invalid = 0,
  NotFound,
  LimitReached,
  StorageFailed,
};

struct BaselineError
{
  BaselineErrorKind kind_ = BaselineErrorKind::Invalid;
  std::string message_;
};

[[nodiscard]] inline bool IsValidBaselineId(std::string_view p_id) noexcept
{
  if (p_id.size() < 4 || p_id.size() > kMaxBaselineIdBytes)
  {
    return false;
  }
  return std::ranges::all_of(
      p_id,
      [](char p_char)
      {
        const auto byte = static_cast<unsigned char>(p_char);
        return (byte >= 'a' && byte <= 'z') || (byte >= '0' && byte <= '9') ||
               byte == '-' || byte == '_';
      });
}

// Durable storage for saved performance run baselines on the collector host.
// Stored under <data_dir>/baselines/<id>.json outside day-file retention so
// saved summaries remain usable after raw recordings expire. All methods run
// on HTTP worker threads, never on the collector UDP receive loop.
class BaselineStore final
{
 public:
  explicit BaselineStore(const std::filesystem::path& p_data_dir)
      : directory_(p_data_dir / kBaselinesDirectory)
  {
  }
  BaselineStore(const BaselineStore&) = delete;
  BaselineStore& operator=(const BaselineStore&) = delete;

  // Compact list of saved baselines, newest first, optionally filtered by
  // exact target_key. Full series/thread/histogram payloads are omitted here
  // and fetched by ID through Get().
  [[nodiscard]] Json List(
      std::optional<std::string_view> p_target_key = std::nullopt) const
  {
    struct Entry
    {
      double created_at_ = 0;
      std::string id_;
      Json summary_;
    };
    std::vector<Entry> entries;
    std::size_t read_errors = 0;
    std::size_t scanned = 0;
    {
      std::lock_guard lock{mutex_};
      std::error_code error;
      if (std::filesystem::is_directory(directory_, error) && !error)
      {
        for (std::filesystem::directory_iterator item{directory_, error}, end;
             !error && item != end && scanned < kMaxScannedBaselineFiles;
             item.increment(error))
        {
          const auto path = item->path();
          if (path.extension() != ".json")
          {
            continue;
          }
          ++scanned;
          const auto stem = path.stem().string();
          if (!IsValidBaselineId(stem))
          {
            continue;
          }
          const auto text = ReadFile(path);
          if (!text || text->size() > kMaxBaselineBytes)
          {
            ++read_errors;
            continue;
          }
          const auto parsed = ParseJson(*text);
          if (!parsed || !parsed->IsObject())
          {
            ++read_errors;
            continue;
          }
          const auto* key = parsed->Find("target_key");
          if (p_target_key &&
              (!key || !key->IsString() || key->AsString() != *p_target_key))
          {
            continue;
          }
          double created_at = 0;
          if (const auto* created = parsed->Find("created_at");
              created && created->IsNumber())
          {
            created_at = created->AsNumber();
          }
          entries.push_back(
              Entry{created_at, stem, SummaryObject(*parsed, stem)});
        }
      }
    }
    std::ranges::sort(entries,
                      [](const Entry& p_left, const Entry& p_right)
                      {
                        return std::pair{p_left.created_at_, p_left.id_} >
                               std::pair{p_right.created_at_, p_right.id_};
                      });
    JsonArray list;
    list.reserve(entries.size());
    for (auto& entry : entries)
    {
      list.push_back(std::move(entry.summary_));
    }
    return JsonObject{
        {"baselines", std::move(list)},
        {"max_baselines", static_cast<std::int64_t>(kMaxBaselines)},
        {"max_bytes", static_cast<std::int64_t>(kMaxBaselineBytes)},
        {"read_errors", static_cast<std::int64_t>(read_errors)}};
  }

  // Returns the complete saved baseline JSON for p_id.
  [[nodiscard]] std::expected<Json, BaselineError> Get(
      std::string_view p_id) const
  {
    if (!IsValidBaselineId(p_id))
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid, "Invalid baseline ID."});
    }
    const auto path = FilePath(p_id);
    std::expected<std::string, std::string> text =
        std::unexpected(std::string{});
    {
      std::lock_guard lock{mutex_};
      std::error_code error;
      if (!std::filesystem::exists(path, error) && !error)
      {
        return std::unexpected(BaselineError{
            BaselineErrorKind::NotFound,
            "Saved baseline not found. It may have been deleted."});
      }
      text = ReadFile(path);
    }
    if (!text)
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::StorageFailed, text.error()});
    }
    if (text->size() > kMaxBaselineBytes)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::StorageFailed,
          "Saved baseline exceeds the maximum stored size limit."});
    }
    auto parsed = ParseJson(*text);
    if (!parsed || !parsed->IsObject())
    {
      return std::unexpected(BaselineError{BaselineErrorKind::StorageFailed,
                                           "Saved baseline file is damaged."});
    }
    parsed->Set("id", std::string{p_id});
    return std::move(*parsed);
  }

  // Validates and atomically persists a new baseline under
  // <data_dir>/baselines.
  [[nodiscard]] std::expected<Json, BaselineError> Save(std::string_view p_body,
                                                        double p_now)
  {
    if (p_body.empty() || p_body.size() > kMaxBaselineBytes)
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid,
                        std::format("Baseline payload must be 1..{} bytes.",
                                    kMaxBaselineBytes)});
    }
    auto parsed = ParseJson(p_body);
    if (!parsed || !parsed->IsObject())
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid,
                        "Baseline payload must be a JSON object."});
    }
    if (auto valid = ValidatePayload(*parsed); !valid)
    {
      return std::unexpected(std::move(valid.error()));
    }

    std::lock_guard lock{mutex_};
    std::error_code error;
    std::filesystem::create_directories(directory_, error);
    if (error)
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::StorageFailed,
                        std::format("Cannot create {}: {}", directory_.string(),
                                    error.message())});
    }
    if (CountFilesLocked() >= kMaxBaselines)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::LimitReached,
          std::format(
              "Baseline limit reached ({} saved baselines). Delete an older "
              "baseline before saving a new one.",
              kMaxBaselines)});
    }

    const auto id = NextId(p_now);
    parsed->Set("id", id);
    parsed->Set("schema_version", std::int64_t{1});
    parsed->Set("created_at", p_now);

    const std::string serialized = DumpJson(*parsed);
    if (serialized.size() > kMaxBaselineBytes)
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid,
                        std::format("Serialized baseline exceeds {} bytes.",
                                    kMaxBaselineBytes)});
    }
    const auto path = FilePath(id);
    if (auto written = WriteFileAtomically(path, serialized); !written)
    {
      return std::unexpected(BaselineError{BaselineErrorKind::StorageFailed,
                                           written.error().message_});
    }
    return JsonObject{{"id", id}, {"baseline", std::move(*parsed)}};
  }

  // Deletes one saved baseline by ID and syncs the directory.
  [[nodiscard]] std::expected<Json, BaselineError> Delete(std::string_view p_id)
  {
    if (!IsValidBaselineId(p_id))
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid, "Invalid baseline ID."});
    }
    std::lock_guard lock{mutex_};
    const auto path = FilePath(p_id);
    std::error_code error;
    const bool removed = std::filesystem::remove(path, error);
    if (error)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::StorageFailed,
          std::format("Cannot delete {}: {}", path.string(), error.message())});
    }
    if (!removed)
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::NotFound, "Baseline not found."});
    }
    if (auto directory = OpenWatchDirectory(path))
    {
      static_cast<void>(SyncWatchDirectory(directory->Get(), path));
    }
    return JsonObject{{"deleted", true}, {"id", std::string{p_id}}};
  }

 private:
  std::filesystem::path directory_;
  mutable std::mutex mutex_;
  std::atomic<std::uint64_t> sequence_{0};

  [[nodiscard]] std::filesystem::path FilePath(std::string_view p_id) const
  {
    return directory_ / (std::string{p_id} + ".json");
  }

  [[nodiscard]] std::string NextId(double p_now)
  {
    const auto ms = static_cast<std::uint64_t>(std::max(0.0, p_now) * 1000.0);
    const auto seq = sequence_.fetch_add(1, std::memory_order_relaxed) + 1;
    return std::format("bl-{}-{}-{}", ms,
                       static_cast<std::uint64_t>(::getpid()), seq);
  }

  [[nodiscard]] std::size_t CountFilesLocked() const
  {
    std::size_t count = 0;
    std::error_code error;
    for (std::filesystem::directory_iterator item{directory_, error}, end;
         !error && item != end && count < kMaxBaselines; item.increment(error))
    {
      const auto path = item->path();
      if (path.extension() == ".json" &&
          IsValidBaselineId(path.stem().string()))
      {
        ++count;
      }
    }
    return count;
  }

  [[nodiscard]] static std::expected<void, BaselineError> ValidatePayload(
      const Json& p_body)
  {
    const auto* name = p_body.Find("name");
    if (!name || !name->IsString() || name->AsString().empty() ||
        name->AsString().size() > kMaxBaselineNameBytes)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::Invalid,
          std::format("name must be 1..{} bytes.", kMaxBaselineNameBytes)});
    }
    const auto* target_key = p_body.Find("target_key");
    if (!target_key || !target_key->IsString() ||
        target_key->AsString().empty() ||
        target_key->AsString().size() > kMaxTargetKeyBytes)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::Invalid,
          std::format("target_key must be 1..{} bytes.", kMaxTargetKeyBytes)});
    }
    const auto* window = p_body.Find("window");
    const auto* start =
        window && window->IsObject() ? window->Find("start") : nullptr;
    const auto* end =
        window && window->IsObject() ? window->Find("end") : nullptr;
    if (!start || !start->IsNumber() || !end || !end->IsNumber() ||
        !std::isfinite(start->AsNumber()) || !std::isfinite(end->AsNumber()) ||
        start->AsNumber() < 0 || end->AsNumber() <= start->AsNumber() ||
        end->AsNumber() > 253402214400.0)
    {
      return std::unexpected(BaselineError{
          BaselineErrorKind::Invalid,
          "window requires finite 0 <= start < end <= 253402214400."});
    }
    const auto* identity = p_body.Find("identity");
    const auto* session =
        identity && identity->IsObject() ? identity->Find("session") : nullptr;
    const auto* pid =
        identity && identity->IsObject() ? identity->Find("pid") : nullptr;
    if (!session || !session->IsString() || session->AsString().empty() ||
        !pid || !pid->IsNumber() || !std::isfinite(pid->AsNumber()))
    {
      return std::unexpected(
          BaselineError{BaselineErrorKind::Invalid,
                        "identity requires session string and numeric pid."});
    }
    return {};
  }

  // Copies only the compact metadata/summary keys for GET /api/baselines list.
  [[nodiscard]] static Json SummaryObject(const Json& p_full,
                                          std::string_view p_id)
  {
    JsonObject out;
    out.emplace_back("id", std::string{p_id});
    for (const std::string_view key :
         {"schema_version", "created_at", "name", "target_key", "identity",
          "window", "user_context", "metrics", "coverage", "findings_summary"})
    {
      if (const auto* field = p_full.Find(key))
      {
        out.emplace_back(std::string{key}, *field);
      }
    }
    return out;
  }
};

}  // namespace triangulator::collector
