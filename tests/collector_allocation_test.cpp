// Checks the collector's memory rule: after startup, the datagram path
// allocates no heap memory. The path is Ingest::Handle (decode, Monitor,
// ResourceMonitor, MemoryMonitor, row building, Storage writes), Monitor::Drain
// and Storage::Flush. The test replaces malloc, calloc, realloc and the aligned
// allocation functions, so it counts every allocation, including those made
// inside libstdc++ and libc. Sanitizer builds use the runtime allocation
// hook and keep the sanitizer allocator active.
//
// SQLite's own allocations are counted apart, through
// SQLITE_CONFIG_MALLOC. SQLite grows its page cache while the day file
// grows, up to the cache size limit. The test prints that number but does
// not require it to be zero.
//
// Not covered: the 500 ms dashboard refresh (JSON snapshot), the HTTP
// server and the replay recorder.

#include <dlfcn.h>
#include <malloc.h>
#include <sqlite3.h>
#include <stdlib.h>
#include <unistd.h>

#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

#include "../collector/ingest.hpp"
#include "../collector/target_fleet.hpp"

#ifndef TRIANGULATOR_SANITIZER
extern "C"
{
  void* __libc_malloc(std::size_t p_size);
  void* __libc_calloc(std::size_t p_count, std::size_t p_size);
  void* __libc_realloc(void* p_block, std::size_t p_size);
  void* __libc_memalign(std::size_t p_alignment, std::size_t p_size);
}
#endif

namespace
{

#ifdef TRIANGULATOR_SANITIZER
thread_local std::size_t g_allocations = 0;
// Keep this same-thread hook flag observable across allocator built-ins.
thread_local volatile bool g_sqlite_allocator = false;
#else
std::size_t g_allocations = 0;
#endif
std::size_t g_sqlite_allocations = 0;

// SQLite's allocator: libc's, counted apart from the program's.
int SqliteInit(void*)
{
  return SQLITE_OK;
}
void SqliteShutdown(void*)
{
}
void* SqliteMalloc(int p_size)
{
  ++g_sqlite_allocations;
#ifdef TRIANGULATOR_SANITIZER
  g_sqlite_allocator = true;
  void* block = std::malloc(static_cast<std::size_t>(p_size));
  g_sqlite_allocator = false;
  return block;
#else
  return __libc_malloc(static_cast<std::size_t>(p_size));
#endif
}
void SqliteFree(void* p_block)
{
  std::free(p_block);
}
void* SqliteRealloc(void* p_block, int p_size)
{
  ++g_sqlite_allocations;
#ifdef TRIANGULATOR_SANITIZER
  g_sqlite_allocator = true;
  void* block = std::realloc(p_block, static_cast<std::size_t>(p_size));
  g_sqlite_allocator = false;
  return block;
#else
  return __libc_realloc(p_block, static_cast<std::size_t>(p_size));
#endif
}
int SqliteSize(void* p_block)
{
  return static_cast<int>(::malloc_usable_size(p_block));
}
int SqliteRoundup(int p_size)
{
  return (p_size + 7) & ~7;
}

}  // namespace

extern "C"
{
#ifdef TRIANGULATOR_SANITIZER
  // The runtime can call this hook before main. Keep it independent of
  // sanitizer instrumentation and count only this test thread's allocations.
  __attribute__((no_sanitize("address", "thread", "undefined"))) void
  __sanitizer_malloc_hook(const volatile void*, std::size_t)
  {
    if (!g_sqlite_allocator)
    {
      ++g_allocations;
    }
  }
#else
  void* malloc(std::size_t p_size)
  {
    ++g_allocations;
    return __libc_malloc(p_size);
  }

  void* calloc(std::size_t p_count, std::size_t p_size)
  {
    ++g_allocations;
    return __libc_calloc(p_count, p_size);
  }

  void* realloc(void* p_block, std::size_t p_size)
  {
    ++g_allocations;
    return __libc_realloc(p_block, p_size);
  }

  void* memalign(std::size_t p_alignment, std::size_t p_size)
  {
    ++g_allocations;
    return __libc_memalign(p_alignment, p_size);
  }

  void* aligned_alloc(std::size_t p_alignment, std::size_t p_size)
  {
    ++g_allocations;
    return __libc_memalign(p_alignment, p_size);
  }

  int posix_memalign(void** p_result, std::size_t p_alignment,
                     std::size_t p_size)
  {
    ++g_allocations;
    *p_result = __libc_memalign(p_alignment, p_size);
    return *p_result == nullptr ? 12 : 0;
  }
#endif
}

