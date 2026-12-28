// A small C++17 process with pipeline hooks: the target process of
// PipelineOptionTests in test_sampler_process.py, and the example for
// sdk/README.md.

#include <sys/prctl.h>

#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>

#include "../sdk/pipemon.hpp"

namespace
{

namespace pipemon = triangulator::pipemon;
using std::chrono::microseconds;

constexpr std::uint16_t kParse = 1;
constexpr std::uint16_t kRisk = 2;
constexpr std::uint16_t kRules = 3;
constexpr std::uint16_t kSync = 4;
constexpr std::uint32_t kQueueCapacity = 1024;

constexpr auto kRiskStage =
    pipemon::MakeStage(kRisk, "risk", microseconds{200}, kQueueCapacity);
constexpr std::array kStages{
    pipemon::MakeStage(kParse, "parse", microseconds{100}, 0),
    kRiskStage,
    pipemon::MakePart(kRules, kRiskStage, "rules", microseconds{100}),
    pipemon::MakeBackground(kSync, "sync"),
};

static_assert(kStages[1].sla_ns_ == 200'000);
static_assert(kStages[1].queue_capacity_ == kQueueCapacity);
static_assert(kStages[2].parent_id_ == kRisk && kStages[2].is_substage_ == 1);
static_assert(kStages[3].sla_ns_ == 0 && kStages[3].queue_capacity_ == 0);
static_assert(kStages[3].name_[3] == 'c' && kStages[3].name_[4] == '\0');
// A long name is cut and still ends with a zero.
static_assert(pipemon::MakeBackground(kSync, "a name of more than 23 bytes")
                  .name_[23] == '\0');
static_assert(pipemon::StageList{kStages}.size() == 4);

class Queue
{
 public:
  void Push(std::uint64_t p_id)
  {
    {
      const std::lock_guard lock{mutex_};
      ids_.push_back(p_id);
    }
    ready_.notify_one();
  }

  std::uint64_t Pop()
  {
    std::unique_lock lock{mutex_};
    ready_.wait(lock,
                [this]
                {
                  return !ids_.empty();
                });
    const auto id = ids_.front();
    ids_.pop_front();
    return id;
  }

 private:
  std::mutex mutex_;
  std::condition_variable ready_;
  std::deque<std::uint64_t> ids_;
};

// The message that ends the worker.
constexpr std::uint64_t kStop = 0;

void CheckRisk(Queue& p_queue)
{
  PIPE_REGISTER_THREAD("risk");
  for (;;)
  {
    const auto id = p_queue.Pop();
    if (id == kStop)
    {
      return;
    }
    PIPE_STAGE_GUARD(risk, kRisk, id, 0, 0);
    PIPE_STAGE_GUARD(rules, kRules, id, 0, 0);
  }
}

}  // namespace

int main(int p_argc, char** p_argv)
{
  pipemon::InitConfig config;
  config.pipeline_name_ = "producer";
  config.stages_ = kStages;
  if (p_argc != 2 || ::prctl(PR_SET_NAME, p_argv[1]) != 0 || !PIPE_INIT(config))
  {
    std::fputs("usage: pipemon-producer PROCESS_NAME\n", stderr);
    return EXIT_FAILURE;
  }
  PIPE_REGISTER_THREAD("parse");
  Queue queue;
  std::thread worker{CheckRisk, std::ref(queue)};
  // Ends by itself if the test cannot stop it.
  for (std::uint64_t id = 1; id <= 30'000; ++id)
  {
    {
      PIPE_STAGE_GUARD(parse, kParse, id, 0, 0);
    }
    // Before the push: the worker can start before the push returns.
    PIPE_ENQUEUE(kRisk, id, 0, 0);
    queue.Push(id);
    std::this_thread::sleep_for(std::chrono::milliseconds{1});
  }
  queue.Push(kStop);
  worker.join();
  PIPE_SHUTDOWN();
  return EXIT_SUCCESS;
}
