#pragma once

#include <sqlite3.h>

#include <algorithm>
#include <cassert>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <functional>
#include <iterator>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <variant>
#include <vector>

#include "../common/resource_wire.hpp"
#include "bounded.hpp"
#include "exits.hpp"
#include "json.hpp"
#include "pipeline.hpp"
#include "protocol.hpp"
#include "text.hpp"

namespace triangulator::collector
{

inline constexpr std::string_view kSchema = R"(
CREATE TABLE IF NOT EXISTS session_target (
 session TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL, target TEXT NOT NULL,
 pid INTEGER NOT NULL, process_start INTEGER NOT NULL, first_seen REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS session_target_key ON session_target(host, target);
CREATE TABLE IF NOT EXISTS thread_rollup (
 ts REAL NOT NULL, session TEXT NOT NULL, tid INTEGER NOT NULL,
 name TEXT NOT NULL, group_name TEXT NOT NULL, cpu_pct REAL,
 run_delay_pct REAL, sample_counts TEXT NOT NULL, timeslices_delta INTEGER,
 samples INTEGER NOT NULL, expected_samples REAL NOT NULL, valid INTEGER NOT NULL,
 generation INTEGER NOT NULL, read_bps REAL, write_bps REAL, major_faults_delta INTEGER,
 user_pct REAL, system_pct REAL,
 PRIMARY KEY(ts, session, tid, generation)
);
CREATE INDEX IF NOT EXISTS rollup_thread ON thread_rollup(session, tid, ts);
CREATE TABLE IF NOT EXISTS alert_event (
 id INTEGER PRIMARY KEY, ts REAL NOT NULL, rule TEXT NOT NULL,
 group_name TEXT NOT NULL, tid INTEGER NOT NULL, name TEXT NOT NULL,
 detail TEXT NOT NULL, status TEXT NOT NULL, severity TEXT NOT NULL,
 session TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raw_sample (
 ts REAL NOT NULL, session TEXT NOT NULL, tid INTEGER NOT NULL, sample TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS process_exit (
 ts REAL NOT NULL, pid INTEGER NOT NULL, process_start INTEGER NOT NULL,
 name TEXT NOT NULL, reason TEXT NOT NULL, kernel_log TEXT NOT NULL,
 messages TEXT NOT NULL, wait_status INTEGER, PRIMARY KEY(pid, process_start)
);
CREATE TABLE IF NOT EXISTS pipeline_stage_sample (
 ts REAL NOT NULL, session TEXT NOT NULL, stage_id INTEGER NOT NULL,
 parent_id INTEGER NOT NULL, is_substage INTEGER NOT NULL, name TEXT NOT NULL,
 pipeline_name TEXT NOT NULL, sla_ns INTEGER NOT NULL,
 queue_capacity INTEGER NOT NULL, enqueued_delta INTEGER NOT NULL,
 dequeued_delta INTEGER NOT NULL, exited_delta INTEGER NOT NULL,
 dropped_delta INTEGER NOT NULL, queue_depth INTEGER NOT NULL,
 max_queue_depth INTEGER NOT NULL, in_service INTEGER NOT NULL,
 ring_drops_delta INTEGER NOT NULL, sla_breaches INTEGER NOT NULL,
 wait_max_ns INTEGER NOT NULL, svc_max_ns INTEGER NOT NULL,
 wait_sum_ns INTEGER NOT NULL, svc_sum_ns INTEGER NOT NULL,
 wait_buckets BLOB NOT NULL, svc_buckets BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS pipeline_stage_ts ON pipeline_stage_sample(ts, session, stage_id);
CREATE TABLE IF NOT EXISTS pipeline_tail_span (
 ts REAL NOT NULL, session TEXT NOT NULL, stage_id INTEGER NOT NULL,
 stage_name TEXT NOT NULL, msg_id INTEGER NOT NULL, enqueue_ns INTEGER NOT NULL,
 dequeue_ns INTEGER NOT NULL, exit_ns INTEGER NOT NULL, wait_ns INTEGER NOT NULL,
 svc_ns INTEGER NOT NULL, drop_reason INTEGER NOT NULL, tid INTEGER NOT NULL,
 flags INTEGER NOT NULL, msg_type INTEGER NOT NULL, meta INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pipeline_span_ts ON pipeline_tail_span(ts, session);
)";
// The schema matches the day files the retired Python collector wrote, so
// those stay readable. This collector never writes alert_event; alerting is
// a separate program.
// Columns added after the first release; older day files gain them on open.
inline constexpr std::array<std::pair<std::string_view, std::string_view>, 5>
    kAddedRollupColumns{{{"read_bps", "REAL"},
                         {"write_bps", "REAL"},
                         {"major_faults_delta", "INTEGER"},
                         {"user_pct", "REAL"},
                         {"system_pct", "REAL"}}};

// The sample_counts column: a JSON object of state counts, such as
// {"running": 3, "futex": 2}. It has at most kMaxStates entries. Each entry
// is the quoted name, ": ", a count of at most 20 digits and ", ".
using SampleCountsText =
    FixedText<kMaxStates*(kMaxStateNameSize + 2 + 2 + 20 + 2) + 2>;

// One rollup row. It holds its own text, except the group name, which views
// the group name in the Config.
struct RollupRow
{
  double ts_{};
  FixedText<24> session_;
  std::int64_t tid_{};
  FixedText<SanitizedSize(kCommSize)> name_;
  std::string_view group_;
  std::optional<double> cpu_pct_;
  std::optional<double> run_delay_pct_;
  SampleCountsText sample_counts_;
  std::optional<std::int64_t> timeslices_delta_;
  std::int64_t samples_{};
  double expected_samples_{};
  bool valid_{};
  std::int64_t generation_{};
  std::optional<double> read_bps_;
  std::optional<double> write_bps_;
  std::optional<std::int64_t> major_faults_delta_;
  std::optional<double> user_pct_;
  std::optional<double> system_pct_;
};

// One raw sample for the raw_sample table (written only when store_raw is
// on).
struct RawRow
{
  double ts_{};
  FixedText<24> session_;
  Record record_;
};

// How a resource column combines rows into one history bucket: the
// highest value (gauges, where the peak is what an incident review needs),
// the sum (per-interval deltas and their elapsed time), the earliest
// (timestamps), or not at all (identities and text).
enum class Combine
{
  None = 0,
  Max,
  Sum,
  Min
};

struct ResourceColumn
{
  std::string_view name_;
  std::string_view type_;
  Combine combine_;
};

// The resource_sample table, one row per resource sample. Percentages are
// over the interval since the previous sample (elapsed_s); "_delta" columns
// are how much a namespace counter grew in that interval. The schema, the
// insert statement and history buckets all come from this list.
inline constexpr std::array<ResourceColumn, 64> kResourceColumns{{
    {"ts", "REAL NOT NULL", Combine::Min},
    {"session", "TEXT NOT NULL", Combine::None},
    {"sequence", "INTEGER NOT NULL", Combine::None},
    {"pid", "INTEGER NOT NULL", Combine::Max},
    {"elapsed_s", "REAL", Combine::Sum},
    {"host_cpu_some_pct", "REAL", Combine::Max},
    {"host_cpu_full_pct", "REAL", Combine::Max},
    {"host_memory_some_pct", "REAL", Combine::Max},
    {"host_memory_full_pct", "REAL", Combine::Max},
    {"host_io_some_pct", "REAL", Combine::Max},
    {"host_io_full_pct", "REAL", Combine::Max},
    {"cgroup_cpu_some_pct", "REAL", Combine::Max},
    {"cgroup_cpu_full_pct", "REAL", Combine::Max},
    {"cgroup_memory_some_pct", "REAL", Combine::Max},
    {"cgroup_memory_full_pct", "REAL", Combine::Max},
    {"cgroup_io_some_pct", "REAL", Combine::Max},
    {"cgroup_io_full_pct", "REAL", Combine::Max},
    {"fd_open", "INTEGER", Combine::Max},
    {"fd_soft_limit", "INTEGER", Combine::Max},
    {"fd_sockets", "INTEGER", Combine::Max},
    {"read_bps", "REAL", Combine::Max},
    {"write_bps", "REAL", Combine::Max},
    {"tcp_sockets", "INTEGER", Combine::Max},
    {"udp_sockets", "INTEGER", Combine::Max},
    {"unix_sockets", "INTEGER", Combine::Max},
    {"rx_queue_bytes", "INTEGER", Combine::Max},
    {"tx_queue_bytes", "INTEGER", Combine::Max},
    {"socket_drops", "INTEGER", Combine::Max},
    {"max_rx_fill_pct", "REAL", Combine::Max},
    {"max_tx_fill_pct", "REAL", Combine::Max},
    {"max_accept_fill_pct", "REAL", Combine::Max},
    {"tcp_established", "INTEGER", Combine::Max},
    {"tcp_close_wait", "INTEGER", Combine::Max},
    {"tcp_retrans_segs_delta", "INTEGER", Combine::Sum},
    {"tcp_timeouts_delta", "INTEGER", Combine::Sum},
    {"tcp_estab_resets_delta", "INTEGER", Combine::Sum},
    {"listen_overflows_delta", "INTEGER", Combine::Sum},
    {"listen_drops_delta", "INTEGER", Combine::Sum},
    {"tcp_backlog_drop_delta", "INTEGER", Combine::Sum},
    {"tcp_rcvq_drop_delta", "INTEGER", Combine::Sum},
    {"tcp_zero_window_drop_delta", "INTEGER", Combine::Sum},
    {"tcp_abort_on_memory_delta", "INTEGER", Combine::Sum},
    {"tcp_memory_pressures_delta", "INTEGER", Combine::Sum},
    {"udp_rcvbuf_errors_delta", "INTEGER", Combine::Sum},
    {"udp_sndbuf_errors_delta", "INTEGER", Combine::Sum},
    {"udp_in_errors_delta", "INTEGER", Combine::Sum},
    {"sockstat_tcp_mem", "INTEGER", Combine::Max},
    {"rss_bytes", "INTEGER", Combine::Max},
    {"vm_size_bytes", "INTEGER", Combine::Max},
    {"host_mem_available_bytes", "INTEGER", Combine::Min},
    {"host_mem_total_bytes", "INTEGER", Combine::Max},
    {"swap_bytes", "INTEGER", Combine::Max},
    {"cgroup_memory_current", "INTEGER", Combine::Max},
    {"cgroup_memory_max", "INTEGER", Combine::Max},
    {"cgroup_memory_max_events_delta", "INTEGER", Combine::Sum},
    {"cgroup_memory_oom_kill_delta", "INTEGER", Combine::Sum},
    {"cgroup_cpu_throttled_pct", "REAL", Combine::Max},
    {"cgroup_pids_current", "INTEGER", Combine::Max},
    {"if_errors_delta", "INTEGER", Combine::Sum},
    {"if_dropped_delta", "INTEGER", Combine::Sum},
    {"flags", "INTEGER NOT NULL", Combine::None},
    {"cgroup", "TEXT NOT NULL", Combine::None},
    {"sockets", "TEXT NOT NULL", Combine::None},
    {"sockets_complete", "INTEGER NOT NULL", Combine::None},
}};

// Index of a resource column. consteval, so a misspelt name fails to compile.
consteval std::size_t ResourceColumnIndex(std::string_view p_name)
{
  for (std::size_t index = 0; index < kResourceColumns.size(); ++index)
  {
    if (kResourceColumns[index].name_ == p_name)
    {
      return index;
    }
  }
  throw "unknown resource column";
}

inline constexpr std::size_t kResourceTsColumn = ResourceColumnIndex("ts");
inline constexpr std::size_t kResourceSessionColumn =
    ResourceColumnIndex("session");
inline constexpr std::size_t kResourceCgroupColumn =
    ResourceColumnIndex("cgroup");
inline constexpr std::size_t kResourceSocketsColumn =
    ResourceColumnIndex("sockets");

// A value for one numeric SQLite column: NULL, integer or real.
using SqlValue = std::variant<std::monostate, std::int64_t, double>;

// The text of the stored sockets column, a JSON array of at most
// kStoredSockets sockets. A socket that does not fit is left out.
using StoredSocketsText = FixedText<4096>;

// One resource_sample row. The numeric columns are in values_, indexed by
// ResourceColumnIndex. The three text columns (session, cgroup and sockets)
// have their own members, and their entries in values_ stay NULL.
struct ResourceRow
{
  std::array<SqlValue, kResourceColumns.size()> values_{};
  FixedText<24> session_;
  FixedText<resource_wire::kCgroupSize> cgroup_;
  StoredSocketsText sockets_;

  [[nodiscard]] SqlValue& operator[](std::size_t p_column) noexcept
  {
    return values_[p_column];
  }
  [[nodiscard]] const SqlValue& operator[](std::size_t p_column) const noexcept
  {
    return values_[p_column];
  }
};

// Where the Monitor and the ResourceMonitor send finished rows. A sink
// writes the row at once and keeps any error for its owner; the monitors
// do not look at it. They do no I/O themselves and build rows on the stack, so
// nothing waits in a buffer that could grow.
class RowSink
{
 public:
  RowSink() = default;
  RowSink(const RowSink&) = delete;
  RowSink& operator=(const RowSink&) = delete;
  virtual ~RowSink() = default;

  virtual void Rollup(const RollupRow& p_row) = 0;
  virtual void Raw(const RawRow& p_row) = 0;
  virtual void Resource(const ResourceRow& p_row) = 0;
};

[[nodiscard]] inline std::string ResourceTableSql()
{
  std::string sql = "CREATE TABLE IF NOT EXISTS resource_sample (";
  for (const auto& column : kResourceColumns)
  {
    sql += std::format("{} {}, ", column.name_, column.type_);
  }
  sql +=
      "PRIMARY KEY(session, sequence));\n"
      "CREATE INDEX IF NOT EXISTS resource_time ON resource_sample(ts);";
  return sql;
}

[[nodiscard]] inline std::string ResourceInsertSql()
{
  std::string sql = "INSERT OR REPLACE INTO resource_sample(";
  std::string values;
  for (const auto& column : kResourceColumns)
  {
    sql += std::format("{}{}", values.empty() ? "" : ",", column.name_);
    values += values.empty() ? "?" : ",?";
  }
  return sql + ") VALUES (" + values + ")";
}

// Every SQLite helper reports failure as SQLite's error message.
using SqliteResult = std::expected<void, std::string>;

struct DatabaseCloser
{
  void operator()(sqlite3* p_database) const noexcept
  {
    ::sqlite3_close_v2(p_database);
  }
};
using Database = std::unique_ptr<sqlite3, DatabaseCloser>;

struct StatementFinalizer
{
  void operator()(sqlite3_stmt* p_statement) const noexcept
  {
    ::sqlite3_finalize(p_statement);
  }
};
using Statement = std::unique_ptr<sqlite3_stmt, StatementFinalizer>;

[[nodiscard]] inline SqliteResult Check(sqlite3* p_database, int p_result)
{
  if (p_result == SQLITE_OK || p_result == SQLITE_ROW ||
      p_result == SQLITE_DONE)
  {
    return {};
  }
  return std::unexpected(std::string{::sqlite3_errmsg(p_database)});
}

[[nodiscard]] inline std::expected<Database, std::string> OpenDatabase(
    const std::filesystem::path& p_path, bool p_read_only)
{
  sqlite3* raw = nullptr;
  // Each read-only connection serves one query on one thread, so it needs no
  // mutex.
  const int flags = p_read_only ? SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX
                                : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
  const int result = ::sqlite3_open_v2(p_path.c_str(), &raw, flags, nullptr);
  // Owned before the check: sqlite3_open_v2 can return a handle on failure.
  Database database{raw};
  if (result != SQLITE_OK)
  {
    return std::unexpected(raw != nullptr
                               ? std::string{::sqlite3_errmsg(raw)}
                               : std::string{"cannot open database"});
  }
  if (p_read_only)
  {
    // A query reads its range once, in order, so pages it has passed are not
    // needed again. SQLite's default is 2 MB for each connection, in 4 KB
    // pieces that stay in the allocator after a burst of queries.
    ::sqlite3_exec(raw, "PRAGMA cache_size=-256", nullptr, nullptr, nullptr);
  }
  return database;
}

[[nodiscard]] inline SqliteResult Execute(sqlite3* p_database,
                                          std::string_view p_sql)
{
  char* message = nullptr;
  const int result = ::sqlite3_exec(p_database, std::string{p_sql}.c_str(),
                                    nullptr, nullptr, &message);
  if (result != SQLITE_OK)
  {
    std::string text = message != nullptr ? message : "sqlite error";
    ::sqlite3_free(message);
    return std::unexpected(std::move(text));
  }
  return {};
}

[[nodiscard]] inline std::expected<Statement, std::string> Prepare(
    sqlite3* p_database, std::string_view p_sql)
{
  sqlite3_stmt* raw = nullptr;
  const int result = ::sqlite3_prepare_v2(
      p_database, p_sql.data(), static_cast<int>(p_sql.size()), &raw, nullptr);
  Statement statement{raw};
  if (auto checked = Check(p_database, result); !checked)
  {
    return std::unexpected(std::move(checked.error()));
  }
  return statement;
}

// Read column names before an update or a read of an older day file.
[[nodiscard]] inline std::expected<std::vector<std::string>, std::string>
TableColumns(sqlite3* p_database, std::string_view p_table)
{
  auto info =
      Prepare(p_database, std::format("PRAGMA table_info({})", p_table));
  if (!info)
  {
    return std::unexpected(std::move(info.error()));
  }
  std::vector<std::string> columns;
  int status = SQLITE_ROW;
  while ((status = ::sqlite3_step(info->get())) == SQLITE_ROW)
  {
    columns.emplace_back(
        reinterpret_cast<const char*>(::sqlite3_column_text(info->get(), 1)));
  }
  if (auto checked = Check(p_database, status); !checked)
  {
    return std::unexpected(std::move(checked.error()));
  }
  return columns;
}

// New measurements have no value in old rows. Add nullable columns so that
// existing data stays available when the collector opens the file again.
[[nodiscard]] inline SqliteResult UpdateResourceColumns(sqlite3* p_database)
{
  auto existing = TableColumns(p_database, "resource_sample");
  if (!existing)
  {
    return std::unexpected(std::move(existing.error()));
  }
  for (const auto& column : kResourceColumns)
  {
    if (column.type_.find("NOT NULL") != std::string_view::npos ||
        std::ranges::find(*existing, column.name_) != existing->end())
    {
      continue;
    }
    if (auto added =
            Execute(p_database,
                    std::format("ALTER TABLE resource_sample ADD COLUMN {} {}",
                                column.name_, column.type_));
        !added)
    {
      return added;
    }
  }
  return {};
}

// The exit status came after the first release of process_exit; NULL in
// older rows means it was not recorded.
[[nodiscard]] inline SqliteResult UpdateExitColumns(sqlite3* p_database)
{
  auto existing = TableColumns(p_database, "process_exit");
  if (!existing)
  {
    return std::unexpected(std::move(existing.error()));
  }
  if (std::ranges::find(*existing, "wait_status") != existing->end())
  {
    return {};
  }
  return Execute(p_database,
                 "ALTER TABLE process_exit ADD COLUMN wait_status INTEGER");
}

// Binds values to parameters 1, 2, ... in order.
class Binder
{
 public:
  explicit Binder(sqlite3_stmt* p_statement) : statement_(p_statement)
  {
    ::sqlite3_reset(statement_);
    ::sqlite3_clear_bindings(statement_);
  }
  Binder& Add(double p_value)
  {
    ::sqlite3_bind_double(statement_, ++index_, p_value);
    return *this;
  }
  Binder& Add(std::int64_t p_value)
  {
    ::sqlite3_bind_int64(statement_, ++index_, p_value);
    return *this;
  }
  // The text must stay valid until the statement runs. SQLITE_STATIC makes
  // SQLite read it in place; SQLITE_TRANSIENT would copy it into memory that
  // SQLite allocates.
  Binder& Add(std::string_view p_value)
  {
    ::sqlite3_bind_text(statement_, ++index_, p_value.data(),
                        static_cast<int>(p_value.size()), SQLITE_STATIC);
    return *this;
  }
  Binder& AddBlob(std::span<const std::byte> p_value)
  {
    ::sqlite3_bind_blob(statement_, ++index_, p_value.data(),
                        static_cast<int>(p_value.size()), SQLITE_STATIC);
    return *this;
  }
  Binder& Add(const SqlValue& p_value)
  {
    if (const auto* integer = std::get_if<std::int64_t>(&p_value))
    {
      return Add(*integer);
    }
    if (const auto* real = std::get_if<double>(&p_value))
    {
      return Add(*real);
    }
    ::sqlite3_bind_null(statement_, ++index_);
    return *this;
  }
  template <typename Value>
  Binder& Add(const std::optional<Value>& p_value)
  {
    if (p_value)
    {
      return Add(*p_value);
    }
    ::sqlite3_bind_null(statement_, ++index_);
    return *this;
  }

 private:
  sqlite3_stmt* statement_;
  int index_ = 0;
};

[[nodiscard]] inline SqliteResult Run(sqlite3* p_database,
                                      sqlite3_stmt* p_statement)
{
  // Read the error message before sqlite3_reset, which starts over.
  auto result = Check(p_database, ::sqlite3_step(p_statement));
  ::sqlite3_reset(p_statement);
  return result;
}

[[nodiscard]] inline Json ColumnJson(sqlite3_stmt* p_statement, int p_column)
{
  switch (::sqlite3_column_type(p_statement, p_column))
  {
    case SQLITE_INTEGER:
      return Json(::sqlite3_column_int64(p_statement, p_column));
    case SQLITE_FLOAT:
      return Json(::sqlite3_column_double(p_statement, p_column));
    case SQLITE_TEXT:
      return Json(std::string{reinterpret_cast<const char*>(
                                  ::sqlite3_column_text(p_statement, p_column)),
                              static_cast<std::size_t>(::sqlite3_column_bytes(
                                  p_statement, p_column))});
    default:
      return Json(nullptr);
  }
}

[[nodiscard]] inline std::string ColumnText(sqlite3_stmt* p_statement,
                                            int p_column)
{
  const auto* text = ::sqlite3_column_text(p_statement, p_column);
  return text == nullptr
             ? std::string{}
             : std::string{reinterpret_cast<const char*>(text),
                           static_cast<std::size_t>(
                               ::sqlite3_column_bytes(p_statement, p_column))};
}

using Days = std::chrono::sys_days;

[[nodiscard]] inline Days UtcDay(double p_timestamp)
{
  const auto seconds = std::chrono::sys_seconds{
      std::chrono::seconds{static_cast<std::int64_t>(std::floor(p_timestamp))}};
  return std::chrono::floor<std::chrono::days>(seconds);
}

[[nodiscard]] inline std::string DayName(Days p_day)
{
  return std::format("{:%F}", p_day);
}

// Parses a YYYY-MM-DD day file stem, or nullopt for other names.
[[nodiscard]] inline std::optional<Days> ParseDay(std::string_view p_stem)
{
  if (p_stem.size() != 10 || p_stem[4] != '-' || p_stem[7] != '-')
  {
    return std::nullopt;
  }
  int year = 0;
  unsigned month = 0;
  unsigned day = 0;
  const auto* text = p_stem.data();
  if (std::from_chars(text, text + 4, year).ptr != text + 4 ||
      std::from_chars(text + 5, text + 7, month).ptr != text + 7 ||
      std::from_chars(text + 8, text + 10, day).ptr != text + 10)
  {
    return std::nullopt;
  }
  const std::chrono::year_month_day date{std::chrono::year{year},
                                         std::chrono::month{month},
                                         std::chrono::day{day}};
  if (!date.ok())
  {
    return std::nullopt;
  }
  return Days{date};
}

// Day files (????-??-??.sqlite3) in p_directory, sorted by name. A directory
// that can't be read (or stops being readable midway) gives the files found
// so far.
[[nodiscard]] inline std::vector<std::filesystem::path> DayFiles(
    const std::filesystem::path& p_directory)
{
  std::vector<std::filesystem::path> files;
  std::error_code error;
  // increment(error) rather than a range-for: operator++ throws
  // filesystem_error when reading the next entry fails.
  for (std::filesystem::directory_iterator entry{p_directory, error}, end;
       !error && entry != end; entry.increment(error))
  {
    const auto name = entry->path().filename().string();
    if (name.size() == 18 && name.ends_with(".sqlite3") && name[4] == '-' &&
        name[7] == '-')
    {
      files.push_back(entry->path());
    }
  }
  std::ranges::sort(files);
  return files;
}

class Storage
{
 public:
  [[nodiscard]] static std::expected<Storage, std::string> Create(
      std::filesystem::path p_directory, std::int64_t p_retention_days)
  {
    std::error_code error;
    std::filesystem::create_directories(p_directory, error);
    if (error)
    {
      return std::unexpected(std::format(
          "cannot create {}: {}", p_directory.string(), error.message()));
    }
    return Storage{std::move(p_directory), p_retention_days};
  }

  // Metadata is cached without allocation. Flush writes changed mappings to
  // every open day file before it commits the rows.
  void RememberTarget(std::uint64_t p_session, std::string_view p_host,
                      std::string_view p_target, std::uint32_t p_pid,
                      std::uint64_t p_start, double p_first_seen)
  {
    FixedText<24> session;
    AppendUnsigned(session, p_session);
    auto found = std::ranges::find(mappings_, session, &Mapping::session_);
    if (found == mappings_.end())
    {
      found = mappings_.begin() + static_cast<std::ptrdiff_t>(
                                      mapping_position_++ % mappings_.size());
    }
    Mapping next{session, FixedText<64>{p_host}, FixedText<32>{p_target}, p_pid,
                 p_start, p_first_seen};
    if (found->session_ == next.session_ && found->host_ == next.host_ &&
        found->target_ == next.target_ && found->pid_ == next.pid_ &&
        found->process_start_ == next.process_start_)
    {
      return;
    }
    *found = next;
    ++mapping_version_;
  }

  [[nodiscard]] SqliteResult Rollup(const RollupRow& p_row)
  {
    auto connection = Connection(p_row.ts_);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    Binder{file.rollup_.get()}
        .Add(p_row.ts_)
        .Add(p_row.session_.View())
        .Add(p_row.tid_)
        .Add(p_row.name_.View())
        .Add(p_row.group_)
        .Add(p_row.cpu_pct_)
        .Add(p_row.run_delay_pct_)
        .Add(p_row.sample_counts_.View())
        .Add(p_row.timeslices_delta_)
        .Add(p_row.samples_)
        .Add(p_row.expected_samples_)
        .Add(std::int64_t{p_row.valid_ ? 1 : 0})
        .Add(p_row.generation_)
        .Add(p_row.read_bps_)
        .Add(p_row.write_bps_)
        .Add(p_row.major_faults_delta_)
        .Add(p_row.user_pct_)
        .Add(p_row.system_pct_);
    return Run(file.database_.get(), file.rollup_.get());
  }

  [[nodiscard]] SqliteResult Raw(const RawRow& p_row)
  {
    auto connection = Connection(p_row.ts_);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    RecordJsonText sample;
    AppendRecordJson(sample, p_row.record_);
    Binder{file.raw_.get()}
        .Add(p_row.ts_)
        .Add(p_row.session_.View())
        .Add(std::int64_t{p_row.record_.tid_})
        .Add(sample.View());
    return Run(file.database_.get(), file.raw_.get());
  }

  [[nodiscard]] SqliteResult PipelineStage(const PipelineStageRow& p_row)
  {
    auto connection = Connection(p_row.ts_);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    PipelineBlob wait_blob;
    PipelineBlob svc_blob;
    Binder{file.pipeline_stage_.get()}
        .Add(p_row.ts_)
        .Add(p_row.session_.View())
        .Add(static_cast<std::int64_t>(p_row.stage_id_))
        .Add(static_cast<std::int64_t>(p_row.parent_id_))
        .Add(std::int64_t{p_row.is_substage_ ? 1 : 0})
        .Add(p_row.name_.View())
        .Add(p_row.pipeline_name_.View())
        .Add(static_cast<std::int64_t>(p_row.sla_ns_))
        .Add(static_cast<std::int64_t>(p_row.queue_capacity_))
        .Add(static_cast<std::int64_t>(p_row.enqueued_delta_))
        .Add(static_cast<std::int64_t>(p_row.dequeued_delta_))
        .Add(static_cast<std::int64_t>(p_row.exited_delta_))
        .Add(static_cast<std::int64_t>(p_row.dropped_delta_))
        .Add(static_cast<std::int64_t>(p_row.queue_depth_))
        .Add(static_cast<std::int64_t>(p_row.max_queue_depth_))
        .Add(static_cast<std::int64_t>(p_row.in_service_))
        .Add(static_cast<std::int64_t>(p_row.ring_drops_delta_))
        .Add(static_cast<std::int64_t>(p_row.sla_breaches_))
        .Add(static_cast<std::int64_t>(p_row.wait_max_ns_))
        .Add(static_cast<std::int64_t>(p_row.svc_max_ns_))
        .Add(static_cast<std::int64_t>(p_row.wait_sum_ns_))
        .Add(static_cast<std::int64_t>(p_row.svc_sum_ns_))
        .AddBlob(EncodeBuckets(p_row.wait_buckets_, wait_blob))
        .AddBlob(EncodeBuckets(p_row.svc_buckets_, svc_blob));
    return Run(file.database_.get(), file.pipeline_stage_.get());
  }

  [[nodiscard]] SqliteResult PipelineSpan(const PipelineSpanRow& p_row)
  {
    auto connection = Connection(p_row.ts_);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    Binder{file.pipeline_span_.get()}
        .Add(p_row.ts_)
        .Add(p_row.session_.View())
        .Add(static_cast<std::int64_t>(p_row.stage_id_))
        .Add(p_row.stage_name_.View())
        .Add(static_cast<std::int64_t>(p_row.msg_id_))
        .Add(static_cast<std::int64_t>(p_row.enqueue_ns_))
        .Add(static_cast<std::int64_t>(p_row.dequeue_ns_))
        .Add(static_cast<std::int64_t>(p_row.exit_ns_))
        .Add(static_cast<std::int64_t>(p_row.wait_ns_))
        .Add(static_cast<std::int64_t>(p_row.svc_ns_))
        .Add(static_cast<std::int64_t>(p_row.drop_reason_))
        .Add(static_cast<std::int64_t>(p_row.tid_))
        .Add(static_cast<std::int64_t>(p_row.flags_))
        .Add(static_cast<std::int64_t>(p_row.msg_type_))
        .Add(static_cast<std::int64_t>(p_row.meta_));
    return Run(file.database_.get(), file.pipeline_span_.get());
  }

  // One row per ended process. ts is when the sampler noticed the exit;
  // messages are the kernel log lines, one per line; wait_status is NULL
  // when the sampler could not read it.
  [[nodiscard]] SqliteResult Exit(const exit_wire::Report& p_report)
  {
    const auto ts = static_cast<double>(p_report.wall_ns_) / 1e9;
    auto connection = Connection(ts);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    FixedText<SanitizedSize(16)> name;
    const bool name_fitted =
        SanitizeInto(exit_wire::FieldText(p_report.comm_), name);
    // Sized for the longest sanitized text, so /api/live and the table show
    // the same messages.
    FixedText<SanitizedSize(kExitMessagesBytes)> messages;
    const bool messages_fitted =
        SanitizeInto(JoinedMessages(p_report).View(), messages);
    assert(name_fitted && messages_fitted);
    static_cast<void>(name_fitted);
    static_cast<void>(messages_fitted);
    Binder{file.exit_.get()}
        .Add(ts)
        .Add(std::int64_t{p_report.pid_})
        .Add(static_cast<std::int64_t>(p_report.process_start_))
        .Add(name.View())
        .Add(ExitReason(p_report))
        .Add(KernelLogName(p_report.kernel_log_))
        .Add(messages.View())
        .Add(WaitStatus(p_report));
    return Run(file.database_.get(), file.exit_.get());
  }

  [[nodiscard]] SqliteResult Resource(const ResourceRow& p_row)
  {
    const auto* ts = std::get_if<double>(&p_row[kResourceTsColumn]);
    auto connection = Connection(ts != nullptr ? *ts : 0);
    if (!connection)
    {
      return std::unexpected(std::move(connection.error()));
    }
    DayFile& file = connection->get();
    if (auto begun = Begin(file); !begun)
    {
      return begun;
    }
    Binder binder{file.resource_.get()};
    for (std::size_t column = 0; column < p_row.values_.size(); ++column)
    {
      if (column == kResourceSessionColumn)
      {
        binder.Add(p_row.session_.View());
      }
      else if (column == kResourceCgroupColumn)
      {
        binder.Add(p_row.cgroup_.View());
      }
      else if (column == kResourceSocketsColumn)
      {
        binder.Add(p_row.sockets_.View());
      }
      else
      {
        binder.Add(p_row.values_[column]);
      }
    }
    return Run(file.database_.get(), file.resource_.get());
  }

  // Commits pending rows, closes files for past days and, once a day,
  // deletes day files older than the retention period.
  [[nodiscard]] SqliteResult Flush(double p_now)
  {
    const auto today = UtcDay(p_now);
    for (auto iterator = files_.begin(); iterator != files_.end();)
    {
      if (auto mapped = PersistTargets(iterator->second); !mapped)
      {
        return mapped;
      }
      if (auto committed = Commit(iterator->second); !committed)
      {
        return committed;
      }
      if (iterator->first != today)
      {
        iterator = files_.erase(iterator);
      }
      else
      {
        ++iterator;
      }
    }
    if (last_prune_ == today)
    {
      return {};
    }
    const auto cutoff =
        today - std::chrono::days{static_cast<int>(retention_days_ - 1)};
    PruneDirectory(directory_, cutoff);
    // ReplayWriter::Prune runs only when its target records. A target that
    // stopped or was renamed would keep its expired recordings forever.
    PruneDirectory(directory_ / "replay", cutoff);
    PruneTargetReplays(directory_ / "targets", cutoff);
    last_prune_ = today;
    return {};
  }

  static void PruneDirectory(const std::filesystem::path& p_directory,
                             Days p_cutoff)
  {
    for (const auto& path : DayFiles(p_directory))
    {
      const auto day = ParseDay(path.stem().string());
      if (day && *day < p_cutoff)
      {
        for (const std::string_view suffix : {"", "-wal", "-shm"})
        {
          std::error_code error;
          std::filesystem::remove(path.string() + std::string{suffix}, error);
        }
      }
    }
  }

  static void PruneTargetReplays(const std::filesystem::path& p_targets_root,
                                 Days p_cutoff)
  {
    constexpr std::size_t kMaxDirectories = 4096;
    std::error_code error;
    std::size_t visited = 0;
    for (std::filesystem::directory_iterator entry{p_targets_root, error}, end;
         !error && entry != end && visited < kMaxDirectories;
         entry.increment(error), ++visited)
    {
      std::error_code type_error;
      if (!entry->is_directory(type_error) || type_error)
      {
        continue;
      }
      const auto replay_dir = entry->path() / "replay";
      PruneDirectory(replay_dir, p_cutoff);
      // remove() deletes only an empty directory. Without recordings the
      // "removed" marker (restore.hpp) has nothing left to hide.
      std::error_code remove_error;
      if (std::filesystem::remove(replay_dir, remove_error))
      {
        std::filesystem::remove(entry->path() / "removed", remove_error);
        std::filesystem::remove(entry->path(), remove_error);
      }
    }
  }

  // Commits and closes every file. A failed commit doesn't stop the others;
  // the first error is returned.
  [[nodiscard]] SqliteResult Close()
  {
    SqliteResult result;
    for (auto& [day, file] : files_)
    {
      auto committed = PersistTargets(file);
      if (committed)
      {
        committed = Commit(file);
      }
      if (!committed && result)
      {
        result = std::move(committed);
      }
    }
    files_.clear();
    return result;
  }

 private:
  struct DayFile
  {
    Database database_;
    Statement rollup_;
    Statement raw_;
    Statement resource_;
    Statement exit_;
    Statement target_;
    Statement pipeline_stage_;
    Statement pipeline_span_;
    std::uint64_t mapping_version_ = 0;
    bool in_transaction_ = false;
  };

  struct Mapping
  {
    FixedText<24> session_;
    FixedText<64> host_;
    FixedText<32> target_;
    std::uint32_t pid_ = 0;
    std::uint64_t process_start_ = 0;
    double first_seen_ = 0;
  };
  std::array<Mapping, 256> mappings_{};
  std::size_t mapping_position_ = 0;
  std::uint64_t mapping_version_ = 0;

  [[nodiscard]] SqliteResult PersistTargets(DayFile& p_file)
  {
    if (p_file.mapping_version_ == mapping_version_)
    {
      return {};
    }
    if (auto begun = Begin(p_file); !begun)
    {
      return begun;
    }
    for (const auto& row : mappings_)
    {
      if (row.session_.View().empty())
      {
        continue;
      }
      Binder{p_file.target_.get()}
          .Add(row.session_.View())
          .Add(row.host_.View())
          .Add(row.target_.View())
          .Add(std::int64_t{row.pid_})
          .Add(static_cast<std::int64_t>(row.process_start_))
          .Add(row.first_seen_);
      if (auto written = Run(p_file.database_.get(), p_file.target_.get());
          !written)
      {
        return written;
      }
    }
    p_file.mapping_version_ = mapping_version_;
    return {};
  }

  std::filesystem::path directory_;
  std::int64_t retention_days_;
  std::map<Days, DayFile> files_;
  std::optional<Days> last_prune_;

  Storage(std::filesystem::path p_directory, std::int64_t p_retention_days)
      : directory_(std::move(p_directory)), retention_days_(p_retention_days)
  {
  }

  // Rows are written in one transaction per flush, like Python's sqlite3
  // module, which opens a transaction before the first insert.
  [[nodiscard]] static SqliteResult Begin(DayFile& p_file)
  {
    if (p_file.in_transaction_)
    {
      return {};
    }
    auto begun = Execute(p_file.database_.get(), "BEGIN");
    p_file.in_transaction_ = begun.has_value();
    return begun;
  }

  [[nodiscard]] static SqliteResult Commit(DayFile& p_file)
  {
    if (!p_file.in_transaction_)
    {
      return {};
    }
    auto committed = Execute(p_file.database_.get(), "COMMIT");
    p_file.in_transaction_ = !committed.has_value();
    return committed;
  }

  [[nodiscard]] std::expected<std::reference_wrapper<DayFile>, std::string>
  Connection(double p_timestamp)
  {
    const auto day = UtcDay(p_timestamp);
    if (const auto found = files_.find(day); found != files_.end())
    {
      return std::ref(found->second);
    }
    // The first row of a new UTC day opens that day's file. Like startup,
    // this allocates.
    auto opened = OpenDay(directory_ / (DayName(day) + ".sqlite3"));
    if (!opened)
    {
      return std::unexpected(std::move(opened.error()));
    }
    return std::ref(files_.emplace(day, std::move(*opened)).first->second);
  }

  // Opens (or creates) a day file, brings its schema up to date and
  // prepares the insert statements.
  [[nodiscard]] static std::expected<DayFile, std::string> OpenDay(
      const std::filesystem::path& p_path)
  {
    auto opened = OpenDatabase(p_path, false);
    if (!opened)
    {
      return std::unexpected(std::move(opened.error()));
    }
    DayFile file;
    file.database_ = std::move(*opened);
    auto* database = file.database_.get();
    // A dashboard reader can discover a new file before it enters WAL mode.
    // Allow that short read to finish during initialization only. Normal
    // ingestion retains its nonblocking lock policy once WAL is established.
    ::sqlite3_busy_timeout(database, 1000);
    // Older day files gain the resource table here.
    const auto resource_table = ResourceTableSql();
    for (const std::string_view sql :
         {std::string_view{"PRAGMA journal_mode=WAL"}, kSchema,
          std::string_view{resource_table}})
    {
      if (auto executed = Execute(database, sql); !executed)
      {
        return std::unexpected(std::move(executed.error()));
      }
    }
    if (auto updated = UpdateResourceColumns(database); !updated)
    {
      return std::unexpected(std::move(updated.error()));
    }
    if (auto updated = UpdateExitColumns(database); !updated)
    {
      return std::unexpected(std::move(updated.error()));
    }
    std::vector<std::string> existing;
    {
      auto info = Prepare(database, "PRAGMA table_info(thread_rollup)");
      if (!info)
      {
        return std::unexpected(std::move(info.error()));
      }
      while (::sqlite3_step(info->get()) == SQLITE_ROW)
      {
        existing.push_back(ColumnText(info->get(), 1));
      }
    }
    for (const auto& [column, kind] : kAddedRollupColumns)
    {
      if (std::ranges::find(existing, column) != existing.end())
      {
        continue;
      }
      if (auto added =
              Execute(database,
                      std::format("ALTER TABLE thread_rollup ADD COLUMN {} {}",
                                  column, kind));
          !added)
      {
        return std::unexpected(std::move(added.error()));
      }
    }
    auto rollup = Prepare(
        database,
        "INSERT OR REPLACE INTO thread_rollup(ts,session,tid,name,group_name,"
        "cpu_pct,run_delay_pct,sample_counts,timeslices_delta,samples,"
        "expected_samples,valid,generation,read_bps,write_bps,"
        "major_faults_delta,user_pct,system_pct) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    if (!rollup)
    {
      return std::unexpected(std::move(rollup.error()));
    }
    file.rollup_ = std::move(*rollup);
    auto raw = Prepare(database, "INSERT INTO raw_sample VALUES (?,?,?,?)");
    if (!raw)
    {
      return std::unexpected(std::move(raw.error()));
    }
    file.raw_ = std::move(*raw);
    auto resource = Prepare(database, ResourceInsertSql());
    if (!resource)
    {
      return std::unexpected(std::move(resource.error()));
    }
    file.resource_ = std::move(*resource);
    auto exit = Prepare(
        database,
        "INSERT OR IGNORE INTO process_exit(ts,pid,process_start,name,reason,"
        "kernel_log,messages,wait_status) VALUES (?,?,?,?,?,?,?,?)");
    if (!exit)
    {
      return std::unexpected(std::move(exit.error()));
    }
    file.exit_ = std::move(*exit);
    auto target = Prepare(
        database, "INSERT OR REPLACE INTO session_target VALUES (?,?,?,?,?,?)");
    if (!target)
    {
      return std::unexpected(std::move(target.error()));
    }
    file.target_ = std::move(*target);
    auto pipeline_stage =
        Prepare(database,
                "INSERT INTO pipeline_stage_sample VALUES "
                "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    if (!pipeline_stage)
    {
      return std::unexpected(std::move(pipeline_stage.error()));
    }
    file.pipeline_stage_ = std::move(*pipeline_stage);
    auto pipeline_span = Prepare(database,
                                 "INSERT INTO pipeline_tail_span VALUES "
                                 "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    if (!pipeline_span)
    {
      return std::unexpected(std::move(pipeline_span.error()));
    }
    file.pipeline_span_ = std::move(*pipeline_span);
    ::sqlite3_busy_timeout(database, 0);
    return file;
  }
};

// The sink the collector uses: writes each row to Storage. After the first
// failure it writes nothing more and keeps that error in Status(), which the
// main loop checks. Rows that follow a failed write would only fail too, and
// the loop stops on the first error anyway.
class StorageSink final : public RowSink
{
 public:
  explicit StorageSink(Storage& p_storage) noexcept : storage_(p_storage)
  {
  }

  void Rollup(const RollupRow& p_row) override
  {
    if (status_)
    {
      status_ = storage_.Rollup(p_row);
    }
  }
  void Raw(const RawRow& p_row) override
  {
    if (status_)
    {
      status_ = storage_.Raw(p_row);
    }
  }
  void Resource(const ResourceRow& p_row) override
  {
    if (status_)
    {
      status_ = storage_.Resource(p_row);
    }
  }

  [[nodiscard]] const SqliteResult& Status() const noexcept
  {
    return status_;
  }

 private:
  Storage& storage_;
  SqliteResult status_;
};

struct TargetFilter
{
  std::string host_;
  std::string id_;
  std::string legacy_host_ = {};
  bool include_unmapped_ = true;
};

[[nodiscard]] inline bool HasTargetMappings(sqlite3* p_database)
{
  const auto columns = TableColumns(p_database, "session_target");
  return columns && !columns->empty();
}

[[nodiscard]] inline std::string TargetPredicate(bool p_mapped)
{
  return p_mapped ? " AND (session IN (SELECT session FROM session_target "
                    "WHERE (host=? OR host=?) AND target=?)"
                    " OR (session NOT IN (SELECT session FROM session_target) "
                    "AND ?))"
                  : " AND ?";
}

inline void BindTarget(Binder& p_binder, const TargetFilter& p_target,
                       bool p_mapped)
{
  const auto include_unmapped = std::int64_t{
      p_target.id_ == "default" && p_target.include_unmapped_ ? 1 : 0};
  if (!p_mapped)
  {
    p_binder.Add(include_unmapped);
    return;
  }
  p_binder.Add(p_target.host_)
      .Add(p_target.legacy_host_)
      .Add(p_target.id_)
      .Add(include_unmapped);
}

// Whether a day file in p_directory maps a session to this host and target
// ID: the collector stored data for the target, even if its sampler has not
// registered since the collector started. Unreadable files are skipped.
[[nodiscard]] inline bool IsRecordedTarget(
    const std::filesystem::path& p_directory, std::string_view p_host,
    std::string_view p_id)
{
  for (const auto& path : DayFiles(p_directory))
  {
    auto database = OpenDatabase(path, true);
    if (!database || !HasTargetMappings(database->get()))
    {
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    auto statement = Prepare(
        database->get(),
        "SELECT 1 FROM session_target WHERE host=? AND target=? LIMIT 1");
    if (!statement)
    {
      continue;
    }
    Binder binder{statement->get()};
    binder.Add(p_host).Add(p_id);
    if (::sqlite3_step(statement->get()) == SQLITE_ROW)
    {
      return true;
    }
  }
  return false;
}

// Up to p_limit rollup rows for one thread from one day file, oldest first.
[[nodiscard]] inline std::expected<JsonArray, std::string> DayHistory(
    const std::filesystem::path& p_path, std::string_view p_session,
    std::int64_t p_tid, double p_start, double p_end, std::size_t p_limit,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  auto database = OpenDatabase(p_path, true);
  if (!database)
  {
    return std::unexpected(std::move(database.error()));
  }
  ::sqlite3_busy_timeout(database->get(), 2000);
  const bool mapped = HasTargetMappings(database->get());
  auto statement = Prepare(
      database->get(), std::string{"SELECT * FROM thread_rollup WHERE "
                                   "session=? AND tid=? AND ts>=? AND ts<=?"} +
                           (p_target ? TargetPredicate(mapped) : "") +
                           " ORDER BY ts LIMIT ?");
  if (!statement)
  {
    return std::unexpected(std::move(statement.error()));
  }
  auto* query = statement->get();
  Binder binder{query};
  binder.Add(p_session).Add(p_tid).Add(p_start).Add(p_end);
  if (p_target)
  {
    BindTarget(binder, *p_target, mapped);
  }
  binder.Add(static_cast<std::int64_t>(p_limit));
  JsonArray rows;
  const int columns = ::sqlite3_column_count(query);
  int status = SQLITE_ROW;
  while ((status = ::sqlite3_step(query)) == SQLITE_ROW)
  {
    Json row{JsonObject{}};
    for (int column = 0; column < columns; ++column)
    {
      const std::string_view name = ::sqlite3_column_name(query, column);
      auto value = ColumnJson(query, column);
      if (name == "sample_counts" && value.IsString())
      {
        value = ParseJson(value.AsString()).value_or(Json{JsonObject{}});
      }
      row.Set(name, std::move(value));
    }
    rows.push_back(std::move(row));
  }
  if (auto checked = Check(database->get(), status); !checked)
  {
    return std::unexpected(std::move(checked.error()));
  }
  return rows;
}

// Rollup rows for one thread between p_start and p_end, oldest first. Day
// files that cannot be read (locked, damaged) are skipped.
[[nodiscard]] inline JsonArray History(
    const std::filesystem::path& p_directory, std::string_view p_session,
    std::int64_t p_tid, double p_start, double p_end,
    std::size_t p_limit = 2000,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  JsonArray result;
  const auto first = DayName(UtcDay(p_start));
  const auto last = DayName(UtcDay(p_end));
  for (const auto& path : DayFiles(p_directory))
  {
    const auto stem = path.stem().string();
    if (stem < first || stem > last)
    {
      continue;
    }
    auto rows = DayHistory(path, p_session, p_tid, p_start, p_end,
                           p_limit - result.size(), p_target);
    if (!rows)
    {
      continue;
    }
    std::ranges::move(*rows, std::back_inserter(result));
    if (result.size() >= p_limit)
    {
      break;
    }
  }
  return result;
}

struct ResourceHistoryResult
{
  // The JSON array of buckets, as text. A day is 60,000 values, and a tree of
  // them costs more to build and free than the query.
  std::string rows_ = "[";
  // More than p_limit samples were in range; the newest are missing.
  bool truncated_ = false;
  bool read_error_ = false;
};

// Resource samples between p_start and p_end combined into p_bucket_s
// buckets as kResourceColumns says, oldest first, with "samples" per bucket.
// At most p_limit samples are read. Day files that cannot be read, or that
// predate the resource table, are skipped.
[[nodiscard]] inline ResourceHistoryResult ResourceHistory(
    const std::filesystem::path& p_directory, double p_start, double p_end,
    double p_bucket_s, std::size_t p_limit = 200'000,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  std::vector<std::size_t> columns;
  for (std::size_t index = 0; index < kResourceColumns.size(); ++index)
  {
    if (kResourceColumns[index].combine_ != Combine::None)
    {
      columns.push_back(index);
    }
  }
  ResourceHistoryResult result;
  std::optional<std::int64_t> bucket;
  std::vector<std::optional<double>> combined(columns.size());
  std::int64_t samples = 0;
  std::size_t read = 0;
  const auto finish = [&]
  {
    if (!bucket)
    {
      return;
    }
    auto& out = result.rows_;
    out += out.size() > 1 ? ",{" : "{";
    for (std::size_t slot = 0; slot < columns.size(); ++slot)
    {
      const auto& column = kResourceColumns[columns[slot]];
      const auto& value = combined[slot];
      DumpString(column.name_, out);
      out += ':';
      if (!value)
      {
        out += "null";
      }
      else if (column.type_.starts_with("INTEGER"))
      {
        out += std::to_string(std::llround(*value));
      }
      else
      {
        DumpDouble(*value, out);
      }
      out += ',';
    }
    out += R"("samples":)" + std::to_string(samples) + '}';
    std::ranges::fill(combined, std::nullopt);
    samples = 0;
  };
  const auto first = DayName(UtcDay(p_start));
  const auto last = DayName(UtcDay(p_end));
  for (const auto& path : DayFiles(p_directory))
  {
    const auto stem = path.stem().string();
    if (stem < first || stem > last || read >= p_limit)
    {
      continue;
    }
    auto database = OpenDatabase(path, true);
    if (!database)
    {
      result.read_error_ = true;
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    auto existing = TableColumns(database->get(), "resource_sample");
    if (!existing)
    {
      result.read_error_ = true;
      continue;
    }
    // History reads old files without changing them. Missing measurements
    // are NULL, as they are in rows from before the schema update.
    std::string select;
    for (const auto index : columns)
    {
      const auto name = kResourceColumns[index].name_;
      const bool present =
          std::ranges::find(*existing, name) != existing->end();
      select += std::format(
          "{}{}", select.empty() ? "" : ",",
          present ? std::string{name} : std::format("NULL AS {}", name));
    }
    const bool mapped = HasTargetMappings(database->get());
    const auto sql = std::format(
        "SELECT {} FROM resource_sample WHERE ts>=? AND ts<=?{} ORDER BY ts "
        "LIMIT ?",
        select, p_target ? TargetPredicate(mapped) : "");
    auto statement = Prepare(database->get(), sql);
    if (!statement)
    {
      // A day file from before resource samples has no table: nothing to
      // read, not an error.
      result.read_error_ =
          result.read_error_ ||
          statement.error().find("no such table") == std::string::npos;
      continue;
    }
    auto* query = statement->get();
    Binder binder{query};
    binder.Add(p_start).Add(p_end);
    if (p_target)
    {
      BindTarget(binder, *p_target, mapped);
    }
    binder.Add(static_cast<std::int64_t>(p_limit - read + 1));
    int status = SQLITE_ROW;
    while ((status = ::sqlite3_step(query)) == SQLITE_ROW)
    {
      if (++read > p_limit)
      {
        result.truncated_ = true;
        break;
      }
      const auto key = static_cast<std::int64_t>(
          std::floor(::sqlite3_column_double(query, 0) / p_bucket_s));
      if (bucket != key)
      {
        finish();
        bucket = key;
      }
      ++samples;
      for (std::size_t slot = 0; slot < columns.size(); ++slot)
      {
        if (::sqlite3_column_type(query, static_cast<int>(slot)) == SQLITE_NULL)
        {
          continue;
        }
        const double value =
            ::sqlite3_column_double(query, static_cast<int>(slot));
        auto& target = combined[slot];
        switch (kResourceColumns[columns[slot]].combine_)
        {
          case Combine::Max:
            target = target ? std::max(*target, value) : value;
            break;
          case Combine::Min:
            target = target ? std::min(*target, value) : value;
            break;
          case Combine::Sum:
            target = target.value_or(0) + value;
            break;
          case Combine::None:
            break;
        }
      }
    }
    if (status != SQLITE_ROW && status != SQLITE_DONE)
    {
      result.read_error_ = true;
    }
  }
  finish();
  result.rows_ += ']';
  return result;
}

// Queries historical pipeline stage samples across day files, merging 96-bucket
// logarithmic histograms across the entire requested window AND producing
// downsampled per-bucket time-series points + stored tail spans.
[[nodiscard]] inline Json PipelineHistory(
    const std::filesystem::path& p_directory, double p_start, double p_end,
    double p_bucket_s,
    const std::optional<TargetFilter>& p_target = std::nullopt,
    std::optional<std::string_view> p_session = std::nullopt)
{
  struct MergedStage
  {
    bool seen_ = false;
    std::uint16_t stage_id_ = 0;
    std::uint16_t parent_id_ = 0;
    bool is_substage_ = false;
    std::string name_;
    std::uint64_t sla_ns_ = 0;
    std::uint32_t queue_capacity_ = 0;
    std::uint64_t enqueued_ = 0;
    std::uint64_t dequeued_ = 0;
    std::uint64_t exited_ = 0;
    std::uint64_t dropped_ = 0;
    std::uint64_t max_queue_depth_ = 0;
    std::uint64_t ring_drops_ = 0;
    std::uint64_t sla_breaches_ = 0;
    std::uint64_t wait_max_ns_ = 0;
    std::uint64_t svc_max_ns_ = 0;
    std::uint64_t wait_sum_ns_ = 0;
    std::uint64_t svc_sum_ns_ = 0;
    PipelineTotals wait_buckets_{};
    PipelineTotals svc_buckets_{};
  };

  struct TimeBucketStage
  {
    std::uint64_t exited_ = 0;
    std::uint64_t dropped_ = 0;
    std::uint64_t max_qdepth_ = 0;
    std::uint64_t wait_max_ns_ = 0;
    std::uint64_t svc_max_ns_ = 0;
    PipelineTotals wait_buckets_{};
    PipelineTotals svc_buckets_{};
  };

  const double bucket_s = std::max(p_bucket_s, 1.0);
  std::array<MergedStage, pipeline_wire::kMaxStages> merged{};
  std::map<std::pair<std::int64_t, std::uint16_t>, TimeBucketStage> series;
  std::string pipeline_name;
  std::size_t rows_read = 0;
  // One day of 11 stages that are always active.
  constexpr std::size_t kRowLimit = 1'000'000;
  bool truncated = false;
  double first_ts = 0;
  double last_ts = 0;

  const auto merge_blob =
      [](sqlite3_stmt* p_stmt, int p_col, PipelineTotals& p_totals)
  {
    MergeBuckets(
        std::span{
            static_cast<const std::byte*>(::sqlite3_column_blob(p_stmt, p_col)),
            static_cast<std::size_t>(::sqlite3_column_bytes(p_stmt, p_col))},
        p_totals);
  };

  const auto first_day = UtcDay(p_start);
  const auto last_day = UtcDay(p_end);
  for (const auto& path : DayFiles(p_directory))
  {
    const auto day = ParseDay(path.stem().string());
    if (!day || *day < first_day || *day > last_day)
    {
      continue;
    }
    auto database = OpenDatabase(path, true);
    if (!database)
    {
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    const bool mapped = HasTargetMappings(database->get());
    const auto sql =
        std::string{
            "SELECT ts, stage_id, parent_id, is_substage, name, pipeline_name, "
            "sla_ns, queue_capacity, enqueued_delta, dequeued_delta, "
            "exited_delta, "
            "dropped_delta, max_queue_depth, ring_drops_delta, "
            "sla_breaches, "
            "wait_max_ns, svc_max_ns, wait_sum_ns, svc_sum_ns, wait_buckets, "
            "svc_buckets FROM pipeline_stage_sample WHERE ts>=? AND ts<=?"} +
        (p_session ? " AND session=?" : "") +
        (p_target ? TargetPredicate(mapped) : "") + " ORDER BY ts LIMIT ?";
    auto statement = Prepare(database->get(), sql);
    if (!statement)
    {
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
    binder.Add(static_cast<std::int64_t>(kRowLimit - rows_read + 1));
    while (::sqlite3_step(query) == SQLITE_ROW)
    {
      if (++rows_read > kRowLimit)
      {
        truncated = true;
        break;
      }
      const double ts = ::sqlite3_column_double(query, 0);
      const auto sid =
          static_cast<std::uint16_t>(::sqlite3_column_int64(query, 1));
      if (sid >= pipeline_wire::kMaxStages)
      {
        continue;
      }
      if (first_ts == 0 || ts < first_ts)
      {
        first_ts = ts;
      }
      if (ts > last_ts)
      {
        last_ts = ts;
      }
      auto& st = merged[sid];
      st.seen_ = true;
      st.stage_id_ = sid;
      st.parent_id_ =
          static_cast<std::uint16_t>(::sqlite3_column_int64(query, 2));
      st.is_substage_ = ::sqlite3_column_int64(query, 3) != 0;
      const auto name = ColumnText(query, 4);
      if (!name.empty())
      {
        st.name_ = name;
      }
      if (pipeline_name.empty())
      {
        pipeline_name = ColumnText(query, 5);
      }
      st.sla_ns_ = static_cast<std::uint64_t>(::sqlite3_column_int64(query, 6));
      st.queue_capacity_ =
          static_cast<std::uint32_t>(::sqlite3_column_int64(query, 7));
      st.enqueued_ +=
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 8));
      st.dequeued_ +=
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 9));
      const auto ex =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 10));
      const auto drp =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 11));
      const auto max_qd =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 12));
      const auto rdrops =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 13));
      const auto breaches =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 14));
      const auto wmax =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 15));
      const auto smax =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 16));
      st.exited_ += ex;
      st.dropped_ += drp;
      st.max_queue_depth_ = std::max(st.max_queue_depth_, max_qd);
      st.ring_drops_ += rdrops;
      st.sla_breaches_ += breaches;
      st.wait_max_ns_ = std::max(st.wait_max_ns_, wmax);
      st.svc_max_ns_ = std::max(st.svc_max_ns_, smax);
      st.wait_sum_ns_ +=
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 17));
      st.svc_sum_ns_ +=
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 18));
      merge_blob(query, 19, st.wait_buckets_);
      merge_blob(query, 20, st.svc_buckets_);

      const auto bucket_key =
          static_cast<std::int64_t>(std::floor(ts / bucket_s));
      auto& tb = series[{bucket_key, sid}];
      tb.exited_ += ex;
      tb.dropped_ += drp;
      tb.max_qdepth_ = std::max(tb.max_qdepth_, max_qd);
      tb.wait_max_ns_ = std::max(tb.wait_max_ns_, wmax);
      tb.svc_max_ns_ = std::max(tb.svc_max_ns_, smax);
      merge_blob(query, 19, tb.wait_buckets_);
      merge_blob(query, 20, tb.svc_buckets_);
    }
    if (truncated)
    {
      break;
    }
  }

  const double span_s = std::max(last_ts - first_ts, 1.0);
  std::uint64_t ring_drops = 0;
  JsonArray stages_json;
  for (const auto& st : merged)
  {
    if (!st.seen_)
    {
      continue;
    }
    // Each stage row repeats the drops of the whole process.
    ring_drops = std::max(ring_drops, st.ring_drops_);
    stages_json.emplace_back(JsonObject{
        {"id", static_cast<std::int64_t>(st.stage_id_)},
        {"parent_id", static_cast<std::int64_t>(st.parent_id_)},
        {"is_substage", st.is_substage_},
        {"name", st.name_},
        {"sla_ns", static_cast<std::int64_t>(st.sla_ns_)},
        {"queue_capacity", static_cast<std::int64_t>(st.queue_capacity_)},
        {"enqueued", static_cast<std::int64_t>(st.enqueued_)},
        {"dequeued", static_cast<std::int64_t>(st.dequeued_)},
        {"exited", static_cast<std::int64_t>(st.exited_)},
        {"dropped", static_cast<std::int64_t>(st.dropped_)},
        {"max_queue_depth", static_cast<std::int64_t>(st.max_queue_depth_)},
        {"rate_hz", static_cast<double>(st.exited_ + st.dropped_) / span_s},
        {"sla_breaches", static_cast<std::int64_t>(st.sla_breaches_)},
        {"wait",
         HistogramJson(st.wait_buckets_, st.wait_max_ns_, st.wait_sum_ns_)},
        {"svc",
         HistogramJson(st.svc_buckets_, st.svc_max_ns_, st.svc_sum_ns_)}});
  }

  JsonArray series_json;
  series_json.reserve(series.size());
  for (const auto& [key, tb] : series)
  {
    series_json.emplace_back(JsonObject{
        {"ts", static_cast<double>(key.first) * bucket_s},
        {"stage_id", static_cast<std::int64_t>(key.second)},
        {"rate_hz", static_cast<double>(tb.exited_ + tb.dropped_) / bucket_s},
        {"max_queue_depth", static_cast<std::int64_t>(tb.max_qdepth_)},
        {"wait_p50_ns",
         static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
             tb.wait_buckets_, tb.wait_max_ns_, 50.0))},
        {"wait_p99_ns",
         static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
             tb.wait_buckets_, tb.wait_max_ns_, 99.0))},
        {"wait_max_ns", static_cast<std::int64_t>(tb.wait_max_ns_)},
        {"svc_p50_ns",
         static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
             tb.svc_buckets_, tb.svc_max_ns_, 50.0))},
        {"svc_p99_ns",
         static_cast<std::int64_t>(pipeline_wire::PercentileFromBuckets(
             tb.svc_buckets_, tb.svc_max_ns_, 99.0))},
        {"svc_max_ns", static_cast<std::int64_t>(tb.svc_max_ns_)}});
  }

  return JsonObject{
      {"available", !stages_json.empty()},
      {"pipeline_name", pipeline_name},
      {"session", p_session ? Json(std::string{*p_session}) : Json(nullptr)},
      {"start", p_start},
      {"end", p_end},
      {"bucket_s", bucket_s},
      {"truncated", truncated},
      {"ring_drops", static_cast<std::int64_t>(ring_drops)},
      {"bucket_edges", BucketEdgesJson()},
      {"stages", std::move(stages_json)},
      {"series", std::move(series_json)}};
}