namespace
{

using namespace triangulator;
using namespace triangulator::collector;

// Exits instead of throwing, because a thrown exception allocates.
void Require(bool p_condition, const char* p_message)
{
  if (!p_condition)
  {
    std::fprintf(stderr, "collector allocation test failed: %s\n", p_message);
    std::exit(1);
  }
}

constexpr std::size_t kThreads = 25;  // three datagrams per tick
constexpr std::uint32_t kWarmupTicks = 30;
constexpr std::uint32_t kTicks = 90;  // warm-up and steady state
constexpr std::uint64_t kSession = 7;

struct Phase
{
  const char* name_;
  std::size_t allocations_ = 0;
};

class Counter
{
 public:
  explicit Counter(Phase& p_phase) : phase_(p_phase), before_(g_allocations)
  {
  }
  ~Counter()
  {
    phase_.allocations_ += g_allocations - before_;
  }
  Counter(const Counter&) = delete;
  Counter& operator=(const Counter&) = delete;

 private:
  Phase& phase_;
  std::size_t before_;
};

// The datagrams of thread tick p_sequence, as the sampler would send them.
std::vector<std::array<std::byte, wire::kPacketSize>> ThreadTick(
    std::uint32_t p_sequence, std::vector<std::size_t>& p_sizes)
{
  const std::size_t chunks =
      (kThreads + wire::kRecordsPerPacket - 1) / wire::kRecordsPerPacket;
  std::vector<std::array<std::byte, wire::kPacketSize>> datagrams(chunks);
  p_sizes.assign(chunks, 0);
  for (std::size_t chunk = 0; chunk < chunks; ++chunk)
  {
    const std::size_t first = chunk * wire::kRecordsPerPacket;
    const std::size_t count =
        std::min(wire::kRecordsPerPacket, kThreads - first);
    wire::Packet packet{
        .header_ = {
            .chunk_ = static_cast<std::uint8_t>(chunk),
            .chunks_ = static_cast<std::uint8_t>(chunks),
            .session_ = kSession,
            .sequence_ = p_sequence,
            .records_ = static_cast<std::uint16_t>(count),
            .monotonic_ns_ = (1000 + std::uint64_t{p_sequence}) * 1'000'000'000,
            .wall_ns_ =
                (1'700'000'000 + std::uint64_t{p_sequence}) * 1'000'000'000,
            .interval_ms_ = 1000,
            .pid_ = 123}};
    for (std::size_t index = 0; index < count; ++index)
    {
      const std::size_t thread = first + index;
      auto& record = packet.records_[index];
      // Thread 0 gets a new id every seven ticks, so threads also come and go.
      record.tid_ = static_cast<std::uint32_t>(
          100 + thread + (thread == 0 ? 1000 * (p_sequence / 7) : 0));
      record.state_ = 'S';
      record.utime_ = std::uint64_t{p_sequence} * 10;
      record.stime_ = std::uint64_t{p_sequence} * 5;
      record.run_delay_ = std::uint64_t{p_sequence} * 1000;
      record.timeslices_ = std::uint64_t{p_sequence} * 3;
      record.read_bytes_ = std::uint64_t{p_sequence} * 4096;
      record.write_bytes_ = std::uint64_t{p_sequence} * 512;
      const std::string name = thread % 2 == 0 ? "worker-" : "io-";
      std::memcpy(record.comm_.data(), name.data(), name.size());
      std::memcpy(record.wchan_.data(), "futex_do_wait", 13);
    }
    std::ranges::copy(wire::AsBytes(packet), datagrams[chunk].begin());
    p_sizes[chunk] = wire::DatagramSize(count);
  }
  return datagrams;
}

// The datagrams of resource sample p_sequence: a summary and two socket
// parts.
std::vector<std::vector<std::byte>> ResourceSample(std::uint32_t p_sequence)
{
  resource_wire::Header header;
  header.parts_ = 3;
  header.session_ = kSession;
  header.sequence_ = p_sequence;
  header.monotonic_ns_ = (1000 + std::uint64_t{p_sequence} * 5) * 1'000'000'000;
  header.wall_ns_ =
      (1'700'000'000 + std::uint64_t{p_sequence} * 5) * 1'000'000'000;
  header.interval_ms_ = 5000;
  header.pid_ = 123;
  header.process_start_ = 99;
  resource_wire::SummaryValues values{};
  for (std::size_t index = 0; index < values.size(); ++index)
  {
    values[index] = index + std::uint64_t{p_sequence};
  }
  std::vector<resource_wire::Socket> sockets(12);
  for (std::size_t index = 0; index < sockets.size(); ++index)
  {
    sockets[index].kind_ = resource_wire::SocketKind::Tcp4;
    sockets[index].state_ = 1;
    sockets[index].fd_ = static_cast<std::uint32_t>(10 + index);
    sockets[index].inode_ = 5000 + index;
    sockets[index].local_port_ = 8080;
    sockets[index].remote_port_ = static_cast<std::uint16_t>(40000 + index);
    sockets[index].rx_queue_ = static_cast<std::uint32_t>(index * 100);
  }
  std::vector<std::vector<std::byte>> parts;
  std::array<std::byte, resource_wire::kMaxPartSize> buffer{};
  auto length = resource_wire::EncodeSummary(buffer, header, values,
                                             "/user.slice/app.service");
  parts.emplace_back(buffer.begin(), buffer.begin() + length);
  for (std::uint8_t part = 1; part < header.parts_; ++part)
  {
    length = resource_wire::EncodeSockets(buffer, header, sockets, part);
    parts.emplace_back(buffer.begin(), buffer.begin() + length);
  }
  return parts;
}

// The datagrams of memory-map sample p_sequence: a summary and three region
// parts.
std::vector<std::vector<std::byte>> MemorySample(std::uint32_t p_sequence)
{
  memory_wire::Header header;
  header.parts_ = 4;
  header.session_ = kSession;
  header.sequence_ = p_sequence;
  header.monotonic_ns_ = (1000 + std::uint64_t{p_sequence}) * 1'000'000'000;
  header.wall_ns_ = (1'700'000'000 + std::uint64_t{p_sequence}) * 1'000'000'000;
  header.interval_ms_ = 10000;
  header.pid_ = 123;
  header.process_start_ = 99;
  memory_wire::SummaryValues values{};
  values.fill(p_sequence);
  std::vector<memory_wire::Region> regions(50);
  for (std::size_t index = 0; index < regions.size(); ++index)
  {
    regions[index].start_ = 0x1000 * (2 * index + 1);
    regions[index].end_ = regions[index].start_ + 0x1000;
    regions[index].vma_count_ = 1;
    regions[index].kind_ = memory_wire::RegionKind::Anonymous;
  }
  std::vector<std::vector<std::byte>> parts;
  std::array<std::byte, memory_wire::kMaxPartSize> buffer{};
  auto length = memory_wire::EncodeSummary(buffer, header, values);
  parts.emplace_back(buffer.begin(), buffer.begin() + length);
  for (std::uint8_t part = 1; part < header.parts_; ++part)
  {
    length = memory_wire::EncodeRegions(buffer, header, regions, part);
    parts.emplace_back(buffer.begin(), buffer.begin() + length);
  }
  return parts;
}

// A process-info datagram, as the sampler repeats it.
std::array<std::byte, process_wire::kPacketSize> ProcessInfoDatagram(
    std::uint32_t p_sequence)
{
  process_wire::Packet packet{
      .session_ = kSession,
      .monotonic_ns_ = 1000,
      .wall_ns_ = (1'700'000'000 + std::uint64_t{p_sequence}) * 1'000'000'000,
      .process_start_ = 99,
      .pid_ = 123};
  process_wire::CopyStart(packet.command_, "/usr/bin/app --port 8080");
  process_wire::CopyEnd(packet.exe_, "/usr/bin/app");
  process_wire::CopyEnd(packet.cwd_, "/srv/app");
  process_wire::CopyStart(packet.cpus_allowed_, "0-3");
  std::array<std::byte, process_wire::kPacketSize> bytes{};
  std::ranges::copy(wire::AsBytes(packet), bytes.begin());
  return bytes;
}

struct Totals
{
  Phase threads_{"thread datagrams (decode, ticks, rows)"};
  Phase resources_{"resource datagrams (decode, rows)"};
  Phase memory_{"memory-map datagrams (decode, layout)"};
  Phase process_{"process-info datagrams (decode, keep)"};
  Phase pipeline_{"pipeline datagrams (decode, rows)"};
  Phase flush_{"Storage::Flush"};

  [[nodiscard]] std::size_t Sum() const
  {
    return threads_.allocations_ + resources_.allocations_ +
           memory_.allocations_ + process_.allocations_ +
           pipeline_.allocations_ + flush_.allocations_;
  }
};

void RunPipeline(Ingest& p_ingest, const PeerText& p_peer,
                 std::uint32_t p_sequence, double p_now, Phase& p_phase)
{
  pipeline_wire::SchemaPacket schema{};
  schema.header_.kind_ = pipeline_wire::PartKind::Schema;
  schema.header_.session_ = 5;
  schema.header_.monotonic_ns_ = p_sequence * 1'000'000'000ULL;
  schema.header_.wall_ns_ = static_cast<std::uint64_t>(p_now * 1e9);
  schema.header_.count_ = 1;
  schema.tsc_hz_ = 3'000'000'000ULL;
  schema.stage_total_ = 1;
  schema.stages_[0].stage_id_ = 1;
  schema.stages_[0].sla_ns_ = 1'000'000;
  std::memcpy(schema.pipeline_name_.data(), "alloc_pipe", 10);
  std::memcpy(schema.stages_[0].name_.data(), "stage1", 6);

  pipeline_wire::StageHistPacket stage{};
  stage.header_ = schema.header_;
  stage.header_.kind_ = pipeline_wire::PartKind::StageHist;
  stage.header_.count_ = 1;
  stage.stage_id_ = 1;
  stage.exited_ = p_sequence;
  stage.svc_buckets_.fill(1);

  pipeline_wire::TailSpansPacket tail{};
  tail.header_ = stage.header_;
  tail.header_.kind_ = pipeline_wire::PartKind::TailSpans;
  tail.header_.count_ = pipeline_wire::kMaxTailSpansPerPart;
  // Cycle 40 non-zero tids across kMaxSeenThreads (32) to exercise insert,
  // lookup hit, and LRU eviction in RecordStageThread with zero allocations.
  for (std::size_t i = 0; i < pipeline_wire::kMaxTailSpansPerPart; ++i)
  {
    const auto idx =
        static_cast<std::uint32_t>(p_sequence) *
            static_cast<std::uint32_t>(pipeline_wire::kMaxTailSpansPerPart) +
        static_cast<std::uint32_t>(i);
    tail.spans_[i] = pipeline_wire::TailSpan{
        .msg_id_ = idx + 1u,
        .enqueue_ns_ = 1000,
        .dequeue_ns_ = 2000,
        .exit_ns_ = 3000,
        .wait_ns_ = 1000,
        .svc_ns_ = 1000,
        .tid_ = 1u + (idx % 40u),
        .stage_id_ = 1,
        .flags_ = (i % 4 == 0) ? static_cast<std::uint8_t>(
                                     pipeline_wire::SpanFlags::Dropped)
                               : std::uint8_t{0}};
  }
  Counter counter{p_phase};
  Require(
      p_ingest.Handle(wire::AsBytes(schema).first(
                          pipeline_wire::SchemaDatagramSize(1)),
                      p_peer, p_now)
              .has_value() &&
          p_ingest.Handle(wire::AsBytes(stage), p_peer, p_now).has_value() &&
          p_ingest.Handle(wire::AsBytes(tail), p_peer, p_now).has_value(),
      "pipeline datagrams");
}

// Feeds p_ticks thread ticks, one resource sample per five ticks and one
// memory-map sample per ten ticks, through
// Ingest like the main loop does. Each tick is drained after its last chunk,
// so the Monitor joins all the chunks of the tick.
void Run(Ingest& p_ingest, Monitor& p_monitor, Storage& p_storage,
         std::uint32_t p_first, std::uint32_t p_ticks, Totals& p_totals)
{
  const PeerText peer{"10.0.0.1"};
  for (std::uint32_t sequence = p_first; sequence < p_first + p_ticks;
       ++sequence)
  {
    const double now = 1'700'000'000.0 + sequence;
    std::vector<std::size_t> sizes;
    auto datagrams = ThreadTick(sequence, sizes);
    for (std::size_t index = 0; index < datagrams.size(); ++index)
    {
      const std::span<const std::byte> data{datagrams[index].data(),
                                            sizes[index]};
      Counter counter{p_totals.threads_};
      Require(p_ingest.Handle(data, peer, now).has_value(), "thread datagram");
    }
    {
      Counter counter{p_totals.threads_};
      p_monitor.Drain(now, true);
    }
    if (sequence % 5 == 0)
    {
      for (const auto& part : ResourceSample(sequence))
      {
        Counter counter{p_totals.resources_};
        Require(p_ingest.Handle(part, peer, now).has_value(),
                "resource datagram");
      }
    }
    if (sequence % 10 == 0)
    {
      for (const auto& part : MemorySample(sequence))
      {
        Counter counter{p_totals.memory_};
        Require(p_ingest.Handle(part, peer, now).has_value(),
                "memory-map datagram");
      }
    }
    if (sequence % 10 == 0)
    {
      const auto datagram = ProcessInfoDatagram(sequence);
      Counter counter{p_totals.process_};
      Require(p_ingest.Handle(datagram, peer, now).has_value(),
              "process-info datagram");
    }
    RunPipeline(p_ingest, peer, sequence, now, p_totals.pipeline_);
    {
      Counter counter{p_totals.flush_};
      Require(p_storage.Flush(now).has_value(), "flush");
    }
  }
}

// Rows in raw_sample over every day file in p_directory.
std::int64_t RawSampleRows(const std::filesystem::path& p_directory)
{
  std::int64_t rows = 0;
  for (const auto& entry : std::filesystem::directory_iterator{p_directory})
  {
    if (entry.path().extension() != ".sqlite3")
    {
      continue;
    }
    sqlite3* opened = nullptr;
    const int open_result = sqlite3_open_v2(entry.path().c_str(), &opened,
                                            SQLITE_OPEN_READONLY, nullptr);
    const std::unique_ptr<sqlite3, decltype(&sqlite3_close)> database{
        opened, &sqlite3_close};
    Require(open_result == SQLITE_OK, "day file opens");
    sqlite3_stmt* prepared = nullptr;
    const int prepare_result =
        sqlite3_prepare_v2(database.get(), "SELECT COUNT(*) FROM raw_sample",
                           -1, &prepared, nullptr);
    const std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> count{
        prepared, &sqlite3_finalize};
    Require(
        prepare_result == SQLITE_OK && sqlite3_step(count.get()) == SQLITE_ROW,
        "raw_sample row count");
    rows += sqlite3_column_int64(count.get(), 0);
  }
  return rows;
}

std::size_t Measure(bool p_store_raw)
{
  const auto directory =
      std::filesystem::temp_directory_path() /
      ("triangulator-alloc-test-" + std::to_string(::getpid()) +
       (p_store_raw ? "-raw" : ""));
  std::filesystem::create_directories(directory);
  Config config;
  config.store_raw_ = p_store_raw;
  config.groups_.push_back({"worker", "worker-"});
  auto created = Storage::Create(directory, 7);
  Require(created.has_value(), "storage opens");
  Storage storage = std::move(*created);
  StorageSink sink{storage};
  Monitor monitor{config, 1'700'000'000, sink};
  ResourceMonitor resources{sink};
  MemoryMonitor memory;
  ExitMonitor exits;
  ProcessMonitor process;
  PipelineMonitor pipeline;
  Ingest ingest{std::nullopt, monitor, resources, memory,   exits,
                process,      storage, sink,      &pipeline};

  // Warm-up covers startup: the first session, every thread, the first
  // windows and the first resource samples.
  Totals warmup;
  Run(ingest, monitor, storage, 1, kWarmupTicks, warmup);
  // Steady state: more than ten windows, 12 resource samples.
  Totals steady;
  const auto sqlite_before = g_sqlite_allocations;
  Run(ingest, monitor, storage, kWarmupTicks + 1, kTicks - kWarmupTicks,
      steady);
  // Health and Snapshot allocate, so they run after the measurement. They
  // show that no chunk was dropped as late and that every thread is live.
  const double end = 1'700'000'000.0 + 90;
  Require(monitor.Health(end).Find("late_packets")->AsInt() == 0 &&
              monitor.Snapshot(end, {}).Find("threads")->AsArray().size() ==
                  kThreads,
          "every chunk of every tick is processed");
  Require(memory.LayoutVersion() == 9 &&
              memory.Layout().Find("regions")->AsArray().size() == 50,
          "every memory-map layout is complete");
  std::printf("%s\n", p_store_raw ? "store_raw = true" : "store_raw = false");
  for (const auto* phase :
       {&steady.threads_, &steady.resources_, &steady.memory_, &steady.process_,
        &steady.pipeline_, &steady.flush_})
  {
    std::printf("  %-36s %zu\n", phase->name_, phase->allocations_);
  }
  std::printf("  %-36s %zu (warm-up: %zu)\n", "total", steady.Sum(),
              warmup.Sum());
  std::printf("  %-36s %zu (not in the total)\n",
              "SQLite allocations (separate)",
              g_sqlite_allocations - sqlite_before);
  // Without this, a build that never writes raw samples also passes the
  // allocation check.
  Require(storage.Close().has_value(), "close storage");
  const std::int64_t expected_rows =
      p_store_raw ? std::int64_t{kTicks} * std::int64_t{kThreads} : 0;
  Require(RawSampleRows(directory) == expected_rows,
          "store_raw decides whether raw_sample gets every thread sample");
  std::filesystem::remove_all(directory);
  return steady.Sum();
}

// New targets, provisional sessions, and session replacement must not allocate.
std::size_t MeasureFleet()
{
  const auto directory =
      std::filesystem::temp_directory_path() /
      ("triangulator-fleet-alloc-" + std::to_string(::getpid()));
  auto created = Storage::Create(directory, 7);
  Require(created.has_value(), "fleet storage");
  Storage storage = std::move(*created);
  StorageSink sink{storage};
  Config config;
  config.max_targets_ = 4;
  config.max_live_samples_ = 10000;
  config.sampler_ips_ = {"127.0.0.1"};
  TargetFleet fleet{config, 1'700'000'000, storage, sink};
  const PeerText peer{"127.0.0.1"};
  Phase phase{"target routing"};
  target_wire::Packet announcement;
  target_wire::SetText(announcement.host_, "host-a");
  announcement.effective_millihz_ = 5000;
  announcement.configured_millihz_ = 5000;
  for (std::uint64_t session = 1; session <= 100; ++session)
  {
    announcement.session_ = session;
    target_wire::SetText(announcement.target_, session % 2 ? "one" : "two");
    Counter count{phase};
    Require(fleet.Handle(wire::AsBytes(announcement), peer, 1'700'000'000)
                .has_value(),
            "route target announcement");
  }
  fleet.ReleaseIdle(1'700'001'000);
  announcement.session_ = 99;
  target_wire::SetText(announcement.target_, "one");
  {
    Counter count{phase};
    Require(fleet.Handle(wire::AsBytes(announcement), peer, 1'700'001'001)
                .has_value(),
            "resume expired target");
    Require(
        fleet.Slots().front()->active_ && fleet.Slots().front()->session_ == 99,
        "same session is active after expiry");
  }
  fleet.Close();
  Require(storage.Close().has_value(), "close fleet storage");
  std::filesystem::remove_all(directory);
  std::printf("target routing: %zu allocations\n", phase.allocations_);
  return phase.allocations_;
}

}  // namespace

int main()
{
  sqlite3_mem_methods methods{SqliteMalloc,   SqliteFree,    SqliteRealloc,
                              SqliteSize,     SqliteRoundup, SqliteInit,
                              SqliteShutdown, nullptr};
  Require(sqlite3_config(SQLITE_CONFIG_MALLOC, &methods) == SQLITE_OK,
          "sqlite3_config");
  const std::size_t without_raw = Measure(false);
  const std::size_t with_raw = Measure(true);
  const auto fleet_allocations = MeasureFleet();
  if (without_raw + with_raw + fleet_allocations != 0)
  {
    std::fprintf(stderr, "collector allocation test failed: %zu allocations\n",
                 without_raw + with_raw);
    return 1;
  }
  std::puts("collector allocation test passed: 0 allocations");
  return 0;
}
