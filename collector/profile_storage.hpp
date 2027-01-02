#pragma once

#include <sqlite3.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <format>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "json.hpp"
#include "storage.hpp"

namespace triangulator::collector
{

inline constexpr std::size_t kMaxListedSessions = 256;
inline constexpr std::size_t kMaxSessionScanRows = 100'000;
inline constexpr std::size_t kMaxExitMatches = 1024;
inline constexpr std::size_t kMaxRollupSummaryRows = 200'000;
inline constexpr std::size_t kMaxTrackedLifetimes = 4096;
inline constexpr std::size_t kMaxReturnedThreads = 500;
inline constexpr std::size_t kMaxSummaryBuckets = 120;

[[nodiscard]] inline bool TableExists(sqlite3* p_database,
                                      std::string_view p_table)
{
  const auto columns = TableColumns(p_database, p_table);
  return columns && !columns->empty();
}

// Matches dashboard/src/lib/threads.ts `family(name)`.
[[nodiscard]] inline std::string ThreadFamily(std::string_view p_name)
{
  if (p_name.empty())
  {
    return "unnamed";
  }
  std::size_t end = p_name.size();
  while (end > 0 &&
         std::isdigit(static_cast<unsigned char>(p_name[end - 1])) != 0)
  {
    --end;
  }
  if (end < p_name.size())
  {
    while (end > 0)
    {
      const unsigned char ch = static_cast<unsigned char>(p_name[end - 1]);
      if (std::isspace(ch) != 0 || ch == '#' || ch == ':' || ch == '_' ||
          ch == '.' || ch == '-')
      {
        --end;
      }
      else
      {
        break;
      }
    }
  }
  return end > 0 ? std::string{p_name.substr(0, end)} : std::string{p_name};
}

[[nodiscard]] inline std::string ThreadRoleKey(std::string_view p_group,
                                               std::string_view p_family)
{
  if (!p_group.empty() && p_group != "ungrouped")
  {
    return std::format("{}:{}", p_group, p_family);
  }
  return std::string{p_family};
}

// Lists process sessions discovered across SQLite day files in [p_start,
// p_end]. Strictly bounded: discovers sessions via indexed session_target
// lookups and O(log N) boundary probes, and caps rollup row scans across all
// day files at kMaxSessionScanRows so multi-day queries cannot stall or time
// out. Runs on HTTP worker threads only; never modifies day files.
[[nodiscard]] inline Json ListSessions(
    const std::filesystem::path& p_directory, double p_start, double p_end,
    double p_window_s,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  struct ExitSummary
  {
    double ended_at_ = 0;
    std::string name_;
    std::string reason_;
  };
  struct SessionEntry
  {
    std::string session_;
    std::string host_;
    std::string target_;
    std::int64_t pid_ = 0;
    std::int64_t process_start_ = 0;
    std::optional<double> first_seen_;
    std::optional<double> first_ts_;
    std::optional<double> last_ts_;
    std::int64_t rollup_rows_ = 0;
    std::int64_t valid_rollups_ = 0;
    std::int64_t invalid_rollups_ = 0;
    std::int64_t samples_ = 0;
    double expected_samples_ = 0;
    std::int64_t thread_lifetimes_ = 0;
    std::int64_t resource_samples_ = 0;
    std::optional<std::int64_t> peak_rss_bytes_;
    bool has_pipeline_ = false;
  };

  std::map<std::string, SessionEntry> sessions;
  std::set<std::tuple<std::string, std::int64_t, std::int64_t>> seen_lifetimes;
  std::map<std::pair<std::int64_t, std::int64_t>, ExitSummary> exits;
  bool read_error = false;
  bool truncated = false;
  bool rollup_scan_truncated = false;
  bool pipeline_scan_truncated = false;
  std::optional<double> min_rollup_ts_scanned;
  std::optional<double> min_pipeline_ts_scanned;
  std::size_t scanned_rows = 0;
  std::size_t resource_scanned = 0;
  std::size_t pipeline_scanned = 0;

  const auto touch = [&](std::string_view p_session) -> SessionEntry&
  {
    auto [iterator, inserted] =
        sessions.try_emplace(std::string{p_session}, SessionEntry{});
    if (inserted)
    {
      iterator->second.session_ = std::string{p_session};
    }
    return iterator->second;
  };
  const auto update_bounds =
      [](SessionEntry& p_entry, double p_first, double p_last)
  {
    p_entry.first_ts_ =
        p_entry.first_ts_ ? std::min(*p_entry.first_ts_, p_first) : p_first;
    p_entry.last_ts_ =
        p_entry.last_ts_ ? std::max(*p_entry.last_ts_, p_last) : p_last;
  };
  const auto check_step = [&](int p_status)
  {
    if (p_status != SQLITE_ROW && p_status != SQLITE_DONE)
    {
      read_error = true;
    }
  };

  const auto first_day = DayName(UtcDay(p_start));
  const auto last_day = DayName(UtcDay(p_end));
  // Visit newest day files first so if the global row budget is reached on a
  // multi-day retention window, the most recent sessions get full detail.
  auto files = DayFiles(p_directory);
  std::ranges::reverse(files);

  for (const auto& path : files)
  {
    const auto stem = path.stem().string();
    if (stem < first_day || stem > last_day)
    {
      continue;
    }
    auto database = OpenDatabase(path, true);
    if (!database)
    {
      read_error = true;
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    const bool mapped = HasTargetMappings(database->get());
    std::vector<std::string> day_sessions;
    std::set<std::string> all_mapped_sessions;
    std::set<std::string> allowed_sessions;
    const bool allow_unmapped = !p_target || (p_target->id_ == "default" &&
                                              p_target->include_unmapped_);

    if (mapped)
    {
      if (auto statement = Prepare(
              database->get(),
              "SELECT session, host, target, pid, process_start, first_seen "
              "FROM session_target ORDER BY first_seen DESC LIMIT 4096"))
      {
        int status = SQLITE_ROW;
        while ((status = ::sqlite3_step(statement->get())) == SQLITE_ROW)
        {
          const auto sid = ColumnText(statement->get(), 0);
          if (sid.empty())
          {
            continue;
          }
          all_mapped_sessions.insert(sid);
          const auto host = ColumnText(statement->get(), 1);
          const auto target = ColumnText(statement->get(), 2);
          const bool matches =
              !p_target ||
              ((host == p_target->host_ || host == p_target->legacy_host_) &&
               target == p_target->id_);
          if (!matches)
          {
            continue;
          }
          allowed_sessions.insert(sid);
          if (day_sessions.size() < kMaxListedSessions * 2)
          {
            day_sessions.push_back(sid);
          }
          auto& entry = touch(sid);
          if (entry.host_.empty())
          {
            entry.host_ = host;
          }
          if (entry.target_.empty())
          {
            entry.target_ = target;
          }
          if (entry.pid_ == 0)
          {
            entry.pid_ = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 3));
          }
          if (entry.process_start_ == 0)
          {
            entry.process_start_ = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 4));
          }
          const double seen = ::sqlite3_column_double(statement->get(), 5);
          entry.first_seen_ =
              entry.first_seen_ ? std::min(*entry.first_seen_, seen) : seen;
        }
        check_step(status);
      }
      else
      {
        read_error = true;
      }
    }

    const auto session_allowed = [&](const std::string& p_sid) -> bool
    {
      if (!p_target)
      {
        return true;
      }
      if (!mapped)
      {
        return allow_unmapped;
      }
      if (allowed_sessions.contains(p_sid))
      {
        return true;
      }
      return allow_unmapped && !all_mapped_sessions.contains(p_sid);
    };

    const bool has_rollups = TableExists(database->get(), "thread_rollup");
    const bool has_resources = TableExists(database->get(), "resource_sample");

    // Probe O(log N) exact [first_ts, last_ts] from resource_sample using its
    // PRIMARY KEY(session, sequence) index (zero temp B-tree), so older
    // sessions keep accurate bounds even when the rollup detail scan caps out.
    if (has_resources && !day_sessions.empty())
    {
      auto first_stmt =
          Prepare(database->get(),
                  "SELECT ts FROM resource_sample WHERE session=? "
                  "ORDER BY sequence ASC LIMIT 1");
      auto last_stmt = Prepare(database->get(),
                               "SELECT ts FROM resource_sample WHERE session=? "
                               "ORDER BY sequence DESC LIMIT 1");
      if (first_stmt && last_stmt)
      {
        for (const auto& sid : day_sessions)
        {
          auto found = sessions.find(sid);
          if (found == sessions.end())
          {
            continue;
          }
          Binder bf{first_stmt->get()};
          bf.Add(sid);
          int st = ::sqlite3_step(first_stmt->get());
          if (st == SQLITE_ROW)
          {
            const double ts = ::sqlite3_column_double(first_stmt->get(), 0);
            if (ts >= p_start && ts <= p_end)
            {
              update_bounds(found->second, ts, ts);
            }
          }
          else
          {
            check_step(st);
          }
          ::sqlite3_reset(first_stmt->get());

          Binder bl{last_stmt->get()};
          bl.Add(sid);
          st = ::sqlite3_step(last_stmt->get());
          if (st == SQLITE_ROW)
          {
            const double ts = ::sqlite3_column_double(last_stmt->get(), 0);
            if (ts >= p_start && ts <= p_end)
            {
              update_bounds(found->second, ts, ts);
            }
          }
          else
          {
            check_step(st);
          }
          ::sqlite3_reset(last_stmt->get());
        }
      }
      else
      {
        read_error = true;
      }
    }

    // Bounded rollup detail scan across all day files (<= kMaxSessionScanRows).
    // Uses PRIMARY KEY(ts, session, tid, generation) in reverse with zero temp
    // B-tree and filters target sessions in C++ so SQLite never falls back to
    // sorting an entire day's session rows.
    if (has_rollups)
    {
      if (scanned_rows >= kMaxSessionScanRows)
      {
        truncated = true;
        rollup_scan_truncated = true;
      }
      else
      {
        const std::size_t budget = kMaxSessionScanRows - scanned_rows;
        if (auto statement = Prepare(
                database->get(),
                "SELECT session, ts, tid, generation, valid, samples, "
                "expected_samples FROM thread_rollup WHERE ts>=? AND ts<=? "
                "ORDER BY ts DESC LIMIT ?"))
        {
          Binder binder{statement->get()};
          binder.Add(p_start).Add(p_end).Add(
              static_cast<std::int64_t>(budget + 1));
          int status = SQLITE_ROW;
          while ((status = ::sqlite3_step(statement->get())) == SQLITE_ROW)
          {
            if (scanned_rows >= kMaxSessionScanRows)
            {
              truncated = true;
              rollup_scan_truncated = true;
              break;
            }
            ++scanned_rows;
            const double ts = ::sqlite3_column_double(statement->get(), 1);
            min_rollup_ts_scanned = min_rollup_ts_scanned
                                        ? std::min(*min_rollup_ts_scanned, ts)
                                        : ts;
            const auto sid = ColumnText(statement->get(), 0);
            if (sid.empty() || !session_allowed(sid))
            {
              continue;
            }
            auto& entry = touch(sid);
            update_bounds(entry, ts, ts);
            const auto tid = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 2));
            const auto gen = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 3));
            const bool valid = ::sqlite3_column_int64(statement->get(), 4) == 1;
            ++entry.rollup_rows_;
            if (valid)
            {
              ++entry.valid_rollups_;
            }
            else
            {
              ++entry.invalid_rollups_;
            }
            entry.samples_ += static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 5));
            entry.expected_samples_ +=
                ::sqlite3_column_double(statement->get(), 6);
            if (seen_lifetimes.emplace(sid, tid, gen).second)
            {
              ++entry.thread_lifetimes_;
            }
          }
          check_step(status);
        }
        else
        {
          read_error = true;
        }
      }
    }

    // Bounded resource detail scan using resource_time(ts) in reverse with
    // zero temp B-tree; target filtering runs in C++.
    if (has_resources)
    {
      if (resource_scanned >= kMaxSessionScanRows)
      {
        truncated = true;
      }
      else if (auto statement = Prepare(
                   database->get(),
                   "SELECT session, ts, rss_bytes, pid FROM resource_sample "
                   "WHERE ts>=? AND ts<=? ORDER BY ts DESC LIMIT ?"))
      {
        const std::size_t res_budget = kMaxSessionScanRows - resource_scanned;
        Binder binder{statement->get()};
        binder.Add(p_start).Add(p_end).Add(
            static_cast<std::int64_t>(res_budget + 1));
        int status = SQLITE_ROW;
        while ((status = ::sqlite3_step(statement->get())) == SQLITE_ROW)
        {
          if (resource_scanned >= kMaxSessionScanRows)
          {
            truncated = true;
            break;
          }
          ++resource_scanned;
          const auto sid = ColumnText(statement->get(), 0);
          if (sid.empty() || !session_allowed(sid))
          {
            continue;
          }
          auto& entry = touch(sid);
          const double ts = ::sqlite3_column_double(statement->get(), 1);
          update_bounds(entry, ts, ts);
          ++entry.resource_samples_;
          if (::sqlite3_column_type(statement->get(), 2) != SQLITE_NULL)
          {
            const auto rss = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 2));
            entry.peak_rss_bytes_ = entry.peak_rss_bytes_
                                        ? std::max(*entry.peak_rss_bytes_, rss)
                                        : rss;
          }
          if (entry.pid_ == 0 &&
              ::sqlite3_column_type(statement->get(), 3) != SQLITE_NULL)
          {
            entry.pid_ = static_cast<std::int64_t>(
                ::sqlite3_column_int64(statement->get(), 3));
          }
        }
        check_step(status);
      }
      else
      {
        read_error = true;
      }
    }

    if (TableExists(database->get(), "pipeline_stage_sample"))
    {
      if (pipeline_scanned >= kMaxSessionScanRows)
      {
        truncated = true;
        pipeline_scan_truncated = true;
      }
      else if (auto statement =
                   Prepare(database->get(),
                           "SELECT session, ts FROM pipeline_stage_sample "
                           "WHERE ts>=? AND ts<=? ORDER BY ts DESC LIMIT ?"))
      {
        const std::size_t pipe_budget = kMaxSessionScanRows - pipeline_scanned;
        Binder binder{statement->get()};
        binder.Add(p_start).Add(p_end).Add(
            static_cast<std::int64_t>(pipe_budget + 1));
        int status = SQLITE_ROW;
        while ((status = ::sqlite3_step(statement->get())) == SQLITE_ROW)
        {
          if (pipeline_scanned >= kMaxSessionScanRows)
          {
            truncated = true;
            pipeline_scan_truncated = true;
            break;
          }
          ++pipeline_scanned;
          const double ts = ::sqlite3_column_double(statement->get(), 1);
          min_pipeline_ts_scanned = min_pipeline_ts_scanned
                                        ? std::min(*min_pipeline_ts_scanned, ts)
                                        : ts;
          const auto sid = ColumnText(statement->get(), 0);
          if (!sid.empty() && session_allowed(sid))
          {
            touch(sid).has_pipeline_ = true;
          }
        }
        check_step(status);
      }
      else
      {
        read_error = true;
      }
    }

    if (TableExists(database->get(), "process_exit") &&
        exits.size() < kMaxExitMatches)
    {
      if (auto statement = Prepare(
              database->get(),
              "SELECT ts, pid, process_start, name, reason FROM process_exit "
              "WHERE ts>=? AND ts<=? ORDER BY ts DESC LIMIT ?"))
      {
        Binder binder{statement->get()};
        binder.Add(p_start).Add(p_end).Add(
            static_cast<std::int64_t>(kMaxExitMatches - exits.size()));
        int status = SQLITE_ROW;
        while ((status = ::sqlite3_step(statement->get())) == SQLITE_ROW)
        {
          const auto pid = static_cast<std::int64_t>(
              ::sqlite3_column_int64(statement->get(), 1));
          const auto proc_start = static_cast<std::int64_t>(
              ::sqlite3_column_int64(statement->get(), 2));
          exits.try_emplace(
              std::pair{pid, proc_start},
              ExitSummary{::sqlite3_column_double(statement->get(), 0),
                          ColumnText(statement->get(), 3),
                          ColumnText(statement->get(), 4)});
        }
        check_step(status);
      }
      else
      {
        read_error = true;
      }
    }
  }

  // Keep only sessions that actually had observations in [p_start, p_end], or
  // whose first_seen falls inside [p_start, p_end].
  std::vector<const SessionEntry*> active;
  active.reserve(sessions.size());
  for (const auto& [sid, entry] : sessions)
  {
    const bool observed = entry.rollup_rows_ > 0 ||
                          entry.resource_samples_ > 0 || entry.has_pipeline_ ||
                          entry.first_ts_.has_value();
    const bool seen_in_range = entry.first_seen_ &&
                               *entry.first_seen_ >= p_start &&
                               *entry.first_seen_ <= p_end;
    if (observed || seen_in_range)
    {
      active.push_back(&entry);
    }
  }
  const auto sort_key = [](const SessionEntry* p_entry)
  {
    return std::pair{
        p_entry->last_ts_.value_or(p_entry->first_seen_.value_or(0)),
        p_entry->session_};
  };
  std::ranges::sort(active,
                    [&](const SessionEntry* p_left, const SessionEntry* p_right)
                    {
                      return sort_key(p_left) > sort_key(p_right);
                    });
  if (active.size() > kMaxListedSessions)
  {
    active.resize(kMaxListedSessions);
    truncated = true;
  }

  JsonArray out;
  out.reserve(active.size());
  for (const auto* entry : active)
  {
    Json exit_json{nullptr};
    if (entry->pid_ > 0 && entry->process_start_ > 0)
    {
      if (const auto found =
              exits.find(std::pair{entry->pid_, entry->process_start_});
          found != exits.end())
      {
        exit_json = JsonObject{{"ended_at", found->second.ended_at_},
                               {"name", found->second.name_},
                               {"reason", found->second.reason_}};
      }
    }
    const std::string target_key =
        !entry->host_.empty() && !entry->target_.empty()
            ? entry->host_ + "/" + entry->target_
            : std::string{};
    const bool detail_truncated =
        rollup_scan_truncated && (!entry->first_ts_ || !min_rollup_ts_scanned ||
                                  *entry->first_ts_ <= *min_rollup_ts_scanned ||
                                  entry->rollup_rows_ == 0);
    const bool rollup_unscanned = detail_truncated && entry->rollup_rows_ == 0;
    const bool pipe_unknown = !entry->has_pipeline_ &&
                              pipeline_scan_truncated &&
                              (!entry->first_ts_ || !min_pipeline_ts_scanned ||
                               *entry->first_ts_ <= *min_pipeline_ts_scanned);
    out.emplace_back(JsonObject{
        {"session", entry->session_},
        {"host", entry->host_},
        {"target", entry->target_},
        {"target_key", target_key},
        {"pid", entry->pid_},
        {"process_start", entry->process_start_},
        {"first_seen", Json(entry->first_seen_)},
        {"first_ts", Json(entry->first_ts_)},
        {"last_ts", Json(entry->last_ts_)},
        {"detail_truncated", detail_truncated},
        {"rollup_rows",
         rollup_unscanned ? Json(nullptr) : Json(entry->rollup_rows_)},
        {"valid_rollups",
         rollup_unscanned ? Json(nullptr) : Json(entry->valid_rollups_)},
        {"invalid_rollups",
         rollup_unscanned ? Json(nullptr) : Json(entry->invalid_rollups_)},
        {"samples", entry->samples_},
        {"expected_samples", entry->expected_samples_},
        {"thread_lifetimes",
         rollup_unscanned ? Json(nullptr) : Json(entry->thread_lifetimes_)},
        {"resource_samples", entry->resource_samples_},
        {"peak_rss_bytes", Json(entry->peak_rss_bytes_)},
        {"has_pipeline",
         pipe_unknown ? Json(nullptr) : Json(entry->has_pipeline_)},
        {"exit", std::move(exit_json)}});
  }
  return JsonObject{{"sessions", std::move(out)},
                    {"window_s", p_window_s},
                    {"rows_scanned", static_cast<std::int64_t>(scanned_rows)},
                    {"truncated", truncated},
                    {"read_error", read_error}};
}