// Loads the p_limit longest stored spans of the range, in time order, for the
// Perfetto export. The oldest p_limit would leave out the end of the range.
[[nodiscard]] inline std::vector<PipelineSpanRow> PipelineSpans(
    const std::filesystem::path& p_directory, double p_start, double p_end,
    std::size_t p_limit,
    const std::optional<TargetFilter>& p_target = std::nullopt)
{
  std::vector<PipelineSpanRow> spans;
  const auto total = [](const PipelineSpanRow& p_span)
  {
    return p_span.wait_ns_ + p_span.svc_ns_;
  };
  const auto first_day = UtcDay(p_start);
  const auto last_day = UtcDay(p_end);
  for (const auto& path : DayFiles(p_directory))
  {
    const auto day = ParseDay(path.stem().string());
    if (!day || *day < first_day || *day > last_day)
    {
      continue;
    }
    auto database = OpenDatabase(path, true);
    if (!database)
    {
      continue;
    }
    ::sqlite3_busy_timeout(database->get(), 2000);
    const bool mapped = HasTargetMappings(database->get());
    const auto sql =
        std::string{
            "SELECT ts, session, stage_id, stage_name, msg_id, enqueue_ns, "
            "dequeue_ns, exit_ns, wait_ns, svc_ns, drop_reason, tid, flags, "
            "msg_type, meta FROM pipeline_tail_span WHERE ts>=? AND ts<=?"} +
        (p_target ? TargetPredicate(mapped) : "") +
        " ORDER BY wait_ns+svc_ns DESC LIMIT ?";
    auto statement = Prepare(database->get(), sql);
    if (!statement)
    {
      continue;
    }
    auto* query = statement->get();
    Binder binder{query};
    binder.Add(p_start).Add(p_end);
    if (p_target)
    {
      BindTarget(binder, *p_target, mapped);
    }
    binder.Add(static_cast<std::int64_t>(p_limit));
    while (::sqlite3_step(query) == SQLITE_ROW)
    {
      PipelineSpanRow row{};
      row.ts_ = ::sqlite3_column_double(query, 0);
      row.session_ = FixedText<24>{ColumnText(query, 1)};
      row.stage_id_ =
          static_cast<std::uint16_t>(::sqlite3_column_int64(query, 2));
      row.stage_name_ =
          FixedText<pipeline_wire::kNameBytes>{ColumnText(query, 3)};
      row.msg_id_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 4));
      row.enqueue_ns_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 5));
      row.dequeue_ns_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 6));
      row.exit_ns_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 7));
      row.wait_ns_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 8));
      row.svc_ns_ =
          static_cast<std::uint64_t>(::sqlite3_column_int64(query, 9));
      row.drop_reason_ =
          static_cast<std::uint32_t>(::sqlite3_column_int64(query, 10));
      row.tid_ = static_cast<std::uint32_t>(::sqlite3_column_int64(query, 11));
      row.flags_ = static_cast<std::uint8_t>(::sqlite3_column_int64(query, 12));
      row.msg_type_ =
          static_cast<std::uint8_t>(::sqlite3_column_int64(query, 13));
      row.meta_ = static_cast<std::uint32_t>(::sqlite3_column_int64(query, 14));
      spans.push_back(row);
    }
    std::ranges::sort(spans, std::ranges::greater{}, total);
    spans.resize(std::min(spans.size(), p_limit));
  }
  std::ranges::sort(spans, {}, &PipelineSpanRow::ts_);
  return spans;
}

}  // namespace triangulator::collector
