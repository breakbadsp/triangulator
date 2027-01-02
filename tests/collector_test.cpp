// Unit tests for the C++ collector: datagram decoding, thread-state
// classification and the Monitor (tick reassembly, sessions, rollups, live
// snapshot, health). Datagrams are built in memory and fed straight to the
// Monitor, so no sockets or timers are involved.

#include <stdlib.h>
#include <sys/stat.h>

#include <array>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <exception>
#include <filesystem>
#include <format>
#include <fstream>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "../collector/baselines.hpp"
#include "../collector/engine.hpp"
#include "../collector/exits.hpp"
#include "../collector/ingest.hpp"
#include "../collector/memory.hpp"
#include "../collector/process.hpp"
#include "../collector/profile_storage.hpp"
#include "../collector/replay.hpp"
#include "../collector/resources.hpp"
#include "../collector/restore.hpp"
#include "../collector/shared_state.hpp"
#include "../collector/target_fleet.hpp"
#include "../collector/target_watches.hpp"
#include "../collector/watch.hpp"

namespace
{

struct WatchSyncProbe
{
  std::size_t file_syncs_{};
  std::size_t directory_syncs_{};
  bool fail_file_{};
  bool fail_directory_{};
  bool interrupt_directory_{};
  bool saved_file_exists_{};
};

WatchSyncProbe g_watch_sync;

}  // namespace

extern "C" int __real_fsync(int p_descriptor);

// Records directory flushes and injects operating errors without requiring
// a failing disk. Other collector tests use the real fsync operation.
extern "C" int __wrap_fsync(int p_descriptor)
{
  struct stat status{};
  if (::fstat(p_descriptor, &status) == 0)
  {
    if (S_ISDIR(status.st_mode))
    {
      ++g_watch_sync.directory_syncs_;
      g_watch_sync.saved_file_exists_ =
          ::faccessat(p_descriptor, "watch-rules.json", F_OK, 0) == 0;
      if (g_watch_sync.interrupt_directory_)
      {
        g_watch_sync.interrupt_directory_ = false;
        errno = EINTR;
        return -1;
      }
      if (g_watch_sync.fail_directory_)
      {
        errno = EIO;
        return -1;
      }
    }
    else
    {
      ++g_watch_sync.file_syncs_;
      if (g_watch_sync.fail_file_)
      {
        errno = EIO;
        return -1;
      }
    }
  }
  return __real_fsync(p_descriptor);
}