// Bounded full-window thread_rollup aggregation across day files for
// [p_start, p_end). Discovers short-lived workers between replay snapshots,
// preserves (session, tid, generation) isolation, excludes invalid rows from
// means while reporting them, aggregates thread roles per timestamp (never
// summing sequential non-overlapping lifetimes), and builds elapsed-time
// buckets for run overlays.
[[nodiscard]] inline Json RollupSummary(
    const std::filesystem::path& p_directory, double p_start, double p_end,
    double p_window_s, std::optional<std::string_view> p_session,
    std::size_t p_thread_limit, std::size_t p_bucket_count,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  struct MetricStat
  {
    double sum_ = 0;
    double peak_ = 0;
    double peak_ts_ = 0;
    std::int64_t n_ = 0;

    void Add(double p_value, double p_ts) noexcept
    {
      sum_ += p_value;
      if (n_ == 0 || p_value > peak_)
      {
        peak_ = p_value;
        peak_ts_ = p_ts;
      }
      ++n_;
    }

    [[nodiscard]] Json ToJson() const
    {
      if (n_ == 0)
      {
        return Json(nullptr);
      }
      return JsonObject{{"mean", sum_ / static_cast<double>(n_)},
                        {"peak", peak_},
                        {"at", peak_ts_},
                        {"n", n_}};
    }

    [[nodiscard]] Json ToJsonOver(std::int64_t p_total_n) const
    {
      if (n_ == 0 || p_total_n <= 0)
      {
        return Json(nullptr);
      }
      const auto denom = static_cast<double>(std::max(n_, p_total_n));
      return JsonObject{
          {"mean", sum_ / denom}, {"peak", peak_}, {"at", peak_ts_}, {"n", n_}};
    }
  };

  struct ThreadAgg
  {
    std::int64_t tid_ = 0;
    std::int64_t generation_ = 0;
    std::string name_;
    std::string group_;
    double first_ts_ = 0;
    double last_ts_ = 0;
    std::int64_t valid_rows_ = 0;
    std::int64_t invalid_rows_ = 0;
    std::int64_t samples_ = 0;
    double expected_samples_ = 0;
    MetricStat cpu_pct_;
    MetricStat user_pct_;
    MetricStat system_pct_;
    MetricStat run_delay_pct_;
    MetricStat read_bps_;
    MetricStat write_bps_;
    MetricStat timeslices_per_s_;
    MetricStat voluntary_switches_per_s_;
    MetricStat major_faults_per_s_;
    std::int64_t timeslices_total_ = 0;
    std::int64_t voluntary_switches_total_ = 0;
    std::int64_t major_faults_total_ = 0;
    std::map<std::string, std::int64_t> states_;
  };

  struct GroupAgg
  {
    std::string role_;
    std::string group_;
    std::string family_;
    std::set<std::pair<std::int64_t, std::int64_t>> lifetimes_;
    std::int64_t valid_rows_ = 0;
    std::int64_t invalid_rows_ = 0;
    MetricStat cpu_pct_;
    MetricStat user_pct_;
    MetricStat system_pct_;
    MetricStat run_delay_pct_;
    MetricStat read_bps_;
    MetricStat write_bps_;
    MetricStat timeslices_per_s_;
    MetricStat voluntary_switches_per_s_;
    MetricStat major_faults_per_s_;
    std::int64_t timeslices_total_ = 0;
    std::int64_t voluntary_switches_total_ = 0;
    std::int64_t major_faults_total_ = 0;
  };

  struct BucketAgg
  {
    std::int64_t valid_timestamps_ = 0;
    std::int64_t valid_rows_ = 0;
    std::int64_t invalid_rows_ = 0;
    std::int64_t max_active_threads_ = 0;
    double cpu_sum_ = 0;
    std::int64_t cpu_n_ = 0;
    double user_sum_ = 0;
    std::int64_t user_n_ = 0;
    double system_sum_ = 0;
    std::int64_t system_n_ = 0;
    double run_delay_sum_ = 0;
    std::int64_t run_delay_n_ = 0;
    double read_sum_ = 0;
    std::int64_t read_n_ = 0;
    double write_sum_ = 0;
    std::int64_t write_n_ = 0;
    std::int64_t timeslices_delta_ = 0;
    std::int64_t voluntary_switches_delta_ = 0;
    std::int64_t major_faults_delta_ = 0;
  };

  struct GroupSlice
  {
    double cpu_ = 0;
    bool has_cpu_ = false;
    double user_ = 0;
    bool has_user_ = false;
    double system_ = 0;
    bool has_system_ = false;
    double run_delay_ = 0;
    bool has_run_delay_ = false;
    double read_ = 0;
    bool has_read_ = false;
    double write_ = 0;
    bool has_write_ = false;
    double timeslices_per_s_ = 0;
    bool has_timeslices_ = false;
    double voluntary_per_s_ = 0;
    bool has_voluntary_ = false;
    double major_faults_per_s_ = 0;
    bool has_major_faults_ = false;
  };

  struct TimestampSlice
  {
    bool active_ = false;
    double ts_ = 0;
    bool ambiguous_ = false;
    std::int64_t valid_rows_ = 0;
    std::int64_t invalid_rows_ = 0;
    std::int64_t active_threads_ = 0;
    std::map<std::int64_t, std::int64_t> seen_tid_gen_;
    GroupSlice total_;
    std::int64_t timeslices_delta_ = 0;
    std::int64_t voluntary_delta_ = 0;
    std::int64_t major_faults_delta_ = 0;
    std::map<std::string, GroupSlice> roles_;
  };

  struct SessionAgg
  {
    std::string session_;
    std::string host_;
    std::string target_;
    std::int64_t pid_ = 0;
    std::int64_t process_start_ = 0;
    std::optional<double> first_ts_;
    std::optional<double> last_ts_;
    std::int64_t valid_rows_ = 0;
    std::int64_t invalid_rows_ = 0;
    std::int64_t samples_ = 0;
    double expected_samples_ = 0;
    std::int64_t observed_timestamps_ = 0;
    std::int64_t excluded_transition_timestamps_ = 0;
    std::int64_t timeslices_total_ = 0;
    std::int64_t voluntary_switches_total_ = 0;
    std::int64_t major_faults_total_ = 0;
    bool discovery_capped_ = false;
    std::int64_t dropped_lifetimes_ = 0;
    MetricStat cpu_pct_;
    MetricStat user_pct_;
    MetricStat system_pct_;
    MetricStat run_delay_pct_;
    MetricStat read_bps_;
    MetricStat write_bps_;
    MetricStat timeslices_per_s_;
    MetricStat voluntary_switches_per_s_;
    MetricStat major_faults_per_s_;
    std::map<std::pair<std::int64_t, std::int64_t>, ThreadAgg> threads_;
    std::map<std::string, GroupAgg> groups_;
    std::map<std::int64_t, BucketAgg> series_;
    TimestampSlice current_;
  };

  const std::size_t thread_limit =
      std::clamp<std::size_t>(p_thread_limit, 1, kMaxReturnedThreads);
  const std::size_t bucket_count =
      std::clamp<std::size_t>(p_bucket_count, 1, kMaxSummaryBuckets);
  const double span_s = std::max(p_end - p_start, 1e-6);
  const double bucket_s =
      std::max(p_window_s, span_s / static_cast<double>(bucket_count));
  const double rate_window_s = std::max(p_window_s, 1e-6);

  std::map<std::string, SessionAgg> sessions;
  std::size_t rows_read = 0;
  bool truncated = false;
  bool read_error = false;

  const auto flush_slice = [&](SessionAgg& p_agg)
  {
    auto& slice = p_agg.current_;
    if (!slice.active_)
    {
      return;
    }
    const auto bucket_idx = std::clamp<std::int64_t>(
        static_cast<std::int64_t>(std::floor((slice.ts_ - p_start) / bucket_s)),
        0, static_cast<std::int64_t>(bucket_count) - 1);
    auto& bucket = p_agg.series_[bucket_idx];
    bucket.valid_rows_ += slice.valid_rows_;
    bucket.invalid_rows_ += slice.invalid_rows_;
    if (slice.ambiguous_)
    {
      ++p_agg.excluded_transition_timestamps_;
    }
    else if (slice.valid_rows_ > 0)
    {
      ++p_agg.observed_timestamps_;
      ++bucket.valid_timestamps_;
      bucket.max_active_threads_ =
          std::max(bucket.max_active_threads_, slice.active_threads_);
      const auto& t = slice.total_;
      if (t.has_cpu_)
      {
        p_agg.cpu_pct_.Add(t.cpu_, slice.ts_);
        bucket.cpu_sum_ += t.cpu_;
        ++bucket.cpu_n_;
      }
      if (t.has_user_)
      {
        p_agg.user_pct_.Add(t.user_, slice.ts_);
        bucket.user_sum_ += t.user_;
        ++bucket.user_n_;
      }
      if (t.has_system_)
      {
        p_agg.system_pct_.Add(t.system_, slice.ts_);
        bucket.system_sum_ += t.system_;
        ++bucket.system_n_;
      }
      if (t.has_run_delay_)
      {
        p_agg.run_delay_pct_.Add(t.run_delay_, slice.ts_);
        bucket.run_delay_sum_ += t.run_delay_;
        ++bucket.run_delay_n_;
      }
      if (t.has_read_)
      {
        p_agg.read_bps_.Add(t.read_, slice.ts_);
        bucket.read_sum_ += t.read_;
        ++bucket.read_n_;
      }
      if (t.has_write_)
      {
        p_agg.write_bps_.Add(t.write_, slice.ts_);
        bucket.write_sum_ += t.write_;
        ++bucket.write_n_;
      }
      if (t.has_timeslices_)
      {
        p_agg.timeslices_per_s_.Add(t.timeslices_per_s_, slice.ts_);
      }
      if (t.has_voluntary_)
      {
        p_agg.voluntary_switches_per_s_.Add(t.voluntary_per_s_, slice.ts_);
      }
      if (t.has_major_faults_)
      {
        p_agg.major_faults_per_s_.Add(t.major_faults_per_s_, slice.ts_);
      }
      bucket.timeslices_delta_ += slice.timeslices_delta_;
      bucket.voluntary_switches_delta_ += slice.voluntary_delta_;
      bucket.major_faults_delta_ += slice.major_faults_delta_;
      p_agg.timeslices_total_ += slice.timeslices_delta_;
      p_agg.voluntary_switches_total_ += slice.voluntary_delta_;
      p_agg.major_faults_total_ += slice.major_faults_delta_;

      for (const auto& [role_key, gs] : slice.roles_)
      {
        auto& g = p_agg.groups_[role_key];
        if (gs.has_cpu_)
        {
          g.cpu_pct_.Add(gs.cpu_, slice.ts_);
        }
        if (gs.has_user_)
        {
          g.user_pct_.Add(gs.user_, slice.ts_);
        }
        if (gs.has_system_)
        {
          g.system_pct_.Add(gs.system_, slice.ts_);
        }
        if (gs.has_run_delay_)
        {
          g.run_delay_pct_.Add(gs.run_delay_, slice.ts_);
        }
        if (gs.has_read_)
        {
          g.read_bps_.Add(gs.read_, slice.ts_);
        }
        if (gs.has_write_)
        {
          g.write_bps_.Add(gs.write_, slice.ts_);
        }
        if (gs.has_timeslices_)
        {
          g.timeslices_per_s_.Add(gs.timeslices_per_s_, slice.ts_);
        }
        if (gs.has_voluntary_)
        {
          g.voluntary_switches_per_s_.Add(gs.voluntary_per_s_, slice.ts_);
        }
        if (gs.has_major_faults_)
        {
          g.major_faults_per_s_.Add(gs.major_faults_per_s_, slice.ts_);
        }
      }
    }
    slice = TimestampSlice{};
  };

  struct TargetMeta
  {
    std::string host_;
    std::string target_;
    std::int64_t pid_ = 0;
    std::int64_t process_start_ = 0;
  };
  std::map<std::string, TargetMeta> meta_by_session;

  const auto first_day = DayName(UtcDay(p_start));
  const auto last_day = DayName(UtcDay(p_end));
  for (const auto& path : DayFiles(p_directory))
  {
    const auto stem = path.stem().string();
    if (stem < first_day || stem > last_day ||
        rows_read >= kMaxRollupSummaryRows)
    {
      continue;
    }
    auto database = OpenDatabase(path, true);
    if (!database)
    {
      read_error = true;
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    const bool mapped = HasTargetMappings(database->get());
    if (mapped)
    {
      if (auto meta_stmt =
              Prepare(database->get(),
                      "SELECT session, host, target, pid, process_start FROM "
                      "session_target LIMIT 4096"))
      {
        int meta_status = SQLITE_ROW;
        while ((meta_status = ::sqlite3_step(meta_stmt->get())) == SQLITE_ROW)
        {
          const auto sid = ColumnText(meta_stmt->get(), 0);
          if (!sid.empty())
          {
            meta_by_session.try_emplace(
                sid,
                TargetMeta{ColumnText(meta_stmt->get(), 1),
                           ColumnText(meta_stmt->get(), 2),
                           static_cast<std::int64_t>(
                               ::sqlite3_column_int64(meta_stmt->get(), 3)),
                           static_cast<std::int64_t>(
                               ::sqlite3_column_int64(meta_stmt->get(), 4))});
          }
        }
        if (meta_status != SQLITE_ROW && meta_status != SQLITE_DONE)
        {
          read_error = true;
        }
      }
    }

    auto existing = TableColumns(database->get(), "thread_rollup");
    if (!existing)
    {
      read_error = true;
      continue;
    }
    if (existing->empty())
    {
      continue;
    }
    const auto col_expr = [&](std::string_view p_col) -> std::string
    {
      return std::ranges::find(*existing, p_col) != existing->end()
                 ? std::string{p_col}
                 : std::format("NULL AS {}", p_col);
    };
    const std::string sql = std::format(
        "SELECT ts, session, tid, generation, name, group_name, cpu_pct, {}, "
        "{}, run_delay_pct, timeslices_delta, {}, {}, {}, samples, "
        "expected_samples, valid, sample_counts "
        "FROM thread_rollup WHERE ts>=? AND ts<?{}{}"
        " ORDER BY ts LIMIT ?",
        col_expr("user_pct"), col_expr("system_pct"),
        col_expr("major_faults_delta"), col_expr("read_bps"),
        col_expr("write_bps"), p_session ? " AND +session=?" : "",
        p_target ? TargetPredicate(mapped) : "");
    auto statement = Prepare(database->get(), sql);
    if (!statement)
    {
      read_error = true;
      continue;
    }
    auto* query = statement->get();
    Binder binder{query};
    binder.Add(p_start).Add(p_end);
    if (p_session)
    {
      binder.Add(*p_session);
    }
    if (p_target)
    {
      BindTarget(binder, *p_target, mapped);
    }
    binder.Add(
        static_cast<std::int64_t>(kMaxRollupSummaryRows - rows_read + 1));

    const auto opt_double = [query](int p_col) -> std::optional<double>
    {
      if (::sqlite3_column_type(query, p_col) == SQLITE_NULL)
      {
        return std::nullopt;
      }
      const double value = ::sqlite3_column_double(query, p_col);
      return std::isfinite(value) ? std::optional{value} : std::nullopt;
    };
    const auto opt_int = [query](int p_col) -> std::optional<std::int64_t>
    {
      if (::sqlite3_column_type(query, p_col) == SQLITE_NULL)
      {
        return std::nullopt;
      }
      return static_cast<std::int64_t>(::sqlite3_column_int64(query, p_col));
    };

    int status = SQLITE_ROW;
    while ((status = ::sqlite3_step(query)) == SQLITE_ROW)
    {
      if (++rows_read > kMaxRollupSummaryRows)
      {
        truncated = true;
        break;
      }
      const double ts = ::sqlite3_column_double(query, 0);
      const auto sid = ColumnText(query, 1);
      if (sid.empty() || !std::isfinite(ts))
      {
        continue;
      }
      const auto tid =
          static_cast<std::int64_t>(::sqlite3_column_int64(query, 2));
      const auto generation =
          static_cast<std::int64_t>(::sqlite3_column_int64(query, 3));
      const auto name = ColumnText(query, 4);
      const auto raw_group = ColumnText(query, 5);
      const std::string group_name =
          raw_group.empty() ? std::string{"ungrouped"} : raw_group;
      const auto fam = ThreadFamily(name);
      const auto role = ThreadRoleKey(group_name, fam);
      const auto cpu = opt_double(6);
      const auto user = opt_double(7);
      const auto sys = opt_double(8);
      const auto run_delay = opt_double(9);
      const auto timeslices = opt_int(10);
      const auto major_faults = opt_int(11);
      const auto read_bps = opt_double(12);
      const auto write_bps = opt_double(13);
      const auto samples =
          static_cast<std::int64_t>(::sqlite3_column_int64(query, 14));
      const double expected = ::sqlite3_column_double(query, 15);
      const bool valid = ::sqlite3_column_int64(query, 16) == 1;
      const auto counts_text = ColumnText(query, 17);

      auto [sit, inserted] = sessions.try_emplace(sid, SessionAgg{});
      auto& agg = sit->second;
      if (inserted)
      {
        agg.session_ = sid;
        if (const auto meta = meta_by_session.find(sid);
            meta != meta_by_session.end())
        {
          agg.host_ = meta->second.host_;
          agg.target_ = meta->second.target_;
          agg.pid_ = meta->second.pid_;
          agg.process_start_ = meta->second.process_start_;
        }
      }
      agg.first_ts_ = agg.first_ts_ ? std::min(*agg.first_ts_, ts) : ts;
      agg.last_ts_ = agg.last_ts_ ? std::max(*agg.last_ts_, ts) : ts;
      agg.samples_ += samples;
      agg.expected_samples_ += std::max(0.0, expected);
      if (valid)
      {
        ++agg.valid_rows_;
      }
      else
      {
        ++agg.invalid_rows_;
      }

      if (agg.current_.active_ && std::fabs(agg.current_.ts_ - ts) > 1e-6)
      {
        flush_slice(agg);
      }
      if (!agg.current_.active_)
      {
        agg.current_.active_ = true;
        agg.current_.ts_ = ts;
      }

      auto& grp = agg.groups_[role];
      if (grp.role_.empty())
      {
        grp.role_ = role;
        grp.group_ = group_name;
        grp.family_ = fam;
      }
      if (grp.lifetimes_.size() < kMaxTrackedLifetimes)
      {
        grp.lifetimes_.emplace(tid, generation);
      }
      if (valid)
      {
        ++grp.valid_rows_;
      }
      else
      {
        ++grp.invalid_rows_;
      }

      ThreadAgg* thread_ptr = nullptr;
      const auto key = std::pair{tid, generation};
      if (const auto found = agg.threads_.find(key);
          found != agg.threads_.end())
      {
        thread_ptr = &found->second;
      }
      else if (agg.threads_.size() < kMaxTrackedLifetimes)
      {
        auto [tit, _] = agg.threads_.try_emplace(key, ThreadAgg{});
        thread_ptr = &tit->second;
        thread_ptr->tid_ = tid;
        thread_ptr->generation_ = generation;
        thread_ptr->first_ts_ = ts;
      }
      else
      {
        agg.discovery_capped_ = true;
        ++agg.dropped_lifetimes_;
      }

      if (thread_ptr != nullptr)
      {
        thread_ptr->name_ = name;
        thread_ptr->group_ = group_name;
        thread_ptr->last_ts_ = std::max(thread_ptr->last_ts_, ts);
        thread_ptr->samples_ += samples;
        thread_ptr->expected_samples_ += std::max(0.0, expected);
        if (valid)
        {
          ++thread_ptr->valid_rows_;
        }
        else
        {
          ++thread_ptr->invalid_rows_;
        }
        if (!counts_text.empty())
        {
          if (const auto parsed = ParseJson(counts_text);
              parsed && parsed->IsObject())
          {
            for (const auto& [state, count] : parsed->AsObject())
            {
              if (count.IsNumber())
              {
                thread_ptr->states_[state] += count.AsInt();
              }
            }
          }
        }
      }

      if (!valid)
      {
        ++agg.current_.invalid_rows_;
        continue;
      }
      ++agg.current_.valid_rows_;
      const auto [seen_it, first_tid] =
          agg.current_.seen_tid_gen_.try_emplace(tid, generation);
      if (!first_tid && seen_it->second != generation)
      {
        agg.current_.ambiguous_ = true;
      }
      ++agg.current_.active_threads_;

      auto& gs = agg.current_.roles_[role];
      auto& tot = agg.current_.total_;
      const auto add_metric =
          [&](std::optional<double> p_val, double& p_tot_acc, bool& p_tot_has,
              double& p_grp_acc, bool& p_grp_has, MetricStat* p_thread_stat)
      {
        if (!p_val)
        {
          return;
        }
        p_tot_acc += *p_val;
        p_tot_has = true;
        p_grp_acc += *p_val;
        p_grp_has = true;
        if (p_thread_stat != nullptr)
        {
          p_thread_stat->Add(*p_val, ts);
        }
      };

      add_metric(cpu, tot.cpu_, tot.has_cpu_, gs.cpu_, gs.has_cpu_,
                 thread_ptr ? &thread_ptr->cpu_pct_ : nullptr);
      add_metric(user, tot.user_, tot.has_user_, gs.user_, gs.has_user_,
                 thread_ptr ? &thread_ptr->user_pct_ : nullptr);
      add_metric(sys, tot.system_, tot.has_system_, gs.system_, gs.has_system_,
                 thread_ptr ? &thread_ptr->system_pct_ : nullptr);
      add_metric(run_delay, tot.run_delay_, tot.has_run_delay_, gs.run_delay_,
                 gs.has_run_delay_,
                 thread_ptr ? &thread_ptr->run_delay_pct_ : nullptr);
      add_metric(read_bps, tot.read_, tot.has_read_, gs.read_, gs.has_read_,
                 thread_ptr ? &thread_ptr->read_bps_ : nullptr);
      add_metric(write_bps, tot.write_, tot.has_write_, gs.write_,
                 gs.has_write_, thread_ptr ? &thread_ptr->write_bps_ : nullptr);

      if (timeslices && *timeslices >= 0)
      {
        const double rate = static_cast<double>(*timeslices) / rate_window_s;
        if (run_delay.has_value())
        {
          tot.timeslices_per_s_ += rate;
          tot.has_timeslices_ = true;
          gs.timeslices_per_s_ += rate;
          gs.has_timeslices_ = true;
          agg.current_.timeslices_delta_ += *timeslices;
          grp.timeslices_total_ += *timeslices;
          if (thread_ptr != nullptr)
          {
            thread_ptr->timeslices_total_ += *timeslices;
            thread_ptr->timeslices_per_s_.Add(rate, ts);
          }
        }
        else
        {
          tot.voluntary_per_s_ += rate;
          tot.has_voluntary_ = true;
          gs.voluntary_per_s_ += rate;
          gs.has_voluntary_ = true;
          agg.current_.voluntary_delta_ += *timeslices;
          grp.voluntary_switches_total_ += *timeslices;
          if (thread_ptr != nullptr)
          {
            thread_ptr->voluntary_switches_total_ += *timeslices;
            thread_ptr->voluntary_switches_per_s_.Add(rate, ts);
          }
        }
      }
      if (major_faults && *major_faults >= 0)
      {
        const double rate = static_cast<double>(*major_faults) / rate_window_s;
        tot.major_faults_per_s_ += rate;
        tot.has_major_faults_ = true;
        gs.major_faults_per_s_ += rate;
        gs.has_major_faults_ = true;
        agg.current_.major_faults_delta_ += *major_faults;
        grp.major_faults_total_ += *major_faults;
        if (thread_ptr != nullptr)
        {
          thread_ptr->major_faults_total_ += *major_faults;
          thread_ptr->major_faults_per_s_.Add(rate, ts);
        }
      }
    }
    if (status != SQLITE_ROW && status != SQLITE_DONE)
    {
      read_error = true;
    }
  }

  JsonArray sessions_json;
  for (auto& [sid, agg] : sessions)
  {
    flush_slice(agg);
    std::vector<const ThreadAgg*> ranked;
    ranked.reserve(agg.threads_.size());
    std::int64_t short_lived_count = 0;
    for (const auto& [key, thread] : agg.threads_)
    {
      if (thread.valid_rows_ == 0 && thread.invalid_rows_ > 0)
      {
        ++short_lived_count;
      }
      ranked.push_back(&thread);
    }
    std::ranges::sort(ranked,
                      [](const ThreadAgg* p_left, const ThreadAgg* p_right)
                      {
                        const double lcpu =
                            p_left->cpu_pct_.n_ > 0
                                ? p_left->cpu_pct_.sum_ /
                                      static_cast<double>(p_left->cpu_pct_.n_)
                                : -1.0;
                        const double rcpu =
                            p_right->cpu_pct_.n_ > 0
                                ? p_right->cpu_pct_.sum_ /
                                      static_cast<double>(p_right->cpu_pct_.n_)
                                : -1.0;
                        if (lcpu != rcpu)
                        {
                          return lcpu > rcpu;
                        }
                        if (p_left->samples_ != p_right->samples_)
                        {
                          return p_left->samples_ > p_right->samples_;
                        }
                        return std::pair{p_left->tid_, p_left->generation_} <
                               std::pair{p_right->tid_, p_right->generation_};
                      });
    const bool threads_truncated = ranked.size() > thread_limit;
    if (threads_truncated)
    {
      ranked.resize(thread_limit);
    }

    JsonArray threads_json;
    threads_json.reserve(ranked.size());
    for (const auto* t : ranked)
    {
      JsonArray states;
      std::vector<std::pair<std::string, std::int64_t>> sorted_states(
          t->states_.begin(), t->states_.end());
      std::ranges::sort(sorted_states,
                        [](const auto& p_a, const auto& p_b)
                        {
                          return p_a.second > p_b.second;
                        });
      for (const auto& [state, n] : sorted_states)
      {
        states.emplace_back(JsonObject{{"name", state}, {"n", n}});
      }
      threads_json.emplace_back(JsonObject{
          {"tid", t->tid_},
          {"generation", t->generation_},
          {"name", t->name_},
          {"group", t->group_},
          {"first_ts", t->first_ts_},
          {"last_ts", t->last_ts_},
          {"valid_rows", t->valid_rows_},
          {"invalid_rows", t->invalid_rows_},
          {"short_lived", t->valid_rows_ == 0 && t->invalid_rows_ > 0},
          {"samples", t->samples_},
          {"expected_samples", t->expected_samples_},
          {"timeslices_total", t->timeslices_total_},
          {"voluntary_switches_total", t->voluntary_switches_total_},
          {"major_faults_total", t->major_faults_total_},
          {"states", std::move(states)},
          {"metrics",
           JsonObject{{"cpu_pct", t->cpu_pct_.ToJson()},
                      {"user_pct", t->user_pct_.ToJson()},
                      {"system_pct", t->system_pct_.ToJson()},
                      {"run_delay_pct", t->run_delay_pct_.ToJson()},
                      {"timeslices_per_s", t->timeslices_per_s_.ToJson()},
                      {"voluntary_switches_per_s",
                       t->voluntary_switches_per_s_.ToJson()},
                      {"major_faults_per_s", t->major_faults_per_s_.ToJson()},
                      {"read_bps", t->read_bps_.ToJson()},
                      {"write_bps", t->write_bps_.ToJson()}}}});
    }

    JsonArray groups_json;
    for (const auto& [role_key, g] : agg.groups_)
    {
      groups_json.emplace_back(JsonObject{
          {"role", role_key},
          {"group", g.group_},
          {"family", g.family_},
          {"thread_lifetimes", static_cast<std::int64_t>(g.lifetimes_.size())},
          {"valid_rows", g.valid_rows_},
          {"invalid_rows", g.invalid_rows_},
          {"timeslices_total", g.timeslices_total_},
          {"voluntary_switches_total", g.voluntary_switches_total_},
          {"major_faults_total", g.major_faults_total_},
          {"metrics",
           JsonObject{
               {"cpu_pct", g.cpu_pct_.ToJsonOver(agg.cpu_pct_.n_)},
               {"user_pct", g.user_pct_.ToJsonOver(agg.user_pct_.n_)},
               {"system_pct", g.system_pct_.ToJsonOver(agg.system_pct_.n_)},
               {"run_delay_pct",
                g.run_delay_pct_.ToJsonOver(agg.run_delay_pct_.n_)},
               {"timeslices_per_s",
                g.timeslices_per_s_.ToJsonOver(agg.timeslices_per_s_.n_)},
               {"voluntary_switches_per_s",
                g.voluntary_switches_per_s_.ToJsonOver(
                    agg.voluntary_switches_per_s_.n_)},
               {"major_faults_per_s",
                g.major_faults_per_s_.ToJsonOver(agg.major_faults_per_s_.n_)},
               {"read_bps", g.read_bps_.ToJsonOver(agg.read_bps_.n_)},
               {"write_bps", g.write_bps_.ToJsonOver(agg.write_bps_.n_)}}}});
    }

    JsonArray series_json;
    for (const auto& [idx, b] : agg.series_)
    {
      const auto avg_or_null = [](double p_sum, std::int64_t p_n) -> Json
      {
        return p_n > 0 ? Json(p_sum / static_cast<double>(p_n)) : Json(nullptr);
      };
      series_json.emplace_back(JsonObject{
          {"ts", p_start + static_cast<double>(idx) * bucket_s},
          {"elapsed_s", static_cast<double>(idx) * bucket_s},
          {"bucket_s", bucket_s},
          {"valid_timestamps", b.valid_timestamps_},
          {"valid_rows", b.valid_rows_},
          {"invalid_rows", b.invalid_rows_},
          {"max_active_threads", b.max_active_threads_},
          {"cpu_pct", avg_or_null(b.cpu_sum_, b.cpu_n_)},
          {"user_pct", avg_or_null(b.user_sum_, b.user_n_)},
          {"system_pct", avg_or_null(b.system_sum_, b.system_n_)},
          {"run_delay_pct", avg_or_null(b.run_delay_sum_, b.run_delay_n_)},
          {"read_bps", avg_or_null(b.read_sum_, b.read_n_)},
          {"write_bps", avg_or_null(b.write_sum_, b.write_n_)},
          {"timeslices_delta", b.timeslices_delta_},
          {"voluntary_switches_delta", b.voluntary_switches_delta_},
          {"major_faults_delta", b.major_faults_delta_}});
    }

    const double missing_samples = std::max(
        0.0, agg.expected_samples_ - static_cast<double>(agg.samples_));
    sessions_json.emplace_back(JsonObject{
        {"session", agg.session_},
        {"host", agg.host_},
        {"target", agg.target_},
        {"pid", agg.pid_},
        {"process_start", agg.process_start_},
        {"first_ts", Json(agg.first_ts_)},
        {"last_ts", Json(agg.last_ts_)},
        {"window_s", p_window_s},
        {"observed_timestamps", agg.observed_timestamps_},
        {"observed_duration_s",
         static_cast<double>(agg.observed_timestamps_) * p_window_s},
        {"excluded_transition_timestamps", agg.excluded_transition_timestamps_},
        {"valid_rows", agg.valid_rows_},
        {"invalid_rows", agg.invalid_rows_},
        {"samples", agg.samples_},
        {"expected_samples", agg.expected_samples_},
        {"missing_samples", missing_samples},
        {"timeslices_total", agg.timeslices_total_},
        {"voluntary_switches_total", agg.voluntary_switches_total_},
        {"major_faults_total", agg.major_faults_total_},
        {"thread_lifetimes_total",
         static_cast<std::int64_t>(agg.threads_.size()) +
             agg.dropped_lifetimes_},
        {"thread_lifetimes_returned",
         static_cast<std::int64_t>(threads_json.size())},
        {"short_lived_threads", short_lived_count},
        {"threads_truncated", threads_truncated},
        {"discovery_capped", agg.discovery_capped_},
        {"totals",
         JsonObject{{"cpu_pct", agg.cpu_pct_.ToJson()},
                    {"user_pct", agg.user_pct_.ToJson()},
                    {"system_pct", agg.system_pct_.ToJson()},
                    {"run_delay_pct", agg.run_delay_pct_.ToJson()},
                    {"timeslices_per_s", agg.timeslices_per_s_.ToJson()},
                    {"voluntary_switches_per_s",
                     agg.voluntary_switches_per_s_.ToJson()},
                    {"major_faults_per_s", agg.major_faults_per_s_.ToJson()},
                    {"read_bps", agg.read_bps_.ToJson()},
                    {"write_bps", agg.write_bps_.ToJson()}}},
        {"groups", std::move(groups_json)},
        {"series", std::move(series_json)},
        {"threads", std::move(threads_json)}});
  }

  return JsonObject{{"start", p_start},
                    {"end", p_end},
                    {"window_s", p_window_s},
                    {"bucket_s", bucket_s},
                    {"rows_read", static_cast<std::int64_t>(rows_read)},
                    {"truncated", truncated},
                    {"read_error", read_error},
                    {"sessions", std::move(sessions_json)}};
}

}  // namespace triangulator::collector
