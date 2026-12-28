// The pipeline path from the producer SDK to the TPIP datagrams: ring merge,
// latencies, limits, and a segment that the producer damaged.

#include "../sampler/pipeline.hpp"

#include <sys/mman.h>
#include <sys/prctl.h>

#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "../sdk/pipemon.hpp"

using namespace triangulator;

namespace
{

constexpr std::uint16_t kFirst = 1;
constexpr std::uint16_t kSecond = 2;
constexpr std::uint32_t kRings = 4;
constexpr std::uint32_t kCapacity = 65536;

void Require(bool p_condition, const std::string& p_message)
{
  if (!p_condition)
  {
    throw std::runtime_error(p_message);
  }
}

std::uint32_t Pid()
{
  return static_cast<std::uint32_t>(::getpid());
}

pipemon_shm::ShmHeader* Shared()
{
  return pipemon::detail::g_header;
}

struct Output
{
  std::map<std::uint16_t, pipeline_wire::StageHistPacket> stages_;
  std::vector<pipeline_wire::TailSpan> spans_;
  std::size_t schemas_ = 0;
};

class Reader
{
 public:
  Output Tick(std::uint32_t p_pid)
  {
    Output output;
    now_ += Nanoseconds{3'000'000'000};
    target_.Step(
        p_pid, 7, now_, now_, 200, *scratch_,
        [&](std::span<const std::byte> p_bytes, std::string_view)
        {
          if (const auto stage = pipeline_wire::DecodeStageHist(p_bytes))
          {
            output.stages_[stage->stage_id_] = *stage;
          }
          else if (const auto tail = pipeline_wire::DecodeTailSpans(p_bytes))
          {
            output.spans_.assign(tail->spans_.begin(),
                                 tail->spans_.begin() + tail->header_.count_);
          }
          else
          {
            Require(pipeline_wire::DecodeSchema(p_bytes).has_value(),
                    "each datagram decodes");
            ++output.schemas_;
          }
        });
    return output;
  }

 private:
  std::unique_ptr<PipelineScratch> scratch_ =
      std::make_unique<PipelineScratch>();
  PipelineTarget target_;
  Nanoseconds now_{0};
};

// Writes an event with a chosen time into a ring that no thread uses.
void Put(std::uint32_t p_ring, std::uint64_t p_tsc, std::uint16_t p_stage,
         pipemon_shm::EventKind p_kind, std::uint64_t p_msg,
         std::uint64_t p_aux = 0)
{
  auto* ring = pipemon_shm::ShmRing(Shared(), p_ring);
  ring->state_ = static_cast<std::uint32_t>(pipemon_shm::RingState::Active);
  const auto at = ring->write_idx_.load();
  ring->Slots()[at & (kCapacity - 1)] =
      pipemon_shm::TraceEvent{.tsc_ = p_tsc,
                              .msg_id_ = p_msg,
                              .aux_id_ = p_aux,
                              .stage_id_ = p_stage,
                              .kind_ = static_cast<std::uint8_t>(p_kind)};
  ring->write_idx_ = at + 1;
}

std::uint64_t Count(
    const std::array<std::uint32_t, pipeline_wire::kBucketCount>& p_buckets)
{
  std::uint64_t total = 0;
  for (const auto count : p_buckets)
  {
    total += count;
  }
  return total;
}

std::uint64_t Micros(std::uint64_t p_us)
{
  return pipemon_shm::NsToTsc(p_us * 1000, Shared()->tsc_hz_);
}

void TestSdkRoundTrip(Reader& p_reader)
{
  const auto attach = p_reader.Tick(Pid());
  Require(attach.schemas_ == 1 && attach.stages_.size() == 2, "attached");
  std::thread worker{[]
                     {
                       for (int i = 0; i < 1000; ++i)
                       {
                         const auto id = PIPE_NEXT_CORR_ID();
                         PIPE_ENQUEUE(kFirst, id, 0, 0);
                         PIPE_STAGE_GUARD(guard, kFirst, id, 0, 0);
                         PIPE_ALIAS(kFirst, id, 1'000'000 + id, 0);
                         if (i == 0)
                         {
                           PIPE_DROP(guard, 9);
                         }
                       }
                     }};
  worker.join();
  std::this_thread::sleep_for(std::chrono::milliseconds{2});
  const auto output = p_reader.Tick(Pid());
  const auto& stage = output.stages_.at(kFirst);
  Require(stage.exited_ == 999 && stage.dropped_ == 1 &&
              stage.queue_depth_ == 0 && stage.max_queue_depth_ == 1 &&
              stage.in_service_ == 0,
          "exact counters");
  Require(Count(stage.wait_buckets_) == 1000 &&
              Count(stage.svc_buckets_) == 1000 && stage.ring_drops_ == 0,
          "one wait and one service time for each message");
  Require(output.spans_.size() == PipelineScratch::kTailPerStage &&
              std::ranges::is_sorted(output.spans_, std::ranges::greater{},
                                     PipelineScratch::SpanTotal),
          "the longest spans of the stage, longest first");
}

// A stall fills one queue: 40 messages wait 100 ms. The other stage has one
// span of 1 ms at that moment. The dashboard must know both.
void TestFullQueueLeavesRoomForOtherStages(Reader& p_reader)
{
  const auto base = pipemon_shm::NowTicks() - Micros(300'000);
  Put(1, base, kFirst, pipemon_shm::EventKind::Dequeue, 80'000);
  Put(1, base + Micros(1'000), kFirst, pipemon_shm::EventKind::Exit, 80'000);
  constexpr std::uint64_t kWaiting = 40;
  for (std::uint64_t i = 0; i < kWaiting; ++i)
  {
    Put(0, base + Micros(i), kSecond, pipemon_shm::EventKind::Enqueue,
        80'001 + i);
  }
  for (std::uint64_t i = 0; i < kWaiting; ++i)
  {
    const auto at = base + Micros(100'000 + 2 * i);
    Put(0, at, kSecond, pipemon_shm::EventKind::Dequeue, 80'001 + i);
    Put(0, at + Micros(1), kSecond, pipemon_shm::EventKind::Exit, 80'001 + i);
  }
  const auto spans = p_reader.Tick(Pid()).spans_;
  const auto of = [&](std::uint16_t p_stage)
  {
    return std::ranges::count(spans, p_stage,
                              &pipeline_wire::TailSpan::stage_id_);
  };
  Require(of(kFirst) == 1 && of(kSecond) == PipelineScratch::kTailPerStage,
          "each stage has its longest spans");
  // The later messages wait longer: each one starts 1 us after the one before
  // it and is served 2 us after it.
  Require(spans.front().msg_id_ == 80'000 + kWaiting &&
              spans.back().msg_id_ == 80'000,
          "the longest of the stage, longest first");
}

// The case that lost 82,659 events of the OMS: more than 512 events in one
// ring for one tick.
void TestBusyRingAndBacklogOrder(Reader& p_reader)
{
  const auto base = pipemon_shm::NowTicks() - Micros(900'000);
  constexpr std::uint64_t kMessages = 40'000;
  // Ring 0 enqueues and ring 1 finishes, so each wait needs both rings. The
  // 120,000 events need two ticks.
  for (std::uint64_t i = 0; i < kMessages; ++i)
  {
    const auto at = base + Micros(i * 10);
    Put(0, at, kSecond, pipemon_shm::EventKind::Enqueue, i + 1);
  }
  for (std::uint64_t i = 0; i < 20'000; ++i)
  {
    const auto at = base + Micros(i * 10 + 25);
    Put(1, at, kSecond, pipemon_shm::EventKind::Dequeue, i + 1);
    Put(1, at + Micros(5), kSecond, pipemon_shm::EventKind::Exit, i + 1);
  }
  std::uint64_t waits = 0;
  std::uint64_t longest = 0;
  for (int tick = 0; tick < 2; ++tick)
  {
    const auto output = p_reader.Tick(Pid());
    const auto& stage = output.stages_.at(kSecond);
    waits += Count(stage.wait_buckets_);
    longest = std::max(longest, stage.wait_max_ns_);
  }
  Require(waits == 20'000, "no wait is lost across a full tick");
  Require(longest >= 24'900 && longest <= 25'100, "each wait is 25 us");
  // Finishes nothing else: clears the queue for the next test.
  for (std::uint32_t ring = 0; ring < 2; ++ring)
  {
    auto* shared = pipemon_shm::ShmRing(Shared(), ring);
    Require(shared->read_idx_ == shared->write_idx_, "both rings are empty");
  }
}

void TestFreshEventsWait(Reader& p_reader)
{
  Put(1, pipemon_shm::NowTicks() + Micros(20'000), kSecond,
      pipemon_shm::EventKind::Dequeue, 70'001);
  Require(Count(p_reader.Tick(Pid()).stages_.at(kSecond).wait_buckets_) == 0,
          "an event that is too new stays in its ring");
  // The slower thread publishes the older event only now.
  Put(0, pipemon_shm::NowTicks() - Micros(10), kSecond,
      pipemon_shm::EventKind::Enqueue, 70'001);
  std::this_thread::sleep_for(std::chrono::milliseconds{25});
  Require(Count(p_reader.Tick(Pid()).stages_.at(kSecond).wait_buckets_) == 1,
          "the pair is complete in the next tick");
}

void TestPeakDepth(Reader& p_reader)
{
  auto& counters = pipemon_shm::ShmCounters(Shared())[kSecond];
  counters.enqueued_ = 100;
  counters.dequeued_ = 97;
  const auto base = pipemon_shm::NowTicks() - Micros(5'000);
  // The batch adds 5, takes 4: 2 were there before, 3 are there after it.
  for (std::uint64_t i = 0; i < 5; ++i)
  {
    Put(0, base + i, kSecond, pipemon_shm::EventKind::Enqueue, 80'000 + i);
  }
  for (std::uint64_t i = 0; i < 4; ++i)
  {
    Put(1, base + 100 + i, kSecond, pipemon_shm::EventKind::Dequeue,
        80'000 + i);
  }
  const auto stage = p_reader.Tick(Pid()).stages_.at(kSecond);
  Require(stage.queue_depth_ == 3 && stage.max_queue_depth_ == 7,
          "the peak counts the messages that waited before the tick");
}

void TestTables()
{
  auto scratch = std::make_unique<PipelineScratch>();
  // Two keys in one probe window. The erase of the first must not hide the
  // second, or give it a second entry.
  scratch->UpsertInflight(5, 1).enqueue_tsc_ = 11;
  scratch->UpsertInflight(5 + PipelineScratch::kInflightCap, 2).enqueue_tsc_ =
      22;
  scratch->FindInflight(5)->used_ = false;
  auto* second = scratch->FindInflight(5 + PipelineScratch::kInflightCap);
  Require(second != nullptr && second->enqueue_tsc_ == 22,
          "an erase keeps the rest of the probe window");
  Require(
      &scratch->UpsertInflight(5 + PipelineScratch::kInflightCap, 3) == second,
      "a key has one entry");
}

void TestDamagedSegment(Reader& p_reader)
{
  auto* ring = pipemon_shm::ShmRing(Shared(), 2);
  ring->state_ = static_cast<std::uint32_t>(pipemon_shm::RingState::Active);
  ring->write_idx_ = ring->read_idx_ + kCapacity + 1;
  ring->mask_ = UINT32_MAX;
  Put(0, 1, 60'000, pipemon_shm::EventKind::Enqueue, 1);
  Put(0, 2, kFirst, static_cast<pipemon_shm::EventKind>(200), 1);
  Shared()->ring_stride_bytes_ = UINT32_MAX;
  Shared()->stage_count_ = UINT32_MAX;
  const auto stage_id = Shared()->stages_[1].stage_id_;
  Shared()->stages_[1].stage_id_ = UINT16_MAX;
  Require(p_reader.Tick(Pid()).stages_.size() == 2,
          "the layout from the attach stays in use");
  Require(ring->read_idx_ == ring->write_idx_, "damaged indexes are skipped");
  Require(Reader{}.Tick(Pid()).stages_.empty(), "a damaged header is refused");
  const auto layout =
      pipemon_shm::ComputeLayout(pipemon_shm::kMaxStages, kRings, kCapacity);
  Shared()->ring_stride_bytes_ =
      static_cast<std::uint32_t>(layout.ring_stride_);
  Shared()->stage_count_ = 2;
  Shared()->stages_[1].stage_id_ = stage_id;
}

void TestAttachSkipsBacklog()
{
  Put(3, pipemon_shm::NowTicks() - Micros(100), kSecond,
      pipemon_shm::EventKind::Enqueue, 90'000);
  pipemon_shm::ShmRing(Shared(), 3)->dropped_events_ = 500;
  Reader late;
  const auto first = late.Tick(Pid());
  Require(first.stages_.at(kSecond).ring_drops_ == 0 &&
              pipemon_shm::ShmRing(Shared(), 3)->read_idx_ ==
                  pipemon_shm::ShmRing(Shared(), 3)->write_idx_,
          "events and drops from before the attach do not count");
  pipemon_shm::ShmRing(Shared(), 3)->dropped_events_ = 502;
  Require(late.Tick(Pid()).stages_.at(kSecond).ring_drops_ == 2, "new drops");
}

void TestMoreThreadsThanRings()
{
  const auto drops = [&]
  {
    return pipemon_shm::ShmRing(Shared(), 0)->dropped_events_.load();
  };
  for (std::uint32_t i = 0; i < kRings; ++i)
  {
    pipemon_shm::ShmRing(Shared(), i)->state_ =
        static_cast<std::uint32_t>(pipemon_shm::RingState::Active);
  }
  const auto before = drops();
  std::uint64_t first = 0;
  std::uint64_t second = 0;
  std::thread{[&]
              {
                PIPE_ENQUEUE(kFirst, 1, 0, 0);
                first = PIPE_NEXT_CORR_ID();
              }}
      .join();
  std::thread{[&]
              {
                second = PIPE_NEXT_CORR_ID();
              }}
      .join();
  Require(drops() == before + 1, "an event without a ring counts as dropped");
  Require(first != second, "threads without a ring get different IDs");
}

void TestEndAndShutdown(Reader& p_reader)
{
  p_reader.Tick(Pid());
  Put(0, pipemon_shm::NowTicks() - 100, kSecond,
      pipemon_shm::EventKind::Dequeue, 95'000);
  Put(0, pipemon_shm::NowTicks(), kSecond, pipemon_shm::EventKind::Exit,
      95'000);
  Require(Count(p_reader.Tick(0).stages_.at(kSecond).svc_buckets_) == 1,
          "the last events of an ended process are sent");
  Require(p_reader.Tick(0).stages_.empty(), "then the reader detaches");

  PIPE_SHUTDOWN();
  PIPE_ENQUEUE(kFirst, 1, 0, 0);  // A late hook must not crash.
  Require(p_reader.Tick(Pid()).stages_.empty(), "the segment is gone");
}

// The target process of PipelineOptionTests in test_sampler_process.py.
int Produce(const char* p_name)
{
  const std::array stages{
      pipemon_shm::StageDescriptor{.stage_id_ = kFirst, .name_ = "first"}};
  if (::prctl(PR_SET_NAME, p_name) != 0 ||
      !PIPE_INIT((pipemon::InitConfig{.stages_ = stages})))
  {
    return EXIT_FAILURE;
  }
  // Ends by itself if the test cannot stop it.
  for (std::uint64_t id = 1; id <= 30'000; ++id)
  {
    PIPE_ENQUEUE(kFirst, id, 0, 0);
    PIPE_STAGE_GUARD(guard, kFirst, id, 0, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds{1});
  }
  PIPE_SHUTDOWN();
  return EXIT_SUCCESS;
}

}  // namespace

int main(int p_argc, char** p_argv)
{
  if (p_argc == 3 && std::string_view{p_argv[1]} == "--produce")
  {
    return Produce(p_argv[2]);
  }
  try
  {
    // A segment that a killed process left. PIDs end at 2^22.
    const int stale =
        ::open("/dev/shm/pipemon_4194999", O_CREAT | O_RDWR, 0600);
    Require(stale >= 0, "stale segment");
    ::close(stale);

    const std::array stages{
        pipemon_shm::StageDescriptor{.stage_id_ = kFirst, .name_ = "first"},
        pipemon_shm::StageDescriptor{.stage_id_ = kSecond, .name_ = "second"}};
    Require(PIPE_INIT((pipemon::InitConfig{.pipeline_name_ = "test",
                                           .stages_ = stages,
                                           .max_threads_ = kRings,
                                           .ring_capacity_ = kCapacity})),
            "init");
    Require(::open("/dev/shm/pipemon_4194999", O_RDWR) < 0,
            "init removes the segment of a dead process");
    Reader reader;
    TestSdkRoundTrip(reader);
    TestFullQueueLeavesRoomForOtherStages(reader);
    TestBusyRingAndBacklogOrder(reader);
    TestFreshEventsWait(reader);
    TestPeakDepth(reader);
    TestTables();
    TestDamagedSegment(reader);
    TestAttachSkipsBacklog();
    TestMoreThreadsThanRings();
    TestEndAndShutdown(reader);
    std::puts("pipeline tests passed");
    return EXIT_SUCCESS;
  }
  catch (const std::exception& error)
  {
    PIPE_SHUTDOWN();
    std::fprintf(stderr, "pipeline test failed: %s\n", error.what());
    return EXIT_FAILURE;
  }
}