namespace
{

using namespace triangulator;
using namespace triangulator::collector;

void Require(bool p_condition, std::string_view p_message)
{
  if (!p_condition)
  {
    throw std::runtime_error(std::string{p_message});
  }
}

void RequireNear(double p_actual, double p_expected, std::string_view p_message)
{
  Require(
      std::fabs(p_actual - p_expected) < 1e-9,
      std::format("{}: got {}, expected {}", p_message, p_actual, p_expected));
}

const Json& Field(const Json& p_object, std::string_view p_key)
{
  const auto* value = p_object.Find(p_key);
  Require(value != nullptr, std::format("missing field {}", p_key));
  return *value;
}

// A sleeping worker thread waiting on a futex, with every counter at zero.
Record MakeRecord()
{
  Record record;
  record.tid_ = 42;
  record.state_ = 'S';
  record.timeslices_ = 10;
  record.comm_ = "worker-1";
  record.wchan_ = "futex_do_wait";
  return record;
}

// One complete tick of a 1 Hz sampler: tick N is taken N seconds after the
// start, by both clocks.
Packet MakePacket(std::uint32_t p_sequence, std::vector<Record> p_records)
{
  Packet packet;
  packet.chunks_ = 1;
  packet.session_ = 1;
  packet.sequence_ = p_sequence;
  packet.monotonic_ns_ = (1000 + std::uint64_t{p_sequence}) * 1'000'000'000;
  packet.wall_ns_ = (1'700'000'000 + std::uint64_t{p_sequence}) * 1'000'000'000;
  packet.interval_ms_ = 1000;
  packet.pid_ = 123;
  Require(p_records.size() <= kRecordsPerPacket, "a datagram has few records");
  std::ranges::copy(p_records, packet.records_.begin());
  packet.count_ = p_records.size();
  return packet;
}

Packet MakePacket(std::uint32_t p_sequence)
{
  return MakePacket(p_sequence, {MakeRecord()});
}

// The datagram the sampler would send for p_packet, made of the shared wire
// structs. It can hold more than kRecordsPerPacket records, to test that
// the collector rejects them.
std::vector<std::byte> Encode(const Packet& p_packet,
                              std::span<const Record> p_records)
{
  const auto append = [](std::vector<std::byte>& p_data, const auto& p_value)
  {
    const auto bytes = wire::AsBytes(p_value);
    p_data.insert(p_data.end(), bytes.begin(), bytes.end());
  };
  std::vector<std::byte> data;
  append(data,
         wire::Header{.flags_ = static_cast<wire::Flags>(p_packet.flags_),
                      .chunk_ = p_packet.chunk_,
                      .chunks_ = p_packet.chunks_,
                      .session_ = p_packet.session_,
                      .sequence_ = p_packet.sequence_,
                      .records_ = static_cast<std::uint16_t>(p_records.size()),
                      .monotonic_ns_ = p_packet.monotonic_ns_,
                      .wall_ns_ = p_packet.wall_ns_,
                      .interval_ms_ = p_packet.interval_ms_,
                      .pid_ = p_packet.pid_});
  for (const auto& record : p_records)
  {
    wire::Record wire_record{
        .tid_ = record.tid_,
        .state_ = record.state_,
        .flags_ = static_cast<wire::RecordFlags>(record.flags_),
        .processor_ = record.processor_,
        .utime_ = record.utime_,
        .stime_ = record.stime_,
        .run_delay_ = record.run_delay_,
        .timeslices_ = record.timeslices_,
        .major_faults_ = record.major_faults_,
        .read_bytes_ = record.read_bytes_,
        .write_bytes_ = record.write_bytes_};
    std::ranges::copy(record.comm_.View(), wire_record.comm_.begin());
    std::ranges::copy(record.wchan_.View(), wire_record.wchan_.begin());
    append(data, wire_record);
  }
  return data;
}

std::vector<std::byte> Encode(const Packet& p_packet)
{
  return Encode(p_packet, p_packet.Records());
}

void TestDecodeRoundTrip()
{
  auto record = MakeRecord();
  record.comm_ = "name ) ( space";
  record.wchan_.Clear();
  record.flags_ = kIoUnavailable;
  record.read_bytes_ = std::numeric_limits<std::uint64_t>::max();
  auto packet = MakePacket(123, {record});
  packet.session_ = std::numeric_limits<std::uint64_t>::max();
  const auto decoded = Decode(Encode(packet));
  Require(decoded.has_value(), "a valid datagram decodes");
  Require(decoded->session_ == packet.session_ && decoded->sequence_ == 123 &&
              decoded->monotonic_ns_ == packet.monotonic_ns_ &&
              decoded->wall_ns_ == packet.wall_ns_ &&
              decoded->interval_ms_ == 1000 && decoded->pid_ == 123,
          "header fields survive a round trip");
  RecordJsonText decoded_text;
  RecordJsonText record_text;
  AppendRecordJson(decoded_text, decoded->records_[0]);
  AppendRecordJson(record_text, record);
  Require(decoded->count_ == 1 && decoded_text == record_text,
          "record fields survive a round trip");
}

void TestDecodeRejectsInvalidDatagrams()
{
  const auto valid = Encode(MakePacket(0));
  const std::vector<std::byte> truncated(valid.begin(), valid.end() - 1);
  auto extended = valid;
  extended.push_back(std::byte{'x'});
  // Header bytes 22 and 23 are reserved_ and must be zero.
  auto reserved = valid;
  reserved[22] = std::byte{1};
  auto no_chunks = MakePacket(0);
  no_chunks.chunks_ = 0;
  // An absent-target heartbeat must have no records and no pid.
  auto absent_with_records = MakePacket(0);
  absent_with_records.flags_ = kTargetAbsent;
  auto duplicate_tid = MakePacket(0, {MakeRecord(), MakeRecord()});
  auto zero_interval = MakePacket(0);
  zero_interval.interval_ms_ = 0;
  auto bad_record_flags = MakePacket(0);
  bad_record_flags.records_[0].flags_ = 2;
  std::vector<Record> too_many;
  for (std::uint32_t tid = 1; tid <= 11; ++tid)
  {
    too_many.push_back(MakeRecord());
    too_many.back().tid_ = tid;
  }
  auto huge_tid = MakePacket(0);
  huge_tid.records_[0].tid_ = kMaxTid + 1;
  const std::vector<std::pair<std::string_view, std::vector<std::byte>>> cases{
      {"empty", {}},
      {"truncated", truncated},
      {"extra byte", extended},
      {"reserved header byte", reserved},
      {"zero chunks", Encode(no_chunks)},
      {"absent with records", Encode(absent_with_records)},
      {"duplicate tid", Encode(duplicate_tid)},
      {"zero interval", Encode(zero_interval)},
      {"unknown record flag", Encode(bad_record_flags)},
      {"11 records", Encode(MakePacket(0, {}), too_many)},
      {"thread id above the Linux limit", Encode(huge_tid)}};
  for (const auto& [name, data] : cases)
  {
    Require(!Decode(data).has_value(),
            std::format("invalid datagram is rejected: {}", name));
  }
}

void TestClassification()
{
  const auto with = [](char p_state, std::string_view p_wchan)
  {
    auto record = MakeRecord();
    record.state_ = p_state;
    record.wchan_ = p_wchan;
    return record;
  };
  const std::vector<std::pair<Record, std::string_view>> cases{
      {with('D', "futex_do_wait"), "kernel"},
      {with('R', ""), "running"},
      {with('t', "futex_do_wait"), "stopped"},
      {with('S', "futex_do_wait"), "futex"},
      {with('S', "futex_wait_queue"), "futex"},
      {with('S', "do_epoll_wait"), "poll"},
      {with('S', "poll_schedule_timeout"), "poll"},
      {with('S', "__skb_wait_for_more_packets"), "socket"},
      {with('S', "unix_stream_read_generic"), "socket"},
      {with('S', "anon_pipe_read"), "pipe"},
      {with('S', "hrtimer_nanosleep"), "sleep"},
      {with('S', "do_wait"), "other"},
      {with('S', ""), "no_access"}};
  for (const auto& [record, expected] : cases)
  {
    Require(Classify(record) == expected,
            std::format("state {} wchan '{}' is {}, not {}", record.state_,
                        record.wchan_.View(), expected, Classify(record)));
  }
}

// A fresh directory under /tmp, removed with its contents on destruction.
class TempDirectory
{
 public:
  TempDirectory()
  {
    std::string pattern =
        (std::filesystem::temp_directory_path() / "collector-test-XXXXXX")
            .string();
    Require(::mkdtemp(pattern.data()) != nullptr, "mkdtemp failed");
    path_ = pattern;
  }
  TempDirectory(const TempDirectory&) = delete;
  TempDirectory& operator=(const TempDirectory&) = delete;
  ~TempDirectory()
  {
    std::error_code error;
    std::filesystem::remove_all(path_, error);
  }

  [[nodiscard]] const std::filesystem::path& Path() const noexcept
  {
    return path_;
  }

 private:
  std::filesystem::path path_;
};

// A RowSink that keeps the resource rows it receives.
struct RowCollector final : RowSink
{
  std::vector<ResourceRow> resource_;

  void Rollup(const RollupRow&) override
  {
  }
  void Raw(const RawRow&) override
  {
  }
  void Resource(const ResourceRow& p_row) override
  {
    resource_.push_back(p_row);
  }
};

// A Monitor whose rows go to a temporary directory, with one "worker" group.
// As in the real collector, the config is shared by reference, so tests may
// change it after construction.
struct MonitorFixture
{
  TempDirectory directory_;
  Config config_ = MakeConfig();
  Storage storage_ = MakeStorage(directory_.Path());
  StorageSink sink_{storage_};
  Monitor monitor_{config_, 1'700'000'000, sink_};
  // The watch rules Threads() and Thread() pass to the snapshot.
  std::vector<WatchRule> watches_;

  static Storage MakeStorage(const std::filesystem::path& p_directory)
  {
    auto storage = Storage::Create(p_directory, 7);
    Require(storage.has_value(), "storage opens the data directory");
    return std::move(*storage);
  }

  static Config MakeConfig()
  {
    Config config;
    config.max_live_samples_ = 10'000;
    config.groups_.push_back({"worker", "worker-"});
    return config;
  }

  // Delivers a tick as if it arrived at its own wall time and processes it
  // at once, without waiting for missing chunks.
  void Feed(const Packet& p_packet)
  {
    const double received = static_cast<double>(p_packet.wall_ns_) / 1e9;
    monitor_.Accept(p_packet, received);
    monitor_.Drain(received, true);
    WriteRows();
  }

  // Checks that every row the monitor produced so far was written.
  void WriteRows()
  {
    Require(sink_.Status().has_value(), "rows are written");
  }

  void Feed(std::uint32_t p_sequence, Record p_record)
  {
    Feed(MakePacket(p_sequence, {std::move(p_record)}));
  }

  [[nodiscard]] JsonArray Threads(double p_now) const
  {
    return Field(monitor_.Snapshot(p_now, watches_), "threads").AsArray();
  }

  [[nodiscard]] Json Thread(double p_now) const
  {
    const auto threads = Threads(p_now);
    Require(threads.size() == 1, "one live thread");
    return threads[0];
  }

  [[nodiscard]] JsonArray Rollups(std::int64_t p_tid = 42,
                                  std::string_view p_session = "1")
  {
    WriteRows();
    Require(storage_.Flush(1'700'000'100).has_value(), "rows are committed");
    return History(directory_.Path(), p_session, p_tid, 1'700'000'000,
                   1'700'000'100);
  }
};

Record WithUtime(std::uint64_t p_utime)
{
  auto record = MakeRecord();
  record.utime_ = p_utime;
  return record;
}

void TestCounterResetAndSessionReset()
{
  MonitorFixture fixture;
  fixture.Feed(0, WithUtime(100));
  fixture.Feed(1, WithUtime(1));
  Require(Field(fixture.Thread(1'700'000'001), "generation").AsInt() == 1,
          "a counter going backwards means the tid is a new thread");
  auto next_session = MakePacket(2, {WithUtime(1000)});
  next_session.session_ = 2;
  fixture.Feed(next_session);
  Require(Field(fixture.Thread(1'700'000'002), "generation").AsInt() == 0,
          "a new session starts every thread over");
  auto old_session = MakePacket(3);
  fixture.monitor_.Accept(old_session, 1'700'000'003);
  const auto health = fixture.monitor_.Health(1'700'000'003);
  Require(Field(health, "session").AsString() == "2",
          "a late datagram from the old session does not switch back");
  Require(Field(health, "late_packets").AsInt() == 1, "it is counted as late");
}

void TestReorderedChunksDuplicatesPartialTicksAndLoss()
{
  MonitorFixture fixture;
  auto& monitor = fixture.monitor_;
  const auto chunk =
      [](std::uint32_t p_sequence, std::uint8_t p_chunk, std::uint32_t p_tid)
  {
    auto record = MakeRecord();
    record.tid_ = p_tid;
    auto packet = MakePacket(p_sequence, {record});
    packet.chunk_ = p_chunk;
    packet.chunks_ = 2;
    return packet;
  };
  monitor.Accept(chunk(1, 1, 43), 1'700'000'001);
  monitor.Accept(MakePacket(0), 1'700'000'001.1);
  monitor.Accept(chunk(1, 0, 42), 1'700'000'001.2);
  monitor.Accept(chunk(1, 0, 42), 1'700'000'001.3);
  monitor.Drain(1'700'000'005);
  Require(fixture.Threads(1'700'000'005).size() == 2,
          "chunks arriving out of order are joined");
  Require(Field(monitor.Health(1'700'000'005), "duplicates").AsInt() == 1,
          "a repeated chunk is counted once as a duplicate");
  monitor.Accept(chunk(2, 0, 42), 1'700'000'006);
  monitor.Drain(1'700'000'009);
  Require(fixture.Threads(1'700'000'009).size() == 2,
          "a missing chunk does not mean its threads exited");
  Require(
      Field(monitor.Health(1'700'000'009), "packet_loss_pct").AsNumber() > 0,
      "a missing chunk counts as packet loss");
  monitor.Accept(chunk(2, 1, 43), 1'700'000'010);
  Require(Field(monitor.Health(1'700'000'010), "late_packets").AsInt() == 1,
          "a chunk for an already processed tick is late");
}

void TestHealthAbsenceAccessAndSilence()
{
  MonitorFixture fixture;
  auto absent = MakePacket(0, {});
  absent.flags_ = kTargetAbsent;
  absent.pid_ = 0;
  fixture.Feed(absent);
  auto health = fixture.monitor_.Health(1'700'000'005);
  Require(Field(health, "target_absent").AsBool(), "target reported absent");
  Require(!Field(health, "sampler_silent").AsBool(), "sampler still heard");
  Require(
      Field(fixture.monitor_.Health(1'700'000'011), "sampler_silent").AsBool(),
      "no datagram for ten seconds means the sampler is silent");
  auto hidden = MakeRecord();
  hidden.wchan_.Clear();
  fixture.Feed(12, hidden);
  health = fixture.monitor_.Health(1'700'000'012);
  Require(!Field(health, "sampler_silent").AsBool() &&
              !Field(health, "target_absent").AsBool(),
          "a fresh tick clears silence and absence");
  Require(
      Field(fixture.Thread(1'700'000'012), "state").AsString() == "no_access",
      "an empty wait channel shows as no_access");
}

// Checks that the live view splits CPU time into user and system parts: 25
// user and 75 system ticks per second (clock_ticks_ is 100) give a thread
// that uses a whole core, three quarters of it in the kernel.
void TestLiveSystemCpuShare()
{
  MonitorFixture fixture;
  for (std::uint32_t sequence = 0; sequence <= 10; ++sequence)
  {
    auto record = MakeRecord();
    record.utime_ = sequence * 25;
    record.stime_ = sequence * 75;
    fixture.Feed(sequence, record);
  }
  const auto live = fixture.Thread(1'700'000'010);
  RequireNear(Field(live, "cpu_pct").AsNumber(), 100, "live total CPU");
  RequireNear(Field(live, "system_pct").AsNumber(), 75,
              "live system CPU is the kernel part of the total");
}

void TestRollupsRetentionAndBoundedMemory()
{
  MonitorFixture fixture;
  fixture.config_.max_live_samples_ = 5;
  for (std::uint32_t sequence = 0; sequence <= 10; ++sequence)
  {
    fixture.Feed(MakePacket(sequence));
  }
  Require(
      Field(fixture.monitor_.Health(1'700'000'010), "raw_samples").AsInt() <= 5,
      "live samples are capped by max_live_samples");
  const auto rows = fixture.Rollups();
  Require(rows.size() == 2, "two finished 5-second windows are stored");
  Require(DumpJson(Field(rows[0], "sample_counts")) == R"({"futex":5})",
          "a rollup counts samples per state");
  Require(Field(rows[0], "group_name").AsString() == "worker",
          "threads are grouped by name prefix");
  Require(fixture.storage_.Flush(1'700'000'000 + 10 * 86400).has_value(),
          "a flush on a later day succeeds");
  Require(DayFiles(fixture.directory_.Path()).empty(),
          "day files past the retention period are deleted");
}

// Feeds a minute at 1 Hz and checks that memory holds only the ten seconds
// that the live view reads, and that its rates and state mix cover them.
void TestMemoryHoldsOnlyTheLiveWindow()
{
  MonitorFixture fixture;
  for (std::uint32_t sequence = 0; sequence <= 60; ++sequence)
  {
    auto record = MakeRecord();
    record.utime_ = sequence < 50 ? 0 : (sequence - 50) * 100;
    record.read_bytes_ = sequence < 50 ? 0 : (sequence - 50) * 4096;
    fixture.Feed(sequence, record);
  }
  const auto samples =
      Field(fixture.monitor_.Health(1'700'000'060), "raw_samples").AsInt();
  Require(samples == 11, "eleven samples span the ten-second window");
  const auto live = fixture.Thread(1'700'000'060);
  RequireNear(Field(live, "cpu_pct").AsNumber(), 100,
              "the rates start at the oldest sample of the window");
  RequireNear(Field(live, "read_bps").AsNumber(), 4096,
              "the I/O rate starts there too");
  Require(DumpJson(Field(live, "state_mix")) == R"({"futex":11})",
          "the state mix counts every sample of the window");
}

// A thread that is missing from incomplete ticks keeps the window before its
// own newest sample, not before the newest tick.
void TestLateThreadKeepsItsWindow()
{
  MonitorFixture fixture;
  auto late = MakeRecord();
  late.tid_ = 43;
  for (std::uint32_t sequence = 0; sequence <= 28; ++sequence)
  {
    auto packet = sequence <= 20 ? MakePacket(sequence, {MakeRecord(), late})
                                 : MakePacket(sequence, {MakeRecord()});
    packet.chunks_ = sequence <= 20 ? 1 : 2;
    fixture.Feed(packet);
  }
  const auto threads = fixture.Threads(1'700'000'028);
  Require(threads.size() == 2, "the late thread is still reported");
  for (const auto& thread : threads)
  {
    Require(DumpJson(Field(thread, "state_mix")) == R"({"futex":11})",
            "each thread has a full window");
  }
}

// The startup reservation follows what a full window needs, not a larger
// max_live_samples.
void TestLiveSampleLimit()
{
  static_assert(LiveSampleLimit(5) == 5);
  static_assert(LiveSampleLimit(kMaxLiveSamplesLimit) ==
                kMaxTrackedThreads * kMaxWindowSamples);
  // The shortest sampling interval is 100 ms.
  static_assert(kMaxWindowSamples > kLiveWindowS / 0.1 + 1);
}

void TestIoFaultAndSwitchRates()
{
  MonitorFixture fixture;
  for (std::uint32_t sequence = 0; sequence <= 10; ++sequence)
  {
    auto record = MakeRecord();
    record.wchan_ = "do_epoll_wait";
    record.read_bytes_ = sequence * 4096;
    record.write_bytes_ = sequence * 100;
    record.major_faults_ = sequence;
    record.timeslices_ = sequence * 3;
    fixture.Feed(sequence, record);
  }
  const auto live = fixture.Thread(1'700'000'010);
  Require(Field(live, "wchan").AsString() == "do_epoll_wait", "live wchan");
  RequireNear(Field(live, "read_bps").AsNumber(), 4096, "live read rate");
  RequireNear(Field(live, "write_bps").AsNumber(), 100, "live write rate");
  RequireNear(Field(live, "switches_per_s").AsNumber(), 3,
              "live context switch rate");
  RequireNear(Field(live, "major_faults_per_s").AsNumber(), 1,
              "live major fault rate");
  const auto rows = fixture.Rollups();
  Require(rows.size() == 2, "two finished windows");
  const auto& row = rows[1];
  RequireNear(Field(row, "read_bps").AsNumber(), 4096, "rollup read rate");
  RequireNear(Field(row, "write_bps").AsNumber(), 100, "rollup write rate");
  Require(Field(row, "major_faults_delta").AsInt() == 5, "rollup major faults");
  Require(Field(row, "timeslices_delta").AsInt() == 15,
          "rollup context switches");
  Require(DumpJson(Field(row, "sample_counts")) == R"({"poll":5})",
          "epoll waits count as poll");
  // Without readable io files there is no I/O rate at all, rather than zero.
  for (std::uint32_t sequence = 11; sequence <= 12; ++sequence)
  {
    auto record = MakeRecord();
    record.flags_ = kIoUnavailable;
    auto packet = MakePacket(sequence, {record});
    packet.session_ = 2;
    fixture.Feed(packet);
  }
  Require(Field(fixture.Thread(1'700'000'012), "read_bps").IsNull(),
          "unreadable io gives no read rate");
}

void TestUnreadableIoSampleDoesNotResetThread()
{
  MonitorFixture fixture;
  const auto with_io = [](std::uint64_t p_read, std::uint64_t p_write)
  {
    auto record = MakeRecord();
    record.read_bytes_ = p_read;
    record.write_bytes_ = p_write;
    return record;
  };
  for (std::uint32_t sequence = 0; sequence < 3; ++sequence)
  {
    fixture.Feed(sequence, with_io(5000, 5000));
  }
  auto unreadable = MakeRecord();
  unreadable.flags_ = kIoUnavailable;
  fixture.Feed(3, unreadable);
  auto live = fixture.Thread(1'700'000'003);
  Require(Field(live, "generation").AsInt() == 0,
          "io counters reading zero because io is unreadable is not tid reuse");
  Require(Field(live, "read_bps").IsNull(), "and does not fake traffic");
  for (std::uint32_t sequence = 4; sequence <= 10; ++sequence)
  {
    fixture.Feed(sequence, with_io(5000 + (sequence - 3) * 100, 5000));
  }
  live = fixture.Thread(1'700'000'010);
  Require(Field(live, "generation").AsInt() == 0, "still the same thread");
  // 700 bytes over the 10 s since sample 0.
  RequireNear(Field(live, "read_bps").AsNumber(), 70, "live read rate");
  RequireNear(Field(fixture.Rollups()[1], "read_bps").AsNumber(), 100,
              "rollup read rate");
  fixture.Feed(11, with_io(0, 0));
  Require(Field(fixture.Thread(1'700'000'011), "generation").AsInt() == 1,
          "a real counter drop is still tid reuse");
}

void TestExistingDayFileGainsNewRollupColumns()
{
  MonitorFixture fixture;
  {
    // thread_rollup as it was before read_bps, write_bps, major_faults_delta,
    // user_pct and system_pct were added.
    auto old =
        OpenDatabase(fixture.directory_.Path() / "2023-11-14.sqlite3", false);
    Require(old.has_value(), "the old day file opens");
    const auto created = Execute(
        old->get(),
        "CREATE TABLE thread_rollup (ts REAL NOT NULL, session TEXT NOT "
        "NULL, tid INTEGER NOT NULL, name TEXT NOT NULL, group_name TEXT "
        "NOT NULL, cpu_pct REAL, run_delay_pct REAL, sample_counts TEXT "
        "NOT NULL, timeslices_delta INTEGER, samples INTEGER NOT NULL, "
        "expected_samples REAL NOT NULL, valid INTEGER NOT NULL, "
        "generation INTEGER NOT NULL, PRIMARY KEY(ts, session, tid, "
        "generation))");
    Require(created.has_value(), "the old table is created");
    const auto inserted = Execute(
        old->get(),
        "INSERT INTO thread_rollup VALUES (1700000000.0, '99', 50, "
        "'legacy', 'ungrouped', 12.5, 0.0, '{\"running\":5}', 10, 5, 5.0, "
        "1, 0)");
    Require(inserted.has_value(), "legacy rollup row inserted");
  }
  // A read-only History() query against an unmigrated day file must work
  // cleanly without user_pct/system_pct columns.
  const auto pre_migration = History(fixture.directory_.Path(), "99", 50,
                                     1'699'999'990, 1'700'000'010);
  Require(pre_migration.size() == 1 &&
              pre_migration[0].Find("user_pct") == nullptr &&
              pre_migration[0].Find("system_pct") == nullptr,
          "read-only History() reads unmigrated pre-change day files safely");
  RequireNear(Field(pre_migration[0], "cpu_pct").AsNumber(), 12.5,
              "unmigrated day file preserves cpu_pct");
  for (std::uint32_t sequence = 0; sequence <= 10; ++sequence)
  {
    auto record = MakeRecord();
    record.utime_ = std::uint64_t{sequence} * 30;
    record.stime_ = std::uint64_t{sequence} * 10;
    fixture.Feed(MakePacket(sequence, {record}));
  }
  const auto rows = fixture.Rollups();
  Require(!rows.empty(), "rows are written to the old day file");
  RequireNear(Field(rows[0], "read_bps").AsNumber(), 0,
              "the old file gained the read_bps column");
  RequireNear(Field(rows[0], "user_pct").AsNumber(), 30,
              "the old file gained the user_pct column");
  RequireNear(Field(rows[0], "system_pct").AsNumber(), 10,
              "the old file gained the system_pct column");
}

void TestLowestRateProducesValidWindows()
{
  MonitorFixture fixture;
  // 0.2 Hz: one sample per 5-second window, each a busy thread.
  for (std::uint32_t sequence = 0; sequence < 5; ++sequence)
  {
    auto record = WithUtime(sequence * 500);
    record.state_ = 'R';
    auto packet = MakePacket(sequence, {record});
    packet.interval_ms_ = 5000;
    packet.monotonic_ns_ = (1000 + std::uint64_t{sequence} * 5) * 1'000'000'000;
    packet.wall_ns_ =
        (1'700'000'000 + std::uint64_t{sequence} * 5) * 1'000'000'000;
    fixture.Feed(packet);
  }
  const auto rows = fixture.Rollups();
  Require(rows.size() == 4, "one rollup per finished window");
  Require(Field(rows[0], "valid").AsInt() == 0,
          "the first window has no earlier sample to measure from");
  for (std::size_t index = 1; index < rows.size(); ++index)
  {
    Require(Field(rows[index], "valid").AsInt() == 1,
            "later windows measure from the previous window's last sample");
    RequireNear(Field(rows[index], "cpu_pct").AsNumber(), 100,
                "rollup CPU at the lowest rate");
  }
}

// Rate changes inside one session retain counter baselines and valid rollups.
void TestRateChangesWithinSession()
{
  MonitorFixture fixture;
  std::uint32_t sequence = 0;
  std::uint64_t elapsed_ms = 0;
  for (const std::uint32_t interval_ms : {200U, 1000U, 5000U, 200U})
  {
    for (std::uint32_t sample = 0; sample < 15000U / interval_ms; ++sample)
    {
      auto record = WithUtime(elapsed_ms / 10);
      record.state_ = 'R';
      auto packet = MakePacket(sequence++, {record});
      packet.interval_ms_ = interval_ms;
      packet.monotonic_ns_ = (1'000'000 + elapsed_ms) * 1'000'000;
      packet.wall_ns_ = (1'700'000'000'000 + elapsed_ms) * 1'000'000;
      fixture.Feed(packet);
      elapsed_ms += interval_ms;
    }
  }
  const auto rows = fixture.Rollups();
  Require(rows.size() >= 10, "rate changes keep completed windows");
  for (const auto& row : rows)
  {
    if (Field(row, "valid").AsInt() != 0)
    {
      RequireNear(Field(row, "cpu_pct").AsNumber(), 100,
                  "CPU stays correct across rate changes");
    }
  }
  const auto health = fixture.monitor_.Health(1'700'000'060);
  Require(Field(health, "late_packets").AsInt() == 0,
          "rate changes do not retire the session");
}

// Checks both rate transitions inside windows with proportional counters.
// Every completed window must keep its expected count and measured rates.
void TestRateChangesInsideRollupWindows()
{
  MonitorFixture fixture;
  std::uint32_t sequence = 0;
  const auto feed = [&](std::uint64_t p_elapsed_ms, std::uint32_t p_interval_ms)
  {
    auto record = WithUtime(p_elapsed_ms / 20);
    record.stime_ = p_elapsed_ms / 20;
    record.state_ = 'R';
    record.run_delay_ = p_elapsed_ms * 100'000;
    record.read_bytes_ = p_elapsed_ms;
    record.write_bytes_ = p_elapsed_ms / 2;
    auto packet = MakePacket(sequence++, {record});
    packet.interval_ms_ = p_interval_ms;
    packet.monotonic_ns_ = (1'000'000 + p_elapsed_ms) * 1'000'000;
    packet.wall_ns_ = (1'700'000'000'000 + p_elapsed_ms) * 1'000'000;
    fixture.Feed(packet);
  };
  for (std::uint64_t elapsed_ms = 0; elapsed_ms <= 5800; elapsed_ms += 200)
  {
    feed(elapsed_ms, 200);
  }
  feed(10800, 5000);
  for (std::uint64_t elapsed_ms = 11000; elapsed_ms <= 16000; elapsed_ms += 200)
  {
    feed(elapsed_ms, 200);
  }
  const auto rows = fixture.Rollups();
  Require(rows.size() == 3, "three completed windows span both transitions");
  RequireNear(Field(rows[0], "expected_samples").AsNumber(), 25,
              "the unchanged fast window expects 25 samples");
  RequireNear(Field(rows[1], "expected_samples").AsNumber(), 4.84,
              "the slow transition weights time at each rate");
  RequireNear(Field(rows[2], "expected_samples").AsNumber(), 21.16,
              "the fast transition weights time at each rate");
  for (const auto& row : rows)
  {
    Require(Field(row, "valid").AsInt() == 1,
            "every completed transition window is valid");
    RequireNear(Field(row, "cpu_pct").AsNumber(), 100,
                "transition windows keep CPU rates");
    RequireNear(Field(row, "run_delay_pct").AsNumber(), 10,
                "transition windows keep run delay rates");
    RequireNear(Field(row, "read_bps").AsNumber(), 1000,
                "transition windows keep read rates");
    RequireNear(Field(row, "write_bps").AsNumber(), 500,
                "transition windows keep write rates");
  }
}

// Checks that five of 25 samples at a fixed rate still fail window coverage.
void TestUnchangedRateLossInvalidatesRollup()
{
  MonitorFixture fixture;
  for (std::uint32_t elapsed_ms = 0; elapsed_ms <= 5000; elapsed_ms += 1000)
  {
    auto packet = MakePacket(elapsed_ms / 200, {WithUtime(elapsed_ms / 10)});
    packet.interval_ms_ = 200;
    packet.monotonic_ns_ = (1'000'000ULL + elapsed_ms) * 1'000'000;
    packet.wall_ns_ = (1'700'000'000'000ULL + elapsed_ms) * 1'000'000;
    fixture.Feed(packet);
  }
  const auto rows = fixture.Rollups();
  Require(rows.size() == 1 && Field(rows[0], "samples").AsInt() == 5,
          "one completed window retains the five received samples");
  RequireNear(Field(rows[0], "expected_samples").AsNumber(), 25,
              "packet loss does not lower the expected count");
  Require(Field(rows[0], "valid").AsInt() == 0 &&
              Field(rows[0], "cpu_pct").IsNull() &&
              Field(rows[0], "run_delay_pct").IsNull() &&
              Field(rows[0], "read_bps").IsNull() &&
              Field(rows[0], "write_bps").IsNull(),
          "insufficient coverage omits the measured rates");
}

// Checks that missing ticks cannot be hidden by a later rate change. Unknown
// time keeps the higher observed rate, and later complete windows recover.
void TestRateChangesAfterMissingSamples()
{
  const auto feed = [](MonitorFixture& p_fixture, std::uint32_t p_sequence,
                       std::uint64_t p_elapsed_ms, std::uint32_t p_interval_ms)
  {
    auto packet = MakePacket(p_sequence, {WithUtime(p_elapsed_ms / 10)});
    packet.interval_ms_ = p_interval_ms;
    packet.monotonic_ns_ = (1'000'000 + p_elapsed_ms) * 1'000'000;
    packet.wall_ns_ = (1'700'000'000'000 + p_elapsed_ms) * 1'000'000;
    p_fixture.Feed(packet);
  };
  for (const bool missing_ticks : {false, true})
  {
    MonitorFixture fixture;
    for (std::uint32_t sequence = 0; sequence <= 5; ++sequence)
    {
      feed(fixture, sequence, sequence * 200, 200);
    }
    if (!missing_ticks)
    {
      // Empty partial ticks keep the thread but omit its record.
      for (std::uint32_t sequence = 6; sequence < 25; ++sequence)
      {
        auto packet = MakePacket(sequence, {});
        packet.chunks_ = 2;
        packet.interval_ms_ = 200;
        packet.monotonic_ns_ = (1'000'000ULL + sequence * 200) * 1'000'000;
        packet.wall_ns_ = (1'700'000'000'000ULL + sequence * 200) * 1'000'000;
        fixture.Feed(packet);
      }
    }
    // Samples 6..24 were lost. Only the interval 4.8..9.8 s is slow.
    feed(fixture, 25, 9800, 5000);
    for (std::uint32_t sequence = 26; sequence <= 51; ++sequence)
    {
      feed(fixture, sequence, 10000 + (sequence - 26) * 200, 200);
    }
    const auto rows = fixture.Rollups();
    Require(rows.size() == 3, "three windows finish across loss and recovery");
    RequireNear(Field(rows[0], "expected_samples").AsNumber(), 24.04,
                "the slow interval starts after the missing fast samples");
    Require(Field(rows[0], "samples").AsInt() == 6 &&
                Field(rows[0], "valid").AsInt() == 0 &&
                Field(rows[0], "cpu_pct").IsNull(),
            "nineteen missing fast samples invalidate the first window");
    for (std::size_t index = 1; index < rows.size(); ++index)
    {
      Require(Field(rows[index], "valid").AsInt() == 1,
              "complete windows recover after the loss");
      RequireNear(Field(rows[index], "cpu_pct").AsNumber(), 100,
                  "recovered windows keep the measured CPU rate");
    }
  }
  {
    MonitorFixture fixture;
    for (std::uint32_t sequence = 0; sequence < 25; ++sequence)
    {
      feed(fixture, sequence, sequence * 200, 200);
    }
    // Missing fast ticks extend into the next window before a 1 Hz tick.
    for (std::uint32_t sequence = 35; sequence <= 38; ++sequence)
    {
      feed(fixture, sequence, 7800 + (sequence - 35) * 1000, 1000);
    }
    const auto rows = fixture.Rollups();
    Require(rows.size() == 2 && Field(rows[0], "valid").AsInt() == 1,
            "loss after a complete window keeps that window valid");
    RequireNear(Field(rows[1], "expected_samples").AsNumber(), 12.2,
                "the next window keeps its unknown fast prefix");
    Require(Field(rows[1], "samples").AsInt() == 3 &&
                Field(rows[1], "valid").AsInt() == 0,
            "loss across a window boundary is not hidden by throttling");
  }
  {
    MonitorFixture fixture;
    feed(fixture, 0, 0, 5000);
    feed(fixture, 1, 5000, 5000);
    // Recovery starts after 5 s; fast ticks 2..20 are lost.
    for (std::uint32_t sequence = 21; sequence <= 26; ++sequence)
    {
      feed(fixture, sequence, 9000 + (sequence - 21) * 200, 200);
    }
    const auto rows = fixture.Rollups();
    Require(rows.size() == 2, "two windows finish around recovery loss");
    RequireNear(Field(rows[1], "expected_samples").AsNumber(), 25,
                "unknown recovery time keeps the higher rate");
    Require(Field(rows[1], "samples").AsInt() == 6 &&
                Field(rows[1], "valid").AsInt() == 0,
            "missing recovery ticks still invalidate the window");
  }
}

void TestFallbackHasNoRunDelay()
{
  MonitorFixture fixture;
  for (std::uint32_t sequence = 0; sequence <= 10; ++sequence)
  {
    auto record = MakeRecord();
    record.state_ = 'R';
    record.run_delay_ = sequence;
    auto packet = MakePacket(sequence, {record});
    packet.flags_ = kStatusFallback;
    fixture.Feed(packet);
  }
  Require(Field(fixture.Thread(1'700'000'010), "run_delay_pct").IsNull(),
          "fallback mode has no live run delay");
  const auto rows = fixture.Rollups();
  Require(rows.size() == 2 && Field(rows[1], "valid").AsInt() == 1,
          "fallback windows are still valid");
  Require(Field(rows[1], "run_delay_pct").IsNull(),
          "fallback mode has no rollup run delay");
}

void TestSequenceWrapIsNotPacketLoss()
{
  MonitorFixture fixture;
  auto last = MakePacket(std::numeric_limits<std::uint32_t>::max());
  last.monotonic_ns_ = 1000ULL * 1'000'000'000;
  last.wall_ns_ = 1'700'000'000ULL * 1'000'000'000;
  auto first = MakePacket(0);
  first.monotonic_ns_ = 1001ULL * 1'000'000'000;
  first.wall_ns_ = 1'700'000'001ULL * 1'000'000'000;
  fixture.Feed(last);
  fixture.Feed(first);
  RequireNear(Field(fixture.monitor_.Health(1'700'000'001), "packet_loss_pct")
                  .AsNumber(),
              0, "the sequence number wrapping to 0 is not loss");
}

// Checks last_ran: it starts at the first sample, stays put while the
// thread's counters are still, and moves to the sample that shows the
// thread ran, for each counter that can show it.
void TestLastRan()
{
  MonitorFixture fixture;
  for (std::uint32_t sequence = 0; sequence <= 5; ++sequence)
  {
    fixture.Feed(sequence, MakeRecord());
  }
  auto thread = fixture.Thread(1'700'000'005);
  RequireNear(Field(thread, "last_ran").AsNumber(), 1'700'000'000,
              "a thread that never ran keeps the time it was first seen");
  RequireNear(Field(thread, "last_sample").AsNumber(), 1'700'000'005,
              "while its samples keep coming");
  auto record = MakeRecord();
  ++record.timeslices_;
  fixture.Feed(6, record);
  fixture.Feed(7, record);
  RequireNear(Field(fixture.Thread(1'700'000'007), "last_ran").AsNumber(),
              1'700'000'006,
              "one more time slice is the sample at which it ran");
  ++record.stime_;
  fixture.Feed(8, record);
  RequireNear(Field(fixture.Thread(1'700'000'008), "last_ran").AsNumber(),
              1'700'000'008,
              "CPU time without a switch (a busy loop) counts as running");
  record.run_delay_ += 1000;
  fixture.Feed(9, record);
  RequireNear(Field(fixture.Thread(1'700'000'009), "last_ran").AsNumber(),
              1'700'000'008, "waiting to run is not running");

  // In status-fallback mode timeslices_ holds voluntary and run_delay_
  // nonvoluntary context switches; each one shows the thread ran.
  MonitorFixture fallback;
  const auto feed = [&](std::uint32_t p_sequence, const Record& p_record)
  {
    auto packet = MakePacket(p_sequence, {p_record});
    packet.flags_ = kStatusFallback;
    fallback.Feed(packet);
  };
  record = MakeRecord();
  feed(0, record);
  feed(1, record);
  RequireNear(Field(fallback.Thread(1'700'000'001), "last_ran").AsNumber(),
              1'700'000'000, "fallback: still counters, no run");
  ++record.run_delay_;
  feed(2, record);
  RequireNear(Field(fallback.Thread(1'700'000'002), "last_ran").AsNumber(),
              1'700'000'002, "fallback: a nonvoluntary switch is a run");
  ++record.timeslices_;
  feed(3, record);
  RequireNear(Field(fallback.Thread(1'700'000'003), "last_ran").AsNumber(),
              1'700'000'003, "fallback: a voluntary switch is a run");
}

// Checks thread_counts in the live view: the smallest thread count of each
// 5 s step, oldest first, at most 61 steps, and none from an older session.
void TestThreadCounts()
{
  MonitorFixture fixture;
  auto second = MakeRecord();
  second.tid_ = 43;
  for (std::uint32_t sequence = 0; sequence < 10; ++sequence)
  {
    fixture.Feed(MakePacket(sequence, sequence < 7
                                          ? std::vector{MakeRecord()}
                                          : std::vector{MakeRecord(), second}));
  }
  // [[step start, count], ...] as offsets from 1'700'000'000.
  const auto counts = [&](double p_now)
  {
    std::vector<std::pair<double, std::int64_t>> result;
    const auto snapshot = fixture.monitor_.Snapshot(p_now, {});
    for (const auto& entry : Field(snapshot, "thread_counts").AsArray())
    {
      result.emplace_back(entry.AsArray()[0].AsNumber() - 1'700'000'000,
                          entry.AsArray()[1].AsInt());
    }
    return result;
  };
  using Counts = std::vector<std::pair<double, std::int64_t>>;
  Require(counts(1'700'000'009) == Counts{{0, 1}, {5, 1}},
          "each step keeps its smallest count");
  fixture.Feed(MakePacket(10, {MakeRecord(), second}));
  Require(counts(1'700'000'010) == Counts{{0, 1}, {5, 1}, {10, 2}},
          "a new step starts at the current count");
  for (std::uint32_t sequence = 11; sequence <= 400; ++sequence)
  {
    fixture.Feed(sequence, MakeRecord());
  }
  const auto history = counts(1'700'000'400);
  Require(history.size() == kThreadCountSteps, "the history keeps 61 steps");
  RequireNear(history.front().first, 100,
              "the oldest step is 300 s before the newest");
  auto packet = MakePacket(401);
  packet.session_ = 2;
  fixture.Feed(packet);
  Require(counts(1'700'000'401) == Counts{{400, 1}},
          "a new session starts a new history");
}

// Checks wake_ms in the live view: it follows the current rules and the
// thread's current name, so a rename or a rule change shows at once
// without the thread being treated as new.
void TestThreadWakeMs()
{
  MonitorFixture fixture;
  fixture.Feed(0, MakeRecord());
  Require(Field(fixture.Thread(1'700'000'000), "wake_ms").IsNull(),
          "no rules: wake_ms is null");
  fixture.watches_ = {{"worker-", 500}, {"worker-io", 50}};
  Require(Field(fixture.Thread(1'700'000'000), "wake_ms").AsInt() == 500,
          "new rules apply to a thread already known");
  auto renamed = MakeRecord();
  renamed.comm_ = "worker-io-1";
  fixture.Feed(1, renamed);
  const auto thread = fixture.Thread(1'700'000'001);
  Require(Field(thread, "wake_ms").AsInt() == 50,
          "a renamed thread matches by its new name");
  Require(Field(thread, "generation").AsInt() == 0,
          "the rename keeps the thread (same group)");
  fixture.watches_ = {{"io", 50}};
  Require(Field(fixture.Thread(1'700'000'001), "wake_ms").IsNull(),
          "a thread no rule matches has a null wake_ms");
}

std::string ReadText(const std::filesystem::path& p_path)
{
  auto text = ReadFile(p_path);
  Require(text.has_value(), std::format("{} is readable", p_path.string()));
  return std::move(*text);
}

// Checks the dashboard's saved watch rules: a valid list is saved and put in
// force, survives a restart (a new WatchSettings on the same directory) and
// replaces the config rules completely; an invalid list changes nothing;
// reset deletes the file and restores the config rules; and an unusable
// saved file at startup falls back to the config rules with a reason.
void TestWatchSettingsSaveAndReset()
{
  TempDirectory directory;
  const std::vector<WatchRule> config_rules{{"worker-", 500},
                                            {"sender-", 1000}};
  const auto path = directory.Path() / "watch-rules.json";
  WatchSettings settings{config_rules, directory.Path()};
  auto described = settings.Describe();
  Require(!Field(described, "revision").AsString().empty(),
          "the editor receives a revision");
  described.Set("revision", nullptr);
  Require(
      DumpJson(described) ==
          R"({"rules":[{"prefix":"worker-","wake_ms":500},)"
          R"({"prefix":"sender-","wake_ms":1000}],"source":"config",)"
          R"("saved_error":null,"revision":null,"limits":{"prefix_max_bytes":15,)"
          R"("wake_ms_min":10,"wake_ms_max":3600000,"max_rules":64}})",
      std::format("GET /api/watches shape: {}", DumpJson(described)));

  Require(settings
              .Replace(R"({"rules":[{"prefix":"worker-io","wake_ms":50},)"
                       R"({"prefix":"io-","wake_ms":20}]})",
                       settings.Current()->revision_)
              .has_value(),
          "a valid list is accepted");
  const std::vector<WatchRule> saved_rules{{"worker-io", 50}, {"io-", 20}};
  Require(settings.Current()->rules_ == saved_rules &&
              settings.Current()->source_ == WatchSource::Dashboard,
          "the saved list replaces the config rules at once");
  Require(std::filesystem::exists(path) &&
              !std::filesystem::exists(path.string() + ".tmp"),
          "the list is saved, and the temporary file is gone");
  const auto saved_text = ReadText(path);
  Require(WatchSettings{config_rules, directory.Path()}.Current()->rules_ ==
              saved_rules,
          "a restart uses the saved list");

  // All or nothing: the second rule is invalid, so the first is not saved.
  const auto invalid = settings.Replace(
      R"({"rules":[{"prefix":"ok-","wake_ms":50},{"prefix":"bad-"}]})",
      settings.Current()->revision_);
  Require(!invalid && invalid.error().kind_ == WatchErrorKind::InvalidRules &&
              invalid.error().message_.starts_with(
                  R"(watch rule 2 (prefix "bad-"): wake_ms)"),
          "an invalid list names the bad rule");
  Require(
      settings.Current()->rules_ == saved_rules && ReadText(path) == saved_text,
      "an invalid list changes neither the rules nor the file");
  for (const std::string_view body :
       {"", "[]", "{}", R"({"rules":5})", R"({"rules":[],"extra":1})",
        R"({"rules":[{"prefix":"a","wake_ms":50,"wake":1}]})"})
  {
    const auto result = settings.Replace(body, settings.Current()->revision_);
    Require(!result && result.error().kind_ == WatchErrorKind::InvalidRules,
            std::format("body {} is rejected", DumpJson(Json(body))));
  }
  Require(ReadText(path) == saved_text, "rejected bodies save nothing");

  Require(settings.Replace(R"({"rules":[]})", settings.Current()->revision_)
                  .has_value() &&
              settings.Current()->rules_.empty() &&
              settings.Current()->source_ == WatchSource::Dashboard,
          "an empty saved list means no rules, not the config rules");

  Require(settings.Reset(settings.Current()->revision_).has_value() &&
              !std::filesystem::exists(path),
          "reset deletes the saved file");
  Require(settings.Current()->rules_ == config_rules &&
              settings.Current()->source_ == WatchSource::Config,
          "reset puts the config rules back in force");
  Require(settings.Reset(settings.Current()->revision_).has_value(),
          "reset without a saved file is fine");

  for (const std::string_view text :
       {"not json", R"({"rules":[{"prefix":"a","wake_ms":1}]})"})
  {
    std::ofstream{path} << text;
    WatchSettings restarted{config_rules, directory.Path()};
    const auto state = restarted.Current();
    Require(state->rules_ == config_rules &&
                state->source_ == WatchSource::Config && state->saved_error_ &&
                state->saved_error_->starts_with(path.string()),
            std::format("an invalid saved file ({}) falls back to the config "
                        "rules and says why",
                        text));
    Require(Field(restarted.Describe(), "saved_error").IsString(),
            "the API reports the unusable saved file");
    Require(restarted.Replace(R"({"rules":[]})", restarted.Current()->revision_)
                    .has_value() &&
                !restarted.Current()->saved_error_,
            "saving a valid list replaces the bad file and clears the error");
  }

  // A data directory that is a regular file: nothing can be saved there.
  const auto blocked = directory.Path() / "file";
  std::ofstream{blocked} << "";
  WatchSettings unwritable{config_rules, blocked};
  const auto failed =
      unwritable.Replace(R"({"rules":[{"prefix":"a","wake_ms":50}]})",
                         unwritable.Current()->revision_);
  Require(!failed && failed.error().kind_ == WatchErrorKind::SaveFailed &&
              unwritable.Current()->rules_ == config_rules,
          "a failed save is reported and changes nothing");
}

// Checks that save and reset flush the directory after changing its entry.
// Injected flush errors check unchanged rules before rename, applied rules
// after rename or deletion, interrupted flushes, and a retried reset.
void TestWatchDirectorySync()
{
  TempDirectory directory;
  const std::vector<WatchRule> config_rules{{"MsgP", 1000}};
  const std::vector<WatchRule> saved_rules{{"PrdDist", 2000}};
  const std::string_view body =
      R"({"rules":[{"prefix":"PrdDist","wake_ms":2000}]})";
  WatchSettings settings{config_rules, directory.Path()};
  const auto path = settings.Path();

  g_watch_sync = {};
  Require(settings.Replace(body, settings.Current()->revision_).has_value(),
          "save succeeds");
  Require(g_watch_sync.file_syncs_ == 1 && g_watch_sync.directory_syncs_ == 1 &&
              g_watch_sync.saved_file_exists_,
          "save flushes the file and its directory after rename");
  const auto saved_text = ReadText(path);

  g_watch_sync = {.fail_file_ = true};
  const auto failed_write =
      settings.Replace(R"({"rules":[]})", settings.Current()->revision_);
  Require(!failed_write &&
              failed_write.error().kind_ == WatchErrorKind::SaveFailed &&
              g_watch_sync.directory_syncs_ == 0 &&
              settings.Current()->rules_ == saved_rules &&
              ReadText(path) == saved_text &&
              !std::filesystem::exists(path.string() + ".tmp"),
          "a file flush error leaves the old rules and file unchanged");

  g_watch_sync = {.fail_directory_ = true};
  const auto failed_save_sync =
      settings.Replace(R"({"rules":[]})", settings.Current()->revision_);
  Require(
      !failed_save_sync &&
          failed_save_sync.error().kind_ == WatchErrorKind::SyncFailed &&
          failed_save_sync.error().message_.contains("rules were applied") &&
          failed_save_sync.error().applied_state_.has_value() &&
          Field(*failed_save_sync.error().applied_state_, "revision")
                  .AsString() == settings.Current()->revision_ &&
          g_watch_sync.directory_syncs_ == 1 &&
          settings.Current()->rules_.empty() &&
          settings.Current()->source_ == WatchSource::Dashboard &&
          WatchSettings{config_rules, directory.Path()}
              .Current()
              ->rules_.empty(),
      "a directory flush error reports uncertainty and keeps memory "
      "consistent with the replaced file");

  g_watch_sync = {.interrupt_directory_ = true};
  Require(settings.Replace(body, settings.Current()->revision_).has_value() &&
              g_watch_sync.directory_syncs_ == 2 &&
              settings.Current()->rules_ == saved_rules,
          "an interrupted directory flush is retried");
  const auto save_revision =
      Field(*failed_save_sync.error().applied_state_, "revision").AsString();
  const auto stale_save = settings.Replace(R"({"rules":[]})", save_revision);
  Require(!stale_save && stale_save.error().kind_ == WatchErrorKind::Conflict &&
              settings.Current()->rules_ == saved_rules &&
              ReadText(path) == saved_text,
          "retrying an applied save cannot replace a later editor's rules");

  g_watch_sync = {.fail_directory_ = true};
  const auto failed_reset_sync = settings.Reset(settings.Current()->revision_);
  Require(!failed_reset_sync &&
              failed_reset_sync.error().kind_ == WatchErrorKind::SyncFailed &&
              failed_reset_sync.error().applied_state_.has_value() &&
              Field(*failed_reset_sync.error().applied_state_, "revision")
                      .AsString() == settings.Current()->revision_ &&
              g_watch_sync.directory_syncs_ == 1 &&
              !g_watch_sync.saved_file_exists_ &&
              !std::filesystem::exists(path) &&
              settings.Current()->rules_ == config_rules &&
              settings.Current()->source_ == WatchSource::Config,
          "reset flushes after deletion and reports an applied reset on error");

  g_watch_sync = {};
  const auto reset_revision =
      Field(*failed_reset_sync.error().applied_state_, "revision").AsString();
  Require(settings.Replace(body, settings.Current()->revision_).has_value(),
          "another editor saves after an unconfirmed reset");
  const auto stale_reset = settings.Reset(reset_revision);
  Require(!stale_reset &&
              stale_reset.error().kind_ == WatchErrorKind::Conflict &&
              settings.Current()->rules_ == saved_rules &&
              ReadText(path) == saved_text,
          "retrying an applied reset cannot delete a later editor's rules");
  Require(settings.Reset(settings.Current()->revision_).has_value(),
          "the current editor can reset the saved rules");
  g_watch_sync = {};
  Require(settings.Reset(settings.Current()->revision_).has_value() &&
              g_watch_sync.directory_syncs_ == 1 &&
              !g_watch_sync.saved_file_exists_,
          "a retried reset flushes the directory even without a saved file");

  Require(settings.Replace(body, settings.Current()->revision_).has_value(),
          "restore saved rules");
  g_watch_sync = {};
  Require(settings.Reset(settings.Current()->revision_).has_value() &&
              g_watch_sync.directory_syncs_ == 1 &&
              !g_watch_sync.saved_file_exists_,
          "a successful reset flushes the directory after deletion");
  g_watch_sync = {};
}

// Parses the stored view a replay query returned.
Json ReplaySnapshot(const ReplayResult& p_result)
{
  Require(p_result.snapshot_.has_value(), "a recording is found");
  auto snapshot = ParseJson(*p_result.snapshot_);
  Require(snapshot.has_value(), "the stored view is JSON");
  return std::move(*snapshot);
}

// Replay preserves complete views across midnight and sampler sessions, uses
// strict stepping, and reports missing history rather than inventing a state.
void TestReplaySnapshots()
{
  TempDirectory directory;
  auto writer = ReplayWriter::Create(ReplayDirectory(directory.Path()), 7);
  Require(writer.has_value(), "the replay directory is created");
  constexpr double kMidnight = 1'700'006'400;
  const auto save = [&](double p_timestamp, std::string_view p_session,
                        std::string_view p_state)
  {
    Json snapshot =
        JsonObject{{"recorded_at", p_timestamp},
                   {"health", JsonObject{{"session", p_session}, {"pid", 42}}},
                   {"threads", JsonArray{JsonObject{{"tid", 42},
                                                    {"generation", 1},
                                                    {"state", p_state},
                                                    {"wchan", "futex_wait"},
                                                    {"cpu", 3},
                                                    {"cpu_pct", 25.0}}}}};
    Require(writer->Write(p_timestamp, DumpJson(snapshot)).has_value(),
            "complete snapshot is stored");
  };
  save(kMidnight - 1, "18446744073709551615", "futex");
  save(kMidnight + 1, "2", "running");
  save(kMidnight + 3, "2", "sleep");
  const auto bounds = Replay(directory.Path(), {});
  Require(bounds.first_ && bounds.last_ && !bounds.snapshot_,
          "bounds load without a snapshot");
  RequireNear(*bounds.first_, kMidnight - 1, "bounds include yesterday");
  RequireNear(*bounds.last_, kMidnight + 3, "bounds include today");
  const auto exact = ReplaySnapshot(Replay(directory.Path(), {kMidnight + 1}));
  Require(Field(Field(exact, "health"), "session").AsString() == "2",
          "process session comes from the recording");
  Require(Field(Field(exact, "threads").AsArray()[0], "state").AsString() ==
              "running",
          "recorded thread state is preserved");
  const auto between = ReplaySnapshot(Replay(directory.Path(), {kMidnight}));
  Require(Field(Field(between, "health"), "session").AsString() ==
              "18446744073709551615",
          "previous frame retains an old session without numeric rounding");
  RequireNear(Field(ReplaySnapshot(
                        Replay(directory.Path(), {kMidnight + 1, "previous"})),
                    "recorded_at")
                  .AsNumber(),
              kMidnight - 1, "previous crosses UTC midnight");
  RequireNear(
      Field(ReplaySnapshot(Replay(directory.Path(), {kMidnight - 1, "next"})),
            "recorded_at")
          .AsNumber(),
      kMidnight + 1, "next excludes the current frame");
  for (const ReplayQuery query :
       {ReplayQuery{kMidnight - 2, "at"}, ReplayQuery{kMidnight + 3, "next"}})
  {
    Require(!Replay(directory.Path(), query).snapshot_,
            "missing recordings stay missing");
  }
  // A new day prunes recordings older than the retention period.
  save(kMidnight + 8 * 86400, "3", "sleep");
  Require(*Replay(directory.Path(), {}).first_ == kMidnight + 8 * 86400,
          "day retention deletes old recordings");
}

// A damaged or half-created replay file is skipped: the others still answer.
void TestReplaySkipsUnreadableFiles()
{
  TempDirectory directory;
  auto writer = ReplayWriter::Create(ReplayDirectory(directory.Path()), 7);
  Require(writer.has_value(), "the replay directory is created");
  constexpr double kDay = 1'700'006'400;  // 2023-11-15 UTC
  Require(writer->Write(kDay + 10, R"({"recorded_at":1})").has_value() &&
              writer->Write(kDay + 86400 + 10, R"({"recorded_at":2})"),
          "two days are recorded");
  {
    std::ofstream garbage{ReplayDirectory(directory.Path()) /
                          "2023-11-14.sqlite3"};
    for (int line = 0; line < 100; ++line)
    {
      garbage << "not a database";
    }
  }
  auto empty = OpenDatabase(
      ReplayDirectory(directory.Path()) / "2023-11-17.sqlite3", false);
  Require(empty.has_value(), "a file without the table is created");
  const auto bounds = Replay(directory.Path(), {});
  Require(bounds.first_ && *bounds.first_ == kDay + 10,
          "the oldest readable file gives the first bound");
  Require(bounds.last_ && *bounds.last_ == kDay + 86400 + 10,
          "the newest readable file gives the last bound");
  Require(Replay(directory.Path(), {kDay + 3 * 86400}).snapshot_ ==
              R"({"recorded_at":2})",
          "the search continues past an unreadable day");
  Require(Replay(directory.Path(), {kDay - 86400, "next"}).snapshot_ ==
              R"({"recorded_at":1})",
          "next skips the damaged older file");
}

// The recorder writes on its own thread; failures are logged, not fatal,
// and a disabled recorder writes nothing.
void TestSnapshotRecorder()
{
  TempDirectory directory;
  const auto view =
      std::make_shared<const std::string>(R"({"recorded_at":1700006410})");
  {
    SnapshotRecorder disabled{directory.Path(), 7, 0};
    Require(disabled.Start().has_value(), "a disabled recorder starts");
    disabled.Offer(1'700'006'410, view);
  }
  Require(!std::filesystem::exists(ReplayDirectory(directory.Path())),
          "a disabled recorder creates nothing");
  const auto blocker = directory.Path() / "file";
  std::ofstream{blocker} << "";
  {
    SnapshotRecorder failing{blocker / "data", 7, 1};
    Require(failing.Start().has_value(), "the recorder starts");
    failing.Offer(1'700'006'410, view);
    failing.Stop();
  }
  SnapshotRecorder recorder{directory.Path(), 7, 60};
  Require(recorder.Start().has_value(), "the recorder starts");
  recorder.Offer(1'700'006'410, view);
  recorder.Offer(1'700'006'411, view);
  recorder.Stop();
  const auto bounds = Replay(directory.Path(), {});
  Require(bounds.first_ && *bounds.first_ == 1'700'006'410 &&
              *bounds.last_ == 1'700'006'410,
          "stopping writes the waiting view, one per interval");

  // A new root takes effect without stopping the recorder, and the frame
  // offered for the old root stays there.
  TempDirectory first;
  TempDirectory second;
  SnapshotRecorder moving{first.Path(), 7, 60};
  Require(moving.Start().has_value(), "the moving recorder starts");
  moving.Offer(1'700'006'410, view);
  moving.SetRoot(second.Path());
  moving.Offer(1'700'006'420, view);
  Require(moving.Start().has_value(), "starting twice is harmless");
  moving.Stop();
  const auto old_root = Replay(first.Path(), {});
  const auto new_root = Replay(second.Path(), {});
  Require(!new_root.first_ || *new_root.first_ == 1'700'006'420,
          "the new root has only its own frame");
  Require(!old_root.first_ || *old_root.first_ == 1'700'006'410,
          "the old root has only its own frame");
  Require(new_root.first_.has_value(), "the frame after SetRoot is written");
}

// Reusing a recorder changes its directory on the worker, keeping views
// separate.
void TestRecorderTargetChange()
{
  TempDirectory directory;
  const auto first_root = directory.Path() / "one";
  const auto second_root = directory.Path() / "two";
  SnapshotRecorder recorder{first_root, 7, 0.5};
  Require(recorder.Start().has_value(), "target recorder starts");
  recorder.Offer(1'700'006'410,
                 std::make_shared<const std::string>(
                     R"({"recorded_at":1700006410,"target":"one"})"));
  recorder.SetRoot(second_root);
  recorder.Offer(1'700'006'420,
                 std::make_shared<const std::string>(
                     R"({"recorded_at":1700006420,"target":"two"})"));
  recorder.Stop();
  const auto second = Replay(second_root, {1'700'006'421});
  Require(
      second.snapshot_ && second.snapshot_->find("two") != std::string::npos,
      "new target view uses its own directory");
  const auto first = Replay(first_root, {});
  Require(!first.last_ || *first.last_ == 1'700'006'410,
          "a pending new view cannot enter the old target directory");
  auto merged = MergeReplay(ReplayResult{20, 30, R"({"recorded_at":25})"},
                            ReplayResult{1, 10, R"({"recorded_at":5})"}, "at");
  Require(merged.first_ == 1 && merged.last_ == 30 &&
              merged.snapshot_ == R"({"recorded_at":25})",
          "default replay keeps legacy bounds and the newest selected frame");
}

// A target key keeps only that target's frames, in the snapshot and in the
// bounds, even when another target recorded the newest and the oldest frames.
void TestReplayTargetFilter()
{
  TempDirectory directory;
  auto writer = ReplayWriter::Create(ReplayDirectory(directory.Path()), 7);
  Require(writer.has_value(), "the shared writer opens");
  for (const auto& [time, target] :
       {std::pair{1'700'006'410, "host-a/default"},
        std::pair{1'700'006'420, "host-b/default"},
        std::pair{1'700'006'430, "host-a/default"}})
  {
    Require(
        writer
            ->Write(time, std::format(R"({{"recorded_at":{},"target":"{}"}})",
                                      time, target))
            .has_value(),
        "a frame is written");
  }
  const auto only_b =
      Replay(directory.Path(), {1'700'006'440, "at", "host-b/default"});
  Require(only_b.first_ == 1'700'006'420 && only_b.last_ == 1'700'006'420,
          "the bounds hold only the frames of the target");
  Require(
      only_b.snapshot_ && only_b.snapshot_->find("host-b") != std::string::npos,
      "the newest frame at the time is the target's, not host-a's");
  Require(!Replay(directory.Path(), {1'700'006'430, "next", "host-b/default"})
               .snapshot_,
          "no later frame of the target");
  const auto none =
      Replay(directory.Path(), {1'700'006'440, "at", "host-c/default"});
  Require(!none.first_ && !none.last_ && !none.snapshot_,
          "a target without frames finds none");
  Require(Replay(directory.Path(), {}).last_ == 1'700'006'430,
          "no key reads every frame");
}

// Omitted settings leave raw storage off and enable one-second recording;
// explicit values enable raw storage or disable recording. Invalid recording
// intervals and live sample limits fail validation.
void TestReplayConfig()
{
  // Sender lists accept normalized addresses and reject mixed or invalid forms.
  const auto senders = ParseConfig("sampler_ips=[\"127.0.0.1\",\"::1\"]");
  Require(senders && senders->sampler_ips_.size() == 2,
          "multiple sampler addresses are accepted");
  Require(ParseConfig("sampler_ip=\"127.0.0.1\"")->sampler_ips_.size() == 1,
          "legacy sender becomes a list of one");
  for (const auto text : {"sampler_ips=[]", "sampler_ips=[1]",
                          "sampler_ips=[\"127.0.0.1\",\"127.0.0.1\"]",
                          "sampler_ip=\"\"\nsampler_ips=[\"::1\"]"})
  {
    Require(!ParseConfig(text), "invalid sender list is rejected");
  }
  const auto targets = ParseConfig(
      "[[target]]\nhost=\"host-a\"\nid=\"orders\"\nreplay_interval_s=0\n");
  Require(targets && targets->targets_.size() == 1 &&
              targets->targets_[0].replay_interval_s_ == 0,
          "per-target replay interval");
  Require(
      !ParseConfig(
          "[[target]]\nhost=\"host-a\"\nid=\"orders\"\nreplay_interval_s=-1\n"),
      "invalid per-target recording interval");
  const auto defaults = ParseConfig("");
  Require(
      defaults && !defaults->store_raw_ && defaults->replay_interval_s_ == 1,
      "raw storage defaults to off and one-second recording to enabled");
  const auto enabled = ParseConfig("store_raw=true\n");
  Require(enabled && enabled->store_raw_,
          "raw storage can be enabled explicitly");
  const auto disabled = ParseConfig("store_raw=false\nreplay_interval_s=0\n");
  Require(
      disabled && !disabled->store_raw_ && disabled->replay_interval_s_ == 0,
      "raw storage and recording can be disabled explicitly");
  for (const std::string_view text :
       {"replay_interval_s=0", "replay_interval_s=0.5", "replay_interval_s=1",
        "replay_interval_s=60"})
  {
    Require(ParseConfig(text).has_value(), "supported recording cadence");
  }
  for (const std::string_view text :
       {"replay_interval_s=-1", "replay_interval_s=0.1", "replay_interval_s=61",
        "replay_interval_s=true", "replay_interval_s=nan"})
  {
    Require(!ParseConfig(text), "invalid recording cadence is rejected");
  }
  Require(ParseConfig("").value().target_idle_expiry_s_ == 600,
          "idle targets are released after ten minutes by default");
  for (const std::string_view text :
       {"target_idle_expiry_s=1", "target_idle_expiry_s=0.5e1",
        "target_idle_expiry_s=86400"})
  {
    Require(ParseConfig(text).has_value(), "supported idle expiry");
  }
  for (const std::string_view text :
       {"target_idle_expiry_s=0", "target_idle_expiry_s=86401",
        "target_idle_expiry_s=true", "target_idle_expiry_s=nan"})
  {
    Require(!ParseConfig(text), "invalid idle expiry is rejected");
  }
  Require(ParseConfig("max_live_samples=10000000\nmax_targets=1").has_value() &&
              !ParseConfig("max_live_samples=10000001\nmax_targets=1"),
          "max_live_samples has an upper limit");
  Require(ParseConfig("").has_value(),
          "the default history budget for every slot fits the limit");
  Require(ParseConfig("max_live_samples=2500000\nmax_targets=4").has_value() &&
              !ParseConfig("max_live_samples=2500001\nmax_targets=4") &&
              !ParseConfig("max_targets=0"),
          "the history budget of all slots has an upper limit");
}

// Checks [[watch]] parsing: valid rules keep their order, and each invalid
// rule fails with a message that names the rule and says what is allowed.
// Each case is a config with one bad [[watch]] table after a good one.
void TestWatchConfig()
{
  const auto parsed = ParseConfig(
      "[[watch]]\nprefix = \"worker-\"\nwake_ms = 500\n"
      "[[watch]]\nprefix = \"worker-io\"\nwake_ms = 3600000\n"
      "[[watch]]\nprefix = \"x\"\nwake_ms = 10\n");
  Require(parsed.has_value(), "valid watch rules parse");
  Require(parsed->watches_ == std::vector<WatchRule>{{"worker-", 500},
                                                     {"worker-io", 3'600'000},
                                                     {"x", 10}},
          "watch rules keep their prefixes, wake_ms and order");
  Require(ParseConfig("")->watches_.empty(), "watch rules are optional");

  const std::string good = "[[watch]]\nprefix = \"worker-\"\nwake_ms = 500\n";
  const std::vector<std::pair<std::string, std::string_view>> cases{
      {"[[watch]]\nprefix = \"a\"\nwake = 500\n",
       "watch rule 2: unknown key \"wake\"; the allowed keys are prefix and "
       "wake_ms"},
      {"[[watch]]\nwake_ms = 500\n",
       "watch rule 2: prefix must be text of 1 to 15 bytes"},
      {"[[watch]]\nprefix = \"\"\nwake_ms = 500\n",
       "watch rule 2: prefix must be text of 1 to 15 bytes"},
      {"[[watch]]\nprefix = \"0123456789abcdef\"\nwake_ms = 500\n",
       "watch rule 2: prefix must be text of 1 to 15 bytes"},
      {"[[watch]]\nprefix = 5\nwake_ms = 500\n",
       "watch rule 2: prefix must be text of 1 to 15 bytes"},
      {"[[watch]]\nprefix = \"a\"\n",
       "watch rule 2 (prefix \"a\"): wake_ms must be a whole number of "
       "milliseconds from 10 to 3600000"},
      {"[[watch]]\nprefix = \"a\"\nwake_ms = 9\n", "from 10 to 3600000"},
      {"[[watch]]\nprefix = \"a\"\nwake_ms = 3600001\n", "from 10 to 3600000"},
      {"[[watch]]\nprefix = \"a\"\nwake_ms = 500.5\n", "from 10 to 3600000"},
      {"[[watch]]\nprefix = \"a\"\nwake_ms = \"500\"\n", "from 10 to 3600000"},
      {"[[watch]]\nprefix = \"worker-\"\nwake_ms = 50\n",
       "watch rule 2 (prefix \"worker-\"): rule 1 has the same prefix; each "
       "prefix may appear only once"}};
  for (const auto& [rule, message] : cases)
  {
    const auto result = ParseConfig(good + rule);
    Require(!result && result.error().contains(message),
            std::format("invalid watch rule {} gives {}, not {}",
                        DumpJson(Json(rule)), DumpJson(Json(message)),
                        DumpJson(Json(result ? "success" : result.error()))));
  }
  std::string many;
  for (std::size_t index = 0; index <= kMaxWatchRules; ++index)
  {
    many += std::format("[[watch]]\nprefix = \"w{}\"\nwake_ms = 500\n", index);
  }
  const auto too_many = ParseConfig(many);
  Require(!too_many && too_many.error() ==
                           "too many watch rules (65); at most 64 are allowed",
          "at most 64 watch rules");
  const auto not_tables = ParseConfig("watch = 5\n");
  Require(!not_tables && not_tables.error().contains("[[watch]]"),
          "watch must be an array of tables");
  JsonArray with_nul{
      JsonObject{{"prefix", std::string{"a\0b", 3}}, {"wake_ms", 500}}};
  Require(!ParseWatchRules(with_nul), "a prefix with a NUL byte is rejected");
  JsonArray not_object{Json(5)};
  Require(ParseWatchRules(not_object).error() ==
              "watch rule 1 must have the keys prefix and wake_ms",
          "a rule that is not a table or object is rejected");
}

// Checks that the longest matching prefix wins, whatever the rule order, and
// that a name no rule matches has no wake_ms.
void TestWatchLongestPrefix()
{
  const std::vector<WatchRule> rules{
      {"w", 9000}, {"worker-", 500}, {"worker-io", 50}};
  const std::vector<std::pair<std::string_view, std::optional<std::int64_t>>>
      cases{{"worker-io-3", 50}, {"worker-io", 50}, {"worker-1", 500},
            {"worker-", 500},    {"wx", 9000},      {"other", std::nullopt},
            {"", std::nullopt},  {"worker", 9000}};
  for (const auto& [name, expected] : cases)
  {
    Require(WakeMsFor(rules, name) == expected,
            std::format("thread {} gets the longest prefix's wake_ms",
                        DumpJson(Json(name))));
    const std::vector<WatchRule> reversed(rules.rbegin(), rules.rend());
    Require(
        WakeMsFor(reversed, name) == expected,
        std::format("rule order does not matter for {}", DumpJson(Json(name))));
  }
  Require(!WakeMsFor({}, "worker-1"), "no rules, no wake_ms");
}

// Storage failures come back as values, not exceptions: a data directory
// that can't be created, a day file that isn't a database, and History
// skipping a file it can't read.
void TestStorageReportsErrors()
{
  TempDirectory directory;
  const auto blocker = directory.Path() / "file";
  std::ofstream{blocker} << "";
  const auto unusable = Storage::Create(blocker / "data", 7);
  Require(!unusable.has_value(), "a data_dir under a regular file fails");
  Require(unusable.error().starts_with("cannot create"),
          "the error names the failed step");

  {
    std::ofstream garbage{directory.Path() / "2023-11-14.sqlite3"};
    for (int line = 0; line < 100; ++line)
    {
      garbage << "not a database";
    }
  }
  auto storage = Storage::Create(directory.Path(), 7);
  Require(storage.has_value(), "storage opens the data directory");
  RollupRow row;
  row.ts_ = 1'700'000'000;  // 2023-11-14 UTC
  row.session_ = "1";
  row.tid_ = 42;
  const auto written = storage->Rollup(row);
  Require(!written.has_value(), "writing to a damaged day file fails");
  Require(written.error() == "file is not a database",
          std::format("the SQLite message is kept, got: {}", written.error()));
  Require(
      History(directory.Path(), "1", 42, 1'700'000'000, 1'700'000'100).empty(),
      "History skips a day file it can't read");
}

// ---------- Exit reports ----------

exit_wire::Report ExitReport(std::uint32_t p_pid,
                             std::initializer_list<std::string_view> p_lines)
{
  exit_wire::Report report{.pid_ = p_pid,
                           .process_start_ = 77,
                           .wall_ns_ = 1'700'000'000'500'000'000,
                           .ended_session_ = 41,
                           .next_session_ = 42,
                           .comm_ = {'a', 'p', 'p'}};
  for (const auto line : p_lines)
  {
    exit_wire::SetLine(report.lines_[report.line_count_++], line);
  }
  return report;
}

// The report with a known exit status, in waitpid(2) form.
exit_wire::Report WithStatus(exit_wire::Report p_report, std::int32_t p_status)
{
  p_report.wait_status_ = p_status;
  p_report.exit_status_ = exit_wire::ExitStatus::Known;
  return p_report;
}

// Released views stay bounded and never consume live target capacity.
void TestRetainedTargetViews()
{
  using namespace triangulator::collector;
  SharedState state;
  constexpr std::size_t kReleasedCount = 65;
  for (std::size_t index = 0; index < kReleasedCount; ++index)
  {
    const auto id = std::to_string(index);
    const auto key = "host/" + id;
    PublishedTarget target;
    target.key_ = key;
    target.id_ = id;
    target.session_ = index + 1;
    target.live_ = std::make_shared<const std::string>("{}");
    state.PublishTargets(
        {target}, JsonObject{{"targets", JsonArray{JsonObject{{"key", key},
                                                              {"id", id}}}}});
    state.PublishTargets({}, JsonObject{{"targets", JsonArray{}}});
  }
  Require(state.TargetCount() == 0, "retained views use no target slots");
  Require(state.Fleet().live_.size() == 64, "retained views are bounded");
  Require(!state.Select("host/0"), "oldest released view expires first");
  Require(state.Select("host/64").has_value(),
          "latest released view is readable");
  Require(!state.Select(""),
          "retained views do not become the default live target");
  Require(!state.RemoveArchived("host/64", 64),
          "a stale session cannot remove a retained view");
  Require(state.RemoveArchived("host/64", 65),
          "the matching retained view can be removed");
  Require(!state.Select("host/64"), "removed view is no longer readable");
  Require(state.Fleet().live_.size() == 63,
          "removed view disappears from the overview");
  state.PublishTargets({}, JsonObject{{"targets", JsonArray{}}});
  Require(!state.Select("host/64"),
          "publication does not restore a removed view");
}

// Retention deletes the expired recordings of every target, also of one that
// no longer records, and leaves newer files and unrelated files alone.
void TestRetentionPrunesStoppedTargets()
{
  MonitorFixture fixture;
  const auto root = fixture.directory_.Path();
  const auto stopped = TargetDataRoot(root, "h/stopped");
  const auto recent = TargetDataRoot(root, "h/recent");
  const auto legacy = ReplayDirectory(root);
  for (const auto& directory :
       {ReplayDirectory(stopped), ReplayDirectory(recent), legacy})
  {
    std::filesystem::create_directories(directory);
    for (const std::string_view name :
         {"2023-11-14.sqlite3", "2023-11-14.sqlite3-wal"})
    {
      std::ofstream{directory / name} << "old";
    }
  }
  std::ofstream{stopped / "removed"} << "1\n";
  std::ofstream{ReplayDirectory(recent) / "2023-11-23.sqlite3"} << "new";
  std::ofstream{ReplayDirectory(recent) / "notes.txt"} << "mine";
  // 2023-11-24, with a retention period of 7 days.
  Require(fixture.storage_.Flush(1'700'000'000 + 10 * 86400).has_value(),
          "a flush on a later day succeeds");
  Require(!std::filesystem::exists(stopped),
          "a target without recordings leaves no directory");
  Require(DayFiles(legacy).empty(), "old legacy recordings are deleted");
  Require(DayFiles(ReplayDirectory(recent)).size() == 1 &&
              !std::filesystem::exists(ReplayDirectory(recent) /
                                       "2023-11-14.sqlite3-wal"),
          "only the expired day is deleted");
  Require(std::filesystem::exists(ReplayDirectory(recent) / "notes.txt"),
          "files that are not day files stay");
}

// A target can return after retention removed its directory: the writer that
// it had before must record again.
void TestWriterRecordsAfterRetentionRemovedDirectory()
{
  TempDirectory directory;
  const auto root = directory.Path() / "target";
  auto writer = ReplayWriter::Create(ReplayDirectory(root), 7);
  Require(writer && writer->Write(1'700'000'000, R"({"recorded_at":1})"),
          "the first run is recorded");
  std::filesystem::remove_all(root);
  Require(writer->Write(1'700'000'000 + 9 * 86400, R"({"recorded_at":2})")
              .has_value(),
          "the next run is recorded");
  Require(Replay(root, {}).last_.has_value(), "the recording is readable");
}

// A recorder without new views closes its day file, because an open file
// keeps its disk space after retention deletes it. It records again later.
void TestIdleRecorderClosesItsFile()
{
  TempDirectory directory;
  const auto view = std::make_shared<const std::string>("{}");
  const auto is_open = [&]
  {
    for (const auto& entry :
         std::filesystem::directory_iterator{"/proc/self/fd"})
    {
      std::error_code error;
      const auto target = std::filesystem::read_symlink(entry.path(), error);
      if (!error && target.string().starts_with(directory.Path().string()))
      {
        return true;
      }
    }
    return false;
  };
  const auto wait_for = [](const auto& p_done)
  {
    for (int attempt = 0; attempt < 500 && !p_done(); ++attempt)
    {
      std::this_thread::sleep_for(std::chrono::milliseconds{10});
    }
    return p_done();
  };
  SnapshotRecorder recorder{directory.Path(), 7, 0.5,
                            std::chrono::milliseconds{200}};
  Require(recorder.Start().has_value(), "the recorder starts");
  recorder.Offer(1'700'006'410, view);
  Require(wait_for(is_open), "a recorder with work holds its file open");
  Require(wait_for(
              [&]
              {
                return !is_open();
              }),
          "an idle recorder closes its file");
  recorder.Offer(1'700'006'420, view, true);
  recorder.Stop();
  Require(Replay(directory.Path(), {}).last_ == 1'700'006'420,
          "an idle recorder records the next view");
}

// While a target is down, only changes and one frame a minute are recorded.
void TestRecordingGate()
{
  using Choice = RecordingGate::Choice;
  RecordingGate gate;
  Require(gate.Next(100, false, 0) == Choice::AtInterval &&
              gate.Next(100.5, false, 0) == Choice::AtInterval,
          "a running target records at its interval");
  Require(gate.Next(101, true, 0) == Choice::Immediately,
          "the first absent view is recorded at once");
  Require(gate.Next(102, true, 0) == Choice::Skip,
          "an unchanged absent view is not recorded");
  Require(gate.Next(103, true, 1) == Choice::Immediately &&
              gate.Next(104, true, 1) == Choice::Skip,
          "the exit report is recorded once");
  int recorded = 0;
  for (int second = 0; second < 86400; ++second)
  {
    recorded += gate.Next(104 + second, true, 1) == Choice::Immediately;
  }
  Require(recorded == 1440 || recorded == 1439,
          "a day of downtime records one frame a minute");
  Require(gate.Next(50, true, 1) == Choice::Immediately,
          "a clock that moved back does not stop the recording");
  Require(gate.Next(51, false, 1) == Choice::AtInterval &&
              gate.Next(52, true, 1) == Choice::Immediately,
          "the next downtime starts with a frame");
}

// Targets that are down when the collector restarts come back from their
// recordings, with their last live view. Removed and damaged ones do not.
void TestRecordedTargetsAreRestored()
{
  TempDirectory directory;
  Config config;
  config.data_dir_ = directory.Path().string();
  const auto save = [&](std::string_view p_key, double p_at, int p_session,
                        bool p_absent, Json p_last_target)
  {
    Json view = JsonObject{
        {"health", JsonObject{{"session", std::to_string(p_session)},
                              {"pid", p_absent ? 0 : 42},
                              {"target_absent", p_absent},
                              {"sampler_silent", false},
                              {"last_target", std::move(p_last_target)}}},
        {"threads", p_absent ? JsonArray{} : JsonArray{JsonObject{{"tid", 1}}}},
        {"target", p_key},
        {"recorded_at", p_at}};
    auto writer = ReplayWriter::Create(
        ReplayDirectory(TargetDataRoot(directory.Path(), p_key)), 7);
    Require(writer && writer->Write(p_at, DumpJson(view)),
            "a view is recorded");
  };
  constexpr double kStart = 1'700'000'000;
  const auto last = [](int p_session, double p_at)
  {
    return Json{JsonObject{{"session", std::to_string(p_session)},
                           {"pid", 42},
                           {"recorded_at", p_at}}};
  };
  // The live view is one day older than the newest absent frame.
  save("h/weekly", kStart, 1, false, nullptr);
  save("h/weekly", kStart + 86400, 2, true, last(1, kStart + 0.5));
  save("h/running", kStart + 5, 3, false, nullptr);
  save("h/mismatch", kStart, 4, false, nullptr);
  save("h/mismatch", kStart + 9, 6, true, last(5, kStart + 3));
  save("h/gone", kStart, 7, false, nullptr);
  save("h/returned", kStart, 8, false, nullptr);
  for (const std::string_view key : {"h/gone", "h/returned", "h/unknown"})
  {
    Require(MarkTargetRemoved(directory.Path(), key, kStart + 1).has_value(),
            "a target is marked as removed");
  }
  Require(
      !std::filesystem::exists(TargetDataRoot(directory.Path(), "h/unknown")),
      "a target without recordings gets no directory");
  save("h/returned", kStart + 2, 9, false, nullptr);
  const auto damaged =
      ReplayDirectory(TargetDataRoot(directory.Path(), "h/damaged"));
  std::filesystem::create_directories(damaged);
  std::ofstream{damaged / "2023-11-14.sqlite3"} << "not a database";
  // A copied directory must not list another target's key twice.
  std::filesystem::copy(TargetDataRoot(directory.Path(), "h/running"),
                        directory.Path() / "targets" / "copy",
                        std::filesystem::copy_options::recursive);

  SharedState state;
  std::vector<std::string> keys;
  for (auto& target : ReadRecordedTargets(config))
  {
    keys.push_back(target.target_.key_);
    state.AddArchived(std::move(target.target_),
                      std::move(target.description_));
  }
  Require(keys == std::vector<std::string>{"h/returned", "h/running",
                                           "h/mismatch", "h/weekly"},
          "usable targets are listed once, oldest first");
  Require(
      state.Archived("h/weekly")->last_target_->contains(R"("session":"1")"),
      "a target that is down keeps its last live view");
  Require(
      *state.Archived("h/mismatch")->last_target_ == R"({"available":false})",
      "a view of another session is not the last live view");
  const auto running = state.Select("h/running");
  Require(running && running->restored_ && running->session_ == 3 &&
              running->live_->contains(R"("sampler_silent":true)"),
          "a restored view does not look live");
  Require(running->last_target_->contains(R"("sampler_silent":false)"),
          "the last live view stays as it was recorded");
  Require(state.TargetCount() == 0 && !state.Select(""),
          "restored targets use no slots and are never the default");
  Require(state.Fleet().targets_->contains(R"("restored":true)"),
          "clients can tell a restored target from a released one");

  PublishedTarget live;
  live.key_ = "h/running";
  live.id_ = "running";
  live.live_ = std::make_shared<const std::string>("{}");
  state.PublishTargets(
      {live},
      JsonObject{{"targets", JsonArray{JsonObject{{"key", "h/running"}}}}});
  Require(
      !state.Select("h/running")->restored_ && state.Fleet().live_.size() == 4,
      "a target that registers again replaces its restored view");
}

// Classifies exit statuses: a kernel message names the reason first; the
// status names it when there is none, also with the log unreadable. The
// live snapshot decodes the status.
void TestExitStatus()
{
  constexpr std::int32_t kSegvCore = 11 | 0x80;
  constexpr std::int32_t kAbortCore = 6 | 0x80;
  Require(ExitReason(WithStatus(ExitReport(1, {}), kAbortCore)) == "crashed",
          "abort() leaves no kernel message but is a crash");
  Require(ExitReason(WithStatus(ExitReport(1, {"app[2]: segfault at 0"}),
                                kSegvCore)) == "segfault",
          "a kernel message says more than the signal");
  Require(ExitReason(WithStatus(
              ExitReport(1, {"Out of memory: Killed process 1 (app)"}), 9)) ==
              "oom",
          "the OOM killer's SIGKILL is not a plain kill");
  Require(ExitReason(WithStatus(ExitReport(1, {}), 9)) == "killed" &&
              ExitReason(WithStatus(ExitReport(1, {}), 15)) == "killed",
          "SIGKILL and SIGTERM are kills");
  Require(ExitReason(WithStatus(ExitReport(1, {}), 3 << 8)) == "exited" &&
              ExitReason(WithStatus(ExitReport(1, {}), 0)) == "exited",
          "a process that returned from main exited");
  auto unreadable = WithStatus(ExitReport(1, {}), kSegvCore);
  unreadable.kernel_log_ = exit_wire::KernelLog::Unreadable;
  unreadable.error_ = EPERM;
  Require(ExitReason(unreadable) == "crashed",
          "the status gives the reason when the log is not readable");

  ExitMonitor exits;
  Require(exits.Accept(unreadable), "a report with a status is kept");
  auto snapshot = exits.Snapshot();
  Require(Field(snapshot, "signal").AsInt() == 11 &&
              Field(snapshot, "signal_name").AsString() == "SIGSEGV" &&
              Field(snapshot, "core_dumped").AsBool() &&
              Field(snapshot, "exit_code").IsNull() &&
              Field(snapshot, "kernel_log").AsString() == "unreadable" &&
              Field(snapshot, "count").AsInt() == 1,
          "the snapshot decodes a signal");
  auto exited = WithStatus(ExitReport(2, {}), 3 << 8);
  exited.wall_ns_ = unreadable.wall_ns_ + 1;
  Require(exits.Accept(exited) && !exits.Accept(exited),
          "a second exit is new; its copy is not");
  snapshot = exits.Snapshot();
  Require(Field(snapshot, "exit_code").AsInt() == 3 &&
              Field(snapshot, "signal").IsNull() &&
              Field(snapshot, "signal_name").IsNull() &&
              Field(snapshot, "core_dumped").IsNull() &&
              Field(snapshot, "count").AsInt() == 2,
          "the snapshot decodes an exit code and counts exits, not copies");
  auto unknown = ExitReport(3, {});
  unknown.wall_ns_ = exited.wall_ns_ + 1;
  Require(exits.Accept(unknown), "a report without a status is kept");
  snapshot = exits.Snapshot();
  Require(Field(snapshot, "exit_code").IsNull() &&
              Field(snapshot, "signal").IsNull() &&
              Field(snapshot, "reason").AsString() == "not_reported",
          "an unknown status is null");
  Require(SignalName(34).empty() && SignalName(0).empty() &&
              SignalName(31) == "SIGSYS",
          "real-time signals have no name");

  // A day file from before the column gains it; its old rows stay.
  TempDirectory directory;
  const auto path = directory.Path() / "2023-11-14.sqlite3";
  {
    auto old = OpenDatabase(path, false);
    Require(old.has_value() &&
                Execute(old->get(),
                        "CREATE TABLE process_exit (ts REAL NOT NULL, pid "
                        "INTEGER NOT NULL, process_start INTEGER NOT NULL, "
                        "name TEXT NOT NULL, reason TEXT NOT NULL, kernel_log "
                        "TEXT NOT NULL, messages TEXT NOT NULL, PRIMARY "
                        "KEY(pid, process_start));"
                        "INSERT INTO process_exit VALUES "
                        "(1.0,9,9,'old','not_reported','read','')")
                    .has_value(),
            "an older day file is written");
  }
  auto storage = Storage::Create(directory.Path(), 7);
  Require(storage.has_value(), "storage opens");
  Require(storage->Exit(unreadable).has_value() &&
              storage->Exit(exited).has_value() &&
              storage->Exit(unknown).has_value() &&
              storage->Flush(1'700'000'001).has_value(),
          "exits store in an older day file");
  auto database = OpenDatabase(path, true);
  Require(database.has_value(), "the day file opens");
  auto rows = Prepare(database->get(),
                      "SELECT pid, reason, wait_status FROM process_exit "
                      "ORDER BY pid");
  Require(rows.has_value(), "the status column exists");
  std::vector<std::string> stored;
  while (::sqlite3_step(rows->get()) == SQLITE_ROW)
  {
    stored.push_back(std::format(
        "{} {} {}", ::sqlite3_column_int64(rows->get(), 0),
        ColumnText(rows->get(), 1),
        ::sqlite3_column_type(rows->get(), 2) == SQLITE_NULL
            ? std::string{"null"}
            : std::to_string(::sqlite3_column_int64(rows->get(), 2))));
  }
  Require(stored == std::vector<std::string>{"1 crashed 139", "2 exited 768",
                                             "3 not_reported null",
                                             "9 not_reported null"},
          "each row has its status, or null when it was unknown");
}

// Classifies kernel messages, keeps one copy of a repeated report, shows the
// latest in the live snapshot and stores one process_exit row.
void TestExitReports()
{
  Require(
      ExitReason(ExitReport(1, {"app[2]: segfault at 0 ip 1"})) == "segfault",
      "a segfault");
  Require(ExitReason(ExitReport(
              1, {"app[2]: segfault at 0",
                  "Out of memory: Killed process 1 (app)"})) == "oom",
          "the OOM killer wins over other messages");
  Require(ExitReason(ExitReport(1, {"traps: app[2] general protection fault "
                                    "ip:1 sp:2 error:0"})) == "gp_fault",
          "a general protection fault");
  Require(ExitReason(ExitReport(1, {"traps: app[2] trap divide error ip:1"})) ==
              "divide_error",
          "a divide error");
  Require(
      ExitReason(ExitReport(1, {"INFO: task app:2 blocked"})) == "not_reported",
      "other messages are not a reason");
  auto unreadable = ExitReport(1, {});
  unreadable.kernel_log_ = exit_wire::KernelLog::Unreadable;
  unreadable.error_ = EPERM;
  unreadable.wall_ns_ += 1'000'000'000;
  Require(ExitReason(unreadable) == "log_unreadable", "an unreadable log");

  ExitMonitor exits;
  Require(exits.Snapshot().IsNull(), "no exit before the first report");
  const auto report = ExitReport(1234, {"app[1240]: segfault at 0"});
  Require(exits.Accept(report), "a new report is kept");
  Require(!exits.Accept(report), "a copy of it is not");
  const auto snapshot = exits.Snapshot();
  Require(Field(snapshot, "pid").AsInt() == 1234 &&
              Field(snapshot, "name").AsString() == "app" &&
              Field(snapshot, "reason").AsString() == "segfault" &&
              Field(snapshot, "kernel_log").AsString() == "read" &&
              Field(snapshot, "error").IsNull() &&
              Field(snapshot, "messages").AsArray().size() == 1,
          "the live snapshot describes the latest exit");
  Require(Field(snapshot, "session").AsString() == "41" &&
              Field(snapshot, "next_session").AsString() == "42",
          "the snapshot names the ended session and the one that follows");
  RequireNear(Field(snapshot, "ended_at").AsNumber(), 1'700'000'000.5,
              "ended_at is the sampler's wall time");
  Require(exits.Accept(unreadable), "a report for another process is new");
  Require(Field(exits.Snapshot(), "error").AsString() == std::strerror(EPERM),
          "an unreadable log reports why");

  // Reports A, B and a late copy of A: the live exit stays B, the newest, and
  // an earlier exit whose first report arrives late is still new.
  ExitMonitor ordered;
  auto first = ExitReport(10, {"app[10]: segfault at 0"});
  auto second = ExitReport(20, {"app[20]: segfault at 0"});
  second.wall_ns_ = first.wall_ns_ + 1;
  auto delayed = ExitReport(30, {"app[30]: segfault at 0"});
  delayed.wall_ns_ = first.wall_ns_ - 1'000'000'000;
  Require(ordered.Accept(first) && ordered.Accept(second),
          "two exits are both new");
  Require(!ordered.Accept(first), "a late copy of the first is not new");
  Require(Field(ordered.Snapshot(), "pid").AsInt() == 20,
          "a late copy does not replace a newer exit");
  Require(
      ordered.Accept(delayed) && Field(ordered.Snapshot(), "pid").AsInt() == 20,
      "an earlier exit seen for the first time is stored, not shown");
  Require(!ordered.Accept(delayed) && !ordered.Accept(second),
          "copies of every kept exit are ignored");
  for (std::uint32_t pid = 100; pid < 140; ++pid)
  {
    auto flood = ExitReport(pid, {});
    flood.wall_ns_ = second.wall_ns_ + pid;
    Require(ordered.Accept(flood), "each of many exits is new");
    Require(!ordered.Accept(flood), "and its copy is not");
  }
  Require(Field(ordered.Snapshot(), "pid").AsInt() == 139,
          "the newest of many exits is shown");

  TempDirectory directory;
  auto storage = Storage::Create(directory.Path(), 7);
  Require(storage.has_value(), "storage opens");
  Require(storage->Exit(report).has_value() &&
              storage->Exit(report).has_value() &&
              storage->Flush(1'700'000'001).has_value(),
          "an exit stores; a copy is ignored");
  auto database = OpenDatabase(directory.Path() / "2023-11-14.sqlite3", true);
  Require(database.has_value(), "the day file opens");
  auto rows = Prepare(database->get(),
                      "SELECT pid, name, reason, kernel_log, messages, "
                      "count(*) FROM process_exit");
  Require(rows.has_value() && ::sqlite3_step(rows->get()) == SQLITE_ROW,
          "process_exit has a row");
  Require(::sqlite3_column_int64(rows->get(), 0) == 1234 &&
              ColumnText(rows->get(), 1) == "app" &&
              ColumnText(rows->get(), 2) == "segfault" &&
              ColumnText(rows->get(), 3) == "read" &&
              ColumnText(rows->get(), 4) == "app[1240]: segfault at 0" &&
              ::sqlite3_column_int64(rows->get(), 5) == 1,
          "one row holds the exit and its messages");
}

// ---------- Process info ----------

process_wire::Packet ProcessPacket(std::uint32_t p_pid, std::uint64_t p_wall_s)
{
  process_wire::Packet packet{.session_ = 41,
                              .monotonic_ns_ = 5,
                              .wall_ns_ = p_wall_s * 1'000'000'000,
                              .process_start_ = 77,
                              .started_wall_ns_ = 1'699'999'000'500'000'000,
                              .pid_ = p_pid,
                              .parent_pid_ = 1,
                              .uid_real_ = 1000,
                              .gid_real_ = 100};
  process_wire::CopyStart(packet.command_, "/usr/bin/app --port 8080");
  process_wire::CopyEnd(packet.exe_, "/usr/bin/app");
  process_wire::CopyEnd(packet.cwd_, "/srv/app");
  process_wire::CopyStart(packet.cpus_allowed_, "0-3,8");
  packet.flags_ =
      process_wire::Flags::ExeDeleted | process_wire::Flags::CwdHidden;
  return packet;
}

// Keeps the newest session's process info for the live snapshot, shows
// unreadable values as null, ignores a late datagram of a retired session, and
// accepts a new session whose wall time is earlier (the clock moved back).
void TestProcessInfo()
{
  ProcessMonitor process;
  Require(process.Snapshot().IsNull(), "no process info before a datagram");
  const auto first = ProcessPacket(1234, 1'700'000'000);
  process.Accept(first);
  process.Accept(first);
  const auto snapshot = process.Snapshot();
  Require(
      Field(snapshot, "pid").AsInt() == 1234 &&
          Field(snapshot, "session").AsString() == "41" &&
          Field(snapshot, "command").AsString() == "/usr/bin/app --port 8080" &&
          Field(snapshot, "executable").AsString() == "/usr/bin/app" &&
          Field(snapshot, "working_directory").AsString() == "/srv/app" &&
          Field(snapshot, "cpus_allowed").AsString() == "0-3,8",
      "the snapshot describes the process");
  Require(Field(snapshot, "parent_pid").AsInt() == 1 &&
              Field(snapshot, "uid").AsInt() == 1000 &&
              Field(snapshot, "gid").AsInt() == 100 &&
              Field(snapshot, "euid").IsNull() &&
              Field(snapshot, "egid").IsNull(),
          "an id the sampler could not read is null");
  RequireNear(Field(snapshot, "started_at").AsNumber(), 1'699'999'000.5,
              "started_at is the process start in wall time");
  Require(Field(snapshot, "exe_deleted").AsBool() &&
              Field(snapshot, "cwd_hidden").AsBool() &&
              !Field(snapshot, "exe_hidden").AsBool() &&
              !Field(snapshot, "command_truncated").AsBool(),
          "the flags say what was cut or hidden");
  Require(Field(snapshot, "seccomp").IsNull() &&
              Field(snapshot, "no_new_privs").IsNull() &&
              Field(snapshot, "cap_effective").IsNull() &&
              Field(snapshot, "oom_score_adj").IsNull(),
          "security settings that were not read are null");

  auto later = ProcessPacket(5678, 1'700'000'100);
  later.session_ = 42;
  later.seccomp_ = std::to_underlying(process_wire::Seccomp::Filter);
  later.no_new_privs_ = 1;
  later.cap_effective_ = 0x1fffffffff;
  later.oom_score_adj_ = -500;
  later.started_wall_ns_ = 0;
  process.Accept(later);
  process.Accept(first);
  const auto replaced = process.Snapshot();
  Require(Field(replaced, "pid").AsInt() == 5678 &&
              Field(replaced, "session").AsString() == "42",
          "a late datagram of the earlier read does not replace the newer");
  Require(Field(replaced, "started_at").IsNull(),
          "an unknown start time is null");
  Require(Field(replaced, "seccomp").AsString() == "filter" &&
              Field(replaced, "no_new_privs").AsBool() &&
              Field(replaced, "cap_effective").AsString() == "1fffffffff" &&
              Field(replaced, "oom_score_adj").AsInt() == -500,
          "security settings are reported when read");

  auto clock_back = ProcessPacket(9012, 1'699'999'940);
  clock_back.session_ = 43;
  process.Accept(clock_back);
  process.Accept(later);
  const auto after_clock_back = process.Snapshot();
  Require(Field(after_clock_back, "pid").AsInt() == 9012 &&
              Field(after_clock_back, "session").AsString() == "43",
          "a new session replaces the info even with an earlier wall time");
}

// ---------- Resource samples ----------

// A resource sample header taken p_sequence * 5 s after the start.
resource_wire::Header ResourceHeader(std::uint32_t p_sequence,
                                     std::uint8_t p_parts = 1,
                                     std::uint64_t p_session = 1)
{
  return resource_wire::Header{
      .parts_ = p_parts,
      .session_ = p_session,
      .sequence_ = p_sequence,
      .monotonic_ns_ = (1000 + std::uint64_t{p_sequence} * 5) * 1'000'000'000,
      .wall_ns_ =
          (1'700'000'000 + std::uint64_t{p_sequence} * 5) * 1'000'000'000,
      .interval_ms_ = 5000,
      .pid_ = 123,
      .process_start_ = 77};
}

// Encodes and decodes, as the collector receives them.
resource_wire::Part Summary(const resource_wire::Header& p_header,
                            const resource_wire::SummaryValues& p_values)
{
  std::array<std::byte, resource_wire::kMaxPartSize> bytes{};
  const auto length =
      resource_wire::EncodeSummary(bytes, p_header, p_values, "/app.slice");
  auto part = resource_wire::Decode(std::span{bytes}.first(length));
  Require(part.has_value(), "a test summary decodes");
  return std::move(*part);
}

resource_wire::Part Sockets(const resource_wire::Header& p_header,
                            std::span<const resource_wire::Socket> p_sockets,
                            std::uint8_t p_part = 1)
{
  std::array<std::byte, resource_wire::kMaxPartSize> bytes{};
  const auto length =
      resource_wire::EncodeSockets(bytes, p_header, p_sockets, p_part);
  auto part = resource_wire::Decode(std::span{bytes}.first(length));
  Require(part.has_value(), "a test socket part decodes");
  return std::move(*part);
}

// Summary values that grow with p_sequence: every PSI total by 1 s of stall
// per 5 s sample (20%), storage reads by 5,000 bytes per sample, listen
// overflows by 3.
resource_wire::SummaryValues GrowingValues(std::uint64_t p_sequence)
{
  auto values = resource_wire::EmptySummary();
  for (std::size_t field = resource_wire::Field("host_cpu_some_total");
       field <= resource_wire::Field("cgroup_io_full_total"); field += 2)
  {
    values[field] = 5'000'000 + p_sequence * 1'000'000;
    values[field - 1] = 2000;  // avg10 20.00%
  }
  values[resource_wire::Field("io_read_bytes")] = p_sequence * 5000;
  values[resource_wire::Field("io_write_bytes")] = 0;
  values[resource_wire::Field("net_listen_overflows")] = 10 + p_sequence * 3;
  values[resource_wire::Field("fd_open")] = 900;
  values[resource_wire::Field("fd_soft_limit")] = 1024;
  values[resource_wire::Field("tcp_sockets")] = 2;
  return values;
}

resource_wire::Socket TcpSocket(std::uint64_t p_inode, std::uint32_t p_used)
{
  resource_wire::Socket socket;
  socket.kind_ = resource_wire::SocketKind::Tcp6;
  socket.state_ = 1;
  socket.flags_ = 15;
  socket.fd_ = 7;
  socket.inode_ = p_inode;
  // ::ffff:10.0.0.5, an IPv4 client on a dual-stack socket.
  socket.remote_address_ = {0, 0, 0,    0,    0,  0, 0, 0,
                            0, 0, 0xff, 0xff, 10, 0, 0, 5};
  socket.local_address_[15] = 1;  // ::1
  socket.local_port_ = 8080;
  socket.remote_port_ = 40000;
  socket.rx_queue_ = p_used;
  socket.rcvbuf_ = 1000;
  socket.rmem_alloc_ = p_used;
  socket.sndbuf_ = 1000;
  return socket;
}

const Json& ResourceField(const Json& p_live, std::string_view p_path)
{
  const Json* value = &p_live;
  while (!p_path.empty())
  {
    const auto dot = p_path.find('.');
    value = &Field(*value, p_path.substr(0, dot));
    p_path = dot == std::string_view::npos ? std::string_view{}
                                           : p_path.substr(dot + 1);
  }
  return *value;
}

// Checks rates and the stale mark when the sampler stretches its resource
// interval (#225): interval_ms stays the configured 5 s, but samples come
// 20 s apart. Rates stay, and stale follows the measured gap. A gap over a
// lost sample must not delay the stale mark.
void TestResourceStretchedInterval()
{
  RowCollector sink;
  ResourceMonitor monitor{sink};
  const auto at = [](std::uint32_t p_sequence, std::uint64_t p_monotonic_s)
  {
    auto header = ResourceHeader(p_sequence);
    header.monotonic_ns_ = p_monotonic_s * 1'000'000'000;
    return header;
  };
  monitor.Accept(Summary(at(0, 1000), GrowingValues(0)), 1);
  monitor.Accept(Summary(at(1, 1020), GrowingValues(1)), 21);
  monitor.Drain(21, true);
  auto live = monitor.Snapshot(21);
  RequireNear(Field(live, "elapsed_s").AsNumber(), 20,
              "a gap of four configured intervals keeps rates");
  Require(Field(live, "interval_s").AsNumber() == 5,
          "the configured interval stays in the sample");
  Require(!Field(monitor.Snapshot(21 + 59), "stale").AsBool() &&
              Field(monitor.Snapshot(21 + 61), "stale").AsBool(),
          "stale comes after three measured gaps");
  // Sequence 2 is lost; sequence 3 comes 300 s later.
  monitor.Accept(Summary(at(3, 1320), GrowingValues(3)), 321);
  monitor.Drain(321, true);
  live = monitor.Snapshot(321);
  RequireNear(Field(live, "elapsed_s").AsNumber(), 300,
              "a rate over a lost sample is the average of the gap");
  Require(!Field(monitor.Snapshot(321 + 14), "stale").AsBool() &&
              Field(monitor.Snapshot(321 + 16), "stale").AsBool(),
          "a gap over a lost sample does not delay the stale mark");
}

void TestResourceRatesAndSockets()
{
  RowCollector sink;
  ResourceMonitor monitor{sink};
  Require(!Field(monitor.Snapshot(0), "available").AsBool(), "no sample yet");
  auto first = TcpSocket(5, 100);
  first.rwnd_limited_us_ = 1'000'000;
  first.total_retrans_ = 4;
  monitor.Accept(Summary(ResourceHeader(0, 2), GrowingValues(0)), 1);
  Require(sink.resource_.empty(), "a sample waits for its socket part");
  monitor.Accept(Sockets(ResourceHeader(0, 2), std::span{&first, 1}), 1);
  Require(sink.resource_.size() == 1, "a complete sample is used");
  auto second = TcpSocket(5, 950);
  second.rwnd_limited_us_ = 3'500'000;  // limited for 2.5 of 5 s
  second.total_retrans_ = 6;
  monitor.Accept(Sockets(ResourceHeader(1, 2), std::span{&second, 1}), 6);
  monitor.Accept(Summary(ResourceHeader(1, 2), GrowingValues(1)), 6);
  const auto live = monitor.Snapshot(6);
  Require(Field(live, "available").AsBool() && !Field(live, "stale").AsBool(),
          "the latest sample is live");
  RequireNear(Field(live, "elapsed_s").AsNumber(), 5, "elapsed");
  RequireNear(ResourceField(live, "pressure.host.io.some.pct").AsNumber(), 20,
              "PSI stall share over the interval");
  RequireNear(
      ResourceField(live, "pressure.cgroup.memory.full.avg10").AsNumber(), 20,
      "PSI avg10 in percent");
  RequireNear(ResourceField(live, "io.read_bps").AsNumber(), 1000,
              "storage read rate");
  Require(ResourceField(live, "io.rchar_bps").IsNull(),
          "an unavailable counter has no rate");
  Require(ResourceField(live, "network.listen_overflows.delta").AsInt() == 3,
          "namespace counter growth");
  RequireNear(ResourceField(live, "network.listen_overflows.per_s").AsNumber(),
              0.6, "namespace counter rate");
  Require(ResourceField(live, "fds.open").AsInt() == 900, "descriptor count");
  const auto& top = ResourceField(live, "sockets.top").AsArray();
  Require(top.size() == 1, "one socket");
  RequireNear(Field(top[0], "rx_fill_pct").AsNumber(), 95, "receive fill");
  Require(Field(top[0], "local").AsString() == "[::1]:8080" &&
              Field(top[0], "remote").AsString() == "10.0.0.5:40000",
          std::format("endpoints, got {}", DumpJson(top[0])));
  RequireNear(ResourceField(top[0], "tcp.rwnd_limited_pct").AsNumber(), 50,
              "share of the interval limited by the peer's window");
  Require(ResourceField(top[0], "tcp.retrans_delta").AsInt() == 2,
          "per-socket retransmissions in the interval");

  const auto& rows = sink.resource_;
  Require(rows.size() == 2, "one row per sample");
  const auto& row = rows[1];
  const auto real = [&](std::string_view p_column)
  {
    return std::get<double>(row[std::ranges::find(kResourceColumns, p_column,
                                                  &ResourceColumn::name_) -
                                kResourceColumns.begin()]);
  };
  RequireNear(real("host_io_some_pct"), 20, "stored stall share");
  RequireNear(real("read_bps"), 1000, "stored read rate");
  RequireNear(real("max_rx_fill_pct"), 95, "stored fullest socket");
  Require(std::get<std::int64_t>(
              row[ResourceColumnIndex("listen_overflows_delta")]) == 3,
          "stored counter growth");
  Require(std::holds_alternative<std::monostate>(
              rows[0][ResourceColumnIndex("elapsed_s")]),
          "the first sample has no interval");
  const auto stored = ParseJson(std::string{row.sockets_.View()});
  Require(stored && stored->AsArray().size() == 1,
          "a busy socket is stored with the row");
  Require(rows[0].cgroup_.View() == "/app.slice", "cgroup path is stored");
}

// A lost sample can hide that the sampler's TCP data moved in time, so the
// limited share is unknown over the gap, live and stored. Counts stay.
void TestLimitedShareOverLostSample()
{
  RowCollector sink;
  ResourceMonitor monitor{sink};
  const auto accept = [&](std::uint32_t p_sequence, std::uint64_t p_limited_us)
  {
    auto socket = TcpSocket(5, 950);
    socket.rwnd_limited_us_ = p_limited_us;
    socket.total_retrans_ = p_sequence;
    monitor.Accept(
        Summary(ResourceHeader(p_sequence, 2), GrowingValues(p_sequence)), 1);
    monitor.Accept(
        Sockets(ResourceHeader(p_sequence, 2), std::span{&socket, 1}), 1);
    monitor.Drain(1, true);
  };
  const auto live = [&](std::string_view p_field)
  {
    const auto snapshot = monitor.Snapshot(1);
    return ResourceField(ResourceField(snapshot, "sockets.top").AsArray()[0],
                         p_field);
  };
  const auto stored = [&]
  {
    const auto parsed =
        ParseJson(std::string{sink.resource_.back().sockets_.View()});
    Require(parsed && parsed->AsArray().size() == 1, "socket is stored");
    return Field(parsed->AsArray()[0], "rwnd_limited_pct");
  };
  accept(0, 0);
  accept(1, 2'500'000);
  RequireNear(live("tcp.rwnd_limited_pct").AsNumber(), 50, "live share");
  RequireNear(stored().AsNumber(), 50, "stored share");
  accept(3, 7'500'000);  // sequence 2 is lost
  Require(live("tcp.rwnd_limited_pct").IsNull() &&
              live("tcp.sndbuf_limited_pct").IsNull() &&
              live("tcp.busy_pct").IsNull() && stored().IsNull(),
          "no limited share over a lost sample");
  Require(live("tcp.retrans_delta").AsInt() == 2,
          "counts over a lost sample stay");
  accept(4, 10'000'000);
  RequireNear(live("tcp.rwnd_limited_pct").AsNumber(), 50,
              "the share returns with the next sample");
  RequireNear(stored().AsNumber(), 50, "the stored share returns too");
}

void TestResourceResetsLossAndOrder()
{
  RowCollector sink;
  ResourceMonitor monitor{sink};
  monitor.Accept(Summary(ResourceHeader(0), GrowingValues(5)), 1);
  // Counters went backwards (a namespace or host restart): no rates.
  monitor.Accept(Summary(ResourceHeader(1), GrowingValues(0)), 6);
  auto live = monitor.Snapshot(6);
  Require(ResourceField(live, "network.listen_overflows.delta").IsNull() &&
              ResourceField(live, "pressure.host.cpu.some.pct").IsNull(),
          "a counter that went backwards has no rate");
  // A late part of an older sample is ignored.
  monitor.Accept(Summary(ResourceHeader(0), GrowingValues(0)), 7);
  Require(ResourceField(monitor.Snapshot(7), "stats.late").AsInt() == 1,
          "an older sample is late");
  // A lost socket part: the summary is used after the grace period.
  monitor.Accept(Summary(ResourceHeader(2, 2), GrowingValues(1)), 11);
  monitor.Drain(12);
  Require(Field(monitor.Snapshot(12), "sequence").AsInt() == 1,
          "waiting for the socket part");
  monitor.Drain(11 + ResourceMonitor::kGraceSeconds);
  live = monitor.Snapshot(13);
  Require(Field(live, "sequence").AsInt() == 2 &&
              !ResourceField(live, "sockets.complete").AsBool() &&
              ResourceField(live, "stats.incomplete").AsInt() == 1,
          "a partial sample is used and marked");
  // A part that disagrees with its sample's header is refused.
  auto other = ResourceHeader(3, 2);
  monitor.Accept(Summary(other, GrowingValues(2)), 16);
  other.wall_ns_ += 1;
  const auto socket = TcpSocket(1, 1);
  monitor.Accept(Sockets(other, std::span{&socket, 1}), 16);
  Require(monitor.bad_parts_ == 1, "a mismatched part is refused");
  // A new session starts without rates.
  monitor.Accept(Summary(ResourceHeader(0, 1, 2), GrowingValues(9)), 20);
  live = monitor.Snapshot(20);
  Require(Field(live, "session").AsString() == "2" &&
              Field(live, "elapsed_s").IsNull(),
          "a new session has no interval");
  Require(Field(monitor.Snapshot(60), "stale").AsBool(),
          "a silent resource stream is stale");
}

// Pending and delayed packets from an old target must not replace the new
// target, including when the old session never published a complete sample.
void TestResourceRetiredSessions()
{
  for (const bool prior_sample : {false, true})
  {
    for (const bool complete_old : {false, true})
    {
      RowCollector sink;
      ResourceMonitor monitor{sink};
      auto old_header = ResourceHeader(0);
      old_header.pid_ = 111;
      if (prior_sample)
      {
        monitor.Accept(Summary(old_header, GrowingValues(0)), 0);
      }
      old_header.sequence_ = 1;
      old_header.parts_ = 2;
      monitor.Accept(Summary(old_header, GrowingValues(1)), 1);
      auto new_header = ResourceHeader(0, 1, 2);
      new_header.pid_ = 222;
      monitor.Accept(Summary(new_header, GrowingValues(2)), 2);
      const auto row_count = sink.resource_.size();
      if (complete_old)
      {
        const auto socket = TcpSocket(5, 100);
        monitor.Accept(Sockets(old_header, std::span{&socket, 1}), 3);
      }
      monitor.Drain(3);
      // Even a higher sequence from the retired session remains late.
      old_header.sequence_ = 2;
      old_header.parts_ = 1;
      monitor.Accept(Summary(old_header, GrowingValues(3)), 4);
      monitor.Drain(4, true);
      const auto live = monitor.Snapshot(4);
      Require(Field(live, "session").AsString() == "2" &&
                  Field(live, "pid").AsInt() == 222 &&
                  Field(live, "elapsed_s").IsNull(),
              "retired sessions cannot replace the current target or rates");
      Require(sink.resource_.size() == row_count,
              "retired packets do not create new stored samples");
      Require(ResourceField(live, "stats.late").AsInt() > 0,
              "retired packets are counted as late");
    }
  }
}

// Memory, cgroup limits and interface counters: signed RSS growth, the share
// of CPU periods throttled, OOM kills and interface drops over the interval,
// and "no limit" staying unavailable.
void TestMemoryCgroupAndInterfaceRates()
{
  const auto values = [](std::uint64_t p_step)
  {
    auto summary = resource_wire::EmptySummary();
    summary[resource_wire::Field("rss_bytes")] = 900'000 - p_step * 50'000;
    summary[resource_wire::Field("swap_bytes")] = 0;
    summary[resource_wire::Field("vm_size_bytes")] = 7'000'000;
    summary[resource_wire::Field("vm_exe_bytes")] = 40'000;
    summary[resource_wire::Field("host_mem_total_bytes")] = 16'000'000;
    summary[resource_wire::Field("host_mem_available_bytes")] = 4'000'000;
    summary[resource_wire::Field("host_swap_total_bytes")] = 0;
    summary[resource_wire::Field("cgroup_memory_current")] = 800'000;
    summary[resource_wire::Field("cgroup_memory_max")] = 1'000'000;
    summary[resource_wire::Field("cgroup_memory_oom_kill")] = p_step * 2;
    summary[resource_wire::Field("cgroup_memory_max_events")] = 5 + p_step * 7;
    summary[resource_wire::Field("cgroup_cpu_nr_periods")] = 100 + p_step * 50;
    summary[resource_wire::Field("cgroup_cpu_nr_throttled")] = 10 + p_step * 20;
    summary[resource_wire::Field("net_if_rx_errors")] = 1 + p_step;
    summary[resource_wire::Field("net_if_rx_dropped")] = 10 + p_step * 3;
    summary[resource_wire::Field("net_if_tx_errors")] = 2;
    summary[resource_wire::Field("net_if_tx_dropped")] = 20 + p_step * 4;
    return summary;
  };
  RowCollector sink;
  ResourceMonitor monitor{sink};
  monitor.Accept(Summary(ResourceHeader(0), values(0)), 1);
  Require(
      Field(monitor.Snapshot(1), "memory").Find("rss_growth_per_s")->IsNull(),
      "no growth before a second sample");
  monitor.Accept(Summary(ResourceHeader(1), values(1)), 6);
  const auto live = monitor.Snapshot(6);
  RequireNear(ResourceField(live, "memory.rss_growth_per_s").AsNumber(),
              -10'000, "a shrinking RSS has negative growth");
  Require(ResourceField(live, "memory.rss").AsInt() == 850'000 &&
              ResourceField(live, "memory.swap").AsInt() == 0 &&
              ResourceField(live, "memory.peak").IsNull(),
          "memory values; an unreported one is null");
  Require(ResourceField(live, "memory.vm_size").AsInt() == 7'000'000 &&
              ResourceField(live, "memory.vm_exe").AsInt() == 40'000 &&
              ResourceField(live, "memory.vm_data").IsNull(),
          "the resource sample carries the Vm fields");
  Require(
      ResourceField(live, "host_memory.total").AsInt() == 16'000'000 &&
          ResourceField(live, "host_memory.available").AsInt() == 4'000'000 &&
          ResourceField(live, "host_memory.swap_total").AsInt() == 0 &&
          ResourceField(live, "host_memory.free").IsNull(),
      "the resource sample carries host memory; an unread value is null");
  RequireNear(ResourceField(live, "cgroup_limits.cpu.throttled_pct").AsNumber(),
              40, "20 of 50 periods throttled");
  Require(
      ResourceField(live, "cgroup_limits.memory.oom_kill_delta").AsInt() == 2 &&
          ResourceField(live, "cgroup_limits.memory.max_events_delta")
                  .AsInt() == 7,
      "OOM kills and limit hits in the interval");
  Require(
      ResourceField(live, "cgroup_limits.memory.max").AsInt() == 1'000'000 &&
          ResourceField(live, "cgroup_limits.memory.high").IsNull() &&
          ResourceField(live, "cgroup_limits.cpu.quota_us").IsNull(),
      "an unlimited or unreadable limit is null, not zero");
  Require(ResourceField(live, "network.if_rx_dropped.delta").AsInt() == 3 &&
              ResourceField(live, "network.if_tx_errors.delta").AsInt() == 0,
          "interface counters are in the network object");
  const auto& row = sink.resource_[1];
  const auto integer = [&](std::string_view p_column)
  {
    return std::get<std::int64_t>(
        row[std::ranges::find(kResourceColumns, p_column,
                              &ResourceColumn::name_) -
            kResourceColumns.begin()]);
  };
  Require(integer("rss_bytes") == 850'000 &&
              integer("vm_size_bytes") == 7'000'000 &&
              integer("host_mem_available_bytes") == 4'000'000 &&
              integer("host_mem_total_bytes") == 16'000'000 &&
              integer("cgroup_memory_max") == 1'000'000 &&
              integer("cgroup_memory_oom_kill_delta") == 2 &&
              integer("if_errors_delta") == 1 &&
              integer("if_dropped_delta") == 7,
          "stored memory, OOM and interface growth (errors and drops summed)");
  RequireNear(
      std::get<double>(row[ResourceColumnIndex("cgroup_cpu_throttled_pct")]),
      40, "stored throttled share");
  Require(std::holds_alternative<std::monostate>(
              row[ResourceColumnIndex("cgroup_pids_current")]),
          "an unreported value is stored as NULL");
  // A counter reset (the cgroup was recreated) gives no OOM growth.
  monitor.Accept(Summary(ResourceHeader(2), values(0)), 11);
  Require(
      ResourceField(monitor.Snapshot(11), "cgroup_limits.memory.oom_kill_delta")
          .IsNull(),
      "counters that went backwards have no growth");
}

// The buckets of a history result, whose rows are JSON text.
JsonArray Buckets(const ResourceHistoryResult& p_history)
{
  const auto rows = ParseJson(p_history.rows_);
  Require(rows && rows->IsArray(), "history rows are a JSON array");
  return rows->AsArray();
}

// An old resource table keeps its rows and gains missing measurements.
// History must also read a previous day without changing that file.
void TestExistingDayFileGainsNewResourceColumns()
{
  TempDirectory directory;
  const auto path = directory.Path() / "2023-11-14.sqlite3";
  {
    auto old = OpenDatabase(path, false);
    Require(old.has_value(), "the old resource day file opens");
    auto schema = ResourceTableSql();
    const auto first = schema.find("rss_bytes INTEGER, ");
    const auto last = schema.find("flags INTEGER NOT NULL, ");
    Require(first != std::string::npos && last > first,
            "the new measurements are in the schema");
    schema.erase(first, last - first);
    Require(Execute(old->get(), schema).has_value(),
            "the old resource table is created");
    Require(Execute(old->get(),
                    "INSERT INTO resource_sample "
                    "(ts,session,sequence,pid,fd_open,flags,cgroup,sockets,"
                    "sockets_complete) VALUES "
                    "(1700000000,'1',0,123,17,0,'','[]',1)")
                .has_value(),
            "an old resource row is stored");
  }
  const auto before =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 1);
  Require(!before.read_error_ && Buckets(before).size() == 1,
          "old resource history stays readable");
  Require(Field(Buckets(before)[0], "fd_open").AsInt() == 17 &&
              Field(Buckets(before)[0], "rss_bytes").IsNull(),
          "old values stay available and missing measurements are null");
  {
    auto old = OpenDatabase(path, true);
    Require(old.has_value(), "the old resource day file reopens");
    const auto columns = TableColumns(old->get(), "resource_sample");
    Require(columns.has_value() && columns->size() == 51,
            "history does not change the old schema");
  }
  RowCollector sink;
  ResourceMonitor monitor{sink};
  auto values = resource_wire::EmptySummary();
  values[resource_wire::Field("rss_bytes")] = 123'456;
  values[resource_wire::Field("vm_size_bytes")] = 7'000'000;
  values[resource_wire::Field("host_mem_available_bytes")] = 4'000'000;
  monitor.Accept(Summary(ResourceHeader(1), values), 1'700'000'005);
  for (int attempt = 0; attempt < 2; ++attempt)
  {
    auto storage = Storage::Create(directory.Path(), 7);
    Require(storage.has_value(), "storage opens the old directory");
    Require(storage->Resource(sink.resource_[0]).has_value(),
            "a new resource row is written to the old file");
    Require(storage->Close().has_value(), "resource rows commit");
  }
  const auto after =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 1);
  Require(!after.read_error_ && Buckets(after).size() == 2,
          "old and new rows remain after the schema update and reopen");
  Require(Field(Buckets(after)[0], "fd_open").AsInt() == 17 &&
              Field(Buckets(after)[0], "rss_bytes").IsNull() &&
              Field(Buckets(after)[1], "rss_bytes").AsInt() == 123'456,
          "the schema update preserves old data and stores new measurements");
  Require(Field(Buckets(after)[0], "vm_size_bytes").IsNull() &&
              Field(Buckets(after)[0], "host_mem_available_bytes").IsNull() &&
              Field(Buckets(after)[1], "vm_size_bytes").AsInt() == 7'000'000 &&
              Field(Buckets(after)[1], "host_mem_available_bytes").AsInt() ==
                  4'000'000,
          "the added memory-trend columns are NULL in old rows, then stored");
  Require(Field(Buckets(after)[1], "host_mem_total_bytes").IsNull(),
          "a memory reading that was not sent is NULL, not 0");
}

// Rows reach SQLite, older day files gain the table, and history buckets
// keep peaks (Max) and add up growth (Sum).
void TestResourceStorageAndHistory()
{
  TempDirectory directory;
  {
    auto old = OpenDatabase(directory.Path() / "2023-11-14.sqlite3", false);
    Require(old.has_value() &&
                Execute(old->get(),
                        "CREATE TABLE raw_sample (ts REAL NOT NULL, session "
                        "TEXT NOT NULL, tid INTEGER NOT NULL, sample TEXT NOT "
                        "NULL)")
                    .has_value(),
            "a day file from before resource samples");
  }
  Require(ResourceHistory(directory.Path(), 1'699'999'000, 1'700'001'000, 60)
                  .rows_ == "[]",
          "no rows yet");
  Require(!ResourceHistory(directory.Path(), 1'699'999'000, 1'700'001'000, 60)
               .read_error_,
          "a day file without the table is not an error");
  RowCollector sink;
  ResourceMonitor monitor{sink};
  for (std::uint32_t sequence = 0; sequence < 13; ++sequence)
  {
    auto values = GrowingValues(sequence);
    values[resource_wire::Field("fd_open")] = 900 + sequence;
    values[resource_wire::Field("vm_size_bytes")] = 1'000 + sequence * 10;
    values[resource_wire::Field("host_mem_available_bytes")] =
        8'000 - sequence * 100;
    values[resource_wire::Field("host_mem_total_bytes")] =
        16'000 + (sequence == 5 ? 500 : 0);
    monitor.Accept(Summary(ResourceHeader(sequence), values),
                   1'700'000'000 + sequence * 5.0);
  }
  auto storage = Storage::Create(directory.Path(), 7);
  Require(storage.has_value(), "storage opens");
  for (const auto& row : sink.resource_)
  {
    Require(storage->Resource(row).has_value(), "a resource row is written");
  }
  Require(storage->Flush(1'700'000'100).has_value(), "rows commit");
  // Buckets align to multiples of their size since the epoch, so the same
  // query always draws the same boundaries.
  const auto history =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20);
  Require(!history.truncated_ && !history.read_error_, "complete history");
  // 13 samples at 0, 5, ..., 60 s: buckets [0,20) [20,40) [40,60) [60,80).
  Require(Buckets(history).size() == 4, "four 20-second buckets");
  const auto second = Buckets(history)[1];
  Require(Field(second, "samples").AsInt() == 4, "four samples per bucket");
  Require(Field(second, "fd_open").AsInt() == 907, "a bucket keeps the peak");
  Require(Field(second, "vm_size_bytes").AsInt() == 1'070 &&
              Field(second, "host_mem_available_bytes").AsInt() == 7'300 &&
              Field(second, "host_mem_total_bytes").AsInt() == 16'500,
          "a bucket keeps the largest VmSize and host total, and the lowest "
          "available memory");
  Require(Field(second, "listen_overflows_delta").AsInt() == 12,
          "a bucket adds up counter growth");
  RequireNear(Field(second, "elapsed_s").AsNumber(), 20,
              "a bucket adds up elapsed time");
  RequireNear(Field(second, "ts").AsNumber(), 1'700'000'020,
              "a bucket starts at its earliest sample");
  const auto limited =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20, 4);
  Require(limited.truncated_ && Buckets(limited).size() == 1,
          "history reads a bounded number of samples");
  const auto legacy =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20,
                      200000, TargetFilter{"host-a", "default", {}, true});
  const auto other_host =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20,
                      200000, TargetFilter{"host-b", "default", {}, false});
  Require(Buckets(legacy).size() == 4 && Buckets(other_host).empty(),
          "only the primary default target reads unmapped legacy history");
  storage->RememberTarget(ResourceHeader(0).session_, "host-a", "orders", 42, 9,
                          1'700'000'000);
  Require(storage->Flush(1'700'000'100).has_value(), "target mappings commit");
  const auto orders =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20,
                      200000, TargetFilter{"host-a", "orders"});
  const auto billing =
      ResourceHistory(directory.Path(), 1'700'000'000, 1'700'000'100, 20,
                      200000, TargetFilter{"host-a", "billing"});
  Require(Buckets(orders).size() == 4 && Buckets(billing).empty(),
          "resource history is isolated by target mapping");
}

// Reads a day file several times larger than SQLite's default page cache and
// checks the most memory that SQLite held. Many of these queries can run at
// once, and the allocator keeps what they used.
void TestHistoryQueryUsesLittleMemory()
{
  const TempDirectory directory;
  constexpr int kRows = 20'000;
  {
    auto storage = Storage::Create(directory.Path(), 7);
    Require(storage.has_value(), "storage opens the data directory");
    ResourceRow row;
    row.session_ = "1";
    row[ResourceColumnIndex("pid")] = std::int64_t{42};
    row[ResourceColumnIndex("flags")] = std::int64_t{0};
    row[ResourceColumnIndex("sockets_complete")] = std::int64_t{1};
    for (int index = 0; index < kRows; ++index)
    {
      row[ResourceColumnIndex("ts")] = 1'700'000'000 + index / 4.0;
      row[ResourceColumnIndex("sequence")] = std::int64_t{index};
      row[ResourceColumnIndex("rss_bytes")] =
          1'000'000'000 + std::int64_t{index};
      row[ResourceColumnIndex("host_cpu_some_pct")] = index / 7.0;
      row[ResourceColumnIndex("host_io_some_pct")] = index / 11.0;
      row[ResourceColumnIndex("read_bps")] = index / 13.0;
      row[ResourceColumnIndex("write_bps")] = index / 17.0;
      row.sockets_ = std::string(200, ' ');
      Require(storage->Resource(row).has_value(), "a sample is stored");
    }
    Require(storage->Close().has_value(), "samples commit");
  }
  const auto file = directory.Path() / "2023-11-14.sqlite3";
  Require(std::filesystem::file_size(file) > 4 * 1024 * 1024,
          "the day file is larger than the default cache");
  const auto before = ::sqlite3_memory_used();
  ::sqlite3_memory_highwater(1);
  const auto history = ResourceHistory(directory.Path(), 1'700'000'000,
                                       1'700'000'000 + kRows / 4, 5);
  const auto peak = ::sqlite3_memory_highwater(0) - before;
  Require(Buckets(history).size() == 1000, "the whole range is read");
  Require(peak < 1024 * 1024, "a history query holds under 1 MiB in SQLite");
}

// Decoded memory-map parts of one sample: the summary, then the layout's
// region parts when p_regions is not empty.
std::vector<memory_wire::Part> MemoryParts(
    std::uint32_t p_sequence, std::span<const memory_wire::Region> p_regions,
    std::uint64_t p_session = 5, std::uint32_t p_pid = 42)
{
  const memory_wire::Header header{
      .parts_ = memory_wire::PartCount(p_regions.size()),
      .session_ = p_session,
      .sequence_ = p_sequence,
      .monotonic_ns_ = 1,
      .wall_ns_ = 2,
      .interval_ms_ = 30000,
      .pid_ = p_pid,
      .process_start_ = 9};
  std::array<std::byte, memory_wire::kMaxPartSize> bytes{};
  auto values = memory_wire::EmptySummary();
  values[memory_wire::Field("vma_count")] = p_sequence;
  std::vector<memory_wire::Part> parts;
  auto length = memory_wire::EncodeSummary(bytes, header, values);
  parts.push_back(*memory_wire::Decode(std::span{bytes}.first(length)));
  for (std::uint8_t part = 1; part < header.parts_; ++part)
  {
    length = memory_wire::EncodeRegions(bytes, header, p_regions, part);
    parts.push_back(*memory_wire::Decode(std::span{bytes}.first(length)));
  }
  return parts;
}

// Feeds memory-map samples to a MemoryMonitor: the summary is live at once,
// a layout is published only when all of its parts arrived, a sample
// without regions keeps the layout, and a late sample is ignored.
void TestMemoryMapLayout()
{
  MemoryMonitor memory;
  Require(!memory.Snapshot(100).Find("available")->AsBool() &&
              !memory.Layout().Find("available")->AsBool(),
          "nothing before the first sample");
  std::vector<memory_wire::Region> regions(30);
  for (std::size_t index = 0; index < regions.size(); ++index)
  {
    regions[index] =
        memory_wire::Region{.start_ = 0x1000 * (2 * index + 1),
                            .end_ = 0x1000 * (2 * index + 2),
                            .vma_count_ = 1,
                            .kind_ = index == 0 ? memory_wire::RegionKind::Heap
                                                : memory_wire::RegionKind::File,
                            .permissions_ = 3,
                            .name_ = {'/', 'l', 'i', 'b'}};
  }
  auto first = MemoryParts(1, regions);
  memory.Accept(first[0], 100);
  memory.Accept(first[1], 100);
  const auto summary = memory.Snapshot(100);
  Require(summary.Find("available")->AsBool() &&
              summary.Find("values")->Find("vma_count")->AsInt() == 1 &&
              summary.Find("values")->Find("vm_size_bytes")->IsNull(),
          "the summary is live before the layout is complete");
  Require(memory.LayoutVersion() == 0, "an incomplete layout is not used");
  memory.Accept(first[2], 101);
  Require(memory.LayoutVersion() == 1, "the complete layout is published");
  const auto layout = memory.Layout();
  Require(layout.Find("id")->AsString() == "5:1" &&
              memory.Snapshot(101).Find("layout_id")->AsString() == "5:1",
          "the layout and the summary name the layout's sample");
  const auto& rows = layout.Find("regions")->AsArray();
  Require(rows.size() == 30 && rows[0].Find("start")->AsString() == "0x1000" &&
              rows[0].Find("end")->AsString() == "0x2000" &&
              rows[0].Find("size")->AsInt() == 0x1000 &&
              rows[0].Find("kind")->AsString() == "heap" &&
              rows[0].Find("permissions")->AsString() == "rw-p" &&
              rows[29].Find("name")->AsString() == "/lib",
          "layout JSON");

  for (const auto& part : MemoryParts(2, {}))
  {
    memory.Accept(part, 130);
  }
  Require(
      memory.LayoutVersion() == 1 &&
          memory.Snapshot(130).Find("values")->Find("vma_count")->AsInt() == 2,
      "a sample without regions keeps the layout");

  auto lost = MemoryParts(3, regions);
  memory.Accept(lost[0], 160);
  memory.Accept(lost[1], 160);
  auto measured = MemoryParts(4, std::span{regions}.first(5));
  measured[0].values_[memory_wire::Field("maps_reads")] = 3;
  measured[0].values_[memory_wire::Field("maps_read_us")] = 40;
  measured[0].values_[memory_wire::Field("maps_read_max_us")] = 20;
  for (const auto& part : measured)
  {
    memory.Accept(part, 190);
  }
  Require(memory.LayoutVersion() == 2 &&
              memory.Layout().Find("regions")->AsArray().size() == 5 &&
              memory.Snapshot(190)
                      .Find("stats")
                      ->Find("incomplete_layouts")
                      ->AsInt() == 1,
          "a lost part drops that layout; the next one is used");
  memory.Accept(MemoryParts(3, {})[0], 200);
  Require(
      memory.Snapshot(200).Find("values")->Find("vma_count")->AsInt() == 4 &&
          memory.Snapshot(200).Find("stats")->Find("late")->AsInt() == 1,
      "a late sample is ignored");
  Require(memory.Snapshot(400).Find("stale")->AsBool(),
          "a sample older than three intervals is stale");
  // A summary-only sample keeps the last mapping count and its time.
  auto skipped = MemoryParts(5, {})[0];
  skipped.values_[memory_wire::Field("vma_count")] = memory_wire::kUnavailable;
  memory.Accept(skipped, 220);
  const auto held = memory.Snapshot(220);
  Require(held.Find("values")->Find("vma_count")->AsInt() == 4 &&
              held.Find("values")->Find("maps_reads")->AsInt() == 3 &&
              held.Find("values")->Find("maps_read_us")->AsInt() == 40 &&
              held.Find("values")->Find("maps_read_max_us")->AsInt() == 20 &&
              held.Find("vma_updated")->AsNumber() == 190,
          "a skipped scan retains the map values and their timestamp");
  // A failed scan clears the old count instead of presenting it as current.
  auto failed = MemoryParts(6, {})[0];
  failed.values_[memory_wire::Field("vma_count")] = memory_wire::kUnavailable;
  failed.values_[memory_wire::Field("maps_reads")] = 0;
  memory.Accept(failed, 250);
  Require(
      memory.Snapshot(250).Find("values")->Find("vma_count")->IsNull() &&
          memory.Snapshot(250).Find("values")->Find("maps_reads")->AsInt() ==
              0 &&
          memory.Snapshot(250).Find("values")->Find("maps_read_us")->IsNull() &&
          memory.Snapshot(250).Find("vma_updated")->IsNull(),
      "a failed scan clears the previous count");
  auto after_failed = MemoryParts(7, {})[0];
  after_failed.values_[memory_wire::Field("vma_count")] =
      memory_wire::kUnavailable;
  memory.Accept(after_failed, 260);
  Require(memory.Snapshot(260).Find("values")->Find("maps_reads")->IsNull(),
          "a skipped scan does not reuse failed scan measurements");
  memory.Accept(MemoryParts(8, {})[0], 280);
  memory.PrepareSession(6);
  auto new_session = MemoryParts(1, {})[0];
  new_session.header_.session_ = 6;
  new_session.values_[memory_wire::Field("vma_count")] =
      memory_wire::kUnavailable;
  memory.Accept(new_session, 310);
  Require(memory.Snapshot(310).Find("values")->Find("vma_count")->IsNull(),
          "a new session does not retain the old count");
}

// Region parts arrive out of order around a lost summary: summary 1, then
// the region part of sample 2 (its summary lost), then the late region part
// of sample 1. Layout 2 is published and the late part does not replace it.
void TestMemoryMapLayoutOrder()
{
  MemoryMonitor memory;
  std::vector<memory_wire::Region> regions(2);
  for (std::size_t index = 0; index < regions.size(); ++index)
  {
    regions[index] =
        memory_wire::Region{.start_ = 0x1000 * (2 * index + 1),
                            .end_ = 0x1000 * (2 * index + 2),
                            .vma_count_ = 1,
                            .kind_ = memory_wire::RegionKind::Anonymous};
  }
  const auto first = MemoryParts(1, std::span{regions}.first(1));
  const auto second = MemoryParts(2, regions);
  memory.Accept(first[0], 100);
  memory.Accept(second[1], 130);
  Require(memory.LayoutVersion() == 1 &&
              memory.Layout().Find("id")->AsString() == "5:2",
          "the layout of a sample whose summary was lost is used");
  memory.Accept(first[1], 131);
  Require(memory.LayoutVersion() == 1 &&
              memory.Layout().Find("id")->AsString() == "5:2" &&
              memory.Layout().Find("regions")->AsArray().size() == 2 &&
              memory.Snapshot(131).Find("stats")->Find("late")->AsInt() == 1,
          "a late region part does not replace a newer layout");

  // A late part also does not discard a newer layout in progress.
  std::vector<memory_wire::Region> many(30, regions[0]);
  for (std::size_t index = 0; index < many.size(); ++index)
  {
    many[index].start_ = 0x1000 * (2 * index + 1);
    many[index].end_ = many[index].start_ + 0x1000;
  }
  const auto fourth = MemoryParts(4, many);
  const auto third = MemoryParts(3, std::span{regions}.first(1));
  memory.Accept(fourth[1], 190);
  memory.Accept(third[1], 191);
  memory.Accept(fourth[2], 192);
  Require(memory.Layout().Find("id")->AsString() == "5:4" &&
              memory.Layout().Find("regions")->AsArray().size() == 30,
          "a late part leaves the newer assembly alone");
}

// A new sampler session drops the old session's summary and layout, and
// later datagrams from the old session are ignored.
void TestMemoryMapSessions()
{
  MemoryMonitor memory;
  const std::vector<memory_wire::Region> regions{
      memory_wire::Region{.start_ = 0x1000,
                          .end_ = 0x2000,
                          .vma_count_ = 1,
                          .kind_ = memory_wire::RegionKind::Heap}};
  for (const auto& part : MemoryParts(1, regions, 10, 111))
  {
    memory.Accept(part, 100);
  }
  Require(memory.Layout().Find("pid")->AsInt() == 111,
          "the first session's layout");
  const auto version = memory.LayoutVersion();
  memory.Accept(MemoryParts(1, {}, 20, 222)[0], 130);
  const auto summary = memory.Snapshot(130);
  Require(summary.Find("pid")->AsInt() == 222 &&
              summary.Find("layout_id")->IsNull() &&
              !memory.Layout().Find("available")->AsBool() &&
              memory.LayoutVersion() != version,
          "a new session drops the old layout");
  for (const auto& part : MemoryParts(2, regions, 10, 111))
  {
    memory.Accept(part, 131);
  }
  Require(memory.Snapshot(131).Find("pid")->AsInt() == 222 &&
              !memory.Layout().Find("available")->AsBool() &&
              memory.Snapshot(131).Find("stats")->Find("late")->AsInt() == 2,
          "datagrams from a retired session are ignored");
  for (const auto& part : MemoryParts(2, regions, 20, 222))
  {
    memory.Accept(part, 160);
  }
  Require(memory.Layout().Find("pid")->AsInt() == 222 &&
              memory.Layout().Find("id")->AsString() == "20:2",
          "the new session's layout");
}

}  // namespace

// A sender list accepts datagrams from listed addresses only, for every
// datagram kind. A malformed datagram that is counted as bad was accepted by
// the filter, so the counters show which senders got through.
void TestAllowedSenders()
{
  MonitorFixture fixture;
  ResourceMonitor resources{fixture.sink_};
  MemoryMonitor memory;
  ExitMonitor exits;
  ProcessMonitor process;
  const std::vector<std::string> listed{"10.0.0.1", "10.0.0.2"};
  Ingest ingest{listed, fixture.monitor_, resources,        memory,
                exits,  process,          fixture.storage_, fixture.sink_};
  Require(!ingest.SamplerIp(), "a sender list pins no single address");

  const auto bad_total = [&]
  {
    return fixture.monitor_.bad_packets_ + resources.bad_parts_ +
           memory.bad_parts_;
  };
  const auto handle = [&](std::string_view p_magic, const char* p_peer)
  {
    std::array<std::byte, 8> data{};
    std::memcpy(data.data(), p_magic.data(), 4);
    const auto before = bad_total();
    Require(ingest.Handle(data, PeerText{p_peer}, 1'700'000'000).has_value(),
            "datagram handled");
    return bad_total() - before;
  };
  for (const std::string_view magic : {"TRES", "TVMA", "TEND", "TPIN", "XXXX"})
  {
    Require(handle(magic, "10.0.0.1") == 1 && handle(magic, "10.0.0.2") == 1,
            "listed senders are accepted");
    Require(handle(magic, "10.0.0.3") == 0, "unlisted sender is dropped");
  }
}

// Every slot keeps the whole max_live_samples budget, so a single target
// keeps the history it had before targets existed.
void TestEverySlotKeepsFullHistoryBudget()
{
  MonitorFixture fixture;
  Config config;
  config.max_targets_ = 4;
  config.max_live_samples_ = 40;
  TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
  for (std::uint32_t sequence = 0; sequence < 30; ++sequence)
  {
    const auto data = Encode(MakePacket(sequence));
    Require(
        fleet.Handle(data, PeerText{"127.0.0.1"}, 1'700'000'000.0 + sequence)
            .has_value(),
        "datagram handled");
  }
  const auto retained =
      Field(fleet.Slots().front()->monitor_.Health(1'700'000'030),
            "raw_samples")
          .AsInt();
  Require(retained > config.max_live_samples_ / config.max_targets_ &&
              retained <= config.max_live_samples_,
          "one target keeps more than a share of the budget");
}

// Checks a one-second idle expiry with either TTGT or TMON arriving first.
// The same session becomes visible again; replaced sessions stay retired.
void TestExpiredSlotResumesSameSession()
{
  for (const bool announce_first : {false, true})
  {
    MonitorFixture fixture;
    Config config;
    config.max_targets_ = 1;
    config.max_live_samples_ = 10000;
    config.target_idle_expiry_s_ = 1;
    TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
    const PeerText peer{"127.0.0.1"};
    target_wire::Packet announcement;
    announcement.session_ = 1;
    announcement.pid_ = 123;
    announcement.process_start_ = 1;
    announcement.effective_millihz_ = 1000;
    announcement.configured_millihz_ = 1000;
    target_wire::SetText(announcement.host_, "host-a");
    target_wire::SetText(announcement.target_, "orders");
    const auto announce = [&](double p_now)
    {
      Require(
          fleet.Handle(wire::AsBytes(announcement), peer, p_now).has_value(),
          "announcement handled");
    };
    const auto tick = [&](std::uint32_t p_sequence)
    {
      const auto data = Encode(MakePacket(p_sequence));
      const double now = 1'700'000'000.0 + p_sequence;
      Require(fleet.Handle(data, peer, now).has_value(), "tick handled");
      fleet.Slots().front()->monitor_.Drain(now, true);
    };
    announce(1'700'000'000);
    tick(0);
    auto& slot = *fleet.Slots().front();
    fleet.ReleaseIdle(1'700'000'002);
    Require(!slot.active_ && !slot.visible_, "idle expiry releases the slot");
    if (announce_first)
    {
      announce(1'700'000'003);
      Require(slot.active_ && slot.visible_,
              "the same session announcement reactivates the slot");
      tick(3);
    }
    else
    {
      tick(3);
      Require(slot.active_ && slot.visible_ && !slot.announced_,
              "the same session tick reactivates a provisional slot");
      announce(1'700'000'003);
    }
    const auto threads =
        Field(slot.monitor_.Snapshot(1'700'000'003, {}), "threads").AsArray();
    Require(slot.session_ == 1 && slot.host_.View() == "host-a" &&
                slot.id_.View() == "orders" && slot.announced_ &&
                slot.reset_view_ && slot.first_seen_ == 1'700'000'003 &&
                threads.size() == 1 &&
                Field(threads[0], "last_sample").AsNumber() == 1'700'000'003,
            "the resumed session publishes its current thread and identity");
    announcement.session_ = 2;
    announce(1'700'000'004);
    announcement.session_ = 1;
    announce(1'700'000'004.1);
    Require(slot.active_ && slot.session_ == 2,
            "a retired session cannot replace the current session");
  }
}

// A [[target]] override in collector.toml names the ID that the sampler
// derives from the process name. It applies to that discovered instance only;
// the second instance of the name, "orders-api.2", keeps the global interval.
void TestOverrideAppliesToDerivedId()
{
  MonitorFixture fixture;
  auto config = ParseConfig(
      "max_targets=2\n[[target]]\nhost=\"host-a\"\nid=\"orders-api\"\n"
      "replay_interval_s=0\n");
  Require(config.has_value(), "override configuration");
  TargetFleet fleet{*config, 1'700'000'000, fixture.storage_, fixture.sink_};
  const PeerText peer{"127.0.0.1"};
  for (const auto& [id, session] :
       std::array<std::pair<std::string_view, std::uint64_t>, 2>{
           {{"orders-api", 1}, {"orders-api.2", 2}}})
  {
    target_wire::Packet announcement;
    announcement.pid_ = static_cast<std::uint32_t>(100 + session);
    announcement.process_start_ = 1;
    announcement.session_ = session;
    announcement.flags_ = target_wire::kNameSelected;
    announcement.effective_millihz_ = 1000;
    announcement.configured_millihz_ = 1000;
    target_wire::SetText(announcement.host_, "host-a");
    target_wire::SetText(announcement.target_, id);
    Require(fleet.Handle(wire::AsBytes(announcement), peer, 1'700'000'000)
                .has_value(),
            "discovered target announced");
  }
  std::size_t checked = 0;
  for (const auto& slot : fleet.Slots())
  {
    if (!slot->active_)
    {
      continue;
    }
    const double interval =
        ReplayInterval(*config, slot->host_.View(), slot->id_.View());
    Require(interval == (slot->id_.View() == "orders-api" ? 0.0 : 1.0),
            "the override applies to the derived ID only");
    ++checked;
  }
  Require(checked == 2, "both discovered instances have slots");
}

// A collector that restarts while a two-target sampler runs hears untagged
// ticks before the next TTGT. Legacy routing gives them one provisional
// "default" slot, which moves from session 1 to session 2. In every order,
// each target must then get its own slot, and both must take new ticks.
void TestCollectorRestartRebindsEveryTarget()
{
  enum class Order : std::uint8_t
  {
    BothTicksBFirst = 0,
    BothTicksDefaultFirst,
    OnlyBTickDefaultFirst
  };
  for (const auto order : {Order::BothTicksBFirst, Order::BothTicksDefaultFirst,
                           Order::OnlyBTickDefaultFirst})
  {
    MonitorFixture fixture;
    Config config;
    config.max_targets_ = 2;
    config.max_live_samples_ = 10000;
    TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
    const PeerText peer{"127.0.0.1"};
    const auto tick = [&](std::uint64_t p_session, std::uint32_t p_sequence)
    {
      auto packet = MakePacket(p_sequence);
      packet.session_ = p_session;
      packet.pid_ = static_cast<std::uint32_t>(100 + p_session);
      Require(fleet.Handle(Encode(packet), peer, 1'700'000'000.0 + p_sequence)
                  .has_value(),
              "tick handled");
    };
    const auto announce = [&](std::uint64_t p_session, const char* p_id)
    {
      target_wire::Packet announcement;
      announcement.session_ = p_session;
      announcement.pid_ = static_cast<std::uint32_t>(100 + p_session);
      announcement.process_start_ = 1;
      announcement.effective_millihz_ = 1000;
      announcement.configured_millihz_ = 1000;
      target_wire::SetText(announcement.host_, "host-a");
      target_wire::SetText(announcement.target_, p_id);
      Require(fleet.Handle(wire::AsBytes(announcement), peer, 1'700'000'003)
                  .has_value(),
              "announcement handled");
    };
    if (order == Order::OnlyBTickDefaultFirst)
    {
      tick(2, 0);
    }
    else
    {
      tick(1, 0);
      tick(2, 0);
      tick(1, 1);
    }
    if (order == Order::BothTicksBFirst)
    {
      announce(2, "b");
      announce(1, "default");
    }
    else
    {
      announce(1, "default");
      announce(2, "b");
    }
    tick(1, 4);
    tick(2, 4);
    for (const auto& [session, id] :
         {std::pair<std::uint64_t, std::string_view>{1, "default"},
          std::pair<std::uint64_t, std::string_view>{2, "b"}})
    {
      const auto found =
          std::ranges::find_if(fleet.Slots(),
                               [&](const auto& p_slot)
                               {
                                 return p_slot->active_ && p_slot->visible_ &&
                                        p_slot->session_ == session;
                               });
      Require(found != fleet.Slots().end() && (*found)->id_.View() == id &&
                  (*found)->pid_ == 100 + session,
              std::format("session {} is bound to target {}", session, id));
      auto& monitor = (*found)->monitor_;
      monitor.Drain(1'700'000'004, true);
      const auto health = monitor.Health(1'700'000'004);
      Require(Field(health, "pid").AsInt() == static_cast<int>(100 + session) &&
                  !Field(health, "sampler_silent").AsBool() &&
                  Field(health, "last_seen").AsNumber() == 1'700'000'004,
              std::format("target {} takes new ticks", id));
    }
  }
}

// Checks the one legacy owner when sampler_ips is not sorted: the smallest
// address wins, not the first entry, and the smallest host name breaks a tie
// behind that address. Only the owner gets data_dir/watch-rules.json; other
// default targets behind the same address get separate settings objects.
void TestLegacyOwnerUsesSmallestSenderForWatches()
{
  MonitorFixture fixture;
  Config config;
  config.max_targets_ = 4;
  config.max_live_samples_ = 10000;
  config.sampler_ips_ = {"192.0.2.20", "192.0.2.10"};
  config.data_dir_ = fixture.directory_.Path().string();
  TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
  const auto announce =
      [&](std::uint64_t p_session, const char* p_peer, const char* p_host)
  {
    target_wire::Packet announcement;
    announcement.session_ = p_session;
    announcement.pid_ = static_cast<std::uint32_t>(100 + p_session);
    announcement.process_start_ = 1;
    announcement.effective_millihz_ = 1000;
    announcement.configured_millihz_ = 1000;
    target_wire::SetText(announcement.host_, p_host);
    target_wire::SetText(announcement.target_, "default");
    Require(fleet
                .Handle(wire::AsBytes(announcement), PeerText{p_peer},
                        1'700'000'000)
                .has_value(),
            "announcement handled");
  };
  announce(1, "192.0.2.20", "host-a");
  announce(2, "192.0.2.10", "host-c");
  announce(3, "192.0.2.10", "host-b");
  const auto* owner = fleet.LegacyOwner();
  Require(owner != nullptr && owner->peer_.View() == "192.0.2.10" &&
              owner->host_.View() == "host-b",
          "the smallest sender and host name own the legacy data");

  auto legacy = std::make_shared<WatchSettings>(config.watches_,
                                                fixture.directory_.Path());
  TargetWatches watches{config, legacy};
  std::shared_ptr<WatchSettings> owner_settings;
  std::vector<std::shared_ptr<WatchSettings>> others;
  for (const auto& slot : fleet.Slots())
  {
    if (!slot->active_)
    {
      continue;
    }
    const auto key = std::format("{}/{}", slot->host_.View(), slot->id_.View());
    auto settings = watches.Get(key, slot.get() == owner);
    Require(settings != nullptr, "every target gets watch settings");
    if (slot.get() == owner)
    {
      owner_settings = std::move(settings);
    }
    else
    {
      others.push_back(std::move(settings));
    }
  }
  Require(owner_settings == legacy, "the owner keeps watch-rules.json");
  Require(others.size() == 2 && others[0] != legacy && others[1] != legacy &&
              others[0] != others[1],
          "other default targets do not share one settings object");
  Require(watches.Get("host-c/default", false) ==
              watches.Get("host-c/default", false),
          "a target keeps its settings object across refreshes");
}

// Checks that a [[target]] override applies only to its host and ID, so the
// main loop can re-evaluate it when a provisional slot is renamed.
void TestReplayIntervalOverride()
{
  Config config;
  config.replay_interval_s_ = 1;
  config.targets_ = {{"host-a", "orders", 0}};
  Require(ReplayInterval(config, "host-a", "orders") == 0,
          "the override applies to its target");
  Require(ReplayInterval(config, "127.0.0.1", "default") == 1 &&
              ReplayInterval(config, "host-b", "orders") == 1,
          "other targets use the global interval");
}

void TestEndpointLabelsConfig()
{
  const auto valid = ParseConfig(R"(
[endpoints]
"10.0.0.5:5432" = "orders-db"
"[0:0::1]:6379" = "local-redis"
"[::ffff:10.0.0.6]:80" = "edge-web"
)");
  Require(valid.has_value(), "valid [endpoints] config parses");
  Require(valid->endpoint_labels_.size() == 3, "three normalized labels");
  Require(valid->endpoint_labels_[0].endpoint_ == "10.0.0.5:5432" &&
              valid->endpoint_labels_[0].label_ == "orders-db",
          "IPv4 endpoint preserved");
  Require(valid->endpoint_labels_[1].endpoint_ == "[::1]:6379" &&
              valid->endpoint_labels_[1].label_ == "local-redis",
          "IPv6 endpoint compressed canonically");
  Require(valid->endpoint_labels_[2].endpoint_ == "10.0.0.6:80" &&
              valid->endpoint_labels_[2].label_ == "edge-web",
          "IPv4-mapped IPv6 normalizes to IPv4");

  for (const std::string_view bad : {
           std::string_view{"endpoints = 5\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5\" = \"no-port\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:0\" = \"zero-port\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:080\" = \"leading\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:70000\" = \"high\"\n"},
           std::string_view{"[endpoints]\n\"::1:6379\" = \"unbracketed\"\n"},
           std::string_view{"[endpoints]\n\"999.0.0.1:80\" = \"bad-ip\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"   \"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"bad\\t\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"\xc2\x85\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"\xe2\x80\xae"
                            "abc\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"\xff\xfe\"\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = 123\n"},
           std::string_view{"[endpoints]\n\"10.0.0.5:5432\" = \"a\"\n"
                            "\"[::ffff:10.0.0.5]:5432\" = \"b\"\n"},
       })
  {
    Require(!ParseConfig(bad).has_value(),
            std::format("invalid endpoints rejected: {}", bad));
  }
  Require(
      !NormalizeEndpoint(std::string_view{"10.0.0.5:80\0x", 13}).has_value(),
      "embedded NUL in endpoint key is rejected");
  const std::string long_label(kEndpointLabelMaxBytes + 1, 'x');
  Require(!ParseConfig(std::format("[endpoints]\n\"10.0.0.5:80\" = \"{}\"\n",
                                   long_label))
               .has_value(),
          "overlong endpoint label rejected");
  std::string too_many = "[endpoints]\n";
  for (std::size_t index = 1; index <= kMaxEndpointLabels + 1; ++index)
  {
    too_many += std::format("\"10.0.0.1:{}\" = \"svc-{}\"\n", index, index);
  }
  Require(!ParseConfig(too_many).has_value(),
          "more than kMaxEndpointLabels rejected");
}

void TestCounterpartyResolution()
{
  const auto ipv4 =
      [](std::uint8_t p_a, std::uint8_t p_b, std::uint8_t p_c, std::uint8_t p_d)
  {
    std::array<std::uint8_t, 16> addr{};
    addr[0] = p_a;
    addr[1] = p_b;
    addr[2] = p_c;
    addr[3] = p_d;
    return addr;
  };
  const auto mapped_v4 =
      [](std::uint8_t p_a, std::uint8_t p_b, std::uint8_t p_c, std::uint8_t p_d)
  {
    std::array<std::uint8_t, 16> addr{0, 0, 0,    0,    0,   0,   0,   0,
                                      0, 0, 0xff, 0xff, p_a, p_b, p_c, p_d};
    return addr;
  };
  const std::array<std::uint8_t, 16> v6_loopback{0, 0, 0, 0, 0, 0, 0, 0,
                                                 0, 0, 0, 0, 0, 0, 0, 1};
  const std::array<std::uint8_t, 16> v6_any{};

  // Socket A on host-a/api -> 127.0.0.1:8080 (loopback) using IPv4.
  resource_wire::Socket a_loop{};
  a_loop.kind_ = resource_wire::SocketKind::Tcp4;
  a_loop.state_ = 1;  // ESTAB
  a_loop.local_address_ = ipv4(127, 0, 0, 1);
  a_loop.local_port_ = 45000;
  a_loop.remote_address_ = ipv4(127, 0, 0, 1);
  a_loop.remote_port_ = 8080;

  // Peer B on host-a/backend has the reverse 4-tuple as IPv4-mapped IPv6.
  resource_wire::Socket b_loop{};
  b_loop.kind_ = resource_wire::SocketKind::Tcp6;
  b_loop.state_ = 1;
  b_loop.local_address_ = mapped_v4(127, 0, 0, 1);
  b_loop.local_port_ = 8080;
  b_loop.remote_address_ = mapped_v4(127, 0, 0, 1);
  b_loop.remote_port_ = 45000;

  // Host-b/other ALSO has the identical loopback 4-tuple: must never match
  // host-a.
  resource_wire::Socket other_host_loop = b_loop;

  // Cross-host non-loopback connection: host-a/api -> host-b/db
  // (10.0.0.20:5432).
  resource_wire::Socket a_db{};
  a_db.kind_ = resource_wire::SocketKind::Tcp4;
  a_db.state_ = 1;
  a_db.local_address_ = ipv4(10, 0, 0, 10);
  a_db.local_port_ = 51000;
  a_db.remote_address_ = ipv4(10, 0, 0, 20);
  a_db.remote_port_ = 5432;

  resource_wire::Socket db_listen{};
  db_listen.kind_ = resource_wire::SocketKind::Tcp4;
  db_listen.state_ = 10;  // LISTEN (no exact 4-tuple in top-24)
  db_listen.local_address_ = ipv4(10, 0, 0, 20);
  db_listen.local_port_ = 5432;

  // Dual-stack wildcard listener on host-a/cache ([::]:6379).
  resource_wire::Socket cache_listen{};
  cache_listen.kind_ = resource_wire::SocketKind::Tcp6;
  cache_listen.state_ = 10;
  cache_listen.local_address_ = v6_any;
  cache_listen.local_port_ = 6379;

  // Client on host-a/api talking IPv4 to 127.0.0.1:6379 (hits dual-stack ::).
  resource_wire::Socket a_cache{};
  a_cache.kind_ = resource_wire::SocketKind::Tcp4;
  a_cache.state_ = 1;
  a_cache.local_address_ = ipv4(127, 0, 0, 1);
  a_cache.local_port_ = 52000;
  a_cache.remote_address_ = ipv4(127, 0, 0, 1);
  a_cache.remote_port_ = 6379;

  // Client on host-b talking to 127.0.0.1:6379 must NOT match host-a/cache.
  resource_wire::Socket b_cache = a_cache;

  // Connected UDP 4-tuple on host-a/api <-> host-a/backend.
  resource_wire::Socket a_udp{};
  a_udp.kind_ = resource_wire::SocketKind::Udp4;
  a_udp.state_ = 1;
  a_udp.local_address_ = ipv4(10, 0, 0, 10);
  a_udp.local_port_ = 40001;
  a_udp.remote_address_ = ipv4(10, 0, 0, 10);
  a_udp.remote_port_ = 9000;

  resource_wire::Socket b_udp{};
  b_udp.kind_ = resource_wire::SocketKind::Udp4;
  b_udp.state_ = 1;
  b_udp.local_address_ = ipv4(10, 0, 0, 10);
  b_udp.local_port_ = 9000;
  b_udp.remote_address_ = ipv4(10, 0, 0, 10);
  b_udp.remote_port_ = 40001;

  // Unmonitored external peer with configured label.
  resource_wire::Socket a_ext{};
  a_ext.kind_ = resource_wire::SocketKind::Tcp6;
  a_ext.state_ = 1;
  a_ext.local_address_ = v6_loopback;
  a_ext.local_port_ = 53000;
  a_ext.remote_address_ = mapped_v4(10, 0, 0, 99);
  a_ext.remote_port_ = 443;

  const std::vector<EndpointLabel> labels{{"10.0.0.99:443", "payments-gw"},
                                          {"10.0.0.20:5432", "orders-db"}};
  CounterpartyResolver resolver{labels};
  const std::array<resource_wire::Socket, 4> api_sockets{a_loop, a_db, a_cache,
                                                         a_udp};
  const std::array<resource_wire::Socket, 2> backend_sockets{b_loop, b_udp};
  const std::array<resource_wire::Socket, 1> other_sockets{other_host_loop};
  const std::array<resource_wire::Socket, 1> db_sockets{db_listen};
  const std::array<resource_wire::Socket, 1> cache_sockets{cache_listen};

  resolver.AddTarget("host-a/api", "host-a", "api", 100, api_sockets);
  resolver.AddTarget("host-a/backend", "host-a", "backend", 200,
                     backend_sockets);
  resolver.AddTarget("host-a/cache", "host-a", "cache", 300, cache_sockets);
  resolver.AddTarget("host-b/other", "host-b", "other", 100, other_sockets);
  resolver.AddTarget("host-b/db", "host-b", "db", 400, db_sockets);

  // 1. Exact reverse 4-tuple across IPv4 and IPv4-mapped IPv6 on same host.
  const auto loop_match =
      resolver.ResolveSocket("host-a/api", "host-a", a_loop, "127.0.0.1:8080");
  Require(loop_match && loop_match->target_ &&
              loop_match->target_->key_ == "host-a/backend" &&
              loop_match->target_->match_ == CounterpartyMatch::Connection,
          "loopback reverse 4-tuple matches same-host target");

  // 2. Different host with loopback must not cross-link to host-a/backend.
  const auto cross_loop = resolver.ResolveSocket("host-c/client", "host-c",
                                                 a_loop, "127.0.0.1:8080");
  Require(!cross_loop.has_value(),
          "loopback socket never cross-links to another host");

  // 3. Cross-host non-loopback listener match also carries configured label.
  const auto db_match =
      resolver.ResolveSocket("host-a/api", "host-a", a_db, "10.0.0.20:5432");
  Require(db_match && db_match->target_ &&
              db_match->target_->key_ == "host-b/db" &&
              db_match->target_->match_ == CounterpartyMatch::Listener &&
              db_match->target_->label_ == "orders-db",
          "cross-host listener match preserves configured endpoint label");

  // 4. Same-host dual-stack wildcard listener matches IPv4; cross-host does
  // not.
  const auto cache_match =
      resolver.ResolveSocket("host-a/api", "host-a", a_cache, "127.0.0.1:6379");
  Require(cache_match && cache_match->target_ &&
              cache_match->target_->key_ == "host-a/cache" &&
              cache_match->target_->match_ == CounterpartyMatch::Listener,
          "same-host dual-stack wildcard listener matches IPv4 client");
  Require(
      !resolver
           .ResolveSocket("host-b/other", "host-b", b_cache, "127.0.0.1:6379")
           .has_value(),
      "wildcard listener never matches another host");

  // 5. Connected UDP reverse 4-tuple match.
  const auto udp_match =
      resolver.ResolveSocket("host-a/api", "host-a", a_udp, "10.0.0.10:9000");
  Require(udp_match && udp_match->target_ &&
              udp_match->target_->key_ == "host-a/backend" &&
              udp_match->target_->match_ == CounterpartyMatch::Connection,
          "UDP connected sockets correlate by reverse 4-tuple");

  // 6. Unmonitored remote peer receives configured endpoint label.
  const auto ext_match =
      resolver.ResolveSocket("host-a/api", "host-a", a_ext, "10.0.0.99:443");
  Require(
      ext_match && !ext_match->target_ && ext_match->label_ == "payments-gw",
      "unmonitored peer resolves to configured label");

  // 7. Parent target resolution stays strictly same-host and excludes self.
  const auto parent = resolver.ResolveParent("host-a/backend", "host-a", 100);
  Require(parent && parent->key_ == "host-a/api",
          "parent_pid matches same-host target");
  Require(!resolver.ResolveParent("host-a/api", "host-a", 100).has_value(),
          "target never resolves itself as parent");
  Require(!resolver.ResolveParent("host-b/db", "host-b", 200).has_value(),
          "parent_pid never matches target on another host");

  // 8. Regression: a local wildcard listener (0.0.0.0:5432) must NOT capture
  // an outbound connection to an external IP (203.0.113.9:5432); it must fall
  // through to the configured [endpoints] label instead.
  {
    resource_wire::Socket local_pg_listen{};
    local_pg_listen.kind_ = resource_wire::SocketKind::Tcp4;
    local_pg_listen.state_ = 10;
    local_pg_listen.local_address_ = ipv4(0, 0, 0, 0);
    local_pg_listen.local_port_ = 5432;

    resource_wire::Socket outbound_ext{};
    outbound_ext.kind_ = resource_wire::SocketKind::Tcp4;
    outbound_ext.state_ = 1;
    outbound_ext.local_address_ = ipv4(10, 0, 0, 10);
    outbound_ext.local_port_ = 50000;
    outbound_ext.remote_address_ = ipv4(203, 0, 113, 9);
    outbound_ext.remote_port_ = 5432;

    // Cross-host wildcard listener on host-b (known local IP 10.0.0.20).
    resource_wire::Socket remote_wild_listen{};
    remote_wild_listen.kind_ = resource_wire::SocketKind::Tcp4;
    remote_wild_listen.state_ = 10;
    remote_wild_listen.local_address_ = ipv4(0, 0, 0, 0);
    remote_wild_listen.local_port_ = 5433;
    resource_wire::Socket remote_host_ip_socket{};
    remote_host_ip_socket.kind_ = resource_wire::SocketKind::Tcp4;
    remote_host_ip_socket.state_ = 1;
    remote_host_ip_socket.local_address_ = ipv4(10, 0, 0, 20);
    remote_host_ip_socket.local_port_ = 9999;
    remote_host_ip_socket.remote_address_ = ipv4(10, 0, 0, 1);
    remote_host_ip_socket.remote_port_ = 1234;

    resource_wire::Socket outbound_known_remote = outbound_ext;
    outbound_known_remote.remote_address_ = ipv4(10, 0, 0, 20);
    outbound_known_remote.remote_port_ = 5433;
    resource_wire::Socket outbound_unknown_remote = outbound_ext;
    outbound_unknown_remote.remote_address_ = ipv4(198, 51, 100, 7);
    outbound_unknown_remote.remote_port_ = 5433;

    const std::vector<EndpointLabel> ext_labels{
        {"203.0.113.9:5432", "prod-db"}};
    CounterpartyResolver wild_resolver{ext_labels};
    const std::array<resource_wire::Socket, 1> api_s{outbound_ext};
    const std::array<resource_wire::Socket, 1> pg_s{local_pg_listen};
    const std::array<resource_wire::Socket, 2> remote_pg_s{
        remote_wild_listen, remote_host_ip_socket};
    wild_resolver.AddTarget("host-a/api", "host-a", "api", 10, api_s);
    wild_resolver.AddTarget("host-a/local-pg", "host-a", "local-pg", 11, pg_s);
    wild_resolver.AddTarget("host-b/wild-pg", "host-b", "wild-pg", 20,
                            remote_pg_s);

    const auto ext_res = wild_resolver.ResolveSocket(
        "host-a/api", "host-a", outbound_ext, "203.0.113.9:5432");
    Require(ext_res && !ext_res->target_ && ext_res->label_ == "prod-db",
            "local wildcard listener does not capture external IP; label wins");

    const auto known_remote_res = wild_resolver.ResolveSocket(
        "host-a/api", "host-a", outbound_known_remote, "10.0.0.20:5433");
    Require(
        known_remote_res && known_remote_res->target_ &&
            known_remote_res->target_->key_ == "host-b/wild-pg" &&
            known_remote_res->target_->match_ == CounterpartyMatch::Listener,
        "cross-host wildcard listener matches when remote IP belongs to "
        "listener host");
    Require(!wild_resolver
                 .ResolveSocket("host-a/api", "host-a", outbound_unknown_remote,
                                "198.51.100.7:5433")
                 .has_value(),
            "cross-host wildcard listener rejects unrelated external IP");
  }

  // 9. Regression: a self-connection on w1 must NOT fall through to a sibling
  // prefork worker w2 sharing the same listener port.
  {
    resource_wire::Socket w1_client{};
    w1_client.kind_ = resource_wire::SocketKind::Tcp4;
    w1_client.state_ = 1;
    w1_client.local_address_ = ipv4(10, 0, 0, 10);
    w1_client.local_port_ = 55000;
    w1_client.remote_address_ = ipv4(10, 0, 0, 10);
    w1_client.remote_port_ = 8080;

    resource_wire::Socket w1_server{};
    w1_server.kind_ = resource_wire::SocketKind::Tcp4;
    w1_server.state_ = 1;
    w1_server.local_address_ = ipv4(10, 0, 0, 10);
    w1_server.local_port_ = 8080;
    w1_server.remote_address_ = ipv4(10, 0, 0, 10);
    w1_server.remote_port_ = 55000;

    resource_wire::Socket w2_listen{};
    w2_listen.kind_ = resource_wire::SocketKind::Tcp4;
    w2_listen.state_ = 10;
    w2_listen.local_address_ = ipv4(0, 0, 0, 0);
    w2_listen.local_port_ = 8080;

    CounterpartyResolver sibling_resolver;
    const std::array<resource_wire::Socket, 2> w1_s{w1_client, w1_server};
    const std::array<resource_wire::Socket, 1> w2_s{w2_listen};
    sibling_resolver.AddTarget("host-a/w1", "host-a", "w1", 101, w1_s);
    sibling_resolver.AddTarget("host-a/w2", "host-a", "w2", 102, w2_s);
    Require(
        !sibling_resolver
             .ResolveSocket("host-a/w1", "host-a", w1_client, "10.0.0.10:8080")
             .has_value(),
        "self-connection does not link to sibling worker listener");

    // The same, when the accepted end is not among the sockets sent and w1
    // has its own listener: either worker can own the connection.
    resource_wire::Socket w2_exact_listen = w2_listen;
    w2_exact_listen.local_address_ = ipv4(10, 0, 0, 10);
    const std::vector<EndpointLabel> own_labels{{"10.0.0.10:8080", "web"}};
    CounterpartyResolver ambiguous_resolver{own_labels};
    const std::array<resource_wire::Socket, 2> w1_partial{w1_client, w2_listen};
    ambiguous_resolver.AddTarget("host-a/w1", "host-a", "w1", 101, w1_partial);
    ambiguous_resolver.AddTarget("host-a/w2", "host-a", "w2", 102, w2_s);
    const auto ambiguous = ambiguous_resolver.ResolveSocket(
        "host-a/w1", "host-a", w1_client, "10.0.0.10:8080");
    Require(ambiguous && !ambiguous->target_ && ambiguous->label_ == "web",
            "a shared listener names no worker but keeps the label");

    // An exact listener on the address wins over the own wildcard listener.
    CounterpartyResolver exact_resolver;
    const std::array<resource_wire::Socket, 1> w2_exact{w2_exact_listen};
    exact_resolver.AddTarget("host-a/w1", "host-a", "w1", 101, w1_partial);
    exact_resolver.AddTarget("host-a/w2", "host-a", "w2", 102, w2_exact);
    const auto exact = exact_resolver.ResolveSocket(
        "host-a/w1", "host-a", w1_client, "10.0.0.10:8080");
    Require(exact && exact->target_ && exact->target_->id_ == "w2",
            "an exact listener on another target still matches");

    // An IPv4 wildcard listener never accepts an IPv6 connection.
    resource_wire::Socket v6_client{};
    v6_client.kind_ = resource_wire::SocketKind::Tcp6;
    v6_client.state_ = 1;
    v6_client.local_address_[15] = 1;
    v6_client.local_port_ = 55001;
    v6_client.remote_address_[15] = 1;
    v6_client.remote_port_ = 8080;
    Require(!sibling_resolver
                 .ResolveSocket("host-a/w1", "host-a", v6_client, "[::1]:8080")
                 .has_value(),
            "an IPv4 wildcard listener does not match an IPv6 connection");
  }

  // 10. Regression: own-address connections (local_ip == remote_ip, e.g.
  // reused Docker bridge IP 172.17.0.1) are strictly same-host-only in both
  // Pass 1 (4-tuple) and Pass 2 (listener).
  {
    resource_wire::Socket a_self_ip{};
    a_self_ip.kind_ = resource_wire::SocketKind::Tcp4;
    a_self_ip.state_ = 1;
    a_self_ip.local_address_ = ipv4(172, 17, 0, 1);
    a_self_ip.local_port_ = 41000;
    a_self_ip.remote_address_ = ipv4(172, 17, 0, 1);
    a_self_ip.remote_port_ = 9090;

    resource_wire::Socket b_reverse{};
    b_reverse.kind_ = resource_wire::SocketKind::Tcp4;
    b_reverse.state_ = 1;
    b_reverse.local_address_ = ipv4(172, 17, 0, 1);
    b_reverse.local_port_ = 9090;
    b_reverse.remote_address_ = ipv4(172, 17, 0, 1);
    b_reverse.remote_port_ = 41000;

    resource_wire::Socket b_listen{};
    b_listen.kind_ = resource_wire::SocketKind::Tcp4;
    b_listen.state_ = 10;
    b_listen.local_address_ = ipv4(172, 17, 0, 1);
    b_listen.local_port_ = 9090;

    CounterpartyResolver docker_resolver;
    const std::array<resource_wire::Socket, 1> a_s{a_self_ip};
    const std::array<resource_wire::Socket, 2> b_s{b_reverse, b_listen};
    docker_resolver.AddTarget("host-a/app", "host-a", "app", 1, a_s);
    docker_resolver.AddTarget("host-b/svc", "host-b", "svc", 2, b_s);
    Require(!docker_resolver
                 .ResolveSocket("host-a/app", "host-a", a_self_ip,
                                "172.17.0.1:9090")
                 .has_value(),
            "own-address connection never cross-links across hosts");
  }

  // Pass 3: same-host peer PID fallback resolves a monitored target even when
  // its socket is absent from its top-24 list (TCP or Unix), never cross-links
  // to another host even when the other host has a smaller key or is the only
  // match, and never self-links when the peer PID is the target's own PID.
  {
    resource_wire::Socket tcp_to_busy{};
    tcp_to_busy.kind_ = resource_wire::SocketKind::Tcp4;
    tcp_to_busy.state_ = 1;
    tcp_to_busy.local_address_ = ipv4(127, 0, 0, 1);
    tcp_to_busy.local_port_ = 55000;
    tcp_to_busy.remote_address_ = ipv4(127, 0, 0, 1);
    tcp_to_busy.remote_port_ = 9000;
    tcp_to_busy.SetPeerProcess(777, "busy-svc");

    resource_wire::Socket self_tcp = tcp_to_busy;
    self_tcp.SetPeerProcess(100, "api");

    CounterpartyResolver pid_resolver;
    pid_resolver.AddTarget("host-z/api", "host-z", "api", 100, {});
    pid_resolver.AddTarget("host-z/busy-svc", "host-z", "busy-svc", 777, {});
    // Lexicographically smaller key on another host: deleting the same-host
    // check would pick host-a/other instead of host-z/busy-svc.
    pid_resolver.AddTarget("host-a/other", "host-a", "other", 777, {});

    const auto by_pid = pid_resolver.ResolveSocket(
        "host-z/api", "host-z", tcp_to_busy, "127.0.0.1:9000");
    Require(by_pid && by_pid->target_ &&
                by_pid->target_->key_ == "host-z/busy-svc" &&
                by_pid->target_->match_ == CounterpartyMatch::Connection,
            "same-host peer PID resolves monitored target missing from top-24");

    const auto unix_by_pid =
        pid_resolver.ResolveSocketByPid("host-z/api", "host-z", 777);
    Require(unix_by_pid && unix_by_pid->target_ &&
                unix_by_pid->target_->key_ == "host-z/busy-svc",
            "Unix socket peer PID resolves same-host monitored target");

    Require(
        !pid_resolver
             .ResolveSocket("host-z/api", "host-z", self_tcp, "127.0.0.1:9000")
             .has_value(),
        "peer PID matching own PID never self-links");

    // Only another host has PID 777: must never cross-link across hosts.
    CounterpartyResolver cross_host_resolver;
    cross_host_resolver.AddTarget("host-z/api", "host-z", "api", 100, {});
    cross_host_resolver.AddTarget("host-a/other", "host-a", "other", 777, {});
    Require(!cross_host_resolver
                 .ResolveSocket("host-z/api", "host-z", tcp_to_busy,
                                "127.0.0.1:9000")
                 .has_value(),
            "peer PID on another host never cross-links");
    Require(!cross_host_resolver.ResolveSocketByPid("host-z/api", "host-z", 777)
                 .has_value(),
            "Unix peer PID on another host never cross-links");
  }
}

void TestTcpDiagnosticsAndCpuSplit()
{
  RowCollector sink;
  ResourceMonitor monitor{sink};
  auto first = TcpSocket(5, 100);
  first.busy_us_ = 1'000'000;
  first.ca_state_ = 0;  // Open
  first.last_data_recv_ms_ = 50;
  first.last_data_sent_ms_ = 100;
  monitor.Accept(Summary(ResourceHeader(0, 2), GrowingValues(0)), 1);
  monitor.Accept(Sockets(ResourceHeader(0, 2), std::span{&first, 1}), 1);

  auto second = TcpSocket(5, 950);
  second.busy_us_ = 4'000'000;  // busy 3 s of 5 s => 60%
  second.ca_state_ = 3;         // Recovery
  second.last_data_recv_ms_ = 6500;
  second.last_data_sent_ms_ = 7200;
  second.SetPeerProcess(4321, "postgres");
  monitor.Accept(Summary(ResourceHeader(1, 2), GrowingValues(1)), 6);
  monitor.Accept(Sockets(ResourceHeader(1, 2), std::span{&second, 1}), 6);

  const std::vector<EndpointLabel> labels{{"10.0.0.5:40000", "orders-db"}};
  CounterpartyResolver resolver{labels};
  const auto live = monitor.Snapshot(6, &resolver, "host-a/app", "host-a");
  const auto& top = ResourceField(live, "sockets.top").AsArray();
  Require(top.size() == 1, "one socket in TCP diagnostic test");
  Require(ResourceField(top[0], "tcp_ca_state").AsString() == "Recovery",
          "ca_state serialized as Recovery");
  // Dashboards of earlier versions reject a recording when "tcp" holds
  // anything but numbers, which would lose it after a rollback.
  for (const auto& [name, value] : ResourceField(top[0], "tcp").AsObject())
  {
    Require(value.IsNull() || value.IsNumber(), "tcp holds only numbers");
  }
  Require(monitor.LiveSockets(20).size() == 1,
          "a peer keeps its sockets between samples");
  Require(monitor.LiveSockets(6 + 60).empty(),
          "a target that stopped reporting is no longer offered as a peer");
  RequireNear(ResourceField(top[0], "tcp.busy_pct").AsNumber(), 60,
              "busy_pct computed over interval");
  Require(ResourceField(top[0], "tcp.last_recv_ms").AsInt() == 6500 &&
              ResourceField(top[0], "tcp.last_send_ms").AsInt() == 7200,
          "last recv/send ms preserved");
  Require(
      ResourceField(top[0], "counterparty.kind").AsString() == "label" &&
          ResourceField(top[0], "counterparty.label").AsString() == "orders-db",
      "counterparty label serialized on socket");
  Require(
      ResourceField(top[0], "peer_process.pid").AsInt() == 4321 &&
          ResourceField(top[0], "peer_process.name").AsString() == "postgres",
      "peer_process serialized on socket");
  Require(sink.resource_.size() == 2 &&
              sink.resource_.back().sockets_.View().find(
                  "\"peer_pid\":4321,\"peer_comm\":\"postgres\"") !=
                  std::string_view::npos,
          "peer process stored in sockets JSON");

  // User/sys CPU split in live snapshot and thread_rollup storage/history.
  TempDirectory directory;
  auto created = Storage::Create(directory.Path(), 7);
  Require(created.has_value(), "cpu-split storage");
  Storage storage = std::move(*created);
  StorageSink storage_sink{storage};
  Config config;
  config.window_s_ = 5;
  Monitor engine{config, 1'700'000'000, storage_sink};
  for (std::uint32_t seq = 0; seq < 6; ++seq)
  {
    Record record = MakeRecord();
    record.tid_ = 42;
    record.state_ = 'R';
    record.comm_ = FixedText<16>{"worker-1"};
    record.utime_ = std::uint64_t{seq} * 60;  // 60% user at 100 Hz
    record.stime_ = std::uint64_t{seq} * 20;  // 20% sys at 100 Hz
    Packet packet = MakePacket(seq, {record});
    packet.session_ = 77;
    packet.pid_ = 42;
    engine.Accept(packet, 1'700'000'000.0 + seq);
    engine.Drain(1'700'000'000.0 + seq, true);
  }
  const auto snap = engine.Snapshot(1'700'000'005.0, {});
  const auto& threads = Field(snap, "threads").AsArray();
  Require(threads.size() == 1, "one thread in live snapshot");
  RequireNear(Field(threads[0], "cpu_pct").AsNumber(), 80, "total cpu_pct");
  RequireNear(Field(threads[0], "user_pct").AsNumber(), 60, "user_pct");
  RequireNear(Field(threads[0], "system_pct").AsNumber(), 20, "system_pct");
  engine.Close();
  Require(storage.Flush(1'700'000'006.0).has_value(), "flush cpu-split");
  const auto rows =
      History(directory.Path(), "77", 42, 1'699'999'990, 1'700'000'020);
  Require(!rows.empty(), "stored rollup rows with user/system split");
  RequireNear(Field(rows[0], "user_pct").AsNumber(), 60, "stored user_pct");
  RequireNear(Field(rows[0], "system_pct").AsNumber(), 20, "stored system_pct");
  Require(storage.Close().has_value(), "close cpu-split storage");
}

void TestPipelineIngestStorage()
{
  TempDirectory dir;
  auto created = Storage::Create(dir.Path(), 7);
  Require(created.has_value(), "create storage");
  auto& storage = *created;
  StorageSink sink{storage};
  Config cfg{};
  Monitor monitor{cfg, 1000.0, sink};
  ResourceMonitor resources{sink};
  MemoryMonitor memory{};
  ExitMonitor exits{};
  ProcessMonitor process{};
  PipelineMonitor pipeline{};
  Ingest ingest{std::optional<std::string>{"127.0.0.1"},
                monitor,
                resources,
                memory,
                exits,
                process,
                storage,
                sink,
                &pipeline};
  const PeerText peer{"127.0.0.1"};

  pipeline_wire::SchemaPacket schema{};
  schema.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::Schema,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 55,
                            .sequence_ = 1,
                            .pid_ = 1234,
                            .monotonic_ns_ = 1'000'000'000ULL,
                            .wall_ns_ = 1'700'000'000'000'000'000ULL,
                            .interval_ms_ = 200,
                            .count_ = 1};
  std::memcpy(schema.pipeline_name_.data(), "oms_host", 8);
  schema.tsc_hz_ = 3'000'000'000ULL;
  schema.stage_total_ = 1;
  schema.stages_[0].stage_id_ = 3;
  schema.stages_[0].sla_ns_ = 5'000'000;
  schema.stages_[0].queue_capacity_ = 4096;
  std::memcpy(schema.stages_[0].name_.data(), "wal_log", 7);
  Require(ingest
              .Handle(wire::AsBytes(schema).first(
                          pipeline_wire::SchemaDatagramSize(1)),
                      peer, 1'700'000'000.0)
              .has_value(),
          "ingest schema");

  // The counters start at 5,000: this collector started after the process. The
  // work before the first datagram must not show as work of its first second.
  for (std::uint32_t tick = 0; tick < 3; ++tick)
  {
    pipeline_wire::StageHistPacket hist{};
    hist.header_ = pipeline_wire::Header{
        .kind_ = pipeline_wire::PartKind::StageHist,
        .part_ = 0,
        .parts_ = 1,
        .session_ = 55,
        .sequence_ = 2 + tick,
        .pid_ = 1234,
        .monotonic_ns_ = (2 + tick) * 1'000'000'000ULL,
        .wall_ns_ = (1'700'000'001ULL + tick) * 1'000'000'000ULL,
        .interval_ms_ = 1000,
        .count_ = 1};
    hist.stage_id_ = 3;
    hist.enqueued_ = 5'000 + tick * 50;
    hist.dequeued_ = 5'000 + tick * 50;
    hist.exited_ = 5'000 + tick * 50;
    hist.max_queue_depth_ = 4 + tick;
    hist.wait_buckets_[pipeline_wire::BucketIndex(10'000)] = 50;
    hist.wait_sum_ns_ = 500'000;
    hist.wait_max_ns_ = 12'000;
    hist.svc_buckets_[pipeline_wire::BucketIndex(2'000'000)] = 49;
    hist.svc_buckets_[pipeline_wire::BucketIndex(10'000'000)] = 1;
    hist.svc_sum_ns_ = 108'000'000;
    hist.svc_max_ns_ = 10'000'000;
    Require(ingest
                .Handle(wire::AsBytes(hist), peer,
                        1'700'000'001.0 + static_cast<double>(tick))
                .has_value(),
            "ingest stage hist");
    // UDP can repeat a datagram. Its counts must not go in twice.
    Require(
        ingest.Handle(wire::AsBytes(hist), peer, 1'700'000'002.0).has_value(),
        "ingest repeated stage hist");
  }

  pipeline_wire::TailSpansPacket tail{};
  tail.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::TailSpans,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 55,
                            .sequence_ = 4,
                            .pid_ = 1234,
                            .monotonic_ns_ = 3'000'000'000ULL,
                            .wall_ns_ = 1'700'000'002'000'000'000ULL,
                            .interval_ms_ = 1000,
                            .count_ = 1};
  tail.spans_[0] =
      pipeline_wire::TailSpan{.msg_id_ = 42,
                              .enqueue_ns_ = 1'700'000'002'000'000'000ULL,
                              .dequeue_ns_ = 1'700'000'002'000'010'000ULL,
                              .exit_ns_ = 1'700'000'002'010'010'000ULL,
                              .wait_ns_ = 10'000,
                              .svc_ns_ = 10'000'000,
                              .tid_ = 1235,
                              .stage_id_ = 3};
  Require(ingest
              .Handle(wire::AsBytes(tail).first(
                          pipeline_wire::TailSpansDatagramSize(1)),
                      peer, 1'700'000'002.0)
              .has_value(),
          "ingest tail spans");
  storage.RememberTarget(55, "host-a", "oms-host", 1234, 1, 1'700'000'000.0);
  Require(ingest.StorePipeline(1'700'000'010.0).has_value(),
          "store the last second");
  Require(storage.Flush(1'700'000'003.0).has_value(), "flush pipeline rows");

  const auto snap = pipeline.Snapshot(1'700'000'003.0);
  Require(Field(snap, "available").AsBool(),
          "live pipeline snapshot available");
  Require(Field(snap, "stages").AsArray().size() == 1, "one stage in snapshot");

  const auto hist_json =
      PipelineHistory(dir.Path(), 1'700'000'000.0, 1'700'000'010.0, 1.0,
                      TargetFilter{"host-a", "oms-host", "", false});
  Require(Field(hist_json, "available").AsBool(), "history available");
  const auto& hstages = Field(hist_json, "stages").AsArray();
  Require(hstages.size() == 1 && Field(hstages[0], "exited").AsInt() == 100 &&
              Field(hstages[0], "sla_breaches").AsInt() == 3 &&
              Field(hstages[0], "max_queue_depth").AsInt() == 6 &&
              Field(Field(hstages[0], "wait"), "count").AsInt() == 150 &&
              Field(Field(hstages[0], "svc"), "count").AsInt() == 150,
          "merged historical stage totals");

  const auto spans =
      PipelineSpans(dir.Path(), 1'700'000'000.0, 1'700'000'010.0, 64,
                    TargetFilter{"host-a", "oms-host", "", false});
  Require(spans.size() == 1 && spans[0].msg_id_ == 42 &&
              spans[0].flags_ == kSpanOverSla,
          "stored tail span over the SLA");
}

// One tick of a stall: 13 messages wait in one queue, and two other stages have
// one slow span each. A quiet tick stores 4 spans.
void TestStoredSpansOfAStall()
{
  const auto span =
      [](std::uint16_t p_stage, std::uint64_t p_id, std::uint64_t p_ns)
  {
    PipelineSpanRow row{};
    row.stage_id_ = p_stage;
    row.msg_id_ = p_id;
    row.svc_ns_ = p_ns;
    return row;
  };
  std::vector<PipelineSpanRow> stall;
  for (std::uint64_t i = 0; i < 13; ++i)
  {
    stall.push_back(span(3, i, 110'000'000 - i * 1'000'000));
  }
  stall.push_back(span(9, 100, 76'000'000));
  stall.push_back(span(6, 101, 2'000'000));
  stall.push_back(span(2, 102, 11'000));
  const auto stored = SelectStoredSpans(stall);
  std::vector<std::uint64_t> ids;
  for (const auto& row : stored)
  {
    ids.push_back(row.msg_id_);
  }
  Require(ids == std::vector<std::uint64_t>{0, 100, 101, 1, 2, 3, 4, 5},
          "the longest slow span of each stage, then the longest others");

  std::vector<PipelineSpanRow> quiet;
  for (std::uint64_t i = 0; i < 16; ++i)
  {
    quiet.push_back(span(static_cast<std::uint16_t>(i % 8), i, 50'000 - i));
  }
  Require(SelectStoredSpans(quiet).size() == 4 && quiet[3].msg_id_ == 3,
          "a quiet tick stores the 4 longest");
  Require(SelectStoredSpans(std::span{quiet}.first(2)).size() == 2,
          "a tick with 2 spans stores both");

  // 1,700,000,000 s in nanoseconds is more than a JavaScript number can hold.
  stall.resize(1);
  stall[0].enqueue_ns_ = 1'700'000'000'000'000'123ULL;
  stall[0].dequeue_ns_ = stall[0].enqueue_ns_ + 7;
  const auto json = PipelineSpansJson(stall, false);
  Require(Field(json, "base_ns").AsString() == "1700000000000000123" &&
              Field(Field(json, "spans").AsArray()[0], "start_ns").AsInt() == 0,
          "exact times");
  Require(Field(PipelineSpansJson({}, false), "spans").AsArray().empty(),
          "no spans");
}

// Two messages wait and run in one stage at the same time. A slice of a thread
// track cannot partly overlap another one, so each span is an async pair.
void TestPerfettoOverlappingMessages()
{
  std::vector<PipelineSpanRow> spans(2);
  for (std::size_t i = 0; i < spans.size(); ++i)
  {
    spans[i].stage_id_ = 3;
    spans[i].stage_name_ = FixedText<24>{"wal_log"};
    spans[i].msg_id_ = 42 + i;
    spans[i].enqueue_ns_ = 1'000'000 + i * 1'000;
    spans[i].wait_ns_ = 5'000;
    spans[i].dequeue_ns_ = spans[i].enqueue_ns_ + spans[i].wait_ns_;
    spans[i].svc_ns_ = 9'000;
  }
  const auto parsed =
      ParseJson(RenderPerfettoTraceJson("oms_host", 1234, spans));
  Require(parsed && parsed->Find("traceEvents") != nullptr,
          "valid perfetto trace JSON");
  std::map<std::string, double> open;
  std::vector<double> durations;
  for (const auto& event : parsed->Find("traceEvents")->AsArray())
  {
    const std::string phase{Field(event, "ph").AsString()};
    if (phase == "M")
    {
      continue;
    }
    Require(phase == "b" || phase == "e", "only async slices");
    const std::string id{Field(event, "id").AsString()};
    const double at = Field(event, "ts").AsNumber();
    if (phase == "b")
    {
      Require(open.emplace(id, at).second, "each slice has its own ID");
    }
    else
    {
      Require(open.contains(id), "an end has a begin");
      durations.push_back(at - open.at(id));
    }
  }
  Require(open.size() == 4 && durations == std::vector<double>{5, 9, 5, 9},
          "a wait and a service slice for each message");
}

// The new process of a target runs without pipeline data. The target must not
// show the stages of the old process, and the last second must be stored.
void TestPipelineEndsWithItsSession()
{
  MonitorFixture fixture;
  Config config;
  config.max_targets_ = 1;
  TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
  const PeerText peer{"127.0.0.1"};
  const auto announce = [&](std::uint64_t p_session, double p_now)
  {
    target_wire::Packet packet;
    packet.session_ = p_session;
    packet.pid_ = 123;
    packet.process_start_ = p_session;
    packet.effective_millihz_ = 1000;
    packet.configured_millihz_ = 1000;
    target_wire::SetText(packet.host_, "host-a");
    target_wire::SetText(packet.target_, "orders");
    Require(fleet.Handle(wire::AsBytes(packet), peer, p_now).has_value(),
            "announcement handled");
  };
  announce(1, 1'700'000'000);
  auto& slot = *fleet.Slots().front();

  pipeline_wire::SchemaPacket schema{};
  schema.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::Schema,
                            .part_ = 0,
                            .parts_ = 1,
                            .session_ = 1,
                            .sequence_ = 1,
                            .pid_ = 123,
                            .monotonic_ns_ = 1'000'000'000ULL,
                            .wall_ns_ = 1'700'000'000'000'000'000ULL,
                            .interval_ms_ = 1000,
                            .count_ = 1};
  schema.stage_total_ = 1;
  schema.stages_[0].stage_id_ = 3;
  std::memcpy(schema.stages_[0].name_.data(), "wal_log", 7);
  Require(fleet
              .Handle(wire::AsBytes(schema).first(
                          pipeline_wire::SchemaDatagramSize(1)),
                      peer, 1'700'000'000)
              .has_value(),
          "schema handled");
  for (std::uint32_t tick = 0; tick < 2; ++tick)
  {
    pipeline_wire::StageHistPacket hist{};
    hist.header_ = schema.header_;
    hist.header_.kind_ = pipeline_wire::PartKind::StageHist;
    hist.header_.sequence_ = 2 + tick;
    hist.header_.monotonic_ns_ += (1 + tick) * 1'000'000'000ULL;
    hist.header_.wall_ns_ += (1 + tick) * 1'000'000'000ULL;
    hist.stage_id_ = 3;
    hist.enqueued_ = hist.dequeued_ = hist.exited_ = 10 + tick * 5;
    hist.svc_buckets_[pipeline_wire::BucketIndex(10'000)] = 5;
    Require(fleet.Handle(wire::AsBytes(hist), peer, 1'700'000'001.0 + tick)
                .has_value(),
            "histogram handled");
  }
  Require(Field(slot.pipeline_.Snapshot(1'700'000'002), "available").AsBool(),
          "the old process has pipeline data");

  announce(2, 1'700'000'003);
  Require(fleet.Slots().front().get() == &slot && slot.session_ == 2,
          "the new process takes the slot");
  Require(!slot.pipeline_.HasData(), "the new process has no pipeline data");
  fixture.storage_.RememberTarget(1, "host-a", "orders", 123, 1,
                                  1'700'000'000.0);
  Require(fixture.storage_.Flush(1'700'000'003.0).has_value(), "flush");
  const auto history = PipelineHistory(
      fixture.directory_.Path(), 1'700'000'000.0, 1'700'000'010.0, 1.0,
      TargetFilter{"host-a", "orders", "", false});
  const auto& stages = Field(history, "stages").AsArray();
  Require(stages.size() == 1 && Field(stages[0], "exited").AsInt() == 5,
          "the last second of the old process is stored");
}

// The sampler ticks at 5 Hz and not on the second. Each stored row must hold
// the ticks of one second, so that no second looks empty.
void TestPipelineRowsFollowSeconds()
{
  MonitorFixture fixture;
  Config config;
  config.max_targets_ = 1;
  TargetFleet fleet{config, 1'700'000'000, fixture.storage_, fixture.sink_};
  const PeerText peer{"127.0.0.1"};
  target_wire::Packet target;
  target.session_ = 1;
  target.pid_ = 123;
  target.process_start_ = 1;
  target.effective_millihz_ = 5000;
  target.configured_millihz_ = 5000;
  target_wire::SetText(target.host_, "host-a");
  target_wire::SetText(target.target_, "orders");
  Require(fleet.Handle(wire::AsBytes(target), peer, 1'700'000'000).has_value(),
          "announcement handled");
  // 30 ticks: 1.17 s, 1.37 s, ... 6.97 s.
  for (std::uint32_t tick = 0; tick < 30; ++tick)
  {
    const auto at = 1'170'000'000ULL + tick * 200'000'000ULL;
    pipeline_wire::StageHistPacket hist{};
    hist.header_ =
        pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::StageHist,
                              .part_ = 0,
                              .parts_ = 1,
                              .session_ = 1,
                              .sequence_ = 1 + tick,
                              .pid_ = 123,
                              .monotonic_ns_ = at,
                              .wall_ns_ = 1'700'000'000'000'000'000ULL + at,
                              .interval_ms_ = 200,
                              .count_ = 1};
    hist.stage_id_ = 3;
    hist.enqueued_ = hist.dequeued_ = hist.exited_ = 10 + tick;
    hist.svc_buckets_[pipeline_wire::BucketIndex(10'000)] = 1;
    Require(fleet
                .Handle(wire::AsBytes(hist), peer,
                        1'700'000'000.0 + static_cast<double>(at) / 1e9)
                .has_value(),
            "histogram handled");
  }
  auto& slot = *fleet.Slots().front();
  Require(slot.ingest_.StorePipeline(1'700'000'010.0).has_value(),
          "store the last second");
  fixture.storage_.RememberTarget(1, "host-a", "orders", 123, 1,
                                  1'700'000'000.0);
  Require(fixture.storage_.Flush(1'700'000'010.0).has_value(), "flush");
  const auto history = PipelineHistory(
      fixture.directory_.Path(), 1'700'000'000.0, 1'700'000'010.0, 1.0,
      TargetFilter{"host-a", "orders", "", false});
  std::vector<std::pair<double, double>> seconds;
  for (const auto& point : Field(history, "series").AsArray())
  {
    seconds.emplace_back(Field(point, "ts").AsNumber() - 1'700'000'000.0,
                         Field(point, "rate_hz").AsNumber());
  }
  // The first tick has only the starting point of the counters.
  Require(seconds ==
              std::vector<std::pair<double, double>>{
                  {1, 4}, {2, 5}, {3, 5}, {4, 5}, {5, 5}, {6, 5}},
          "one row for each second");
}

void TestPipelineBuckets()
{
  PipelineCounts counts{};
  counts[0] = 1;
  counts[40] = 127;
  counts[41] = 128;
  counts[95] = UINT32_MAX;
  PipelineBlob blob;
  const auto encoded = EncodeBuckets(counts, blob);
  Require(encoded.size() == 2 + 2 + 3 + 6, "only used buckets take space");
  PipelineTotals totals{};
  MergeBuckets(encoded, totals);
  MergeBuckets(encoded, totals);
  Require(totals[0] == 2 && totals[40] == 254 && totals[41] == 256 &&
              totals[95] == 2ULL * UINT32_MAX && totals[1] == 0,
          "merged buckets, past 32 bits");
  for (std::size_t size = 0; size < encoded.size(); ++size)
  {
    PipelineTotals partial{};
    MergeBuckets(encoded.first(size), partial);  // Must not read past the end.
  }
  const std::array bad{std::byte{200}, std::byte{1}, std::byte{1},
                       std::byte{1}};
  PipelineTotals none{};
  MergeBuckets(bad, none);
  Require(none == PipelineTotals{}, "unknown bucket index ends the blob");

  PipelineCounts slow{};
  slow[pipeline_wire::BucketIndex(4'000'000)] = 7;
  slow[pipeline_wire::BucketIndex(20'000'000)] = 2;
  Require(CountOverSla(slow, 20'000'000, 5'000'000) == 2 &&
              CountOverSla(slow, 20'000'000, 0) == 0 &&
              CountOverSla(slow, 20'000'000, 20'000'000) == 0 &&
              CountOverSla(slow, 20'000'000, 19'000'000) == 1,
          "service times over the SLA");
}

void TestPipelineLiveThreadsAndRecent()
{
  PipelineMonitor monitor{};
  constexpr std::uint64_t kSession = 91;
  constexpr double kBase = 1'700'000'000.0;

  pipeline_wire::SchemaPacket schema{};
  schema.header_ =
      pipeline_wire::Header{.kind_ = pipeline_wire::PartKind::Schema,
                            .session_ = kSession,
                            .sequence_ = 1,
                            .pid_ = 4444,
                            .monotonic_ns_ = 1'000'000'000ULL,
                            .wall_ns_ = 1'700'000'000'000'000'000ULL,
                            .interval_ms_ = 200,
                            .count_ = 1};
  std::memcpy(schema.pipeline_name_.data(), "fanout", 6);
  schema.tsc_hz_ = 3'000'000'000ULL;
  schema.stage_total_ = 1;
  schema.stages_[0].stage_id_ = 2;
  schema.stages_[0].sla_ns_ = 1'000'000;
  schema.stages_[0].queue_capacity_ = 128;
  std::memcpy(schema.stages_[0].name_.data(), "sender", 6);
  monitor.AcceptSchema(schema, kBase);

  // Send 18 ticks at 5 Hz so the 15-slot ring wraps chronologically.
  // Each tick completes 10 messages (8 exited, 2 dropped) but only 4 timed
  // (simulating same-msg_id fan-out loss).
  for (std::uint32_t i = 0; i < 18; ++i)
  {
    pipeline_wire::StageHistPacket hist{};
    hist.header_ = pipeline_wire::Header{
        .kind_ = pipeline_wire::PartKind::StageHist,
        .session_ = kSession,
        .sequence_ = 2 + i,
        .pid_ = 4444,
        .monotonic_ns_ = (i + 1u) * 200'000'000ULL,
        .wall_ns_ = 1'700'000'000'000'000'000ULL +
                    static_cast<std::uint64_t>(i) * 200'000'000ULL,
        .interval_ms_ = 200,
        .count_ = 1};
    hist.stage_id_ = 2;
    hist.enqueued_ = 100 + i * 10;
    hist.dequeued_ = 100 + i * 10;
    hist.exited_ = 80 + i * 8;
    hist.dropped_ = 20 + i * 2;
    hist.queue_depth_ = i;
    hist.max_queue_depth_ = i + 2;
    hist.in_service_ = 1;
    hist.wait_buckets_[pipeline_wire::BucketIndex(50'000)] = 4;
    hist.wait_sum_ns_ = 200'000;
    hist.wait_max_ns_ = 60'000;
    hist.svc_buckets_[pipeline_wire::BucketIndex(200'000)] = 4;
    hist.svc_sum_ns_ = 800'000;
    hist.svc_max_ns_ = 250'000;
    monitor.AcceptStageHist(hist, kBase + static_cast<double>(i) * 0.2);
  }

  // Feed 33 distinct tids plus tid 0 to verify skipping tid 0 and LRU eviction
  // of the oldest tid when kMaxSeenThreads (32) is exceeded.
  std::array<PipelineSpanRow, pipeline_wire::kMaxTailSpansPerPart> out{};
  const auto send_span =
      [&](std::uint32_t p_tid, std::uint64_t p_msg, bool p_drop, double p_at)
  {
    pipeline_wire::TailSpansPacket tail{};
    tail.header_ = pipeline_wire::Header{
        .kind_ = pipeline_wire::PartKind::TailSpans,
        .session_ = kSession,
        .sequence_ = 100,
        .pid_ = 4444,
        .monotonic_ns_ = 5'000'000'000ULL,
        .wall_ns_ = static_cast<std::uint64_t>(p_at * 1e9),
        .interval_ms_ = 200,
        .count_ = 1};
    tail.spans_[0] = pipeline_wire::TailSpan{
        .msg_id_ = p_msg,
        .enqueue_ns_ = 1000,
        .dequeue_ns_ = 2000,
        .exit_ns_ = 5000,
        .wait_ns_ = 1000,
        .svc_ns_ = 3000,
        .drop_reason_ = p_drop ? 7u : 0u,
        .tid_ = p_tid,
        .stage_id_ = 2,
        .flags_ = p_drop ? static_cast<std::uint8_t>(
                               pipeline_wire::SpanFlags::Dropped)
                         : std::uint8_t{0}};
    Require(monitor.AcceptTailSpans(tail, p_at, out) == 1, "one span accepted");
  };

  // tid 0 must be ignored immediately (not merely evicted later).
  send_span(0, 1, false, kBase + 1.0);
  Require(Field(Field(monitor.Snapshot(kBase + 1.1), "stages").AsArray()[0],
                "threads")
              .AsArray()
              .empty(),
          "tid 0 is never recorded");
  // tid 1000 is oldest and will be evicted by tid 1032.
  send_span(1000, 2, false, kBase + 1.0);
  // tid 1001 gets 2 spans (1 dropped) so it sorts first.
  send_span(1001, 3, false, kBase + 2.0);
  send_span(1001, 4, true, kBase + 2.5);
  for (std::uint32_t t = 1002; t < 1032; ++t)
  {
    send_span(t, 10 + t, false,
              kBase + 2.0 + static_cast<double>(t - 1000) * 0.01);
  }
  // 33rd unique tid (large >2^53 msg_id) evicts tid 1000.
  constexpr std::uint64_t kBigMsgId = (std::uint64_t{1} << 54) + 12345ULL;
  send_span(1032, kBigMsgId, false, kBase + 3.5);
  // Sending tid 0 after overflow must not evict an active tid or appear.
  send_span(0, kBigMsgId + 1, false, kBase + 3.6);

  const auto snap = monitor.Snapshot(kBase + 4.0);
  const auto& stages = Field(snap, "stages").AsArray();
  Require(stages.size() == 1, "single stage in live snapshot");
  const auto& st = stages[0];
  // Last 5 ticks = 1.0 s: 50 completed (40 exited + 10 dropped), 20 timed.
  Require(std::abs(Field(st, "rate_1s_hz").AsNumber() - 50.0) < 0.5,
          "1s rolling rate is 50/s");
  Require(std::abs(Field(st, "drop_rate_1s_hz").AsNumber() - 10.0) < 0.5,
          "1s rolling drop rate is 10/s");
  Require(
      Field(st, "timed_1s").AsInt() == 20 && Field(st, "done_1s").AsInt() == 50,
      "timed vs done counts across 1s window");
  const auto& recent = Field(st, "recent");
  const auto& rts = Field(recent, "ts").AsArray();
  const auto& rq = Field(recent, "queue_depth").AsArray();
  Require(rts.size() == PipelineMonitor::kTickSlots && rq.size() == 15,
          "15 recent ticks retained");
  Require(rq.front().AsInt() == 3 && rq.back().AsInt() == 17,
          "recent ring ordered oldest to newest after wrap");

  const auto& threads = Field(st, "threads").AsArray();
  Require(threads.size() == PipelineMonitor::kMaxSeenThreads,
          "32 active threads retained");
  Require(Field(threads[0], "tid").AsInt() == 1001 &&
              Field(threads[0], "spans").AsInt() == 2 &&
              Field(threads[0], "drops").AsInt() == 1,
          "top thread sorted by spans with drop count");
  bool saw_evicted = false;
  bool saw_zero = false;
  bool saw_new = false;
  for (const auto& entry : threads)
  {
    const auto tid = Field(entry, "tid").AsInt();
    saw_evicted = saw_evicted || tid == 1000;
    saw_zero = saw_zero || tid == 0;
    saw_new = saw_new || tid == 1032;
  }
  Require(!saw_evicted && !saw_zero && saw_new,
          "tid 0 skipped and oldest tid evicted on overflow");

  // 64-bit msg_id > 2^53 preserved verbatim as string in tail_spans.
  const auto& tail_spans = Field(snap, "tail_spans").AsArray();
  Require(tail_spans.size() >= 2 &&
              Field(tail_spans[tail_spans.size() - 2], "msg_id").AsString() ==
                  std::to_string(kBigMsgId) &&
              Field(tail_spans.back(), "msg_id").AsString() ==
                  std::to_string(kBigMsgId + 1),
          "live tail span msg_id emitted as exact text");

  // Advancing wall time past kThreadActiveWindowSecs hides stale threads
  // without mutating monitor state.
  const auto stale_snap = monitor.Snapshot(kBase + 20.0);
  Require(Field(Field(stale_snap, "stages").AsArray()[0], "threads")
              .AsArray()
              .empty(),
          "threads older than active window are omitted");
}

void TestBaselineStoreCrudAndLimits()
{
  const auto dir =
      std::filesystem::temp_directory_path() / "triangulator-baseline-test";
  std::error_code ignored;
  std::filesystem::remove_all(dir, ignored);
  std::filesystem::create_directories(dir);

  BaselineStore store{dir};
  Require(Field(store.List(), "baselines").AsArray().empty(),
          "empty baseline store lists nothing");

  const Json valid_payload{JsonObject{
      {"name", "Before lock-free"},
      {"target_key", "host1/orders"},
      {"window", JsonObject{{"start", 1000.0}, {"end", 1300.0}}},
      {"identity", JsonObject{{"session", "101"}, {"pid", 42}}},
      {"user_context",
       JsonObject{{"build_label", "git-a1"}, {"goal", "latency"}}},
      {"metrics", JsonObject{{"cpu_pct", 120.5}}},
      {"series",
       JsonArray{JsonObject{{"elapsed_s", 0.0}, {"cpu_pct", 120.5}}}}}};

  const auto saved = store.Save(DumpJson(valid_payload), 2000.0);
  Require(saved.has_value(), "valid baseline saves");
  const std::string id = Field(*saved, "id").AsString();
  Require(IsValidBaselineId(id), "generated id is valid");

  // List returns compact summary (no heavy series array) and filters by target.
  const auto listed = store.List(std::string_view{"host1/orders"});
  const auto& items = Field(listed, "baselines").AsArray();
  Require(items.size() == 1, "one baseline listed for matching target");
  Require(Field(items[0], "id").AsString() == id, "listed id matches");
  Require(items[0].Find("series") == nullptr, "list omits heavy series");
  Require(Field(store.List(std::string_view{"host1/other"}), "baselines")
              .AsArray()
              .empty(),
          "filter excludes other targets");

  // Full fetch preserves series and metadata.
  const auto fetched = store.Get(id);
  Require(fetched.has_value(), "saved baseline fetched by id");
  Require(Field(*fetched, "series").AsArray().size() == 1,
          "full baseline preserves series");

  // Path traversal and malformed inputs are rejected.
  Require(
      !store.Get("../escape").has_value() &&
          store.Get("../escape").error().kind_ == BaselineErrorKind::Invalid,
      "traversal id rejected");
  Require(!store.Save("{}", 2001.0).has_value(), "incomplete payload rejected");
  const Json bad_window{
      JsonObject{{"name", "Bad"},
                 {"target_key", "host1/orders"},
                 {"window", JsonObject{{"start", 200.0}, {"end", 100.0}}},
                 {"identity", JsonObject{{"session", "101"}, {"pid", 42}}}}};
  Require(!store.Save(DumpJson(bad_window), 2001.0).has_value(),
          "inverted window rejected");

  // Day-file pruning never deletes saved baselines.
  Storage::PruneDirectory(dir, UtcDay(500000.0));
  Require(store.Get(id).has_value(), "baseline survives day-file pruning");

  // Delete removes the file cleanly; second delete returns NotFound.
  const auto deleted = store.Delete(id);
  Require(deleted.has_value() && Field(*deleted, "deleted").AsBool(),
          "baseline deleted");
  const auto missing = store.Delete(id);
  Require(!missing.has_value() &&
              missing.error().kind_ == BaselineErrorKind::NotFound,
          "deleting missing baseline returns NotFound");

  std::filesystem::remove_all(dir, ignored);
}

void TestSessionsAndRollupSummary()
{
  const auto dir = std::filesystem::temp_directory_path() /
                   "triangulator-rollup-summary-test";
  std::error_code ignored;
  std::filesystem::remove_all(dir, ignored);

  auto storage = Storage::Create(dir, 7);
  Require(storage.has_value(), "storage created");

  // Span UTC midnight: day 1 (86390..86395) and day 2 (86405..86415).
  // Session 101 and 102 share (pid=500, process_start=9999) -> reconnect.
  // Session 201 has (pid=500, process_start=12345) -> restart with reused PID.
  storage->RememberTarget(101, "app1", "orders", 500, 9999, 86390.0);
  storage->RememberTarget(102, "app1", "orders", 500, 9999, 86410.0);
  storage->RememberTarget(201, "app1", "orders", 500, 12345, 86420.0);

  auto make_row =
      [](double p_ts, std::string_view p_session, std::int64_t p_tid,
         std::int64_t p_gen, std::string_view p_name, std::string_view p_group,
         bool p_valid, std::optional<double> p_cpu,
         std::optional<double> p_delay, std::optional<std::int64_t> p_switches,
         std::optional<std::int64_t> p_faults)
  {
    RollupRow row;
    row.ts_ = p_ts;
    row.session_ = FixedText<24>{p_session};
    row.tid_ = p_tid;
    row.name_ = FixedText<SanitizedSize(kCommSize)>{p_name};
    row.group_ = p_group;
    row.cpu_pct_ = p_cpu;
    row.user_pct_ = p_cpu ? std::optional{*p_cpu * 0.75} : std::nullopt;
    row.system_pct_ = p_cpu ? std::optional{*p_cpu * 0.25} : std::nullopt;
    row.run_delay_pct_ = p_delay;
    row.sample_counts_ = SampleCountsText{R"({"running": 10})"};
    row.timeslices_delta_ = p_switches;
    row.samples_ = p_valid ? 10 : 2;
    row.expected_samples_ = 10.0;
    row.valid_ = p_valid;
    row.generation_ = p_gen;
    row.read_bps_ = p_valid ? std::optional{1000.0} : std::nullopt;
    row.write_bps_ = p_valid ? std::optional{500.0} : std::nullopt;
    row.major_faults_delta_ = p_faults;
    return row;
  };

  // Day 1: steady worker (tid 10, gen 1) + short-lived worker (tid 99,
  // valid=0).
  Require(storage
              ->Rollup(make_row(86390.0, "101", 10, 1, "worker-1", "workers",
                                true, 60.0, 10.0, 500, 2))
              .has_value(),
          "insert day1 worker");
  Require(storage
              ->Rollup(make_row(86395.0, "101", 99, 1, "ephemeral", "workers",
                                false, std::nullopt, std::nullopt, std::nullopt,
                                std::nullopt))
              .has_value(),
          "insert short-lived invalid worker");

  // Day 2: same worker continues across midnight, plus TID reuse collision at
  // ts=86405.
  Require(storage
              ->Rollup(make_row(86400.0, "101", 10, 1, "worker-1", "workers",
                                true, 80.0, 20.0, 700, 0))
              .has_value(),
          "insert day2 worker");
  Require(storage
              ->Rollup(make_row(86405.0, "101", 10, 1, "worker-1", "workers",
                                true, 50.0, 5.0, 100, 0))
              .has_value(),
          "insert collision gen 1");
  Require(storage
              ->Rollup(make_row(86405.0, "101", 10, 2, "worker-1", "workers",
                                true, 90.0, 5.0, 100, 0))
              .has_value(),
          "insert collision gen 2");

  // Session 102: fallback mode (run_delay_pct = nullopt -> voluntary switches).
  Require(storage
              ->Rollup(make_row(86410.0, "102", 10, 1, "worker-1", "workers",
                                true, 40.0, std::nullopt, 250, 0))
              .has_value(),
          "insert fallback session");
  // Session 201: 10 sequential non-overlapping recycled worker lifetimes at
  // 50% CPU each -> per-timestamp group aggregate must average 50%, not 500%.
  for (int idx = 0; idx < 10; ++idx)
  {
    Require(storage
                ->Rollup(make_row(86420.0 + idx * 5.0, "201", 100 + idx, 1,
                                  std::format("pool-{}", idx), "pool", true,
                                  50.0, 2.0, 100, 0))
                .has_value(),
            "insert sequential recycled worker");
  }
  // Pipeline stage rows for sessions 101 and 201 in the same window verify
  // session-scoped PipelineHistory filtering (R1-4).
  PipelineStageRow pipe_101;
  pipe_101.ts_ = 86400.0;
  pipe_101.session_ = "101";
  pipe_101.pipeline_name_ = "orders";
  pipe_101.stage_id_ = 1;
  pipe_101.name_ = "match";
  pipe_101.enqueued_delta_ = 1000;
  pipe_101.exited_delta_ = 1000;
  Require(storage->PipelineStage(pipe_101).has_value(), "insert pipe 101");
  PipelineStageRow pipe_201 = pipe_101;
  pipe_201.ts_ = 86420.0;
  pipe_201.session_ = "201";
  pipe_201.enqueued_delta_ = 7000;
  pipe_201.exited_delta_ = 7000;
  Require(storage->PipelineStage(pipe_201).has_value(), "insert pipe 201");

  Require(storage->Flush(86480.0).has_value(), "flush day files");
  Require(storage->Close().has_value(), "close storage");

  const TargetFilter filter{"app1", "orders", "", false};
  const auto listed = ListSessions(dir, 86380.0, 86480.0, 5.0, filter);
  const auto& sessions = Field(listed, "sessions").AsArray();
  Require(sessions.size() == 3, "three sessions discovered across midnight");

  const auto summary =
      RollupSummary(dir, 86390.0, 86475.0, 5.0, std::nullopt, 200, 20, filter);
  const auto& sum_sessions = Field(summary, "sessions").AsArray();
  Require(sum_sessions.size() == 3, "rollup summary keeps sessions separate");

  // Find sessions 101, 102, and 201.
  const Json* s101 = nullptr;
  const Json* s102 = nullptr;
  const Json* s201 = nullptr;
  for (const auto& entry : sum_sessions)
  {
    if (Field(entry, "session").AsString() == "101")
    {
      s101 = &entry;
    }
    if (Field(entry, "session").AsString() == "102")
    {
      s102 = &entry;
    }
    if (Field(entry, "session").AsString() == "201")
    {
      s201 = &entry;
    }
  }
  Require(s101 != nullptr && s102 != nullptr && s201 != nullptr,
          "found sessions 101, 102, and 201");
  Require(Field(*s101, "short_lived_threads").AsInt() == 1,
          "short-lived worker counted in session 101");
  Require(Field(*s101, "excluded_transition_timestamps").AsInt() == 1,
          "TID-reuse collision timestamp excluded from process totals");
  Require(Field(*s101, "observed_timestamps").AsInt() == 2,
          "two clean timestamps averaged");
  RequireNear(
      Field(Field(Field(*s101, "totals"), "cpu_pct"), "mean").AsNumber(), 70.0,
      "session 101 mean cpu excludes collision timestamp");
  Require(Field(*s101, "timeslices_total").AsInt() == 1200,
          "schedstat timeslices totaled");
  Require(Field(*s101, "voluntary_switches_total").AsInt() == 0,
          "normal mode has zero voluntary fallback total");

  // Session 102 fallback mode routes switches to voluntary_switches_total.
  Require(Field(*s102, "timeslices_total").AsInt() == 0,
          "fallback mode does not populate schedstat timeslices");
  Require(Field(*s102, "voluntary_switches_total").AsInt() == 250,
          "fallback mode populates voluntary switches");
  Require(Field(Field(*s102, "totals"), "run_delay_pct").IsNull(),
          "fallback mode leaves run_delay_pct null");

  // Session 201 sequential recycled pool workers: 10 lifetimes at 50% CPU each
  // running one at a time -> role group mean is 50%, not 500%.
  const auto& s201_groups = Field(*s201, "groups").AsArray();
  Require(s201_groups.size() == 1, "one role group in session 201");
  Require(Field(s201_groups[0], "role").AsString() == "pool:pool",
          "role key combines group and stripped family");
  Require(Field(s201_groups[0], "thread_lifetimes").AsInt() == 10,
          "all 10 recycled lifetimes counted");
  RequireNear(Field(Field(Field(s201_groups[0], "metrics"), "cpu_pct"), "mean")
                  .AsNumber(),
              50.0, "sequential lifetimes do not sum across time");

  // Session-filtered PipelineHistory returns only session 101's 1000 exits.
  const auto pipe_only_101 = PipelineHistory(dir, 86380.0, 86480.0, 5.0, filter,
                                             std::string_view{"101"});
  Require(Field(pipe_only_101, "session").AsString() == "101",
          "pipeline history echoes session filter");
  const auto& p_stages = Field(pipe_only_101, "stages").AsArray();
  Require(p_stages.size() == 1 && Field(p_stages[0], "exited").AsInt() == 1000,
          "pipeline history excludes session 201 exits");

  std::filesystem::remove_all(dir, ignored);
}

int main()
{
  try
  {
    TestDecodeRoundTrip();
    TestOverrideAppliesToDerivedId();
    TestDecodeRejectsInvalidDatagrams();
    TestClassification();
    TestCounterResetAndSessionReset();
    TestReorderedChunksDuplicatesPartialTicksAndLoss();
    TestHealthAbsenceAccessAndSilence();
    TestRollupsRetentionAndBoundedMemory();
    TestMemoryHoldsOnlyTheLiveWindow();
    TestLateThreadKeepsItsWindow();
    TestLiveSampleLimit();
    TestIoFaultAndSwitchRates();
    TestLiveSystemCpuShare();
    TestUnreadableIoSampleDoesNotResetThread();
    TestExistingDayFileGainsNewRollupColumns();
    TestLowestRateProducesValidWindows();
    TestRateChangesWithinSession();
    TestRateChangesInsideRollupWindows();
    TestUnchangedRateLossInvalidatesRollup();
    TestRateChangesAfterMissingSamples();
    TestFallbackHasNoRunDelay();
    TestSequenceWrapIsNotPacketLoss();
    TestLastRan();
    TestThreadCounts();
    TestThreadWakeMs();
    TestWatchSettingsSaveAndReset();
    TestWatchDirectorySync();
    TestStorageReportsErrors();
    TestResourceRatesAndSockets();
    TestLimitedShareOverLostSample();
    TestResourceStretchedInterval();
    TestResourceResetsLossAndOrder();
    TestResourceRetiredSessions();
    TestMemoryCgroupAndInterfaceRates();
    TestExistingDayFileGainsNewResourceColumns();
    TestResourceStorageAndHistory();
    TestHistoryQueryUsesLittleMemory();
    TestReplaySnapshots();
    TestReplaySkipsUnreadableFiles();
    TestSnapshotRecorder();
    TestRecorderTargetChange();
    TestReplayTargetFilter();
    TestReplayIntervalOverride();
    TestEndpointLabelsConfig();
    TestCounterpartyResolution();
    TestTcpDiagnosticsAndCpuSplit();
    TestReplayConfig();
    TestWatchConfig();
    TestWatchLongestPrefix();
    TestMemoryMapLayout();
    TestMemoryMapLayoutOrder();
    TestMemoryMapSessions();
    TestExitReports();
    TestExitStatus();
    TestRetainedTargetViews();
    TestRetentionPrunesStoppedTargets();
    TestWriterRecordsAfterRetentionRemovedDirectory();
    TestIdleRecorderClosesItsFile();
    TestRecordingGate();
    TestRecordedTargetsAreRestored();
    TestProcessInfo();
    TestAllowedSenders();
    TestEverySlotKeepsFullHistoryBudget();
    TestExpiredSlotResumesSameSession();
    TestCollectorRestartRebindsEveryTarget();
    TestLegacyOwnerUsesSmallestSenderForWatches();
    TestPipelineIngestStorage();
    TestStoredSpansOfAStall();
    TestPerfettoOverlappingMessages();
    TestPipelineEndsWithItsSession();
    TestPipelineRowsFollowSeconds();
    TestPipelineBuckets();
    TestPipelineLiveThreadsAndRecent();
    TestBaselineStoreCrudAndLimits();
    TestSessionsAndRollupSummary();
    std::puts(
        "C++ collector tests passed (decoding, classification, ticks, "
        "sessions, rollups, storage, health, resource samples, memory map, "
        "exit reports, process info, watch rules)");
  }
  catch (const std::exception& error)
  {
    std::fprintf(stderr, "%s\n", error.what());
    return 1;
  }
}
