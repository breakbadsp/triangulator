#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sched.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/utsname.h>
#include <sys/wait.h>

#include <filesystem>
#include <fstream>
#include <limits>
#include <semaphore>
#include <stdexcept>
#include <thread>
#include <type_traits>
#include <vector>

#include "../sampler/budget.hpp"
#include "../sampler/config_watch.hpp"
#include "../sampler/discovery.hpp"
#include "../sampler/exit_status.hpp"
#include "../sampler/kernel_log.hpp"
#include "../sampler/memory.hpp"
#include "../sampler/proc.hpp"
#include "../sampler/process_info.hpp"
#include "../sampler/resources.hpp"
#include "../sampler/schedule.hpp"

namespace
{

using namespace triangulator;

void Require(bool p_condition, std::string_view p_message)
{
  if (!p_condition)
  {
    throw std::runtime_error(std::string{p_message});
  }
}

void TestParsing()
{
  std::string stat = "42 (worker ) ( name) S";
  for (int field = 4; field <= 52; ++field)
  {
    stat += std::format(" {}", field == 4    ? 41
                               : field == 12 ? 7
                               : field == 14 ? 100
                               : field == 15 ? 50
                               : field == 22 ? 12345
                               : field == 39 ? 3
                                             : 0);
  }
  const auto parsed = ParseStat(stat);
  Require(parsed.has_value(), "stat with parentheses must parse");
  Require(std::string_view{parsed->name_.data()} == "worker ) ( name",
          "comm must use last closing parenthesis");
  Require(parsed->utime_ == 100 && parsed->stime_ == 50 &&
              parsed->starttime_ == 12345,
          "stat fields must retain their numbering");
  Require(parsed->major_faults_ == 7 && parsed->processor_ == 3,
          "major faults and last CPU");
  Require(!ParseStat("42 (bad) S 0"), "truncated stat must fail");
  Require(!ParseNumber<std::uint64_t>("-1"), "negative counters must fail");
  Require(!ParseNumber<std::uint64_t>("18446744073709551616"),
          "counter overflow must fail");
  Require(!ParseNumber<int>("12garbage"), "partially parsed numbers must fail");
  Require(
      std::string_view{ParseWchan("futex_do_wait").data()} == "futex_do_wait",
      "plain wchan");
  Require(
      std::string_view{
          ParseWchan("poll_schedule_timeout.constprop.0").data()} ==
          "poll_schedule_timeout",
      "compiler suffix is dropped");
  Require(ParseWchan("0").front() == '\0', "running or hidden wchan is empty");
  Require(ParseWchan(std::string(40, 'x')).back() == 'x',
          "long wchan is truncated without overflow");
  const auto io =
      ParseIo("rchar: 11\nwchar: 22\nsyscr: 3\nsyscw: 4\nread_bytes: 0\n");
  Require(io && io->read_bytes_ == 11 && io->write_bytes_ == 22, "io counters");
  Require(!ParseIo("rchar: 11\n"), "both io counters are required");
  const auto schedstat = ParseSchedstat("123 456 789\n");
  Require(schedstat && schedstat->run_delay_ == 456 &&
              schedstat->timeslices_ == 789,
          "scheduler counters");
  const auto status = ParseStatus(
      "Name:\tworker\nvoluntary_ctxt_switches:\t12\nnonvoluntary_ctxt_switches:"
      "\t34\n");
  Require(status && status->run_delay_ == 34 && status->timeslices_ == 12,
          "fallback counters must not be swapped");
  Require(!ParseStatus("nonvoluntary_ctxt_switches: 1\n"),
          "both fallback counters are required");
}

// Omitted feature settings enable sampling; explicit zero disables it.
void TestConfig()
{
  const auto config = ParseConfig(
      "process_patterns = [\"name #*\"] # "
      "comment\nrate_hz=0.2\ncollector=\"[::1]:9400\"\nstatus_fallback=true\n");
  Require(config.has_value(), "valid configuration");
  Require(config->process_patterns_ == std::vector<std::string>{"name #*"},
          "quoted hash is part of process pattern");
  Require(config->Interval() == 5s && config->IntervalMs() == 5000,
          "rate converted to chrono duration");
  Require(config->status_fallback_, "fallback flag");
  Require(config->resource_interval_s_ == 2, "resource samples default to 2 s");
  const auto resources_off = ParseConfig(
      "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nresource_interval_s="
      "0\n");
  Require(resources_off && resources_off->resource_interval_s_ == 0,
          "resource samples can be turned off");
  Require(config->memory_interval_s_ == 30,
          "memory-map samples default to 30 s");
  const auto memory_on = ParseConfig(
      "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nmemory_interval_s="
      "30\n");
  Require(memory_on && memory_on->memory_interval_s_ == 30,
          "memory-map samples can be turned on");
  const auto memory_off = ParseConfig(
      "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nmemory_interval_s=0\n");
  Require(memory_off && memory_off->memory_interval_s_ == 0,
          "memory-map samples can be turned off");
  for (const auto invalid : {
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nrate_hz=nan",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nrate_hz=10.1",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nrate_hz=0.19",
           "process_names=[\"a\"]\ncollector=\"127.0.0.1:9400",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nunknown=true",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nresource_interval_"
           "s=61",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nresource_interval_"
           "s=-1",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nresource_interval_"
           "s=2.5",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nmemory_interval_s="
           "3601",
           "process_names=[\"a\"]\ncollector=127.0.0.1:9400\nmemory_interval_s="
           "-1",
       })
  {
    Require(!ParseConfig(invalid), "invalid config must be rejected");
  }
  for (const auto invalid :
       {"localhost:9400", "127.0.0.1:65536", "127.0.0.1:0", "[::1:9400",
        "127.0.0.1:no", "::1:9400", "[127.0.0.1]:9400", "127.1:9400",
        "0x7f000001:9400"})
  {
    Require(!MakeEndpoint(invalid),
            "invalid/non-numeric endpoint must be rejected");
  }
  const auto endpoint = MakeEndpoint("127.0.0.1:9400");
  Require(endpoint.has_value(), "numeric endpoint must work");
  Require((::fcntl(endpoint->socket_.Get(), F_GETFL) & O_NONBLOCK) != 0,
          "UDP socket must be nonblocking");
  Require((::fcntl(endpoint->socket_.Get(), F_GETFD) & FD_CLOEXEC) != 0,
          "UDP socket must be close-on-exec");
  const auto* address =
      reinterpret_cast<const sockaddr_in*>(&endpoint->address_);
  Require(address->sin_family == AF_INET &&
              ::ntohs(address->sin_port) == 9400 &&
              ::ntohl(address->sin_addr.s_addr) == 0x7f000001,
          "IPv4 endpoint must preserve the address and network-order port");
  const auto ipv6 = MakeEndpoint("[::1]:9400");
  Require(ipv6.has_value(), "bracketed numeric IPv6 endpoint must work");
  const auto* address6 = reinterpret_cast<const sockaddr_in6*>(&ipv6->address_);
  Require(address6->sin6_family == AF_INET6 &&
              ::ntohs(address6->sin6_port) == 9400 &&
              IN6_IS_ADDR_LOOPBACK(&address6->sin6_addr),
          "IPv6 endpoint must preserve the address and network-order port");
}

void RequireHex(std::span<const std::byte> p_bytes, std::string_view p_expected)
{
  Require(p_bytes.size() * 2 == p_expected.size(), "golden packet length");
  for (std::size_t index = 0; index < p_bytes.size(); ++index)
  {
    Require(std::to_integer<unsigned>(p_bytes[index]) ==
                ParseHex(p_expected.substr(index * 2, 2)),
            "wire bytes must match v2 golden packet");
  }
}

// The removed selectors fail with an error that names the key and shows the
// process_names replacement, also next to valid discovery lists. A
// configuration with no rule selects nothing, so it fails too.
void TestRemovedTargetKeys()
{
  for (const auto& [text, key] :
       std::array<std::pair<std::string_view, std::string_view>, 6>{{
           {"target_process=orders-api", "target_process"},
           {"target_pid=123", "target_pid"},
           {"[[target]]\nid=orders\nprocess=orders-api", "[[target]]"},
           {"[[target]]\nid=billing\npid=123", "[[target]]"},
           {"process_names=[\"a\"]\ntarget_process=b", "target_process"},
           {"process_names=[\"a\"]\n[[target]]\nid=b\npid=1", "[[target]]"},
       }})
  {
    const auto parsed = ParseConfig(std::string{"collector=127.0.0.1:9400\n"} +
                                    std::string{text});
    Require(!parsed && parsed.error().find(key) != std::string::npos &&
                parsed.error().find("process_names = [") != std::string::npos,
            text);
  }
  const auto named =
      ParseConfig("collector=127.0.0.1:9400\ntarget_process=orders-api");
  Require(!named && named.error().find("process_names = [\"orders-api\"]") !=
                        std::string::npos,
          "the replacement keeps the configured name");
  for (const auto text : {"", "process_names=[]", "process_patterns=[]",
                          "process_names=[]\nprocess_patterns=[]"})
  {
    const auto parsed =
        ParseConfig(std::string{"collector=127.0.0.1:9400\n"} + text);
    Require(!parsed && parsed.error().starts_with("no target"),
            "a configuration without a rule fails");
  }
}

// The discovery lists: multi-line arrays with comments, and each rule that
// the requirement rejects, including a mix with the legacy selectors.
void TestDiscoveryConfig()
{
  const auto parsed = ParseConfig(
      "collector=127.0.0.1:9400\nprocess_names = [\n  \"orders-api\",  # "
      "one\n  \"billing\",\n]\nprocess_patterns = [\"worker-*\", \"a,b?\"]\n"
      "max_targets = 3\n");
  Require(parsed.has_value(), "discovery lists parse");
  Require(parsed->process_names_ ==
              std::vector<std::string>{"orders-api", "billing"},
          "a name per list entry, comments and a trailing comma allowed");
  Require(
      parsed->process_patterns_ == std::vector<std::string>{"worker-*", "a,b?"},
      "a comma inside quotes belongs to the pattern");
  Require(parsed->max_targets_ == 3, "max_targets");
  Require(ParseConfig("collector=127.0.0.1:9400\nprocess_names=[\"x\"]")
                  ->max_targets_ == 8,
          "eight slots by default");
  for (const auto text :
       {"process_names=[\"web content\"]", "process_names=[\"..\"]",
        "process_names=[\"0123456789abcdef\"]", "process_names=[\"a\",\"a\"]",
        "process_patterns=[\"plain\"]", "process_patterns=[\"[ab]*\"]",
        "process_patterns=[\"a\\\\*\"]",
        "process_patterns=[\"0123456789abcde*\"]", "process_names=[\"a\"",
        "process_names=\"a\"", "process_names=[a]",
        "process_names=[\"a\"\n\"b\"]", "process_names=[\"a\" \"b\"]",
        "process_names=[\"a\"]\nmax_targets=17",
        "process_names=[\"a\"]\nmax_targets=0"})
  {
    Require(!ParseConfig(std::string{"collector=127.0.0.1:9400\n"} + text),
            text);
  }
  Require(
      !ParseConfig(
          "collector=127.0.0.1:9400\nprocess_patterns=[\"a*\",\"a*\"]") &&
          !ParseConfig("collector=127.0.0.1:9400\nprocess_patterns=[\"T3*\","
                       "\"t3*\"]"),
      "a duplicate pattern, also one that differs only in case");
  Require(ParseConfig("collector=127.0.0.1:9400\nprocess_names=[\"Web\","
                      "\"web\"]")
              .has_value(),
          "exact names stay case-sensitive");
  std::string many = "collector=127.0.0.1:9400\nprocess_names=[";
  for (int index = 0; index < 16; ++index)
  {
    many += std::format("\"n{}\",", index);
  }
  Require(ParseConfig(many + "]").has_value(), "16 rules");
  Require(!ParseConfig(many + "]\nprocess_patterns=[\"x*\"]"),
          "at most 16 rules");
}

// Glob rules from the requirement: '*' any bytes, '?' one byte, ASCII
// case-insensitive over the whole name.
void TestGlobMatch()
{
  Require(GlobMatch("worker-*", "worker-") && GlobMatch("worker-*", "worker-7"),
          "* matches an empty or longer tail");
  Require(GlobMatch("worker-*", "Worker-7") && GlobMatch("T3*", "t3code") &&
              !GlobMatch("worker-*", "xworker-7"),
          "ASCII case-insensitive, whole name");
  Require(GlobMatch("w?rk*r", "wxrkr") && GlobMatch("w?rk*r", "work-er-r"),
          "? and backtracking *");
  Require(!GlobMatch("w?rk", "wrk") && !GlobMatch("a*b", "ab-c"),
          "? needs one byte; the end must match");
  Require(GlobMatch("*", "") && GlobMatch("**a**", "xay"), "repeated stars");
  Require(IdBase("web content").data() == std::string_view{"web_content"} &&
              IdBase(".").data() == std::string_view{"_"} &&
              IdBase("a.b-c_9").data() == std::string_view{"a.b-c_9"},
          "ID bytes");
}

// Overflow and a lost watch must make a reload pending: a dropped event
// can be the one for the file.
void TestConfigWatchEvents()
{
  const auto event = [](std::uint32_t p_mask, std::string_view p_name)
  {
    std::vector<std::byte> bytes(sizeof(inotify_event) + 16);
    inotify_event header{};
    header.mask = p_mask;
    header.len = 16;
    std::memcpy(bytes.data(), &header, sizeof(header));
    std::memcpy(bytes.data() + sizeof(header), p_name.data(), p_name.size());
    return bytes;
  };
  const auto parse = [](const std::vector<std::byte>& p_bytes)
  {
    return ParseWatchEvents(p_bytes, "sampler.toml");
  };
  Require(parse(event(IN_CLOSE_WRITE, "sampler.toml")).changed_ &&
              parse(event(IN_MOVED_TO, "sampler.toml")).changed_,
          "an edit and an atomic rename");
  Require(!parse(event(IN_CLOSE_WRITE, "other.toml")).changed_ &&
              !parse(event(IN_MOVED_TO, "sampler.toml.swp")).changed_,
          "other files are ignored");
  const auto overflow = parse(event(IN_Q_OVERFLOW, ""));
  Require(overflow.changed_ && !overflow.lost_, "overflow reloads");
  for (const auto mask : {IN_IGNORED, IN_DELETE_SELF, IN_MOVE_SELF})
  {
    const auto lost = parse(event(mask, ""));
    Require(lost.changed_ && lost.lost_,
            "a lost watch reloads and is set up again");
  }
  auto two = event(IN_CLOSE_WRITE, "other");
  const auto second = event(IN_CLOSE_WRITE, "sampler.toml");
  two.insert(two.end(), second.begin(), second.end());
  Require(parse(two).changed_, "the file event after another one");
  auto cut = event(IN_CLOSE_WRITE, "other");
  cut.resize(cut.size() - 4);
  Require(parse(cut).changed_, "a cut record counts as a change");
}

// An edit after the initial read and before watch setup must be reloaded.
void TestConfigWatchStartupEdit()
{
  char root[] = "/tmp/config-startup-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "startup fixture directory");
  const auto path = std::filesystem::path{root} / "sampler.toml";
  const auto write = [&](std::string_view p_name)
  {
    std::ofstream file{path};
    file << "collector=\"127.0.0.1:9400\"\nprocess_names=[\"" << p_name
         << "\"]\n";
  };
  write("before");
  auto initial = LoadConfig(path.c_str());
  Require(initial.has_value(), "initial config loads");
  write("after");
  ConfigWatch watch{path.c_str()};
  RateLimitedLogger logger;
  Require(watch.Poll(false, Nanoseconds{0}, logger),
          "startup edit queues authoritative reload without another event");
  const auto current = LoadConfig(path.c_str());
  Require(current && current->settings_.process_names_[0] == "after",
          "authoritative read sees startup edit");
  watch.Reloaded(Nanoseconds{0});
  Require(!watch.Poll(false, 1s, logger), "startup reload completes once");
  watch.Reloaded(1s);
  Require(!watch.Poll(true, 1100ms, logger), "reload burst is rate limited");
  Require(watch.Deadline(6s) == 2s,
          "pending reload wakes before a minimum-rate sampling deadline");
  std::filesystem::remove_all(root);
}

// Reload must use the current comm even before a scan sees a rename.
void TestDiscoveryRenameBeforeReload()
{
  std::array<char, 16> original{};
  Require(::prctl(PR_GET_NAME, original.data()) == 0, "save test name");
  Require(::prctl(PR_SET_NAME, "rename-before") == 0, "initial test name");
  Config config;
  config.process_names_ = {"rename-before"};
  config.max_targets_ = 1;
  Discovery discovery;
  discovery.Configure(config);
  bool done = false;
  for (int step = 0; step < 100 && !done; ++step)
  {
    const auto result = discovery.Scan(config, Nanoseconds{step});
    Require(result.has_value(), "rename fixture scan");
    done = *result;
  }
  auto& slot = discovery.Used()[0];
  Require(done && slot.state_ == SlotState::Running, "rename fixture admitted");
  const auto identity = slot.identity_;
  const auto id = slot.id_;
  slot.reassigned_ = false;
  Require(::prctl(PR_SET_NAME, "rename-after") == 0, "rename before reload");
  config.process_names_ = {"rename-after"};
  discovery.Configure(config);
  Require(slot.state_ == SlotState::Running && slot.identity_ == identity &&
              slot.id_ == id && !slot.reassigned_ &&
              Text(slot.name_) == "rename-after",
          "rename then reload keeps the selected identity and ID");
  // The ID still names the old rule, so the collector must refuse a Remove.
  Require(discovery.Flags(0) == target_wire::kOtherRuleSelected,
          "a renamed instance is not selected by the name in its ID");
  Require(::prctl(PR_SET_NAME, original.data()) == 0, "restore test name");
}

// The design-review edit table: an instance keeps its slot, ID, and
// selection changes while any rule selects it. This process is the
// instance; its name is sampler-test.
void TestDiscoveryTransitions()
{
  const auto config =
      [](std::vector<std::string> p_names, std::vector<std::string> p_patterns)
  {
    Config result;
    result.process_names_ = std::move(p_names);
    result.process_patterns_ = std::move(p_patterns);
    result.max_targets_ = 3;
    return result;
  };
  const auto scan = [](Discovery& p_discovery, const Config& p_config)
  {
    for (int tick = 0; tick < 10'000; ++tick)
    {
      const auto done = p_discovery.Scan(p_config, Nanoseconds{tick});
      Require(done.has_value(), "scan");
      if (*done)
      {
        return;
      }
    }
    Require(false, "the pass ends");
  };
  const auto self = [](Discovery& p_discovery) -> DiscoverySlot&
  {
    for (auto& slot : p_discovery.Used())
    {
      if (slot.identity_.pid_ == ::getpid())
      {
        return slot;
      }
    }
    throw std::runtime_error("this process was not admitted");
  };
  Discovery discovery;
  const auto both = config({"sampler-test", "absent-name"}, {"sampler-t*"});
  discovery.Configure(both);
  scan(discovery, both);
  auto& slot = self(discovery);
  Require(slot.state_ == SlotState::Running &&
              std::string_view{slot.id_.data()} == "sampler-test" &&
              slot.selection_ == (target_wire::kNameSelected |
                                  target_wire::kOtherRuleSelected),
          "an exact name takes its waiting slot");
  const auto& waiting = discovery.Used()[1];
  Require(waiting.state_ == SlotState::Waiting &&
              std::string_view{waiting.id_.data()} == "absent-name",
          "a name with no process waits under its own ID");
  slot.reassigned_ = false;
  const auto pattern_only = config({}, {"sampler-t*"});
  discovery.Configure(pattern_only);
  Require(&self(discovery) == &slot && slot.state_ == SlotState::Running &&
              !slot.reassigned_ &&
              slot.selection_ == target_wire::kOtherRuleSelected,
          "removing the name keeps the instance that the pattern selects");
  Require(discovery.Used()[1].state_ == SlotState::Releasing &&
              (discovery.Flags(1) & target_wire::kReleased) != 0,
          "the removed name's waiting slot is released");
  const auto name_only = config({"sampler-test"}, {});
  discovery.Configure(name_only);
  Require(&self(discovery) == &slot && !slot.reassigned_ &&
              slot.selection_ == target_wire::kNameSelected &&
              std::ranges::count(discovery.Used(), SlotState::Waiting,
                                 &DiscoverySlot::state_) == 0,
          "adding the name keeps the instance; no second slot for it");
  discovery.End(name_only, 0);
  Require(slot.state_ == SlotState::Waiting &&
              std::string_view{slot.id_.data()} == "sampler-test",
          "an ended instance of a configured name waits under its ID");
  scan(discovery, name_only);
  Require(slot.state_ == SlotState::Running && !slot.reassigned_,
          "the next process with that name takes the same slot");
  discovery.Configure(config({}, {"zz*"}));
  Require(slot.state_ == SlotState::Releasing,
          "an instance that no rule selects is released");
  for (int tick = 0; tick < kReleaseTicks; ++tick)
  {
    Require((discovery.Flags(0) & target_wire::kReleased) != 0,
            "each release tick announces the release");
    discovery.StepRelease(0);
  }
  Require(slot.state_ == SlotState::Free, "then the slot is free");
}

// Capacity: admitted instances stay, extra matches are counted, and IDs of
// one name get suffixes. Children named disc-child match the pattern.
void TestDiscoveryCapacity()
{
  std::array<pid_t, 3> children{};
  for (auto& child : children)
  {
    child = ::fork();
    Require(child >= 0, "fork");
    if (child == 0)
    {
      // A failed check exits the test; the child must not stay.
      ::prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
      ::prctl(PR_SET_NAME, "disc-child", 0, 0, 0);
      ::pause();
      ::_exit(0);
    }
  }
  // The children set their names after fork; wait until all have.
  for (int attempt = 0; attempt < 500; ++attempt)
  {
    const auto named = std::ranges::count_if(
        children,
        [](pid_t p_child)
        {
          std::ifstream comm{std::format("/proc/{}/comm", p_child)};
          std::string name;
          std::getline(comm, name);
          return name == "disc-child";
        });
    if (named == static_cast<std::ptrdiff_t>(children.size()))
    {
      break;
    }
    ::usleep(2000);
  }
  Config config;
  config.process_patterns_ = {"disc-c*"};
  config.max_targets_ = 2;
  char root[] = "/tmp/discovery-order-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "discovery fixture directory");
  // Entry creation order deliberately differs from admission order. Numeric
  // entries still refer to real child PIDs when their comm/stat is read.
  for (auto child = children.rbegin(); child != children.rend(); ++child)
  {
    std::ofstream{std::format("{}/{}", root, *child)};
  }
  for (int index = 0; index < 1200; ++index)
  {
    std::ofstream{std::format("{}/entry-{}", root, index)};
  }
  Discovery discovery{root};
  discovery.Configure(config);
  bool done = false;
  for (int tick = 0; !done && tick < 10'000; ++tick)
  {
    const auto scanned = discovery.Scan(config, Nanoseconds{tick});
    Require(scanned.has_value(), "scan");
    done = *scanned;
    if (tick < 2)
    {
      Require(!done, "one tick cannot examine more than 512 entries");
    }
    else
    {
      Require(done, "1205 entries complete in three bounded ticks");
    }
  }
  std::filesystem::remove_all(root);
  const auto slots = discovery.Used();
  Require(std::string_view{slots[0].id_.data()} == "disc-child" &&
              std::string_view{slots[1].id_.data()} == "disc-child.2" &&
              target_wire::Ordinal(discovery.Flags(1)) == 2,
          "one name, two instances: an ID suffix and its ordinal");
  Require(slots[0].identity_.pid_ < slots[1].identity_.pid_ &&
              discovery.Excluded() == 1,
          "admission in PID order; the third match is excluded");
  for (const auto child : children)
  {
    ::kill(child, SIGKILL);
    ::waitpid(child, nullptr, 0);
  }
}

// Forks a sleeping process named p_name that ends with its parent.
pid_t SpawnNamed(const char* p_name)
{
  const pid_t child = ::fork();
  Require(child >= 0, "fork");
  if (child == 0)
  {
    ::prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
    ::prctl(PR_SET_NAME, p_name, 0, 0, 0);
    ::pause();
    ::_exit(0);
  }
  for (int attempt = 0; attempt < 500; ++attempt)
  {
    std::ifstream comm{std::format("/proc/{}/comm", child)};
    std::string name;
    std::getline(comm, name);
    if (name == p_name)
    {
      break;
    }
    ::usleep(2000);
  }
  return child;
}

// Runs scan ticks until one discovery pass ends.
void RunDiscoveryPass(Discovery& p_discovery, const Config& p_config,
                      Nanoseconds& p_now)
{
  for (int tick = 0; tick < 100; ++tick)
  {
    p_now += kDiscoveryInterval;
    const auto done = p_discovery.Scan(p_config, p_now);
    Require(done.has_value(), "scan");
    if (*done)
    {
      return;
    }
  }
  Require(false, "the pass ends");
}

DiscoverySlot* FindSlot(Discovery& p_discovery, pid_t p_pid)
{
  for (auto& slot : p_discovery.Used())
  {
    if (slot.state_ != SlotState::Free && slot.identity_.pid_ == p_pid)
    {
      return &slot;
    }
  }
  return nullptr;
}

std::ptrdiff_t CountSlots(Discovery& p_discovery, SlotState p_state)
{
  return std::ranges::count(p_discovery.Used(), p_state,
                            &DiscoverySlot::state_);
}

// A rule selects only the process whose own name it matches. Direct children
// of a selected process get no slot, on the first pass or any later one. A
// child that a rule selects itself is collected once, as its own match.
void TestDiscoveryIgnoresChildren()
{
  std::vector<pid_t> children;
  for (int index = 0; index < 12; ++index)
  {
    children.push_back(SpawnNamed("disc-kid"));
  }
  const pid_t match = SpawnNamed("other-match");
  char root[] = "/tmp/discovery-children-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "discovery fixture directory");
  const auto entry = [&root](pid_t p_pid)
  {
    std::ofstream{std::format("{}/{}", root, p_pid)};
  };
  entry(::getpid());
  entry(match);
  std::ranges::for_each(children, entry);
  Config config;
  config.process_names_ = {"sampler-test"};
  config.process_patterns_ = {"other-m*"};
  config.max_targets_ = 16;
  Nanoseconds now{0};
  Discovery discovery{root};
  discovery.Configure(config);
  for (int pass = 0; pass < 3; ++pass)
  {
    RunDiscoveryPass(discovery, config, now);
    const auto* matched = FindSlot(discovery, match);
    Require(CountSlots(discovery, SlotState::Running) == 2 &&
                FindSlot(discovery, ::getpid()) != nullptr &&
                matched != nullptr &&
                matched->selection_ == target_wire::kOtherRuleSelected &&
                discovery.Excluded() == 0,
            "only the parent and the child that a rule selects have slots");
    Require(std::ranges::none_of(children,
                                 [&discovery](pid_t p_pid)
                                 {
                                   return FindSlot(discovery, p_pid) != nullptr;
                                 }),
            "children that no rule selects get no slot");
  }
  std::filesystem::remove_all(root);
  children.push_back(match);
  for (const auto child : children)
  {
    ::kill(child, SIGKILL);
    ::waitpid(child, nullptr, 0);
  }
}

// Makes the next getdents64 on p_descriptor fail with ENOTDIR: a pipe
// takes the place of the open directory.
void BreakDirectory(int p_descriptor)
{
  int pipe_ends[2]{};
  Require(::pipe(pipe_ends) == 0, "pipe");
  Require(::dup2(pipe_ends[0], p_descriptor) == p_descriptor, "dup2");
  ::close(pipe_ends[0]);
  ::close(pipe_ends[1]);
}

// Thread 2 of process 1 in a test /proc tree. Each write replaces the text
// of a file in place, so a descriptor held open reads the new text.
class FakeThread final
{
 public:
  FakeThread()
  {
    Require(::mkdtemp(root_.data()) != nullptr, "thread fixture directory");
    std::filesystem::create_directories(Directory());
    Write("schedstat", "100 20 3\n");
    Write("status",
          "voluntary_ctxt_switches:\t4\nnonvoluntary_ctxt_switches:\t5\n");
    Write("io", "rchar: 1\nwchar: 2\n");
    Write("wchan", "do_wait\n");
  }
  ~FakeThread()
  {
    std::filesystem::remove_all(root_);
  }
  FakeThread(const FakeThread&) = delete;
  FakeThread& operator=(const FakeThread&) = delete;
  FakeThread(FakeThread&&) = delete;
  FakeThread& operator=(FakeThread&&) = delete;

  void Write(std::string_view p_name, std::string_view p_text) const
  {
    std::ofstream{Directory() / p_name} << p_text;
  }
  void WriteStat(char p_state, int p_utime) const
  {
    std::string stat = std::format("2 (worker) {}", p_state);
    for (int field = 4; field <= 52; ++field)
    {
      stat += std::format(" {}", field == 14 ? p_utime : field == 22 ? 9 : 0);
    }
    Write("stat", stat + "\n");
  }
  [[nodiscard]] const char* Root() const noexcept
  {
    return root_.c_str();
  }

 private:
  [[nodiscard]] std::filesystem::path Directory() const
  {
    return std::filesystem::path{root_} / "1/task/2";
  }
  std::string root_ = "/tmp/thread-skip-XXXXXX";
};

// The utime of the next sample, after the stat file is set to p_utime. A
// sample that shows an older utime sent its kept record.
[[nodiscard]] std::uint64_t SampledUtime(const FakeThread& p_fake,
                                         Thread& p_thread, char p_state,
                                         int p_utime, bool p_fallback = false)
{
  p_fake.WriteStat(p_state, p_utime);
  RateLimitedLogger logger;
  const auto sample = p_thread.TakeSample(1, p_fallback, logger);
  Require(sample.has_value(), "fake thread sample");
  return sample->record_.utime_;
}

// A sleeping thread whose schedstat and wchan stay the same sends its kept
// record. A change in any schedstat value, the wchan, or a kept state other
// than S brings a full read. The stat file changes before each sample, so
// utime shows which read it was.
void TestQuietThreadSkip()
{
  const FakeThread fake;
  Thread thread{2, true, fake.Root()};
  Require(SampledUtime(fake, thread, 'S', 1) == 1, "first sample: full read");
  Require(SampledUtime(fake, thread, 'S', 2) == 1,
          "a thread that did not run sends its kept record");
  // A thread alone on a core runs on with no new timeslice or run delay.
  fake.Write("schedstat", "101 20 3\n");
  Require(SampledUtime(fake, thread, 'S', 3) == 3,
          "a runtime change alone brings a full read");
  fake.Write("schedstat", "101 21 3\n");
  Require(SampledUtime(fake, thread, 'S', 4) == 4, "run delay change");
  fake.Write("schedstat", "101 21 4\n");
  Require(SampledUtime(fake, thread, 'S', 5) == 5, "timeslice change");
  Require(SampledUtime(fake, thread, 'S', 6) == 5, "kept again");
  fake.Write("wchan", "futex_wait_queue\n");
  Require(SampledUtime(fake, thread, 'S', 7) == 7, "a wchan change");
  // A woken thread that has not run yet shows wchan 0, and so does a sleeping
  // thread whose wchan is hidden.
  fake.Write("wchan", "0\n");
  Require(SampledUtime(fake, thread, 'S', 8) == 8, "wchan 0");
  Require(SampledUtime(fake, thread, 'S', 9) == 9, "wchan 0 is never kept");
  fake.Write("wchan", "do_wait\n");
  Require(SampledUtime(fake, thread, 'D', 10) == 10, "full read in state D");
  Require(SampledUtime(fake, thread, 'S', 11) == 11,
          "a kept state other than S brings a full read");
}

// Threads with files reopened each tick, status counters, or all-zero
// schedstat get a full read every tick.
void TestFullReadEveryTick()
{
  struct Case
  {
    bool keep_descriptors_;
    bool fallback_;
    std::string_view schedstat_;
    std::string_view what_;
  };
  for (const auto& test :
       {Case{false, false, "100 20 3\n", "files reopened each tick"},
        Case{true, true, "100 20 3\n", "status_fallback"},
        Case{true, false, "0 0 0\n", "all-zero schedstat"}})
  {
    const FakeThread fake;
    fake.Write("schedstat", test.schedstat_);
    Thread thread{2, test.keep_descriptors_, fake.Root()};
    Require(SampledUtime(fake, thread, 'S', 1, test.fallback_) == 1 &&
                SampledUtime(fake, thread, 'S', 2, test.fallback_) == 2,
            test.what_);
  }
}

// A thread that exits while its files are held open ends with no sample and
// no warning: the schedstat failure goes to the stat read, which finds the
// thread gone. A schedstat failure for a live thread still warns.
void TestExitedThreadIsSilent()
{
  std::atomic<int> tid{0};
  std::binary_semaphore finish{0};
  std::thread worker{[&]
                     {
                       // glibc 2.28 (AlmaLinux 8) has no gettid wrapper.
                       tid = static_cast<pid_t>(::syscall(SYS_gettid));
                       tid.notify_one();
                       finish.acquire();
                     }};
  tid.wait(0);
  Thread thread{tid.load(), true};
  RateLimitedLogger logger;
  Require(thread.TakeSample(::getpid(), false, logger).has_value() &&
              thread.TakeSample(::getpid(), false, logger).has_value(),
          "live thread samples");
  finish.release();
  worker.join();
  const auto task = std::format("/proc/self/task/{}", tid.load());
  for (int wait = 0; wait < 1000 && std::filesystem::exists(task); ++wait)
  {
    std::this_thread::sleep_for(1ms);
  }
  Require(!thread.TakeSample(::getpid(), false, logger).has_value(),
          "an exited thread has no sample");
  Require(!logger.Warned(), "an exited thread logs no warning");

  const FakeThread fake;
  std::filesystem::remove(std::filesystem::path{fake.Root()} /
                          "1/task/2/schedstat");
  fake.WriteStat('S', 1);
  Thread unreadable{2, true, fake.Root()};
  Require(
      !unreadable.TakeSample(1, false, logger).has_value() && logger.Warned(),
      "unreadable schedstat of a live thread warns");
}

// A task directory read that fails part way keeps the cached threads that it
// did not reach. A later complete scan drops the ones that ended.
void TestThreadRescanReadFailure()
{
  char root[] = "/tmp/rescan-error-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "rescan fixture directory");
  // More entries than one getdents64 buffer holds, so a read can fail after
  // some of them were returned.
  constexpr int kThreads = 600;
  for (int tid = 1; tid <= kThreads; ++tid)
  {
    std::ofstream{std::format("{}/{}", root, tid)};
  }
  DescriptorBudget budget{ThreadCache::kReservedDescriptors +
                              (kThreads + 1) * Thread::kDescriptorsPerThread,
                          0};
  ThreadCache cache{budget};
  RateLimitedLogger logger;
  {
    Directory directory{root};
    cache.Rescan(directory, logger);
  }
  Require(cache.Threads().size() == kThreads &&
              budget.kept_ == static_cast<std::size_t>(kThreads),
          "a complete scan caches every thread");
  constexpr int kEnded = 100;
  for (int tid = 1; tid <= kEnded; ++tid)
  {
    std::filesystem::remove(std::format("{}/{}", root, tid));
  }
  {
    Directory directory{root};
    Require(directory.Next().has_value(), "the first read succeeds");
    BreakDirectory(directory.Fd());
    cache.Rescan(directory, logger);
  }
  Require(cache.Threads().size() == kThreads &&
              budget.kept_ == static_cast<std::size_t>(kThreads),
          "a failed scan keeps the threads that it did not reach");
  {
    Directory directory{root};
    cache.Rescan(directory, logger);
  }
  Require(cache.Threads().size() == kThreads - kEnded &&
              budget.kept_ == static_cast<std::size_t>(kThreads - kEnded),
          "a complete scan after the failure drops the ended threads");
  cache.Clear();
  std::filesystem::remove_all(root);
}

// Caches for different targets use one descriptor count and release it.
void TestSharedDescriptorBudget()
{
  DescriptorBudget budget{
      ThreadCache::kReservedDescriptors + Thread::kDescriptorsPerThread, 0};
  ThreadCache first{budget};
  ThreadCache second{budget};
  RateLimitedLogger logger;
  first.Rescan(::getpid(), logger);
  second.Rescan(::getpid(), logger);
  Require(budget.kept_ == 1, "one shared cached thread");
  first.Clear();
  second.Clear();
  Require(budget.kept_ == 0, "clear releases the shared descriptor budget");
}

// A fixed CPU window lowers the rate, respects the minimum, and recovers.
void TestCpuBudget()
{
  CpuBudget budget{5, 1};
  for (int tick = 0; tick < 24; ++tick)
  {
    budget.Add(4ms, 200ms);
  }
  Require(budget.RateHz() == 5, "budget waits for a complete window");
  for (int tick = 0; tick < 6; ++tick)
  {
    budget.Add(4ms, 200ms);
  }
  Require(budget.RateHz() < 5 && budget.RateHz() >= 0.2,
          "over budget reduces rate");
  const auto low_rate = budget.RateHz();
  for (int tick = 0; tick < 100; ++tick)
  {
    budget.Add(100us, 200ms);
  }
  Require(budget.RateHz() > low_rate && budget.RateHz() <= 5,
          "sustained low CPU recovers");
  CpuBudget minimum{10, 0.01};
  for (int tick = 0; tick < 30; ++tick)
  {
    minimum.Add(100ms, 200ms);
  }
  Require(minimum.RateHz() == 0.2, "rate cannot go below 0.2 Hz");
  for (int tick = 0; tick < 5; ++tick)
  {
    minimum.Add(1us, 5s);
  }
  Require(minimum.RateHz() > 0.2, "old high CPU buckets expire at low rates");
  for (const auto text : {"0", "-1", "nan", "101"})
  {
    Require(!ParseConfig(std::string{"collector=127.0.0.1:9400\nprocess_names=["
                                     "\"a\"]\ncpu_budget_pct="} +
                         text),
            "invalid CPU budget is rejected");
  }
  Require(ParseConfig("collector=127.0.0.1:9400\nprocess_names=[\"a\"]")
                  ->cpu_budget_pct_ == 10,
          "default CPU budget is ten percent");
}

void TestCriticalConfig()
{
  const std::string base =
      "collector=127.0.0.1:9400\nprocess_names=[\"orders\", \"billing\"]\n";
  const auto absent = ParseConfig(base);
  Require(absent && absent->critical_names_.empty() &&
              absent->critical_extra_budget_pct_ == 5,
          "no critical names and a 5% extra budget by default");
  const auto parsed = ParseConfig(
      base + "critical_names = [\"orders\"]\ncritical_extra_budget_pct=12.5\n");
  Require(parsed &&
              parsed->critical_names_ == std::vector<std::string>{"orders"} &&
              parsed->critical_extra_budget_pct_ == 12.5,
          "critical names and extra budget parse");
  Require(ParseConfig(base + "critical_names = []\n")->critical_names_.empty(),
          "an empty critical list is the default");
  const auto unknown = ParseConfig(base + "critical_names = [\"gateway\"]\n");
  Require(!unknown && unknown.error() ==
                          "critical name \"gateway\" is not in process_names",
          "a critical name must also be a process name");
  for (const auto text :
       {"critical_names = [\"orders\", \"orders\"]", "critical_names = \"x\"",
        "critical_extra_budget_pct = -1", "critical_extra_budget_pct = 50.1",
        "critical_extra_budget_pct = nan"})
  {
    Require(!ParseConfig(base + text), text);
  }
  Require(ParseConfig(base + "critical_extra_budget_pct = 0") &&
              ParseConfig(base + "critical_extra_budget_pct = 50"),
          "extra budget limits are inclusive");

  DiscoverySlot slot;
  std::ranges::copy(std::string_view{"orders"}, slot.name_.begin());
  Require(IsCritical(*parsed, slot), "a slot named in critical_names");
  Require(!IsCritical(*absent, slot) && !IsCritical(*absent, DiscoverySlot{}),
          "no critical names: no critical slot");
}

// Runs the sampler loop against a cost model: each tick costs p_critical
// while a critical target is live, plus p_other on the ticks that serve the
// other targets. The value is the CPU percent of the last ten seconds.
double RunBudget(CpuBudget& p_budget, Nanoseconds p_duration,
                 Nanoseconds p_critical, Nanoseconds p_other,
                 bool p_critical_live, bool p_other_live)
{
  Nanoseconds simulated{0};
  Nanoseconds tail_cpu{0};
  Nanoseconds tail_elapsed{0};
  for (std::uint64_t tick = 0; simulated < p_duration; ++tick)
  {
    const auto interval = std::chrono::duration_cast<Nanoseconds>(
        std::chrono::duration<double>{1.0 / p_budget.RateHz()});
    const bool other_served = tick % p_budget.Stride() == 0;
    const auto cpu = (p_critical_live ? p_critical : Nanoseconds{0}) +
                     (p_other_live && other_served ? p_other : Nanoseconds{0});
    p_budget.Add(cpu, interval, p_critical_live, p_other_live);
    simulated += interval;
    if (simulated > p_duration - 10s)
    {
      tail_cpu += cpu;
      tail_elapsed += interval;
    }
  }
  return 100.0 * static_cast<double>(tail_cpu.count()) /
         static_cast<double>(tail_elapsed.count());
}

struct FlapResult
{
  double live_percent_ = 0;
  double live_rate_hz_ = 0;
};

// A critical target is live for p_live of each cycle of p_live + p_gone. A
// tick that finds it live costs p_cost, and a tick that does not costs
// nothing. The percent is the use over the live ticks of the last minute,
// and the rate is the one that the last live tick ran at.
FlapResult RunFlapping(CpuBudget& p_budget, Nanoseconds p_duration,
                       Nanoseconds p_live, Nanoseconds p_gone,
                       Nanoseconds p_cost)
{
  Nanoseconds simulated{0};
  Nanoseconds tail_cpu{0};
  Nanoseconds tail_elapsed{0};
  FlapResult result;
  while (simulated < p_duration)
  {
    const auto interval = std::chrono::duration_cast<Nanoseconds>(
        std::chrono::duration<double>{1.0 / p_budget.RateHz()});
    const bool live = simulated % (p_live + p_gone) < p_live;
    const auto cpu = live ? p_cost : Nanoseconds{0};
    p_budget.Add(cpu, interval, live, false);
    simulated += interval;
    if (live)
    {
      result.live_rate_hz_ = p_budget.RateHz();
      if (simulated > p_duration - 60s)
      {
        tail_cpu += cpu;
        tail_elapsed += interval;
      }
    }
  }
  result.live_percent_ = 100.0 * static_cast<double>(tail_cpu.count()) /
                         static_cast<double>(tail_elapsed.count());
  return result;
}

// A critical target that is live for less than the 5 s window, and gone for
// longer than the 5 s hold, must still be held to the ceiling. The window
// counts live critical ticks only and survives the gaps: the gaps carry no
// critical work, and the decision needs five seconds of it.
void TestCriticalFlapping()
{
  struct Pattern
  {
    Nanoseconds live_;
    Nanoseconds gone_;
  };
  for (const auto pattern :
       {Pattern{4s, 5500ms}, Pattern{1s, 6s}, Pattern{500ms, 9s},
        Pattern{4s, 4900ms}, Pattern{10s, 10s}, Pattern{4s, 30s}})
  {
    // 40 ms a tick is 40% at 10 Hz: far above the 15% ceiling.
    CpuBudget budget{10, 10, 5};
    const auto heavy =
        RunFlapping(budget, 900s, pattern.live_, pattern.gone_, 40ms);
    Require(heavy.live_rate_hz_ < 10 && heavy.live_percent_ <= 15,
            "a flapping critical target is held to the ceiling");

    // The use falls to 2%: below 60% of the ceiling, so the rate recovers.
    const auto light =
        RunFlapping(budget, 900s, pattern.live_, pattern.gone_, 2ms);
    Require(light.live_rate_hz_ == 10,
            "a flapping critical target recovers its rate");

    // The cut ran on live critical ticks only. After a lasting exit it must
    // not cut the other targets, which use 1%.
    RunBudget(budget, 90s, 0ms, 1ms, false, true);
    Require(budget.Stride() == 1 && budget.RateHz() == 10,
            "work of a flapping critical target does not cut other targets");
  }

  // Use within the ceiling changes nothing.
  CpuBudget calm{10, 10, 5};
  Require(RunFlapping(calm, 300s, 4s, 5500ms, 12ms).live_rate_hz_ == 10,
          "a flapping critical target within the ceiling keeps its rate");
}

// Budget 10%, extra 5%: the ceiling is 15% while a critical target is live.
void TestCriticalBudget()
{
  CpuBudget protect{10, 10, 5};
  auto percent = RunBudget(protect, 120s, 12ms, 5ms, true, true);
  Require(protect.RateHz() == 10 && protect.Stride() > 1,
          "above the budget, other targets slow down and a critical target "
          "keeps its full rate");
  Require(protect.RateHz() / protect.Stride() >= kMinRateHz,
          "other targets keep the minimum rate");
  Require(percent <= 15, "the total stays within the ceiling");

  for (const bool other_live : {true, false})
  {
    CpuBudget hard{10, 10, 5};
    percent = RunBudget(hard, 180s, 20ms, 5ms, true, other_live);
    Require(hard.RateHz() < 10 && percent <= 15,
            "critical work above the ceiling slows the critical target too");
  }

  // The critical target ends; the same 12% that the ceiling permitted is now
  // above the budget of the other targets.
  RunBudget(protect, 60s, 0ms, 12ms, false, true);
  Require(protect.Stride() == 1 && protect.RateHz() < 10,
          "without a live critical target the ceiling is the budget");

  CpuBudget window{10, 10, 5};
  RunBudget(window, 30s, 14ms, 0ms, true, false);
  Require(window.RateHz() == 10, "critical work within the ceiling");
  RunBudget(window, 6s, 0ms, 1ms, false, true);
  Require(window.RateHz() == 10,
          "the critical work before an exit does not slow the other targets");

  // A critical process that restarts every few seconds must not stop the
  // decisions: it is live for 3 s of each 4 s, and its work is above the
  // ceiling while it runs.
  CpuBudget crash_loop{10, 10, 5};
  Nanoseconds simulated{0};
  while (simulated < 120s)
  {
    const auto interval = std::chrono::duration_cast<Nanoseconds>(
        std::chrono::duration<double>{1.0 / crash_loop.RateHz()});
    const bool live = simulated % 4s < 3s;
    crash_loop.Add(live ? 30ms : 0ms, interval, live, false);
    simulated += interval;
  }
  Require(crash_loop.RateHz() < 10,
          "a critical target that restarts often is still held to the ceiling");
  RunBudget(crash_loop, 12s, 0ms, 0ms, false, false);
  Require(crash_loop.Stride() == 1,
          "a lasting exit returns to the budget of the other targets");

  const auto loop = [](double p_rate_hz)
  {
    return std::chrono::duration_cast<Nanoseconds>(
        std::chrono::duration<double>{1.0 / p_rate_hz});
  };
  Require(TickIntervalMs(loop(7), 35) == 5000 &&
              TickIntervalMs(loop(6), 30) == 5000 &&
              TickIntervalMs(loop(10), 1) == 100,
          "a strided tick interval is rounded after the multiply");
  Require(TickIntervalMs(loop(7), 36) == kMaxTickIntervalMs,
          "a tick interval never exceeds what the collector accepts");
}

void TestWire()
{
  ThreadStat stat{.state_ = 'S',
                  .major_faults_ = 5,
                  .utime_ = 0x0102030405060708ULL,
                  .stime_ = 9,
                  .processor_ = 0x0102};
  std::ranges::copy(std::string_view{"worker"}, stat.name_.begin());
  const auto record =
      wire::EncodeSample(0x01020304, stat, {10, 11}, IoCounters{12, 13},
                         ParseWchan("futex_do_wait"));
  RequireHex(
      wire::AsBytes(record),
      "04030201530002010807060504030201090000000000000"
      "00a000000000000000b0000000000000005000000000000000c000000000000000d00000"
      "000000000"
      "776f726b657200000000000000000000"
      "66757465785f646f5f7761697400000000000000000000000000000000000000");
  const auto missing_io =
      wire::EncodeSample(1, stat, {10, 11}, std::nullopt, WaitChannel{});
  Require(missing_io.flags_ == wire::RecordFlags::IoUnavailable,
          "unreadable io is flagged");
  const wire::Header header{.flags_ = wire::Flags::StatusFallback,
                            .chunk_ = 1,
                            .chunks_ = 3,
                            .session_ = 0x0102030405060708ULL,
                            .sequence_ = 0x090a0b0c,
                            .records_ = 1,
                            .monotonic_ns_ = 12,
                            .wall_ns_ = 13,
                            .interval_ms_ = 1000,
                            .pid_ = 0x01020304};
  RequireHex(wire::AsBytes(header),
             "544d4f4e0202010308070605040302010c0b0a09010000000c000000000000000"
             "d00000000000000e803000004030201");
}

void TestRaii()
{
  static_assert(!std::is_copy_constructible_v<FileDescriptor>);
  static_assert(std::is_nothrow_move_constructible_v<FileDescriptor>);
  static_assert(!std::is_copy_constructible_v<Thread>);
  static_assert(std::is_nothrow_move_assignable_v<Thread>);
  int closed_descriptor;
  {
    auto original = OpenReadonly("/dev/null");
    Require(static_cast<bool>(original), "open descriptor");
    closed_descriptor = original.Get();
    auto moved = std::move(original);
    Require(!original && moved.Get() == closed_descriptor,
            "move must transfer ownership");
    auto destination = OpenReadonly("/dev/null");
    const auto replaced_descriptor = destination.Get();
    destination = std::move(moved);
    Require(!moved && destination.Get() == closed_descriptor,
            "move assignment transfers ownership");
    Require(::fcntl(replaced_descriptor, F_GETFD) == -1 && errno == EBADF,
            "move assignment closes old descriptor");
  }
  Require(::fcntl(closed_descriptor, F_GETFD) == -1 && errno == EBADF,
          "destructor closes descriptor");
}

// Everything readable on p_descriptor now, without waiting. Only for a
// reading end that the test owns: it sets O_NONBLOCK.
std::string ReadAvailable(int p_descriptor)
{
  ::fcntl(p_descriptor, F_SETFL, ::fcntl(p_descriptor, F_GETFL) | O_NONBLOCK);
  std::string text;
  std::array<char, 65536> buffer{};
  for (;;)
  {
    const ssize_t length = ::read(p_descriptor, buffer.data(), buffer.size());
    if (length <= 0)
    {
      return text;
    }
    text.append(buffer.data(), static_cast<std::size_t>(length));
  }
}

bool Blocking(int p_descriptor)
{
  return (::fcntl(p_descriptor, F_GETFL) & O_NONBLOCK) == 0;
}

// A warning never waits for a reader: stderr can be a full pipe that
// another process also writes, a full socket, or a terminal that nobody
// reads (D1-1). SIGALRM ends the test if a write blocks.
// The text after the UTC timestamp that every log line starts with. The
// timestamp is checked for its shape; its value depends on the clock.
std::string_view AfterTimestamp(std::string_view p_text)
{
  constexpr std::string_view kShape = "dddd-dd-ddTdd:dd:dd.dddZ ";
  static_assert(kShape.size() == kTimestampSize);
  bool shaped = p_text.size() >= kShape.size();
  for (std::size_t index = 0; shaped && index < kShape.size(); ++index)
  {
    shaped = kShape[index] == 'd'
                 ? (p_text[index] >= '0' && p_text[index] <= '9')
                 : p_text[index] == kShape[index];
  }
  Require(shaped, "a log line starts with a UTC timestamp");
  return p_text.substr(kShape.size());
}

void TestTimestamp()
{
  const auto format = [](std::int64_t p_milliseconds)
  {
    const auto text =
        FormatTimestamp(std::chrono::milliseconds{p_milliseconds});
    return std::string{text.data(), text.size()};
  };
  Require(format(0) == "1970-01-01T00:00:00.000Z ", "the epoch");
  Require(format(1'700'000'000'123) == "2023-11-14T22:13:20.123Z ",
          "milliseconds are kept");
  Require(format(1'709'208'000'000) == "2024-02-29T12:00:00.000Z ",
          "a leap day");
  Require(format(951'868'800'000) == "2000-03-01T00:00:00.000Z ",
          "the day after a year-2000 leap day");
  Require(format(1'767'225'599'999) == "2025-12-31T23:59:59.999Z ",
          "the last millisecond of a year");
  Require(format(-5) == "1970-01-01T00:00:00.000Z ",
          "a time before the epoch gives the epoch");
}

void TestBurstLimiter()
{
  BurstLimiter limiter;
  const Nanoseconds start{1'000'000'000};
  int allowed = 0;
  for (int line = 0; line < 11; ++line)
  {
    allowed += limiter.Allow(start + std::chrono::milliseconds{line}) ? 1 : 0;
  }
  Require(allowed == 10, "10 lines in a burst pass and the 11th is dropped");
  Require(!limiter.Allow(start + 59s), "still limited before 60 s");
  Require(limiter.Allow(start + 61s), "allowed again after 60 s");
  Require(limiter.Allow(start + 61s) && limiter.Allow(start + 61s),
          "the lines of the old burst have left the window");
}

void TestLogName()
{
  const auto name = [](std::string_view p_comm, std::string_view p_exe,
                       std::string_view p_command, bool p_hidden)
  {
    process_wire::Packet packet;
    process_wire::CopyEnd(packet.exe_, p_exe);
    process_wire::CopyStart(packet.command_, p_command);
    if (p_hidden)
    {
      packet.flags_ = process_wire::Flags::ExeHidden;
    }
    return std::string{process_wire::Text(LogName(p_comm, packet))};
  };
  Require(name("logtarget", "/usr/bin/coreutils", "logtarget 60", false) ==
              "logtarget",
          "the task name, not the name of a multi-call program file");
  Require(name("", "/usr/bin/python3", "python3 app.py", false) == "python3",
          "no task name gives the base name of the program file");
  Require(name("", "/usr/bin/python3", "other", true) == "other",
          "a hidden program file gives the command name");
  Require(name("", "", "/opt/app/server --port 1", true) == "server",
          "the command name is the base name of the first word");
  Require(name("", "", "", true) == "?", "no name gives a question mark");
  Require(name("a\nb", "", "", false) == "a?b",
          "a control character in the task name cannot start a new log line");
  Require(name("", "/bin/a\nb", "", false) == "a?b",
          "a control character cannot start a new log line");
}

void TestWarningSink()
{
  ::signal(SIGPIPE, SIG_IGN);  // as the sampler's InstallSignalHandlers()
  ::alarm(20);
  {
    int pipe_ends[2]{};
    Require(::pipe(pipe_ends) == 0, "pipe");
    FileDescriptor read_end{pipe_ends[0]};
    FileDescriptor write_end{pipe_ends[1]};
    WarningSink sink{write_end.Get()};
    // Another writer fills the pipe with blocking writes during the test.
    const pid_t writer = ::fork();
    Require(writer >= 0, "fork");
    if (writer == 0)
    {
      const std::array<char, 4096> fill{};
      // write() is warn_unused_result. A (void) cast does not silence it
      // on GCC 13, and -Werror stops this file. The pipe is blocking, so a
      // full pipe waits here, which is what the parent checks. A failed
      // write must not fall into the rest of this test.
      while (::write(pipe_ends[1], fill.data(), fill.size()) >= 0)
      {
      }
      ::_exit(0);
    }
    ::usleep(100'000);
    int written = 0;
    for (int count = 0; count < 1000; ++count)
    {
      written += sink.Write("pipe full") ? 1 : 0;
    }
    Require(written == 0, "warnings to a full pipe are dropped, not waited");
    Require(Blocking(write_end.Get()), "fd 2's own flags are not changed");
    ::kill(writer, SIGKILL);
    ::waitpid(writer, nullptr, 0);
    (void)ReadAvailable(read_end.Get());
    Require(sink.Write("drained") &&
                AfterTimestamp(ReadAvailable(read_end.Get())) ==
                    "triangulator: drained\n",
            "a drained pipe takes the next warning");
    read_end.Reset();
    Require(!sink.Write("no reader"), "a pipe with no reader fails with EPIPE");
  }
  {
    int pair[2]{};
    Require(::socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0, "socketpair");
    FileDescriptor reader{pair[0]};
    FileDescriptor writer{pair[1]};
    const std::array<char, 4096> fill{};
    while (::send(writer.Get(), fill.data(), fill.size(), MSG_DONTWAIT) > 0)
    {
    }
    WarningSink sink{writer.Get()};
    Require(!sink.Write("socket full") && Blocking(writer.Get()),
            "a full socket drops the warning and keeps its flags");
  }
  {
    FileDescriptor master{::posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC)};
    Require(
        master && ::grantpt(master.Get()) == 0 && ::unlockpt(master.Get()) == 0,
        "pseudo-terminal");
    FileDescriptor terminal{
        ::open(::ptsname(master.Get()), O_WRONLY | O_NOCTTY | O_CLOEXEC)};
    Require(static_cast<bool>(terminal), "terminal end");
    WarningSink sink{terminal.Get()};
    // Nobody reads the master side, so the terminal fills up.
    bool dropped = false;
    for (int count = 0; count < 2000; ++count)
    {
      dropped = !sink.Write("terminal") || dropped;
    }
    Require(dropped && Blocking(terminal.Get()),
            "a full terminal drops warnings and keeps its flags");
  }
  {
    char path[] = "/tmp/warning-sink-XXXXXX";
    FileDescriptor file{::mkstemp(path)};
    Require(static_cast<bool>(file), "temporary file");
    ::unlink(path);
    WarningSink sink{file.Get()};
    Require(sink.Write("first") && sink.Write("second"), "file write");
    std::array<char, 1024> text{};
    const auto length = ::pread(file.Get(), text.data(), text.size(), 0);
    Require(length > 0, "file read");
    const auto first_line =
        AfterTimestamp({text.data(), static_cast<std::size_t>(length)});
    const auto second_start = first_line.find('\n') + 1;
    Require(first_line.starts_with("triangulator: first\n") &&
                AfterTimestamp(first_line.substr(second_start)) ==
                    "triangulator: second\n",
            "a regular file gets each warning at once");
    const auto before = length;
    Require(sink.Write(std::string(2000, 'x')),
            "a long message is cut, not dropped");
    const auto total = ::pread(file.Get(), text.data(), text.size(), 0);
    Require(total - before == static_cast<ssize_t>(WarningSink::kLineSize) &&
                text[static_cast<std::size_t>(total) - 1] == '\n',
            "a long line is cut to the line size and ends with a newline");
  }
  ::alarm(0);
}

void TestResourceParsing()
{
  const auto pressure = ParsePressure(
      "some avg10=1.51 avg60=2.41 avg300=1.57 total=520879556\n"
      "full avg10=0.00 avg60=0.00 avg300=0.00 total=12\n");
  Require(pressure.some_ && pressure.some_->avg10_hundredths_ == 151 &&
              pressure.some_->total_us_ == 520879556,
          "PSI some line");
  Require(pressure.full_ && pressure.full_->avg10_hundredths_ == 0 &&
              pressure.full_->total_us_ == 12,
          "PSI full line");
  const auto old_cpu =
      ParsePressure("some avg10=0.50 avg60=0.10 avg300=0.00 total=7\n");
  Require(old_cpu.some_ && !old_cpu.full_,
          "CPU without a full line (before Linux 5.13)");
  Require(!ParsePressure("some avg10=x total=1\nfull total=2\n").some_,
          "a malformed PSI line is unavailable, not zero");

  const auto limits = ParseDescriptorLimits(
      "Limit                     Soft Limit           Hard Limit           "
      "Units\nMax processes             63426                63426         "
      "       processes\nMax open files            1024                 "
      "524288               files\n");
  Require(limits && limits->soft_ == 1024 && limits->hard_ == 524288,
          "descriptor limits");
  const auto unlimited = ParseDescriptorLimits(
      "Max open files            unlimited            unlimited            "
      "files\n");
  Require(unlimited && unlimited->soft_ == resource_wire::kUnavailable,
          "an unlimited limit has no headroom to report");
  Require(!ParseDescriptorLimits("Max processes 1 1 processes\n"),
          "missing row");

  const std::string_view io =
      "rchar: 11\nwchar: 22\nsyscr: 3\nsyscw: 4\nread_bytes: 5\n"
      "write_bytes: 6\ncancelled_write_bytes: 7\n";
  auto io_summary = resource_wire::EmptySummary();
  ParseProcessIo(io, io_summary);
  Require(io_summary[Field("io_rchar")] == 11 &&
              io_summary[Field("io_wchar")] == 22 &&
              io_summary[Field("io_syscr")] == 3 &&
              io_summary[Field("io_syscw")] == 4 &&
              io_summary[Field("io_read_bytes")] == 5 &&
              io_summary[Field("io_write_bytes")] == 6 &&
              io_summary[Field("io_cancelled_write_bytes")] == 7,
          "process io single-pass parser");
  ParseProcessIo("read_bytes_extra: 1\n", io_summary);
  Require(io_summary[Field("io_read_bytes")] == resource_wire::kUnavailable,
          "a longer io key is not the key");
  Require(FindKeyValue(io, "write_bytes") == 6 &&
              !FindKeyValue("read_bytes_extra: 1\n", "read_bytes"),
          "FindKeyValue prefix check");

  const std::string_view snmp =
      "Tcp: RtoAlgorithm MaxConn ActiveOpens RetransSegs\n"
      "Tcp: 1 -1 607048 4246\n"
      "Udp: InDatagrams RcvbufErrors\nUdp: 9 1297\n";
  const std::string_view snmp6 =
      "Udp6InDatagrams                  \t10\n"
      "Udp6InErrors                     \t42\n"
      "Udp6RcvbufErrors                 \t3\n";
  const std::string_view netstat =
      "TcpExt: SyncookiesSent ListenOverflows ListenDrops\n"
      "TcpExt: 0 12 13\n"
      "IpExt: InNoRoutes\nIpExt: 5\n";
  auto net_summary = resource_wire::EmptySummary();
  ParseTableCounters(snmp, resource_counters::kSnmp, net_summary);
  Require(net_summary[Field("net_tcp_active_opens")] == 607048 &&
              net_summary[Field("net_tcp_retrans_segs")] == 4246 &&
              net_summary[Field("net_udp_in_datagrams")] == 9 &&
              net_summary[Field("net_udp_rcvbuf_errors")] == 1297 &&
              net_summary[Field("net_udp_in_errors")] ==
                  resource_wire::kUnavailable,
          "snmp single-pass counters");
  ParseSnmp6(snmp6, resource_counters::kSnmp, net_summary);
  Require(net_summary[Field("net_udp_in_datagrams")] == 19 &&
              net_summary[Field("net_udp_rcvbuf_errors")] == 1300 &&
              net_summary[Field("net_udp_in_errors")] ==
                  resource_wire::kUnavailable,
          "snmp6 adds IPv6 UDP counters only to available IPv4 values");
  // Signed value (-1) must not parse as a counter; TcpExt must not match Tcp.
  auto signed_summary = resource_wire::EmptySummary();
  ParseTableCounters(
      "Tcp: ActiveOpens\nTcp: -1\nTcpExt: ActiveOpens\nTcpExt: 9\n",
      resource_counters::kSnmp, signed_summary);
  Require(signed_summary[Field("net_tcp_active_opens")] ==
              resource_wire::kUnavailable,
          "signed counter rejected and TcpExt does not match Tcp");
  ParseTableCounters(netstat, resource_counters::kNetstat, net_summary);
  Require(net_summary[Field("net_syncookies_sent")] == 0 &&
              net_summary[Field("net_listen_overflows")] == 12 &&
              net_summary[Field("net_listen_drops")] == 13 &&
              net_summary[Field("net_tcp_rcvq_drop")] ==
                  resource_wire::kUnavailable,
          "netstat single-pass counters; missing stays unavailable");
  auto wrong_section = resource_wire::EmptySummary();
  ParseTableCounters("Tcp: ListenOverflows\nTcp: 99\n",
                     resource_counters::kNetstat, wrong_section);
  Require(wrong_section[Field("net_listen_overflows")] ==
              resource_wire::kUnavailable,
          "Tcp section does not match TcpExt");

  const std::string_view sockstat =
      "sockets: used 1214\nTCP: inuse 23 orphan 0 tw 773 alloc 49 mem 151\n"
      "UDP: inuse 12 mem 263\nUDPLITE: inuse 5 mem 99\n";
  auto sock_summary = resource_wire::EmptySummary();
  ParseSockstat(sockstat, sock_summary);
  Require(sock_summary[Field("sockstat_tcp_inuse")] == 23 &&
              sock_summary[Field("sockstat_tcp_orphan")] == 0 &&
              sock_summary[Field("sockstat_tcp_tw")] == 773 &&
              sock_summary[Field("sockstat_tcp_alloc")] == 49 &&
              sock_summary[Field("sockstat_tcp_mem")] == 151 &&
              sock_summary[Field("sockstat_udp_inuse")] == 12 &&
              sock_summary[Field("sockstat_udp_mem")] == 263,
          "sockstat single-pass values");
  ParseSockstat("UDPLITE: inuse 5 mem 99\n", sock_summary);
  Require(
      sock_summary[Field("sockstat_udp_mem")] == resource_wire::kUnavailable &&
          sock_summary[Field("sockstat_tcp_mem")] ==
              resource_wire::kUnavailable,
      "missing TCP/UDP protocols stay unavailable");

  Require(ParseCgroupPath("12:cpu:/x\n0::/system.slice/app.service\n") ==
              "/system.slice/app.service",
          "cgroup v2 path");
  Require(!ParseCgroupPath("12:cpu,cpuacct:/x\n"), "cgroup v1 only");
  const auto triple = ParseTriple("187146\t249531\t374292\n");
  Require(triple && (*triple)[2] == 374292, "tcp_mem triple");
  Require(!ParseTriple("1 2\n"), "short triple");
}

void TestMemoryCgroupAndInterfaceParsing()
{
  const std::string_view status =
      "Name:\tworker\nVmPeak:\t 9000 kB\nVmHWM:\t 2048 kB\nVmRSS:\t 1024 kB\n"
      "RssAnon:\t 512 kB\nRssFile:\t 400 kB\nRssShmem:\t 112 kB\n"
      "VmSwap:\t 0 kB\n";
  resource_wire::SummaryValues full_status = resource_wire::EmptySummary();
  ParseProcessMemory(status, full_status);
  Require(full_status[Field("rss_bytes")] == 1024 * 1024 &&
              full_status[Field("rss_anon_bytes")] == 512 * 1024 &&
              full_status[Field("rss_file_bytes")] == 400 * 1024 &&
              full_status[Field("rss_shmem_bytes")] == 112 * 1024 &&
              full_status[Field("rss_peak_bytes")] == 2048 * 1024 &&
              full_status[Field("swap_bytes")] == 0,
          "status memory lines are in bytes");
  resource_wire::SummaryValues parsed = resource_wire::EmptySummary();
  ParseProcessMemory(
      "Name:\tworker\nVmPeak:\t 9000 kB\nVmSize:\t 8000 kB\n"
      "VmData:\t 3000 kB\nVmStk:\t 132 kB\nVmExe:\t 44 kB\n"
      "VmRSS:\t 1024 kB\n",
      parsed);
  Require(parsed[Field("vm_size_bytes")] == 8000 * 1024 &&
              parsed[Field("vm_data_bytes")] == 3000 * 1024 &&
              parsed[Field("vm_stack_bytes")] == 132 * 1024 &&
              parsed[Field("vm_exe_bytes")] == 44 * 1024 &&
              parsed[Field("rss_bytes")] == 1024 * 1024 &&
              parsed[Field("swap_bytes")] == resource_wire::kUnavailable,
          "status gives the four Vm fields and RSS in one read; a missing "
          "line stays unavailable");
  resource_wire::SummaryValues host = resource_wire::EmptySummary();
  ParseHostMemory(
      "MemTotal:       16000 kB\nMemFree:         2000 kB\n"
      "MemAvailable:    9000 kB\nBuffers:          100 kB\n"
      "Cached:          5000 kB\nSwapCached:       300 kB\n"
      "SwapTotal:       4000 kB\nSwapFree:        3500 kB\n",
      host);
  Require(host[Field("host_mem_total_bytes")] == 16000 * 1024 &&
              host[Field("host_mem_available_bytes")] == 9000 * 1024 &&
              host[Field("host_mem_free_bytes")] == 2000 * 1024 &&
              host[Field("host_mem_cached_bytes")] == 5000 * 1024 &&
              host[Field("host_swap_total_bytes")] == 4000 * 1024 &&
              host[Field("host_swap_free_bytes")] == 3500 * 1024,
          "meminfo values are in bytes; SwapCached is not Cached");
  ParseHostMemory("MemTotal:\t16000 kB\n", host);
  Require(
      host[Field("host_mem_available_bytes")] == resource_wire::kUnavailable,
      "an old kernel without MemAvailable leaves it unavailable");
  ParseProcessMemory("VmRSS:\t12 MB\n", parsed);
  Require(parsed[Field("rss_bytes")] == resource_wire::kUnavailable,
          "a line that is not in kB is unavailable");
  ParseProcessMemory("Name:\tx\n", parsed);
  Require(parsed[Field("rss_bytes")] == resource_wire::kUnavailable,
          "a kernel thread has no VmRSS");
  ParseProcessMemory("VmRSSX:\t1 kB\n", parsed);
  Require(parsed[Field("rss_bytes")] == resource_wire::kUnavailable,
          "a longer key is not the key");
  Require(ParseCgroupNumber("1073741824\n") == 1073741824, "cgroup number");
  Require(!ParseCgroupNumber("max\n"), "no limit has no headroom");
  const auto quota = ParseCpuMax("50000 100000\n");
  Require(quota && quota->quota_us_ == 50000 && quota->period_us_ == 100000,
          "cpu.max quota");
  const auto unlimited = ParseCpuMax("max 100000\n");
  Require(unlimited && !unlimited->quota_us_ && unlimited->period_us_ == 100000,
          "cpu.max without a quota");
  Require(!ParseCpuMax("max\n") && !ParseCpuMax("50000 0\n"),
          "malformed cpu.max");
  Require(
      FindKeyValue("low 0\nhigh 0\nmax 7\noom 2\noom_kill 1\n", "max") == 7 &&
          FindKeyValue("low 0\nhigh 0\nmax 7\noom 2\noom_kill 1\n",
                       "oom_kill") == 1,
      "memory.events counters");

  const auto devices = ParseNetDev(
      "Inter-|   Receive                                                |  "
      "Transmit\n face |bytes    packets errs drop fifo frame compressed "
      "multicast|bytes    packets errs drop fifo colls carrier compressed\n"
      "    lo: 100 1 9 9 0 0 0 0 100 1 9 9 0 0 0 0\n"
      "  eth0: 2000 20 1 2 0 0 0 0 3000 30 3 4 0 0 0 0\n"
      "  eth1: 1 1 10 20 0 0 0 0 1 1 30 40 0 0 0 0\n");
  Require(devices && devices->rx_errors_ == 11 && devices->rx_dropped_ == 22 &&
              devices->tx_errors_ == 33 && devices->tx_dropped_ == 44,
          "interface counters skip lo and add the rest");
  Require(!ParseNetDev("    lo: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0\n"),
          "only lo has no interface counters");
  Require(!ParseNetDev("eth0: 1 2 3\n"), "a short line is unavailable");
}

resource_wire::Socket SyntheticSocket(std::uint32_t p_fd, std::uint32_t p_used)
{
  resource_wire::Socket socket;
  socket.kind_ = resource_wire::SocketKind::Tcp4;
  socket.state_ = 1;
  socket.fd_ = p_fd;
  socket.rcvbuf_ = 1000;
  socket.sndbuf_ = 1000;
  socket.rmem_alloc_ = p_used;
  return socket;
}

void TestSocketRanking()
{
  auto listener = SyntheticSocket(1, 0);
  listener.state_ = std::to_underlying(SocketState::Listen);
  listener.rx_queue_ = 3;  // pending connections
  listener.tx_queue_ = 2;  // backlog
  Require(Fullness(listener) == 1.5, "an overflowing accept queue");
  auto sender = SyntheticSocket(2, 0);
  sender.wmem_queued_ = 900;
  Require(Fullness(sender) == 0.9, "a nearly full send buffer");
  FullestSockets fullest;
  for (std::uint32_t fd = 10; fd < 40; ++fd)
  {
    fullest.Add(SyntheticSocket(fd, fd));
  }
  fullest.Add(sender);
  const auto sockets = fullest.Sorted();
  Require(fullest.Truncated(), "more than kMaxSockets are cut");
  Require(sockets.size() == resource_wire::kMaxSockets &&
              sockets.front().fd_ == 2 && sockets[1].fd_ == 39 &&
              sockets.back().fd_ == 17,
          "the fullest sockets are kept, fullest first");
  fullest.Clear();
  fullest.Add(SyntheticSocket(1, 0));
  Require(!fullest.Truncated() && fullest.Sorted().size() == 1,
          "few sockets are all kept");
}

const resource_wire::Socket* FindSocket(const ResourceSample& p_sample,
                                        int p_fd)
{
  for (const auto& socket : p_sample.sockets_)
  {
    if (socket.fd_ == static_cast<std::uint32_t>(p_fd))
    {
      return &socket;
    }
  }
  return nullptr;
}

// Samples this test process with sockets in known states: a TCP listener, an
// accepted connection with unread data, a UDP socket and a unix pair with
// unread data.
void TestResourceProbe()
{
  FileDescriptor listener{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  socklen_t length = sizeof(address);
  Require(
      ::bind(listener.Get(), reinterpret_cast<sockaddr*>(&address), length) ==
              0 &&
          ::listen(listener.Get(), 4) == 0 &&
          ::getsockname(listener.Get(), reinterpret_cast<sockaddr*>(&address),
                        &length) == 0,
      "listen on loopback");
  FileDescriptor client{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
  Require(::connect(client.Get(), reinterpret_cast<sockaddr*>(&address),
                    length) == 0,
          "connect");
  FileDescriptor server{
      ::accept4(listener.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
  const std::string payload(1000, 'x');
  Require(::send(client.Get(), payload.data(), payload.size(), 0) == 1000,
          "send");
  // Bound: sock_diag lists only UDP sockets in the kernel's UDP table.
  FileDescriptor udp{::socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0)};
  sockaddr_in udp_address{};
  udp_address.sin_family = AF_INET;
  udp_address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  Require(::bind(udp.Get(), reinterpret_cast<sockaddr*>(&udp_address),
                 sizeof(udp_address)) == 0,
          "bind UDP");
  int pair[2]{};
  Require(::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) == 0,
          "socketpair");
  FileDescriptor unix_writer{pair[0]};
  FileDescriptor unix_reader{pair[1]};
  Require(::write(unix_writer.Get(), payload.data(), 300) == 300, "unix write");
  // Wait for loopback delivery, which is asynchronous.
  for (int attempt = 0; attempt < 100; ++attempt)
  {
    int queued = 0;
    if (::ioctl(server.Get(), FIONREAD, &queued) == 0 && queued == 1000)
    {
      break;
    }
    ::usleep(10000);
  }

  ResourceProbe probe;
  HostMemoryProbe host_memory;
  host_memory.Refresh(Nanoseconds{0}, Nanoseconds{0});
  const auto sample = probe.Sample(::getpid(), host_memory);
  const auto& summary = sample.summary_;
  Require(sample.flags_ == resource_wire::Flags::None,
          "nothing hidden from the sampler's own user");
  Require(summary[Field("fd_open")] >= 6 && summary[Field("fd_sockets")] >= 6 &&
              summary[Field("fd_soft_limit")] != resource_wire::kUnavailable,
          "descriptor counts and limit");
  Require(summary[Field("tcp_sockets")] >= 3 &&
              summary[Field("tcp_listeners")] >= 1 &&
              summary[Field("tcp_rx_queue")] >= 1000 &&
              summary[Field("tcp_established")] >= 2 &&
              summary[Field("tcp_listen")] >= 1 &&
              summary[Field("udp_sockets")] >= 1 &&
              summary[Field("unix_sockets")] >= 2 &&
              summary[Field("unix_rx_queue")] >= 300,
          "socket totals");
  Require(summary[Field("sockets_matched")] >= 6 &&
              summary[Field("sockets_matched")] +
                      summary[Field("sockets_unmatched")] ==
                  summary[Field("fd_sockets")],
          "every socket descriptor is matched or counted as unmatched");
  const auto* accepted = FindSocket(sample, server.Get());
  Require(accepted != nullptr && accepted->rx_queue_ == 1000 &&
              accepted->rcvbuf_ > 0 && accepted->rmem_alloc_ > 0 &&
              accepted->local_port_ == ntohs(address.sin_port) &&
              resource_wire::HasFlag(accepted->flags_,
                                     resource_wire::SocketFlags::TcpInfo),
          "the accepted socket's unread bytes and buffer");
  const auto* listening = FindSocket(sample, listener.Get());
  Require(listening != nullptr &&
              listening->state_ == std::to_underlying(SocketState::Listen) &&
              listening->tx_queue_ == 4,
          "the listener's backlog");
  const auto* reader = FindSocket(sample, unix_reader.Get());
  Require(reader != nullptr &&
              reader->kind_ == resource_wire::SocketKind::UnixStream &&
              reader->rx_queue_ == 300,
          "the unix reader's unread bytes");
  Require(
      summary[Field("io_rchar")] != resource_wire::kUnavailable &&
          summary[Field("net_tcp_active_opens")] !=
              resource_wire::kUnavailable &&
          summary[Field("sockstat_tcp_inuse")] != resource_wire::kUnavailable,
      "process io and namespace counters");
  const auto rss = summary[Field("rss_bytes")];
  Require(rss != resource_wire::kUnavailable && rss > 0 &&
              summary[Field("rss_peak_bytes")] >= rss &&
              summary[Field("rss_anon_bytes")] <= rss,
          "process memory: peak is at least the current size");
  const auto host_total = summary[Field("host_mem_total_bytes")];
  Require(host_total != resource_wire::kUnavailable && host_total > 0 &&
              summary[Field("host_mem_available_bytes")] <= host_total &&
              summary[Field("host_swap_free_bytes")] <=
                  summary[Field("host_swap_total_bytes")],
          "host memory: available is at most the total, free swap at most "
          "the swap total");
  Require(summary[Field("vm_size_bytes")] >= rss,
          "the resource sample carries VmSize, at least the resident size");
  Require(summary[Field("net_if_rx_dropped")] == resource_wire::kUnavailable ||
              summary[Field("net_if_rx_dropped")] <
                  std::numeric_limits<std::uint64_t>::max() / 2,
          "interface counters are counters or unavailable");
  if (!sample.cgroup_.empty())
  {
    // Present on cgroup v2 hosts; the values themselves vary by host.
    Require(summary[Field("cgroup_memory_current")] !=
                    resource_wire::kUnavailable ||
                summary[Field("cgroup_pids_current")] !=
                    resource_wire::kUnavailable,
            "cgroup memory or pids is readable for our own cgroup");
  }
  // PSI is optional (CONFIG_PSI, psi=0); when present it must be sane.
  const auto some = summary[Field("host_io_some_avg10")];
  Require(some == resource_wire::kUnavailable || some <= 10000,
          "PSI avg10 is a percentage in hundredths");
}

// Exercises the shared sock_diag cache across two processes in the same
// network namespace: cache hit with per-target fds, real refresh after socket
// queue mutation, direct fallback when a target opens a new socket after the
// cached dump or swaps an unlistable one, expired dumps, moved TCP dumps,
// cross-namespace isolation, overflow/backoff/warning, and deterministic
// cycle-bucket rate stability.
void TestResourceProbeSharedSocketCache()
{
  int parent_unix[2]{};
  Require(
      ::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, parent_unix) == 0,
      "parent unix socketpair");
  FileDescriptor parent_writer{parent_unix[0]};
  FileDescriptor parent_reader{parent_unix[1]};
  const std::string parent_msg(200, 'p');
  Require(::write(parent_writer.Get(), parent_msg.data(), parent_msg.size()) ==
              static_cast<ssize_t>(parent_msg.size()),
          "parent unix write");

  int cmd_pipe[2]{};
  int reply_pipe[2]{};
  Require(
      ::pipe2(cmd_pipe, O_CLOEXEC) == 0 && ::pipe2(reply_pipe, O_CLOEXEC) == 0,
      "child control pipes");
  const pid_t child = ::fork();
  Require(child >= 0, "fork child for shared socket cache test");
  if (child == 0)
  {
    ::close(cmd_pipe[1]);
    ::close(reply_pipe[0]);
    int child_unix[2]{};
    if (::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, child_unix) != 0)
    {
      ::_exit(1);
    }
    const std::string initial(450, 'c');
    if (::write(child_unix[0], initial.data(), initial.size()) !=
        static_cast<ssize_t>(initial.size()))
    {
      ::_exit(2);
    }
    const std::uint32_t fd1 = static_cast<std::uint32_t>(child_unix[1]);
    if (::write(reply_pipe[1], &fd1, sizeof(fd1)) !=
        static_cast<ssize_t>(sizeof(fd1)))
    {
      ::_exit(3);
    }
    int extra_unix[2]{-1, -1};
    char command = 0;
    while (::read(cmd_pipe[0], &command, 1) == 1)
    {
      if (command == 'm')
      {
        // Mutate existing socket queue length so a refresh must observe growth.
        const std::string extra(300, 'm');
        if (::write(child_unix[0], extra.data(), extra.size()) !=
            static_cast<ssize_t>(extra.size()))
        {
          ::_exit(4);
        }
        const std::uint32_t ack = 1;
        static_cast<void>(::write(reply_pipe[1], &ack, sizeof(ack)));
      }
      else if (command == 'n')
      {
        // Open a brand-new socket after the parent already populated the cache.
        if (::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, extra_unix) !=
            0)
        {
          ::_exit(5);
        }
        const std::string fresh(123, 'n');
        if (::write(extra_unix[0], fresh.data(), fresh.size()) !=
            static_cast<ssize_t>(fresh.size()))
        {
          ::_exit(6);
        }
        const std::uint32_t fd2 = static_cast<std::uint32_t>(extra_unix[1]);
        static_cast<void>(::write(reply_pipe[1], &fd2, sizeof(fd2)));
      }
      else
      {
        break;
      }
    }
    ::_exit(0);
  }
  ::close(cmd_pipe[0]);
  ::close(reply_pipe[1]);
  FileDescriptor cmd_fd{cmd_pipe[1]};
  FileDescriptor reply_fd{reply_pipe[0]};
  std::uint32_t child_reader_fd = 0;
  Require(::read(reply_fd.Get(), &child_reader_fd, sizeof(child_reader_fd)) ==
              static_cast<ssize_t>(sizeof(child_reader_fd)),
          "child reports initial socket fd");

  // Room for any test host, so its other sockets never cause an overflow.
  constexpr std::size_t kRoomy = 65536;
  ResourceProbe probe{{kRoomy, kRoomy, kRoomy, kRoomy, kRoomy}};
  HostMemoryProbe host;
  host.Refresh(Nanoseconds{0}, Nanoseconds{0});
  ResourceTargetState parent_state;
  ResourceTargetState child_state;

  // Cycle 1, position 0: parent refreshes and populates the shared cache.
  const auto parent_c1 =
      probe.Sample(::getpid(), host,
                   ResourceSampleOptions{.now_ = 100s,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = true,
                                         .target_state_ = &parent_state});
  const auto dumps_after_parent = probe.SocketDiagDumps();
  Require(dumps_after_parent >= 1 && probe.SocketCacheHits() == 0,
          "first target in bucket populates cache via live sock_diag dumps");
  const auto* parent_sock_c1 = FindSocket(parent_c1, parent_reader.Get());
  Require(parent_sock_c1 != nullptr && parent_sock_c1->rx_queue_ == 200,
          "parent socket matched on populate");

  // Cycle 1, position 1: child hits cached UNIX dump with 0 new netlink dumps
  // and receives its own fd number and queue depth.
  const auto child_c1 =
      probe.Sample(child, host,
                   ResourceSampleOptions{.now_ = 100s + 200ms,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = false,
                                         .target_state_ = &child_state});
  Require(probe.SocketDiagDumps() == dumps_after_parent &&
              probe.SocketCacheHits() >= 1,
          "second target in same netns hits shared sock_diag cache");
  const auto* child_sock_c1 = FindSocket(child_c1, child_reader_fd);
  Require(child_sock_c1 != nullptr && child_sock_c1->rx_queue_ == 450 &&
              child_sock_c1->fd_ == child_reader_fd,
          "child socket matched from cache with child's own fd");
  Require(child_c1.summary_[Field("sockets_unmatched")] == 0,
          "child has zero unmatched sockets on clean cache hit");

  // Mutate both parent and child socket queues, then start cycle 2 with
  // refresh_socket_cache_ = true and verify both targets see the new queues.
  const std::string parent_more(150, 'q');
  Require(
      ::write(parent_writer.Get(), parent_more.data(), parent_more.size()) ==
          static_cast<ssize_t>(parent_more.size()),
      "mutate parent socket queue");
  const char mutate_cmd = 'm';
  std::uint32_t ack = 0;
  Require(::write(cmd_fd.Get(), &mutate_cmd, 1) == 1 &&
              ::read(reply_fd.Get(), &ack, sizeof(ack)) ==
                  static_cast<ssize_t>(sizeof(ack)),
          "child mutated its socket queue");

  const auto parent_c2 =
      probe.Sample(::getpid(), host,
                   ResourceSampleOptions{.now_ = 102s,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = true,
                                         .target_state_ = &parent_state});
  const auto dumps_after_c2_parent = probe.SocketDiagDumps();
  const auto* parent_sock_c2 = FindSocket(parent_c2, parent_reader.Get());
  Require(parent_sock_c2 != nullptr && parent_sock_c2->rx_queue_ == 350,
          "parent observes mutated queue after cache refresh");

  const auto child_c2 =
      probe.Sample(child, host,
                   ResourceSampleOptions{.now_ = 102s + 200ms,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = false,
                                         .target_state_ = &child_state});
  Require(probe.SocketDiagDumps() == dumps_after_c2_parent,
          "child hits refreshed cycle-2 cache without extra dumps");
  const auto* child_sock_c2 = FindSocket(child_c2, child_reader_fd);
  Require(child_sock_c2 != nullptr && child_sock_c2->rx_queue_ == 750,
          "child observes mutated queue from refreshed cache");

  // S1: Child opens a brand-new socket AFTER cycle 2 populated the cache.
  // Its last dump listed every socket, so an unmatched one forces an
  // immediate direct target-filtered fallback so the new socket is not hidden.
  const char new_sock_cmd = 'n';
  std::uint32_t child_new_fd = 0;
  Require(::write(cmd_fd.Get(), &new_sock_cmd, 1) == 1 &&
              ::read(reply_fd.Get(), &child_new_fd, sizeof(child_new_fd)) ==
                  static_cast<ssize_t>(sizeof(child_new_fd)),
          "child opened new socket after cached dump");
  const auto dumps_before_new = probe.SocketDiagDumps();
  const auto child_new =
      probe.Sample(child, host,
                   ResourceSampleOptions{.now_ = 102s + 400ms,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = false,
                                         .target_state_ = &child_state});
  Require(probe.SocketDiagDumps() > dumps_before_new,
          "newly opened socket triggers direct sock_diag fallback");
  const auto* found_new = FindSocket(child_new, child_new_fd);
  Require(
      found_new != nullptr && found_new->rx_queue_ == 123 &&
          child_new.summary_[Field("sockets_unmatched")] == 0,
      "newly opened socket is matched immediately, never falsely unmatched");

  // S1 + ResetSession: a target with a permanent non-listable AF_NETLINK
  // socket learns its baseline on its first fallback, then hits cache on
  // subsequent cycles.
  FileDescriptor netlink_fd{
      ::socket(AF_NETLINK, SOCK_DGRAM | SOCK_CLOEXEC, NETLINK_SOCK_DIAG)};
  Require(static_cast<bool>(netlink_fd), "open non-listable netlink socket");
  ResourceTargetState netlink_state;
  // Populate cache using child first so parent tries the cached path.
  static_cast<void>(
      probe.Sample(child, host,
                   ResourceSampleOptions{.now_ = 104s,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = true,
                                         .target_state_ = &child_state}));
  const auto dumps_before_baseline = probe.SocketDiagDumps();
  const auto parent_learn =
      probe.Sample(::getpid(), host,
                   ResourceSampleOptions{.now_ = 104s + 200ms,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = false,
                                         .target_state_ = &netlink_state});
  Require(probe.SocketDiagDumps() > dumps_before_baseline &&
              netlink_state.unlisted_.has_value() &&
              parent_learn.summary_[Field("sockets_unmatched")] >= 1,
          "first cached sample with non-listable socket establishes baseline");
  // Next cycle: child refreshes all 5 families or UNIX, then parent hits cache
  // without falling back because unmatched <= baseline.
  const auto dumps_before_reuse = probe.SocketDiagDumps();
  const auto hits_before_reuse = probe.SocketCacheHits();
  static_cast<void>(
      probe.Sample(::getpid(), host,
                   ResourceSampleOptions{.now_ = 104s + 400ms,
                                         .share_sockets_ = true,
                                         .refresh_socket_cache_ = false,
                                         .target_state_ = &netlink_state}));
  Require(probe.SocketDiagDumps() == dumps_before_reuse &&
              probe.SocketCacheHits() > hits_before_reuse,
          "steady non-listable socket matches baseline and stays on cache hit");
  // Swap the unlistable socket for a listable one after each shared dump. The
  // unmatched count stays the same, so only identities reveal the new socket.
  ResourceTargetState filler_state;
  const auto fill = [&](Nanoseconds p_now)
  {
    static_cast<void>(
        probe.Sample(::getpid(), host,
                     ResourceSampleOptions{.now_ = p_now,
                                           .share_sockets_ = true,
                                           .refresh_socket_cache_ = true,
                                           .target_state_ = &filler_state}));
  };
  const auto cached =
      [&](int p_pid, Nanoseconds p_now, ResourceTargetState& p_state)
  {
    return probe.Sample(
        p_pid, host,
        ResourceSampleOptions{
            .now_ = p_now, .share_sockets_ = true, .target_state_ = &p_state});
  };
  for (int round = 0; round < 3; ++round)
  {
    const auto start = 106s + round * 2s;
    fill(start);
    netlink_fd.Reset();
    netlink_fd =
        FileDescriptor{::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    Require(static_cast<bool>(netlink_fd), "open replacement socket");
    const auto swapped = cached(::getpid(), start + 200ms, netlink_state);
    Require(FindSocket(swapped, netlink_fd.Get()) != nullptr,
            "a socket that replaces an unmatched one is listed at once");
  }

  // A reused PID could meet state left by the process before it. That state
  // must not hide the new process's sockets.
  fill(112s);
  Require(::write(cmd_fd.Get(), &new_sock_cmd, 1) == 1 &&
              ::read(reply_fd.Get(), &child_new_fd, sizeof(child_new_fd)) ==
                  static_cast<ssize_t>(sizeof(child_new_fd)),
          "child opened a socket after the shared dump");
  const auto inherited = cached(child, 112s + 200ms, netlink_state);
  Require(FindSocket(inherited, child_new_fd) != nullptr &&
              inherited.summary_[Field("sockets_unmatched")] == 0,
          "another process's state does not hide a new socket");

  // A delayed sampler takes a new dump instead of using an expired one.
  fill(114s);
  Require(::write(cmd_fd.Get(), &mutate_cmd, 1) == 1 &&
              ::read(reply_fd.Get(), &ack, sizeof(ack)) ==
                  static_cast<ssize_t>(sizeof(ack)),
          "child mutated its queue after the shared dump");
  const auto in_time =
      cached(child, 114s + ResourceProbe::kMaxSocketCacheAge, child_state);
  const auto* in_time_socket = FindSocket(in_time, child_reader_fd);
  Require(in_time_socket != nullptr && in_time_socket->rx_queue_ == 750,
          "a dump at the age limit is still shared");
  const auto delayed =
      cached(child, 114s + 2 * ResourceProbe::kMaxSocketCacheAge, child_state);
  const auto* delayed_socket = FindSocket(delayed, child_reader_fd);
  Require(delayed_socket != nullptr && delayed_socket->rx_queue_ == 1050,
          "an expired dump is taken again");

  // The TCP dump can move between cycles when an earlier target gains or
  // loses TCP sockets. The sample whose data age moved must not carry limited
  // times, because the collector would divide them by the wrong interval.
  {
    FileDescriptor listener{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    socklen_t length = sizeof(address);
    auto* generic = reinterpret_cast<sockaddr*>(&address);
    FileDescriptor client{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    Require(::bind(listener.Get(), generic, length) == 0 &&
                ::listen(listener.Get(), 1) == 0 &&
                ::getsockname(listener.Get(), generic, &length) == 0 &&
                ::connect(client.Get(), generic, length) == 0,
            "loopback TCP connection");
    // The kernel's own answer, so a sampler that always drops the flag fails.
    tcp_info info{};
    socklen_t info_length = sizeof(info);
    Require(::getsockopt(client.Get(), IPPROTO_TCP, TCP_INFO, &info,
                         &info_length) == 0,
            "TCP_INFO");
    if (info_length >= offsetof(tcp_info, tcpi_sndbuf_limited) +
                           sizeof(info.tcpi_sndbuf_limited))
    {
      // Frozen: no time passes inside a scan. Stalled: 150 ms pass before
      // each dump, more than 1/20 of the 2 s between samples.
      const auto frozen = +[]
      {
        return Nanoseconds{0};
      };
      const auto stalled = +[]
      {
        static Nanoseconds now{0};
        now += 150ms;
        return now;
      };
      ResourceTargetState tcp_state;
      const auto sample = [&](Nanoseconds p_now, ResourceTargetState& p_state,
                              bool p_share, bool p_refresh, auto p_clock)
      {
        return probe.Sample(
            ::getpid(), host,
            ResourceSampleOptions{.now_ = p_now,
                                  .share_sockets_ = p_share,
                                  .refresh_socket_cache_ = p_refresh,
                                  .target_state_ = &p_state,
                                  .clock_ = p_clock});
      };
      const auto limited = [&](const ResourceSample& p_sample)
      {
        const auto* socket = FindSocket(p_sample, client.Get());
        Require(socket != nullptr, "TCP client socket is listed");
        return (socket->flags_ &
                std::to_underlying(resource_wire::SocketFlags::TcpLimited)) !=
               0;
      };
      // Another target dumps at p_dump; the watched one shares it at p_now.
      const auto shared =
          [&](Nanoseconds p_dump, Nanoseconds p_now, auto p_dump_clock)
      {
        static_cast<void>(
            sample(p_dump, filler_state, true, true, p_dump_clock));
        return limited(sample(p_now, tcp_state, true, false, frozen));
      };
      const auto direct = [&](Nanoseconds p_now, auto p_clock)
      {
        return limited(sample(p_now, tcp_state, false, false, p_clock));
      };
      Require(direct(120s, frozen), "the first sample has limited times");
      Require(!shared(121s + 200ms, 122s, frozen),
              "a moved dump leaves out limited times");
      Require(shared(123s + 200ms, 124s, frozen),
              "limited times return once the age is steady");
      Require(!shared(125s + 200ms, 126s, stalled),
              "a stall inside the shared scan leaves them out");
      Require(!direct(128s, frozen),
              "a direct dump after a shared one leaves them out");
      Require(direct(130s, frozen), "steady direct dumps have limited times");
      Require(!direct(132s, stalled),
              "a stall inside a direct scan leaves them out");
    }
  }
  netlink_fd.Reset();

  // Cleanup first child.
  cmd_fd.Reset();
  int status = 0;
  Require(::waitpid(child, &status, 0) == child && WIFEXITED(status) &&
              WEXITSTATUS(status) == 0,
          "same-netns child exited cleanly");

  // Cross-namespace isolation: a child in a separate network namespace must
  // NEVER read the sampler's shared socket cache.
  {
    int ns_ready[2]{};
    int ns_stop[2]{};
    Require(
        ::pipe2(ns_ready, O_CLOEXEC) == 0 && ::pipe2(ns_stop, O_CLOEXEC) == 0,
        "netns child pipes");
    const pid_t isolated = ::fork();
    Require(isolated >= 0, "fork isolated netns child");
    if (isolated == 0)
    {
      ::close(ns_ready[0]);
      ::close(ns_stop[1]);
      char result = 'o';
      if (::unshare(CLONE_NEWUSER | CLONE_NEWNET) != 0)
      {
        result = 's';
      }
      else
      {
        int sock[2]{};
        static_cast<void>(
            ::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sock));
      }
      static_cast<void>(::write(ns_ready[1], &result, 1));
      char byte = 0;
      static_cast<void>(::read(ns_stop[0], &byte, 1));
      ::_exit(0);
    }
    ::close(ns_ready[1]);
    ::close(ns_stop[0]);
    FileDescriptor ns_ready_fd{ns_ready[0]};
    FileDescriptor ns_stop_fd{ns_stop[1]};
    char ns_status = 0;
    Require(::read(ns_ready_fd.Get(), &ns_status, 1) == 1,
            "netns child reported status");
    if (ns_status == 'o')
    {
      // Populate parent cache, then sample the isolated child.
      static_cast<void>(
          probe.Sample(::getpid(), host,
                       ResourceSampleOptions{.now_ = 110s,
                                             .share_sockets_ = true,
                                             .refresh_socket_cache_ = true,
                                             .target_state_ = &parent_state}));
      const auto hits_before_iso = probe.SocketCacheHits();
      const auto dumps_before_iso = probe.SocketDiagDumps();
      const auto iso_sample =
          probe.Sample(isolated, host,
                       ResourceSampleOptions{.now_ = 110s + 200ms,
                                             .share_sockets_ = true,
                                             .refresh_socket_cache_ = false});
      Require(
          resource_wire::HasFlag(iso_sample.flags_,
                                 resource_wire::Flags::OtherNetworkNamespace),
          "isolated child flagged as OtherNetworkNamespace");
      Require(probe.SocketCacheHits() == hits_before_iso &&
                  probe.SocketDiagDumps() == dumps_before_iso &&
                  iso_sample.sockets_.empty() &&
                  iso_sample.summary_[Field("sockets_matched")] ==
                      resource_wire::kUnavailable,
              "different-netns target never reads sampler-netns socket cache");
    }
    ns_stop_fd.Reset();
    int iso_status = 0;
    Require(::waitpid(isolated, &iso_status, 0) == isolated,
            "isolated child reaped");
  }

  // S3: Cache overflow triggers direct target-filtered fallback, increments
  // overflow count, backs off for kSocketOverflowBackoff, and retries after.
  {
    int extra_pair[2]{};
    Require(
        ::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, extra_pair) == 0,
        "extra unix socketpair for overflow test");
    FileDescriptor extra_a{extra_pair[0]};
    FileDescriptor extra_b{extra_pair[1]};
    // Only UNIX can cache, so hits of small families cannot hide a mistake.
    ResourceProbe tiny_probe{{2, 0, 0, 0, 0}};
    ResourceTargetState tiny_state;
    const auto direct_ref =
        probe.Sample(::getpid(), host, ResourceSampleOptions{});
    const auto first =
        tiny_probe.Sample(::getpid(), host,
                          ResourceSampleOptions{.now_ = 200s,
                                                .share_sockets_ = true,
                                                .refresh_socket_cache_ = true,
                                                .target_state_ = &tiny_state});
    Require(tiny_probe.SocketCacheOverflows() >= 1 &&
                tiny_probe.SocketCacheHits() == 0,
            "undersized UNIX cache overflows and logs warning");
    Require(FindSocket(first, parent_reader.Get()) != nullptr &&
                first.summary_[Field("unix_sockets")] >= 4 &&
                first.summary_[Field("sockets_matched")] ==
                    direct_ref.summary_[Field("sockets_matched")] &&
                first.summary_[Field("sockets_matched")] +
                        first.summary_[Field("sockets_unmatched")] ==
                    first.summary_[Field("fd_sockets")],
            "overflowing sample matches every target socket via fallback");
    const auto overflows_after_first = tiny_probe.SocketCacheOverflows();
    // Within backoff window: skips cache population, no new overflow.
    const auto during_backoff =
        tiny_probe.Sample(::getpid(), host,
                          ResourceSampleOptions{.now_ = 200s + 1s,
                                                .share_sockets_ = true,
                                                .refresh_socket_cache_ = false,
                                                .target_state_ = &tiny_state});
    Require(tiny_probe.SocketCacheOverflows() == overflows_after_first &&
                tiny_probe.SocketCacheHits() == 0 &&
                FindSocket(during_backoff, parent_reader.Get()) != nullptr,
            "overflow backoff skips cache population while keeping matches");
    // Past kSocketOverflowBackoff: retries cache population cleanly.
    const auto after_backoff = tiny_probe.Sample(
        ::getpid(), host,
        ResourceSampleOptions{
            .now_ = 200s + ResourceProbe::kSocketOverflowBackoff + 1s,
            .share_sockets_ = true,
            .refresh_socket_cache_ = true,
            .target_state_ = &tiny_state});
    Require(tiny_probe.SocketCacheOverflows() > overflows_after_first &&
                FindSocket(after_backoff, parent_reader.Get()) != nullptr,
            "cache retries population after overflow backoff expires");
  }

  // S2: Verify deterministic cycle-bucket invalidation keeps exact 1.000x
  // dump_delta == header_delta across 4, 6, 12, and 16 targets at 1 Hz and
  // 5 Hz (including cycles stretched by a memory turn).
  for (const auto tick_ms : {200, 1000})
  {
    const auto tick = std::chrono::milliseconds{tick_ms};
    const auto resource_interval = std::chrono::seconds{2};
    const auto bucket = SocketCacheBucketSize(resource_interval, tick);
    const auto interval_ticks = IntervalTicks(resource_interval, tick);
    for (const std::size_t targets : {4u, 6u, 12u, 16u})
    {
      HeavySchedule schedule;
      std::array<std::optional<std::int64_t>, 16> prev_header_ms{};
      std::array<std::optional<std::int64_t>, 16> prev_dump_ms{};
      std::array<std::optional<std::int64_t>, 16> prev_age_ms{};
      std::optional<std::int64_t> active_dump_ms;
      std::int64_t now_ms = 0;
      std::size_t cycle = 0;
      for (int step = 0; step < 200; ++step, now_ms += tick_ms)
      {
        const bool memory_waiting = (cycle == 2 || cycle == 4);
        const auto pos = schedule.Next({.resource_targets_ = targets,
                                        .memory_waiting_ = memory_waiting,
                                        .interval_ticks_ = interval_ticks});
        if (!pos)
        {
          continue;
        }
        if (*pos == 0)
        {
          ++cycle;
        }
        if (*pos % bucket == 0)
        {
          active_dump_ms.reset();
        }
        if (!active_dump_ms)
        {
          active_dump_ms = now_ms;
        }
        const auto age_ms = now_ms - *active_dump_ms;
        Require(age_ms >= 0 && age_ms <= 1000,
                "cached socket age stays bounded within 1 s");
        if (prev_header_ms[*pos])
        {
          const auto header_delta = now_ms - *prev_header_ms[*pos];
          const auto dump_delta = *active_dump_ms - *prev_dump_ms[*pos];
          Require(age_ms == *prev_age_ms[*pos] && dump_delta == header_delta,
                  "deterministic bucket keeps exact 1.0x delta ratio");
        }
        prev_header_ms[*pos] = now_ms;
        prev_dump_ms[*pos] = *active_dump_ms;
        prev_age_ms[*pos] = age_ms;
      }
      Require(cycle >= 5, "simulated at least five heavy cycles");
    }
  }
}

}  // namespace

std::size_t OpenDescriptors()
{
  std::size_t count = 0;
  Directory directory{"/proc/self/fd"};
  for (auto entry = directory.Next(); entry && *entry; entry = directory.Next())
  {
    ++count;
  }
  return count;
}

void TestDescriptorBudget()
{
  Require(ThreadCache{10}.MaxKept() == 0,
          "a tiny limit keeps no descriptors open");
  Require(ThreadCache{ThreadCache::kReservedDescriptors +
                      2 * Thread::kDescriptorsPerThread}
                  .MaxKept() == 2,
          "budget is the limit minus the reserve, divided per thread");
  RateLimitedLogger logger;
  const int pid = ::getpid();
  Thread transient{pid, false};
  const auto before = OpenDescriptors();
  Require(transient.TakeSample(pid, false, logger).has_value(),
          "transient thread samples");
  Require(OpenDescriptors() == before,
          "a thread over the budget holds no descriptors between ticks");
  Thread kept{pid, true};
  Require(kept.TakeSample(pid, false, logger).has_value(),
          "kept thread samples");
  Require(OpenDescriptors() == before + Thread::kDescriptorsPerThread,
          "a thread within the budget keeps its files open");
  Require(RaiseDescriptorLimit() >= 64, "descriptor limit is readable");
}

// Checks the maps line parser, the joining of mappings into regions and the
// summary helpers on fixed text.
void TestMemoryParsing()
{
  using memory_wire::RegionKind;
  const auto library = ParseMapsLine(
      "7f12a000-7f12c000 r-xp 00001000 08:01 1234    /usr/lib/libc.so.6");
  Require(
      library && library->start_ == 0x7f12a000 && library->end_ == 0x7f12c000 &&
          library->kind_ == RegionKind::File &&
          library->name_ == "/usr/lib/libc.so.6" && library->permissions_ == 5,
      "file mapping");
  const auto spaced =
      ParseMapsLine("1000-2000 rw-s 00000000 00:01 7  /tmp/a b (deleted)");
  Require(spaced && spaced->name_ == "/tmp/a b (deleted)" &&
              spaced->permissions_ == 11,
          "a path keeps its spaces; shared mapping");
  const auto anonymous = ParseMapsLine("3000-4000 ---p 00000000 00:00 0");
  Require(anonymous && anonymous->kind_ == RegionKind::Anonymous &&
              anonymous->name_.empty() && anonymous->permissions_ == 0,
          "anonymous mapping without a name");
  Require(
      ParseMapsLine("5000-6000 rw-p 00000000 00:00 0  [heap]")->kind_ ==
              RegionKind::Heap &&
          ParseMapsLine("5000-6000 rw-p 00000000 00:00 0  [stack]")->kind_ ==
              RegionKind::Stack &&
          ParseMapsLine("5000-6000 r-xp 00000000 00:00 0  [vdso]")->kind_ ==
              RegionKind::Kernel &&
          ParseMapsLine("5000-6000 rw-p 00000000 00:00 0  [anon:x]")->kind_ ==
              RegionKind::Anonymous &&
          ParseMapsLine("5000-6000 rw-s 00000000 00:10 9  anon_inode:gem")
                  ->kind_ == RegionKind::Anonymous,
      "names that are not paths");
  for (const auto invalid :
       {"", "2000-1000 r--p 0 00:00 0", "1000-2000 r-p 0 00:00 0",
        "zz-2000 r--p 0 00:00 0", "1000-2000 r--p 0 00:00"})
  {
    Require(!ParseMapsLine(invalid), "invalid maps line must be rejected");
  }

  LayoutBuilder layout;
  for (const auto line : {"1000-2000 r--p 00000000 08:01 1 /usr/lib/libc.so.6",
                          "2000-3000 r-xp 00001000 08:01 1 /usr/lib/libc.so.6",
                          "3000-4000 rw-p 00002000 08:01 1 /usr/lib/libc.so.6",
                          "5000-6000 rw-p 00000000 00:00 0",
                          "6000-7000 rw-p 00000000 00:00 0  [heap]"})
  {
    layout.Add(*ParseMapsLine(line));
  }
  const auto regions = layout.Regions();
  Require(layout.VmaCount() == 5 && regions.size() == 3, "regions joined");
  Require(regions[0].start_ == 0x1000 && regions[0].end_ == 0x4000 &&
              regions[0].vma_count_ == 3 && regions[0].permissions_ == 7 &&
              std::string_view{regions[0].name_.data()} == "/usr/lib/libc.so.6",
          "adjacent mappings of one file are one region");
  Require(regions[1].kind_ == RegionKind::Anonymous &&
              regions[2].kind_ == RegionKind::Heap,
          "a gap or another kind starts a new region");
  const std::string long_path = "/" + std::string(60, 'd') + "/libname.so";
  layout.Clear();
  layout.Add(*ParseMapsLine("1000-2000 r--p 0 08:01 1 " + long_path));
  Require(std::string_view{layout.Regions()[0].name_.data()}.ends_with(
              "/libname.so") &&
              layout.Regions()[0].name_.back() == '\0',
          "a long path keeps its end");
  layout.Clear();
  const std::string common = "/a/common/path/longer/than/39/bytes/library.so";
  layout.Add(*ParseMapsLine("1000-2000 r--p 0 08:01 1 /package-A" + common));
  layout.Add(*ParseMapsLine("2000-3000 r-xp 0 08:01 2 /package-B" + common));
  Require(layout.Regions().size() == 2 &&
              layout.Regions()[0].name_ == layout.Regions()[1].name_ &&
              layout.Regions()[0].permissions_ == 1,
          "files whose sent names are equal are not joined");
  // Mappings join only when their whole names are equal. These pairs differ
  // in the tail, in one word, in the length, or only in the empty name.
  for (const auto& [first, second] :
       {std::pair{"/aaaaaaaa", "/aaaaaaab"},
        std::pair{"/aaaaaaaa", "/baaaaaaa"}, std::pair{"/lib", "/lib2"},
        std::pair{"/aaaaaaaabbbbbbbb", "/aaaaaaaabbbbbbbc"},
        std::pair{"", "/a"}})
  {
    layout.Clear();
    layout.Add(MapsLine{0x1000, 0x2000, 1, RegionKind::File, first});
    layout.Add(MapsLine{0x2000, 0x3000, 1, RegionKind::File, second});
    Require(layout.Regions().size() == 2, "different names are not joined");
    layout.Clear();
    layout.Add(MapsLine{0x1000, 0x2000, 1, RegionKind::File, first});
    layout.Add(MapsLine{0x2000, 0x3000, 1, RegionKind::File, first});
    Require(layout.Regions().size() == 1 && layout.Regions()[0].end_ == 0x3000,
            "equal names are joined");
  }
  // A region slot that held a long name has no stale bytes after a reuse.
  layout.Clear();
  layout.Add(*ParseMapsLine("1000-2000 r--p 0 08:01 1 " + long_path));
  layout.Clear();
  layout.Add(*ParseMapsLine("1000-2000 r--p 0 08:01 1 /a"));
  Require(layout.Regions()[0].name_[2] == '\0' &&
              std::string_view{layout.Regions()[0].name_.data()} == "/a",
          "a reused region slot is NUL-padded");
  for (std::size_t index = 0; index <= memory_wire::kMaxRegions; ++index)
  {
    const auto start = 0x2000 * (index + 1);
    layout.Add(MapsLine{start, start + 0x1000, 1, RegionKind::Anonymous, {}});
  }
  Require(
      layout.Truncated() && layout.Regions().size() == memory_wire::kMaxRegions,
      "regions beyond kMaxRegions are counted, not kept");

  std::string stat = "42 (a b) S";
  for (int field = 4; field <= 52; ++field)
  {
    stat += std::format(" {}", field);
  }
  Require(FindStatField(stat, 10) == 10u && FindStatField(stat, 12) == 12u &&
              !FindStatField(stat, 60),
          "stat fields by number");
  auto mem_summary = memory_wire::EmptySummary();
  ParseMemoryFaults(stat, mem_summary);
  Require(mem_summary[memory_wire::Field("minor_faults")] == 10u &&
              mem_summary[memory_wire::Field("major_faults")] == 12u,
          "memory fault single-pass parser");
  ParseMemoryFaults("42 (a b) S 4 5", mem_summary);
  Require(mem_summary[memory_wire::Field("minor_faults")] ==
                  memory_wire::kUnavailable &&
              mem_summary[memory_wire::Field("major_faults")] ==
                  memory_wire::kUnavailable,
          "truncated stat leaves faults unavailable");
  ParseMemoryStatus(
      "Name:\tworker\nVmPeak:\t 9000 kB\nVmSize:\t 8000 kB\nVmLck:\t 16 kB\n"
      "VmData:\t 3000 kB\nVmStk:\t 132 kB\nVmExe:\t 44 kB\nVmLib:\t 500 kB\n"
      "VmPTE:\t 28 kB\n",
      mem_summary);
  Require(mem_summary[memory_wire::Field("vm_peak_bytes")] == 9000 * 1024 &&
              mem_summary[memory_wire::Field("vm_size_bytes")] == 8000 * 1024 &&
              mem_summary[memory_wire::Field("vm_locked_bytes")] == 16 * 1024 &&
              mem_summary[memory_wire::Field("vm_data_bytes")] == 3000 * 1024 &&
              mem_summary[memory_wire::Field("vm_stack_bytes")] == 132 * 1024 &&
              mem_summary[memory_wire::Field("vm_exe_bytes")] == 44 * 1024 &&
              mem_summary[memory_wire::Field("vm_lib_bytes")] == 500 * 1024 &&
              mem_summary[memory_wire::Field("vm_pte_bytes")] == 28 * 1024,
          "memory status single-pass parser");
  const std::string_view limits =
      "Limit                     Soft Limit           Hard Limit           "
      "Units\n"
      "Max stack size            8388608              unlimited            "
      "bytes\n"
      "Max address space         unlimited            unlimited            "
      "bytes\n";
  ParseMemoryLimits(limits, mem_summary);
  Require(mem_summary[memory_wire::Field("stack_limit_bytes")] == 8388608 &&
              mem_summary[memory_wire::Field("address_space_limit_bytes")] ==
                  memory_wire::kUnavailable,
          "soft limits single-pass parser; unlimited is unavailable");
  ParseMemoryLimits("Max locked memory 65536 65536 bytes\n", mem_summary);
  Require(mem_summary[memory_wire::Field("stack_limit_bytes")] ==
                  memory_wire::kUnavailable &&
              mem_summary[memory_wire::Field("address_space_limit_bytes")] ==
                  memory_wire::kUnavailable,
          "missing limits stay unavailable");
}

// Samples this test process: a deadline in the past stops before the first
// read and leaves the sample for a later call, which completes it. The next
// sample of an unchanged layout leaves the regions out, and a refresh sends
// them again. This assumes the process maps nothing between the samples.
void TestMemoryProbe()
{
  using memory_wire::Field;
  MemoryProbe probe;
  probe.Start(::getpid(), false);
  Require(probe.Busy() && !probe.Continue(Nanoseconds{0}) && probe.Busy(),
          "an expired budget defers the read");
  const auto sample = probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  Require(sample.has_value() && !probe.Busy(), "the sample completes");
  Require(sample->flags_ == memory_wire::Flags::None, "no flags for self");
  Require(
      sample->summary_[Field("vma_count")] > 0 &&
          sample->summary_[Field("vma_count")] != memory_wire::kUnavailable &&
          sample->summary_[Field("maps_reads")] > 0 &&
          sample->summary_[Field("vm_size_bytes")] > 0 &&
          sample->summary_[Field("minor_faults")] !=
              memory_wire::kUnavailable &&
          sample->summary_[Field("max_map_count")] > 0,
      "summary values");
  Require(!sample->regions_.empty() &&
              std::ranges::any_of(sample->regions_,
                                  [](const memory_wire::Region& p_region)
                                  {
                                    return p_region.kind_ ==
                                           memory_wire::RegionKind::Stack;
                                  }),
          "the layout has the main stack");
  // A summary-only sample: the summary, no maps read, and no layout.
  probe.Start(::getpid(), true);
  const auto skipped = probe.Continue(Nanoseconds{0});
  Require(
      skipped && !probe.Busy() && skipped->flags_ == memory_wire::Flags::None &&
          skipped->regions_.empty() &&
          skipped->summary_[Field("vm_size_bytes")] > 0 &&
          skipped->summary_[Field("max_map_count")] > 0 &&
          skipped->summary_[Field("vma_count")] == memory_wire::kUnavailable &&
          skipped->summary_[Field("maps_reads")] == memory_wire::kUnavailable &&
          skipped->summary_[Field("maps_read_us")] == memory_wire::kUnavailable,
      "a summary-only sample reads no maps and asks for no layout");
  // TODO(PR 37 review): this check assumes the test process maps nothing
  // between the two samples. If it flakes, for example because the allocator
  // added a mapping, loosen the check or sample a target with a fixed layout.
  probe.Start(::getpid(), false);
  const auto again = probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  Require(again && again->summary_[Field("vma_count")] > 0 &&
              again->regions_.empty(),
          "an unchanged layout is not sent");
  probe.Start(::getpid(), false);
  Require(probe.Continue(Nanoseconds{0}).has_value(),
          "the next sample is summary-only");
  probe.Start(::getpid(), true);
  const auto refreshed = probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  Require(refreshed && !refreshed->regions_.empty(),
          "a refresh sends an unchanged layout again");
  probe.Reset();
  Require(probe.NextReadsMaps(), "a new session starts with a full sample");
  probe.Start(0x7fffffff, false);
  const auto missing = probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  Require(missing && memory_wire::HasFlag(missing->flags_,
                                          memory_wire::Flags::MapsHidden),
          "a missing process has no layout");
  // A summary-only sample repeats the flags of the last maps read, and a
  // reset forgets them.
  probe.Start(0x7fffffff, false);
  const auto hidden = probe.Continue(Nanoseconds{0});
  Require(hidden &&
              memory_wire::HasFlag(hidden->flags_,
                                   memory_wire::Flags::MapsHidden) &&
              hidden->summary_[Field("vma_count")] == memory_wire::kUnavailable,
          "a summary-only sample keeps the hidden flag");
  probe.Reset();
  probe.Start(::getpid(), false);
  Require(probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s).has_value(),
          "a reset restarts with a full sample");
  probe.Start(::getpid(), false);
  const auto after_reset = probe.Continue(Nanoseconds{0});
  Require(after_reset && after_reset->flags_ == memory_wire::Flags::None,
          "a reset forgets the flags");
}

// Reads maps text that the kernel does not produce, through the path seam:
// a last line without a newline, a line longer than the buffer, and a read
// error (a directory). Each sets MapsPartial and keeps the complete lines.
void TestMemoryProbePartialMaps()
{
  std::string pattern =
      (std::filesystem::temp_directory_path() / "sampler-test-XXXXXX").string();
  Require(::mkdtemp(pattern.data()) != nullptr, "mkdtemp failed");
  const std::filesystem::path directory{pattern};
  const auto sample = [&](const std::string& p_text)
  {
    const auto path = directory / "maps";
    std::ofstream{path} << p_text;
    MemoryProbe probe;
    probe.Start(::getpid(), false, path.c_str());
    return probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  };
  const auto partial = memory_wire::Flags::MapsPartial;
  const std::string line = "1000-2000 r--p 0 08:01 1 /lib/a.so\n";
  const auto complete = sample(line + line);
  Require(complete && complete->flags_ == memory_wire::Flags::None &&
              complete->summary_[memory_wire::Field("vma_count")] == 2,
          "complete maps text");
  const auto cut = sample(line + "2000-3000 r--p 0 08:01 1 /lib/b");
  Require(cut && memory_wire::HasFlag(cut->flags_, partial) &&
              cut->summary_[memory_wire::Field("vma_count")] == 1,
          "a last line without a newline is partial");
  const auto long_line = sample(line + "3000-4000 r--p 0 08:01 1 /" +
                                std::string(20000, 'x') + "\n" + line);
  Require(long_line && memory_wire::HasFlag(long_line->flags_, partial) &&
              long_line->summary_[memory_wire::Field("vma_count")] == 2,
          "a line longer than the buffer is dropped");
  MemoryProbe probe;
  probe.Start(::getpid(), false, directory.c_str());
  const auto failed = probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s);
  Require(failed && memory_wire::HasFlag(failed->flags_, partial) &&
              failed->summary_[memory_wire::Field("vma_count")] == 0,
          "a read error is partial");
  std::error_code error;
  std::filesystem::remove_all(directory, error);
}

// Checks NextDeadline, which schedules resource and memory-map samples: the
// first run and a run that fell behind count from now; a run on time keeps
// the previous deadlines' cadence.
// Status text as the kernel writes it, with an owner that differs between the
// real and effective IDs (a setuid program), a security mode and a capability
// set; then text with missing or invalid lines.
void TestProcessInfoParsing()
{
  using process_wire::Flags;
  process_wire::Packet packet;
  ParseProcessStatus(
      "Name:\tapp\nUid:\t1000\t0\t0\t0\nGid:\t100\t200\t200\t200\n"
      "NoNewPrivs:\t1\nSeccomp:\t2\nCapEff:\t0000000000003000\n"
      "Cpus_allowed_list:\t0-3,8\n",
      packet);
  Require(packet.uid_real_ == 1000 && packet.uid_effective_ == 0 &&
              packet.gid_real_ == 100 && packet.gid_effective_ == 200,
          "the real and effective IDs differ for a setuid program");
  Require(packet.no_new_privs_ == 1 && packet.seccomp_ == 2 &&
              packet.cap_effective_ == 0x3000,
          "security settings");
  Require(process_wire::Text(packet.cpus_allowed_) == "0-3,8" &&
              packet.flags_ == Flags::None,
          "allowed CPUs");

  process_wire::Packet unknown;
  ParseProcessStatus("Uid:\t1000\nSeccomp:\t9\nNoNewPrivs:\t2\nCapEff:\tzz\n",
                     unknown);
  Require(unknown.uid_real_ == process_wire::kUnavailable32 &&
              unknown.seccomp_ == process_wire::kUnavailable8 &&
              unknown.no_new_privs_ == process_wire::kUnavailable8 &&
              unknown.cap_effective_ == process_wire::kUnavailable64 &&
              unknown.gid_real_ == process_wire::kUnavailable32,
          "a missing or invalid line stays unavailable");
  Require(!FindStatusText("Uidx:\t1\n", "Uid"), "a longer key is not the key");

  process_wire::Packet cut;
  ParseProcessStatus("Cpus_allowed_list:\t" + std::string(100, '1') + "\n",
                     cut);
  Require(process_wire::HasFlag(cut.flags_, Flags::CpuListTruncated) &&
              process_wire::Text(cut.cpus_allowed_).size() ==
                  process_wire::kCpuListSize - 1,
          "a long CPU list is cut and flagged");

  const auto replaced = SplitDeleted("/usr/bin/app (deleted)");
  Require(replaced.deleted_ && replaced.path_ == "/usr/bin/app",
          "the deleted marker is removed and reported");
  Require(!SplitDeleted("/usr/bin/app").deleted_, "a normal path");

  std::array<char, 16> command{'a', 'p', 'p', '\0', '-', '-', 'x', '\0', '\0'};
  Require(JoinCommandLine(std::span{command}.first(9)) == "app --x",
          "arguments are joined by spaces; trailing NULs are dropped");
  Require(JoinCommandLine(std::span<char>{}).empty(), "no command line");

  Require(StartedWallNs(250, 100, 1000s, 100s) == 902'500'000'000,
          "start time is boot wall time plus ticks since boot");
  Require(StartedWallNs(std::numeric_limits<std::uint64_t>::max() / 4, 100,
                        1000s, 100s) != 0,
          "a large tick count does not overflow the product");
  Require(StartedWallNs(1, 0, 1000s, 100s) == 0 &&
              StartedWallNs(1, 100, 10s, 100s) == 0,
          "unusable clocks give zero");
}

// Reads this test process, whose answers are known, and a process that does
// not exist.
void TestProcessInfoProbe()
{
  using process_wire::Flags;
  const int pid = ::getpid();
  const auto target = FindTarget(pid);
  Require(target && *target, "the test process is found");
  ProcessInfoProbe probe;
  const auto before = ClockNow(CLOCK_REALTIME);
  const auto packet = probe.Read(pid, (*target)->starttime_);
  Require(packet.pid_ == static_cast<std::uint32_t>(pid) &&
              packet.process_start_ == (*target)->starttime_ &&
              packet.parent_pid_ == static_cast<std::uint32_t>(::getppid()) &&
              packet.uid_real_ == ::getuid() &&
              packet.uid_effective_ == ::geteuid() &&
              packet.gid_real_ == ::getgid(),
          "identity and owner");
  std::array<char, 4096> self{};
  const auto length = ::readlink("/proc/self/exe", self.data(), self.size());
  Require(length > 0 && process_wire::Text(packet.exe_) ==
                            std::string_view{self.data(),
                                             static_cast<std::size_t>(length)},
          "the executable path");
  Require(process_wire::Text(packet.cwd_) ==
              std::filesystem::current_path().string(),
          "the working directory");
  Require(process_wire::Text(packet.command_).find("sampler-test") !=
              std::string_view::npos,
          "the command line names the test program");
  Require(packet.flags_ == Flags::None, "nothing hidden or cut for self");
  Require(packet.oom_score_adj_ != process_wire::kUnavailableAdjust &&
              packet.cap_effective_ != process_wire::kUnavailable64 &&
              packet.seccomp_ != process_wire::kUnavailable8 &&
              process_wire::Text(packet.cpus_allowed_).size() > 0,
          "security settings and allowed CPUs were read");
  const auto started =
      Nanoseconds{static_cast<std::int64_t>(packet.started_wall_ns_)};
  Require(started > Nanoseconds{0} && started <= before &&
              before - started < std::chrono::hours{24 * 365},
          "the start time is wall-clock time in the past");

  const auto missing = probe.Read(0x7fffffff, 1);
  Require(process_wire::HasFlag(missing.flags_, Flags::ExeHidden) &&
              process_wire::HasFlag(missing.flags_, Flags::CwdHidden) &&
              missing.parent_pid_ == process_wire::kUnavailable32 &&
              missing.uid_real_ == process_wire::kUnavailable32 &&
              missing.oom_score_adj_ == process_wire::kUnavailableAdjust &&
              process_wire::Text(missing.command_).empty(),
          "a missing process has nothing but its identity");
}

void TestNextDeadline()
{
  using std::chrono::seconds;
  Require(
      NextDeadline(Nanoseconds{0}, seconds{100}, seconds{5}) == seconds{105},
      "the first run counts from now");
  Require(NextDeadline(seconds{100}, seconds{101}, seconds{5}) == seconds{105},
          "a run on time keeps the cadence");
  Require(NextDeadline(seconds{100}, seconds{99}, seconds{5}) == seconds{105},
          "a run a little early keeps the cadence");
  Require(NextDeadline(seconds{100}, seconds{112}, seconds{5}) == seconds{117},
          "a run that fell behind counts from now");
}

// Runs HeavySchedule for p_ticks ticks and returns, for each target, the
// ticks between its resource scans, and the count of memory turns.
// p_memory_waiting says whether a memory sample waits at a tick.
struct HeavyRun
{
  std::vector<std::vector<std::size_t>> gaps_;
  std::size_t memory_turns_{};
};

template <typename TWaiting>
HeavyRun RunHeavySchedule(std::size_t p_targets, std::size_t p_interval_ticks,
                          std::size_t p_ticks, TWaiting p_memory_waiting)
{
  HeavySchedule schedule;
  HeavyRun run{.gaps_ = std::vector<std::vector<std::size_t>>(p_targets)};
  std::vector<std::optional<std::size_t>> last(p_targets);
  for (std::size_t tick = 0; tick < p_ticks; ++tick)
  {
    const auto target =
        schedule.Next({.resource_targets_ = p_targets,
                       .memory_waiting_ = p_memory_waiting(tick),
                       .interval_ticks_ = p_interval_ticks});
    if (!target)
    {
      ++run.memory_turns_;
      continue;
    }
    Require(*target < p_targets, "a resource scan names a live target");
    if (last[*target])
    {
      run.gaps_[*target].push_back(tick - *last[*target]);
    }
    last[*target] = tick;
  }
  return run;
}

bool AllGapsIn(const HeavyRun& p_run, std::size_t p_low, std::size_t p_high)
{
  return std::ranges::all_of(
      p_run.gaps_,
      [&](const auto& p_gaps)
      {
        return !p_gaps.empty() && std::ranges::all_of(p_gaps,
                                                      [&](std::size_t p_gap)
                                                      {
                                                        return p_gap >= p_low &&
                                                               p_gap <= p_high;
                                                      });
      });
}

// Checks the heavy cycle at the settings of issue #225: resource gaps stay
// equal for every target count, memory waits for at most one position in a
// full cycle, and the cycle never stretches when no memory sample waits.
void TestHeavySchedule()
{
  Require(IntervalTicks(std::chrono::seconds{2}, 200ms) == 10 &&
              IntervalTicks(std::chrono::seconds{2}, 300ms) == 7 &&
              IntervalTicks(Nanoseconds{0}, 200ms) == 0,
          "the resource interval rounds up to whole ticks");
  const auto always = [](std::size_t)
  {
    return true;
  };
  const auto never = [](std::size_t)
  {
    return false;
  };
  // 16 targets at 5 Hz ask for 8 scans per second against 5: each target
  // gets one in 17 ticks (3.4 s), and memory one turn in each cycle.
  const auto full = RunHeavySchedule(16, 10, 17 * 20, always);
  Require(AllGapsIn(full, 17, 17) && full.memory_turns_ == 20,
          "16 targets get equal gaps and memory one turn per cycle");
  Require(AllGapsIn(RunHeavySchedule(16, 10, 16 * 20, never), 16, 16),
          "with no memory sample waiting the cycle is one scan per target");
  Require(AllGapsIn(RunHeavySchedule(16, 10, 400,
                                     [](std::size_t p_tick)
                                     {
                                       return p_tick % 50 < 10;
                                     }),
                    16, 17),
          "a memory sample that waits now and then adds at most one tick");
  // Capacity is left: the configured 2 s holds, and memory uses free ticks.
  const auto one = RunHeavySchedule(1, 10, 200, always);
  Require(AllGapsIn(one, 10, 10) && one.memory_turns_ == 180,
          "one target keeps the configured interval");
  Require(AllGapsIn(RunHeavySchedule(8, 10, 200, always), 10, 10),
          "eight targets keep the configured interval");
  // rate_hz = 1 and resource_interval_s = 1: memory stretches only the
  // cycles in which it waits.
  const auto slow = RunHeavySchedule(1, 1, 100,
                                     [](std::size_t p_tick)
                                     {
                                       return p_tick == 50;
                                     });
  Require(AllGapsIn(slow, 1, 2) && slow.memory_turns_ == 1,
          "a memory turn takes one extra tick only when memory waits");
  // Resources off: every tick is a memory turn.
  const auto off = RunHeavySchedule(0, 0, 10, always);
  Require(off.memory_turns_ == 10, "with resources off every tick is memory");
  // A change of the target count waits for the next cycle.
  HeavySchedule schedule;
  Require(
      schedule.Next({.resource_targets_ = 3, .interval_ticks_ = 1}) == 0 &&
          schedule.Next({.resource_targets_ = 1, .interval_ticks_ = 1}) == 1 &&
          schedule.Next({.resource_targets_ = 1, .interval_ticks_ = 1}) == 2 &&
          schedule.Next({.resource_targets_ = 1, .interval_ticks_ = 1}) == 0 &&
          schedule.Next({.resource_targets_ = 1, .interval_ticks_ = 1}) == 0,
      "a new target count applies from the next cycle");
}

std::array<wire::Record, 3> TickOf(std::uint32_t p_first,
                                   std::uint32_t p_second,
                                   std::uint32_t p_third)
{
  std::array<wire::Record, 3> records{};
  records[0].tid_ = p_first;
  records[1].tid_ = p_second;
  records[2].tid_ = p_third;
  return records;
}

// A link that stands in for /proc/self/ns/pid and names p_namespace.
std::filesystem::path PidNamespaceLink(std::string_view p_name,
                                       std::string_view p_namespace)
{
  const auto path = std::filesystem::temp_directory_path() /
                    std::format("triangulator-pidns-{}-{}", p_name,
                                static_cast<int>(::getpid()));
  std::filesystem::remove(path);
  std::filesystem::create_symlink(p_namespace, path);
  return path;
}

// The thread that faults is the first to die, so it can be missing from the
// last tick. A regular file stands in for /dev/kmsg: Watch() seeks to its end
// and Collect() reads what is appended afterwards, here one record.
void TestThreadIdsSeenBeforeTheLastTick()
{
  const auto path =
      std::filesystem::temp_directory_path() /
      std::format("triangulator-kmsg-tids-{}", static_cast<int>(::getpid()));
  std::ofstream{path, std::ios::trunc} << "6,1,1,-;old[1240]: segfault\n";
  const auto initial = PidNamespaceLink("initial", "pid:[4026531836]");
  RateLimitedLogger logger;
  KernelLog log;
  log.Watch(logger, path.c_str(), initial.c_str());
  const auto early = TickOf(1234, 1240, 1250);
  const auto last = TickOf(1234, 1250, 1260);
  log.Note(early);
  log.Note(last);
  std::ofstream{path, std::ios::app}
      << "6,2,2,-;worker[1240]: segfault at 0 ip 0 sp 0 error 6\n";
  const auto report = log.Collect({.pid_ = 1234, .starttime_ = 7}, last,
                                  Nanoseconds{1}, logger, 1s);
  std::filesystem::remove(path);
  std::filesystem::remove(initial);
  Require(report.kernel_log_ == exit_wire::KernelLog::Read &&
              report.line_count_ == 1 &&
              exit_wire::FieldText(report.lines_[0]) ==
                  "worker[1240]: segfault at 0 ip 0 sp 0 error 6",
          "a thread seen in an earlier tick, not the last, is still matched");

  // A tick full of new threads does not overflow the remembered set, and the
  // threads alive in the last tick are always kept.
  log.Watch(logger, "/nonexistent/kmsg");
  std::vector<wire::Record> first_many(wire::kMaxThreads);
  std::vector<wire::Record> second_many(wire::kMaxThreads);
  for (std::size_t index = 0; index < first_many.size(); ++index)
  {
    first_many[index].tid_ = static_cast<std::uint32_t>(10'000 + index);
    second_many[index].tid_ = static_cast<std::uint32_t>(20'000 + index);
  }
  log.Note(first_many);
  log.Note(second_many);
  const auto recent = log.Threads();
  Require(recent.size() == second_many.size() &&
              std::ranges::binary_search(recent, 20'000U) &&
              std::ranges::binary_search(recent, 20'000U + 2549),
          "when the union does not fit, the last tick's threads are kept");
  log.Watch(logger, "/nonexistent/kmsg");
  Require(log.Threads().empty(), "a new target starts with no threads");
}

// In a nested PID namespace the thread names are remembered as the IDs are:
// the worker that faults can be missing from the last tick. A regular file
// stands in for /dev/kmsg, with one record after the watch.
void TestThreadNamesSeenBeforeTheLastTick()
{
  const auto path =
      std::filesystem::temp_directory_path() /
      std::format("triangulator-kmsg-names-{}", static_cast<int>(::getpid()));
  std::ofstream{path, std::ios::trunc} << "6,1,1,-;old[1]: segfault\n";
  const auto nested = PidNamespaceLink("nested-names", "pid:[4026532221]");
  RateLimitedLogger logger;
  KernelLog log;
  log.Watch(logger, path.c_str(), nested.c_str());
  auto early = TickOf(100, 101, 102);
  std::ranges::copy(std::string_view{"app"}, early[0].comm_.begin());
  std::ranges::copy(std::string_view{"io-worker"}, early[1].comm_.begin());
  std::ranges::copy(std::string_view{"app"}, early[2].comm_.begin());
  auto last = early;
  last[1].tid_ = 103;
  last[1].comm_ = early[0].comm_;
  log.Note(early);
  log.Note(last);
  Require(log.Names().size() == 2, "each distinct name is kept once");
  std::ofstream{path, std::ios::app}
      << "6,2,2,-;io-worker[1314630]: segfault at 0 ip 0 sp 0 error 6\n";
  const auto report = log.Collect({.pid_ = 100, .starttime_ = 7}, last,
                                  Nanoseconds{1}, logger, 1s);
  std::filesystem::remove(path);
  Require(report.kernel_log_ == exit_wire::KernelLog::Read &&
              report.line_count_ == 1 &&
              exit_wire::FieldText(report.lines_[0]) ==
                  "io-worker[1314630]: segfault at 0 ip 0 sp 0 error 6",
          "a thread name seen in an earlier tick, not the last, is matched");

  // A tick with more new names than fit keeps the last tick's names.
  log.Watch(logger, "/nonexistent/kmsg", nested.c_str());
  std::array<wire::Record, ExitMessages::kMaxNames> many{};
  for (std::size_t index = 0; index < many.size(); ++index)
  {
    many[index].comm_[0] = 'n';
    many[index].comm_[1] = static_cast<char>('a' + index);
  }
  std::array<wire::Record, 1> other{};
  std::ranges::copy(std::string_view{"other"}, other[0].comm_.begin());
  log.Note(many);
  Require(log.Names().size() == ExitMessages::kMaxNames,
          "names up to the limit are kept");
  log.Note(other);
  Require(log.Names().size() == 1 && log.Names()[0] == other[0].comm_,
          "when the union does not fit, the last tick's names are kept");
  log.Watch(logger, "/nonexistent/kmsg", nested.c_str());
  std::filesystem::remove(nested);
  Require(log.Names().empty(), "a new target starts with no names");
}

// In a nested PID namespace, such as WSL2, the kernel log names the process
// by an outer PID the sampler cannot know, so messages are matched by name.
void TestNestedPidNamespace()
{
  Require(NamesTaskCalled("worker[1314630]: segfault at 0 ip 0 sp 0 error 6",
                          "worker"),
          "a segfault names the faulting thread");
  Require(NamesTaskCalled("traps: worker[1314630] trap divide error ip:7f",
                          "worker"),
          "a trap names the thread");
  Require(NamesTaskCalled("Out of memory: Killed process 1314628 (bb-mem-oom) "
                          "total-vm:1kB",
                          "bb-mem-oom"),
          "the OOM killer names the process");
  Require(NamesTaskCalled("oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/"
                          "system.slice/x.service,task=bb-mem-oom,pid=1314628,"
                          "uid=1000",
                          "bb-mem-oom"),
          "the OOM killer's summary names the process");
  Require(NamesTaskCalled("CPU: 1 PID: 1314628 Comm: Web Content Not tainted",
                          "Web Content"),
          "a name with a space matches");
  Require(
      NamesTaskCalled("INFO: task app:1240 blocked for more than 120 s", "app"),
      "a hung task names the thread");
  Require(!NamesTaskCalled("myapp[99]: segfault at 0", "app"),
          "a longer name does not match");
  Require(!NamesTaskCalled("app2[99]: segfault at 0", "app"),
          "a name with a suffix does not match");
  Require(!NamesTaskCalled("oom-kill:task=other,pid=99,uid=1000 (app)", "app"),
          "a name in parentheses without a process ID does not match");
  Require(!NamesTaskCalled("usb 1-1: app connected", "app"),
          "a name in free text does not match");
  Require(!NamesTaskCalled("app[99]: segfault", ""), "an empty name is none");

  const auto initial = PidNamespaceLink("initial", "pid:[4026531836]");
  const auto nested = PidNamespaceLink("nested", "pid:[4026532221]");
  Require(InInitialPidNamespace(initial.c_str()),
          "inode 0xEFFFFFFC is initial");
  Require(!InInitialPidNamespace(nested.c_str()), "another inode is nested");
  Require(InInitialPidNamespace("/nonexistent/ns/pid"),
          "an unreadable link keeps matching by ID");

  // The sampler sees the target as PID 1272304; the kernel names it 1314628.
  std::array<wire::Record, 2> threads{};
  threads[0].tid_ = 1272304;
  std::ranges::copy(std::string_view{"bb-mem-oom"}, threads[0].comm_.begin());
  threads[1].tid_ = 1272305;
  std::ranges::copy(std::string_view{"bb-mem-oom"}, threads[1].comm_.begin());
  const std::array<ExitMessages::ThreadName, 1> names{threads[0].comm_};
  ExitMessages messages{names};
  messages.Offer("4,2,2,-;bb-mem-oom invoked oom-killer: gfp_mask=0xcc0\n");
  messages.Offer(
      "6,3,3,-;oom-kill:constraint=CONSTRAINT_MEMCG,task=bb-mem-oom,"
      "pid=1314628,uid=1000\n");
  messages.Offer(
      "3,4,4,-;Memory cgroup out of memory: Killed process 1314628 "
      "(bb-mem-oom) total-vm:1kB\n");
  messages.Offer("6,5,5,-;other[1272304]: segfault at 0 ip 0 sp 0 error 6\n");
  exit_wire::Report report{};
  messages.CopyTo(report);
  Require(report.line_count_ == 2 &&
              exit_wire::FieldText(report.lines_[0]).starts_with("oom-kill:") &&
              exit_wire::FieldText(report.lines_[1])
                  .starts_with(
                      "Memory cgroup out of memory: Killed process 1314628"),
          "by name, the OOM kill is matched, and a message with the inner "
          "PID of another process is not");

  // A regular file stands in for /dev/kmsg, with one record after the watch.
  const auto path =
      std::filesystem::temp_directory_path() /
      std::format("triangulator-kmsg-nested-{}", static_cast<int>(::getpid()));
  const auto collect = [&](const std::filesystem::path& p_namespace)
  {
    std::ofstream{path, std::ios::trunc} << "6,1,1,-;old[1]: segfault\n";
    RateLimitedLogger logger;
    KernelLog log;
    log.Watch(logger, path.c_str(), p_namespace.c_str());
    log.Note(threads);
    std::ofstream{path, std::ios::app}
        << "3,4,4,-;Out of memory: Killed process 1314628 (bb-mem-oom)\n";
    return log.Collect({.pid_ = 1272304, .starttime_ = 7}, threads,
                       Nanoseconds{1}, logger, 1s);
  };
  const auto by_name = collect(nested);
  const auto by_id = collect(initial);
  std::filesystem::remove(path);
  std::filesystem::remove(initial);
  std::filesystem::remove(nested);
  Require(by_name.kernel_log_ == exit_wire::KernelLog::Read &&
              by_name.line_count_ == 1,
          "in a nested namespace the sampler matches by name");
  Require(
      by_id.kernel_log_ == exit_wire::KernelLog::Read && by_id.line_count_ == 0,
      "in the initial namespace the sampler matches by ID");
}

// Feeds /dev/kmsg records in the kernel's own formats to ExitMessages and
// checks which ones it keeps for the ended process (pid 1234, thread 1240).
void TestExitMessages()
{
  Require(KmsgText("6,100,5000,-;hello\n SUBSYSTEM=x\n") == "hello",
          "the text is between ';' and the first newline");
  Require(!KmsgText("no separator"), "a record without ';' has no text");

  const std::array<std::uint32_t, 2> ids{1234, 1240};
  Require(NamesTask("worker[1240]: segfault at 0 ip 0 sp 0 error 6", ids),
          "a segfault names the faulting thread in brackets");
  Require(
      NamesTask("Out of memory: Killed process 1234 (app) total-vm:1kB", ids),
      "the OOM killer names the process");
  Require(NamesTask("oom-kill:constraint=CONSTRAINT_NONE,task=app,pid=1234,"
                    "uid=1000",
                    ids),
          "pid=N names the process");
  Require(
      NamesTask("INFO: task app:1240 blocked for more than 120 seconds.", ids),
      "comm:tid names a thread");
  Require(!NamesTask("other[12345]: segfault at 1234abc", ids),
          "a longer number or a number inside a word does not match");
  Require(!NamesTask("usb 1-1: new device 10.1234 at 0x1234", ids),
          "decimals and hex do not match");
  Require(!NamesTask("other[99]: segfault at 0", ids), "other pids do not");
  Require(NamesTask("traps: worker[1240] trap divide error ip:7f sp:7e", ids),
          "a trap line names the thread in brackets");
  Require(NamesTask("CPU: 1 PID: 1234 Comm: app Not tainted", ids),
          "PID: names the process");
  Require(!NamesTask("oom-kill:constraint=CONSTRAINT_NONE,task=app,pid=99,"
                     "ppid=1234,uid=1234",
                     ids),
          "ppid= and uid= are not the task");
  Require(!NamesTask("other[99]: segfault at 1234 ip 0 sp 0 error 6", ids),
          "a fault address equal to a pid is not the task");
  Require(!NamesTask("[ 1234.5678] something happened to usb 1-1", ids),
          "a timestamp is not a task");

  std::array<wire::Record, 2> threads{};
  threads[0].tid_ = 1234;
  threads[1].tid_ = 1240;
  const std::array<std::uint32_t, 2> tids{1234, 1240};
  ExitMessages messages{1234, tids};
  messages.Offer("4,1,10,-;[   1234]  1000  1234  100  50  0  0  0 app\n");
  messages.Offer("6,2,11,-;other[99]: segfault at 0\n");
  // Numbers that merely equal the process or a thread ID: the fault address
  // of another process and a user ID.
  messages.Offer("6,2,11,-;other[99]: segfault at 1234 ip 0 sp 0 error 6\n");
  messages.Offer("6,2,11,-;other[99]: segfault at 1240 ip 0 sp 0 error 6\n");
  for (int index = 0; index < 7; ++index)
  {
    messages.Offer(
        std::format("4,{},12,-;app[1240]: trap {}\n", 3 + index, index));
  }
  messages.Offer("3,10,13,-;Out of memory: Killed process 1234 (app)\n");
  exit_wire::Report report{};
  messages.CopyTo(report);
  Require(report.line_count_ == exit_wire::kMaxLines,
          "only the newest six messages are kept");
  Require(exit_wire::FieldText(report.lines_[0]) == "app[1240]: trap 2" &&
              exit_wire::FieldText(report.lines_[5]) ==
                  "Out of memory: Killed process 1234 (app)",
          "oldest first; the OOM task table and other pids are left out");

  // A process whose PID equals another task's user ID: the OOM killer's
  // summary for pid 99 must not be taken as its own.
  const std::array<std::uint32_t, 1> user_tids{1000};
  ExitMessages other_user{1000, user_tids};
  other_user.Offer(
      "6,20,5,-;oom-kill:constraint=CONSTRAINT_NONE,task=other,pid=99,"
      "uid=1000\n");
  other_user.Offer("6,21,6,-;other[99]: segfault at 1000 ip 0 sp 0 error 6\n");
  exit_wire::Report unrelated{};
  other_user.CopyTo(unrelated);
  Require(unrelated.line_count_ == 0,
          "messages about another task are not kept for this one");

  TestThreadIdsSeenBeforeTheLastTick();
  TestThreadNamesSeenBeforeTheLastTick();
  TestNestedPidNamespace();

  RateLimitedLogger logger;
  KernelLog log;
  log.Watch(logger, "/nonexistent/kmsg");
  const auto missing = log.Collect({.pid_ = 1234, .starttime_ = 7}, threads,
                                   Nanoseconds{1}, logger);
  Require(missing.kernel_log_ == exit_wire::KernelLog::Unavailable &&
              missing.error_ == ENOENT && missing.line_count_ == 0 &&
              missing.pid_ == 1234 && missing.process_start_ == 7,
          "a missing kernel log gives a report that says so");
  // The sampler adds the two sessions after Collect(), where it knows them.
  auto with_sessions = missing;
  with_sessions.ended_session_ = 1;
  with_sessions.next_session_ = 2;
  Require(exit_wire::Decode(wire::AsBytes(with_sessions)).has_value(),
          "the report the sampler builds is valid on the wire");

  // A kernel log with a record that was written after the watch began. A
  // plain file stands in for /dev/kmsg: Watch seeks to its end.
  const auto initial = PidNamespaceLink("initial", "pid:[4026531836]");
  const auto fake_log =
      std::filesystem::temp_directory_path() /
      std::format("triangulator-kmsg-{}", static_cast<int>(::getpid()));
  const auto watch_fake_log = [&]
  {
    std::ofstream{fake_log, std::ios::trunc} << "6,1,1,-;old[1234]: segfault\n";
    log.Watch(logger, fake_log.c_str(), initial.c_str());
    log.Note(threads);
    std::ofstream{fake_log, std::ios::app}
        << "6,2,2,-;worker[1240]: segfault at 0 ip 0 sp 0 error 6\n";
  };
  watch_fake_log();
  const auto found = log.Collect({.pid_ = 1234, .starttime_ = 7}, threads,
                                 Nanoseconds{1}, logger, 1s);
  Require(found.kernel_log_ == exit_wire::KernelLog::Read &&
              found.line_count_ == 1 &&
              exit_wire::FieldText(found.lines_[0]) ==
                  "worker[1240]: segfault at 0 ip 0 sp 0 error 6",
          "only messages logged after the watch began are read");
  watch_fake_log();
  const auto cut = log.Collect({.pid_ = 1234, .starttime_ = 7}, threads,
                               Nanoseconds{1}, logger, Nanoseconds{0});
  std::filesystem::remove(fake_log);
  std::filesystem::remove(initial);
  Require(cut.kernel_log_ == exit_wire::KernelLog::Read && cut.line_count_ == 0,
          "a drain with no time left reads nothing but still reports");

  const auto self = FindTarget(::getpid());
  Require(self && *self, "the test process is found");
  const auto running = ProcessEnded(**self);
  Require(running && !*running, "a running process has not ended");
  const auto reused = ProcessEnded(
      {.pid_ = (*self)->pid_, .starttime_ = (*self)->starttime_ + 1});
  Require(reused && *reused,
          "a PID that now belongs to another process has ended");
  const auto gone = ProcessEnded({.pid_ = 0x7ffffff0, .starttime_ = 1});
  Require(gone && *gone, "a PID with no /proc entry has ended");

  // With no descriptors left, the check cannot be made. It must say so, and
  // not report that the process is still running.
  rlimit saved{};
  Require(::getrlimit(RLIMIT_NOFILE, &saved) == 0, "the limit is readable");
  rlimit low = saved;
  low.rlim_cur = std::min<rlim_t>(saved.rlim_cur, 64);
  Require(::setrlimit(RLIMIT_NOFILE, &low) == 0, "the limit can be lowered");
  std::vector<FileDescriptor> held;
  for (;;)
  {
    FileDescriptor descriptor{::open("/dev/null", O_RDONLY | O_CLOEXEC)};
    if (!descriptor)
    {
      break;
    }
    held.push_back(std::move(descriptor));
  }
  const auto exhausted = ProcessEnded(**self);
  held.clear();
  Require(::setrlimit(RLIMIT_NOFILE, &saved) == 0, "the limit is restored");
  Require(!exhausted && exhausted.error() == EMFILE,
          "running out of descriptors is an error, not an answer");
}

// Whether the kernel keeps the exit status for a pidfd after the parent
// reaps the process: PIDFD_INFO_EXIT, Linux 6.15 and later.
bool KernelKeepsExitStatus()
{
  utsname name{};
  if (::uname(&name) != 0)
  {
    return false;
  }
  std::string_view release{name.release};
  const auto major = LeadingId(release, ".");
  const auto minor = LeadingId(release.substr(release.find('.') + 1), ".-+");
  return major && minor && (*major > 6 || (*major == 6 && *minor >= 15));
}

// A child process that ends when the test writes to its pipe, so the
// sampler's watch can start while it runs. Reaps the child when it is not
// reaped by the test.
class Child final
{
 public:
  explicit Child(int p_exit_code)
  {
    std::array<int, 2> pipe_ends{};
    if (::pipe(pipe_ends.data()) != 0)
    {
      throw std::runtime_error("pipe failed");
    }
    pid_ = ::fork();
    if (pid_ == 0)
    {
      ::close(pipe_ends[1]);
      char byte = 0;
      ssize_t received = 0;
      do
      {
        received = ::read(pipe_ends[0], &byte, 1);
      } while (received < 0 && errno == EINTR);
      if (received < 0)
      {
        ::_exit(255);
      }
      ::_exit(p_exit_code);
    }
    ::close(pipe_ends[0]);
    release_.Reset(pipe_ends[1]);
    if (pid_ < 0)
    {
      throw std::runtime_error("fork failed");
    }
  }
  Child(const Child&) = delete;
  Child& operator=(const Child&) = delete;
  Child(Child&&) = delete;
  Child& operator=(Child&&) = delete;
  ~Child()
  {
    if (!reaped_)
    {
      ::kill(pid_, SIGKILL);
      Reap();
    }
  }
  [[nodiscard]] TargetIdentity Identity() const
  {
    const auto found = FindTarget(pid_);
    Require(found && *found, "the child is found");
    return **found;
  }
  void End()
  {
    release_.Reset();
  }
  // Waits until the child has ended and is a zombie, without reaping it.
  void AwaitZombie() const
  {
    siginfo_t info{};
    Require(
        ::waitid(P_PID, static_cast<id_t>(pid_), &info, WEXITED | WNOWAIT) == 0,
        "the child ends");
  }
  int Reap()
  {
    int status = 0;
    static_cast<void>(::waitpid(pid_, &status, 0));
    reaped_ = true;
    return status;
  }
  [[nodiscard]] int Pid() const
  {
    return pid_;
  }

 private:
  int pid_ = -1;
  FileDescriptor release_;
  bool reaped_ = false;
};

// Reads exit statuses of real child processes: from /proc while a zombie,
// through the pidfd once reaped, and none for a PID that was reused.
void TestExitStatus()
{
  std::string stat = "1234 (a b) c) S";
  for (int field = 4; field <= 51; ++field)
  {
    stat += std::format(" {}", field);
  }
  Require(ParseExitCode(stat + " 139") == 139,
          "field 52 is read past a name with spaces and ')'");
  Require(!ParseExitCode(stat), "a stat without field 52 has no status");
  Require(!ParseExitCode(stat + " -1") && !ParseExitCode(stat + " 65536"),
          "a value outside a wait status is not one");

  {
    Child child{3};
    ExitStatusWatch watch;
    const auto identity = child.Identity();
    watch.Watch(identity);
    child.End();
    child.AwaitZombie();
    const auto status = watch.Collect(identity);
    Require(status == child.Reap() && status == (3 << 8),
            "a zombie's status is its exit code");
  }
  {
    Child child{0};
    ExitStatusWatch watch;
    const auto identity = child.Identity();
    watch.Watch(identity);
    Require(::kill(child.Pid(), SIGKILL) == 0, "the child is killed");
    Require(child.Reap() == SIGKILL, "the child died of SIGKILL");
    const auto status = watch.Collect(identity);
    Require(KernelKeepsExitStatus() ? status == SIGKILL
                                    : (!status || status == SIGKILL),
            "a reaped process's status comes from the pidfd");
  }
  {
    Child child{0};
    ExitStatusWatch watch;
    auto identity = child.Identity();
    ++identity.starttime_;
    watch.Watch(identity);
    child.End();
    child.Reap();
    Require(!watch.Collect(identity),
            "a PID that belongs to another process is not watched");
  }
}

// The descriptor this process has open on p_path, or -1.
int OpenDescriptorOf(const std::string& p_path)
{
  for (const auto& entry : std::filesystem::directory_iterator{"/proc/self/fd"})
  {
    std::error_code error;
    if (std::filesystem::read_symlink(entry.path(), error) == p_path)
    {
      return std::stoi(entry.path().filename().string());
    }
  }
  return -1;
}

// A directory read error is not the end of the directory (PR 215, finding 1).
void TestDirectoryReadErrors()
{
  {
    Directory directory{"/proc"};
    Require(static_cast<bool>(directory), "open /proc");
    BreakDirectory(directory.Fd());
    const auto entry = directory.Next();
    Require(!entry && entry.error() == ENOTDIR, "a read error is an error");
  }
  {
    // The directory of a process that exits during the scan is gone.
    Child child{0};
    Directory directory{std::format("/proc/{}/task", child.Pid()).c_str()};
    Require(static_cast<bool>(directory), "open the child's task directory");
    child.End();
    child.Reap();
    const auto entry = directory.Next();
    Require(!entry && entry.error() == ENOENT,
            "an exited process's directory is ENOENT, not empty");
  }
  {
    Directory directory{"/proc/self/task"};
    std::size_t count = 0;
    for (auto entry = directory.Next(); entry && *entry;
         entry = directory.Next())
    {
      ++count;
    }
    Require(count >= 3, "a complete scan ends with nullopt");  // ".", ".."
  }
  // A discovery pass that fails part way admits nothing and keeps the last
  // excluded count; the next complete pass admits.
  char root[] = "/tmp/discovery-error-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "discovery fixture directory");
  std::ofstream{std::format("{}/{}", root, ::getpid())};
  // More than one tick of entries, so the pass spans two Scan() calls.
  for (std::size_t index = 0; index < 2 * kScanEntriesPerTick; ++index)
  {
    std::ofstream{std::format("{}/not-a-pid-{}", root, index)};
  }
  Config config;
  config.process_names_ = {"sampler-test"};
  config.max_targets_ = 4;
  Discovery discovery{root};
  discovery.Configure(config);
  Nanoseconds now{kDiscoveryInterval};
  const auto first = discovery.Scan(config, now);
  Require(first && !*first, "the pass is not finished after one tick");
  BreakDirectory(OpenDescriptorOf(root));
  const auto failed = discovery.Scan(config, now);
  Require(failed && !*failed && CountSlots(discovery, SlotState::Running) == 0,
          "a failed pass admits nothing");
  Nanoseconds later = now;
  RunDiscoveryPass(discovery, config, later);
  Require(FindSlot(discovery, ::getpid()) != nullptr,
          "the next complete pass admits the match");
  std::filesystem::remove_all(root);
}

// A stat line with state p_state and start time p_start.
std::string FakeStat(int p_pid, std::string_view p_name, char p_state,
                     std::uint64_t p_start)
{
  std::string stat = std::format("{} ({}) {}", p_pid, p_name, p_state);
  for (int field = 4; field <= 52; ++field)
  {
    stat += std::format(" {}", field == 22 ? p_start : 0);
  }
  return stat + "\n";
}

// A process whose stat cannot be read is neither gone nor present, so no
// exit is reported for it (PR 215, finding 3). The fake /proc is a test
// directory, so this also holds when the tests run as root.
void TestUncertainIdentity()
{
  char root[] = "/tmp/identity-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "identity fixture directory");
  const auto write = [&root](int p_pid, const std::string& p_text)
  {
    std::filesystem::create_directory(std::format("{}/{}", root, p_pid));
    std::ofstream{std::format("{}/{}/stat", root, p_pid)} << p_text;
  };
  write(10, FakeStat(10, "alive", 'S', 77));
  write(11, FakeStat(11, "zombie", 'Z', 77));
  write(12, "12 (cut");
  write(13, "");
  std::filesystem::create_directories(std::format("{}/14/stat", root));
  const auto find = [&root](int p_pid)
  {
    return FindTarget(p_pid, root);
  };
  const auto alive = find(10);
  Require(alive && *alive && (*alive)->starttime_ == 77, "a live process");
  Require(find(11) && !*find(11), "a zombie is gone");
  Require(find(99) && !*find(99), "no /proc entry: gone");
  Require(!find(12) && find(12).error() == EBADMSG,
          "an unparseable stat is uncertain");
  Require(!find(13) && find(13).error() == EIO, "an empty stat is uncertain");
  Require(!find(14) && find(14).error() == EISDIR, "a read error is uncertain");
  Require(ProcessEnded({.pid_ = 10, .starttime_ = 77}, root) ==
              std::expected<bool, int>{false},
          "a live process has not ended");
  Require(ProcessEnded({.pid_ = 10, .starttime_ = 78}, root) ==
              std::expected<bool, int>{true},
          "a reused PID has ended");
  Require(ProcessEnded({.pid_ = 99, .starttime_ = 1}, root) ==
              std::expected<bool, int>{true},
          "a missing process has ended");
  for (const int pid : {12, 13, 14})
  {
    Require(!ProcessEnded({.pid_ = pid, .starttime_ = 77}, root),
            "an uncertain read reports no exit");
  }
  std::filesystem::remove_all(root);
}

// FindTarget reads /proc/PID/task/PID/stat first to avoid the kernel's
// thread-group stat walk, and falls back to /proc/PID/stat when the main
// thread is zombie or missing (e.g. pthread_exit on the leader).
void TestFindTargetTaskFallback()
{
  char root[] = "/tmp/find-target-task-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "task fallback fixture directory");
  const auto write_file =
      [](const std::string& p_path, const std::string& p_text)
  {
    std::filesystem::create_directories(
        std::filesystem::path{p_path}.parent_path());
    std::ofstream{p_path} << p_text;
  };
  // PID 20: live task/20/stat without /20/stat proves fast path ran.
  write_file(std::format("{}/20/task/20/stat", root),
             FakeStat(20, "fast", 'S', 88));
  const auto fast = FindTarget(20, root);
  Require(fast && *fast && (*fast)->starttime_ == 88,
          "FindTarget fast path reads task/PID/stat");
  // PID 21: zombie main thread (pthread_exit) with live thread group.
  write_file(std::format("{}/21/task/21/stat", root),
             FakeStat(21, "leader", 'Z', 99));
  write_file(std::format("{}/21/stat", root), FakeStat(21, "leader", 'S', 99));
  const auto leader_exited = FindTarget(21, root);
  Require(leader_exited && *leader_exited && (*leader_exited)->starttime_ == 99,
          "FindTarget falls back to /proc/PID/stat when main thread is zombie");
  // PID 22: both main thread and thread group are zombie -> gone.
  write_file(std::format("{}/22/task/22/stat", root),
             FakeStat(22, "dead", 'Z', 55));
  write_file(std::format("{}/22/stat", root), FakeStat(22, "dead", 'Z', 55));
  const auto dead = FindTarget(22, root);
  Require(dead && !*dead, "zombie process is gone");
  std::filesystem::remove_all(root);
}

// One shared MemoryProbe must isolate per-target MemoryTargetState across
// targets and across Cancel().
void TestSharedMemoryStateIsolation()
{
  const int pid = ::getpid();
  MemoryProbe probe;
  MemoryTargetState first;
  MemoryTargetState second;
  probe.Start(pid, false, first);
  const auto first_full =
      probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s, first);
  Require(first_full && !first_full->regions_.empty() &&
              !first.next_reads_maps_ && second.next_reads_maps_,
          "first target full read flips only its own state");
  probe.Start(pid, false, second);
  const auto second_full =
      probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s, second);
  Require(
      second_full && !second_full->regions_.empty() && !second.next_reads_maps_,
      "second target full read succeeds on the same probe");
  // Start a deferred scan on first (summary-only), then cancel and verify
  // second's state and next scan stay intact.
  probe.Start(pid, false, first);
  probe.Cancel();
  Require(!probe.Busy() && first.next_reads_maps_,
          "cancel clears busy flag on shared probe");
  probe.Start(pid, false, second);
  const auto second_summary =
      probe.Continue(ClockNow(CLOCK_MONOTONIC) + 10s, second);
  Require(second_summary && second_summary->regions_.empty() &&
              second.next_reads_maps_,
          "second target alternates cleanly after cancel on first");
}

// KernelLog::Note skips TID sort/merge when no threads were added, while
// still tracking thread renames in a nested PID namespace.
void TestKernelLogNoteSkipAndNestedNames()
{
  KernelLogScratch scratch;
  KernelLog log;
  RateLimitedLogger logger;
  char root[] = "/tmp/klog-note-XXXXXX";
  Require(::mkdtemp(root) != nullptr, "klog fixture directory");
  const auto kmsg = std::format("{}/kmsg", root);
  const auto ns_link = std::format("{}/pidns", root);
  std::ofstream{kmsg} << "";
  std::filesystem::create_symlink("pid:[4026531836]", ns_link);
  log.Watch(logger, kmsg.c_str(), ns_link.c_str());
  std::array<wire::Record, 2> records{};
  records[0].tid_ = 10;
  records[1].tid_ = 20;
  log.Note(records, scratch, true);
  Require(log.Threads().size() == 2, "initial TIDs recorded");
  records[0].tid_ = 99;
  log.Note(std::span{records}.first(1), scratch, false);
  Require(log.Threads().size() == 2 && log.Threads()[0] == 10 &&
              log.Threads()[1] == 20,
          "steady tick skips sort/merge when no threads were added");
  log.Note(std::span{records}.first(1), scratch, true, 1);
  Require(log.Threads().size() == 3 && log.Threads()[2] == 99,
          "added thread is merged");

  // Failed first TakeSample() regression: tick 1 adds a thread (added=true)
  // but samples only 2 of 3 cached threads; tick 2 has added=false with all 3
  // records, and production KernelLog::Note() must still merge TID 77.
  records[0].tid_ = 10;
  records[1].tid_ = 20;
  log.Note(records, scratch, true, 3);
  Require(!std::ranges::binary_search(log.Threads(), 77u),
          "TID 77 was absent from tick 1 records");
  std::array<wire::Record, 3> tick2{};
  tick2[0].tid_ = 10;
  tick2[1].tid_ = 20;
  tick2[2].tid_ = 77;
  log.Note(tick2, scratch, false, 3);
  Require(
      std::ranges::binary_search(log.Threads(), 77u),
      "KernelLog::Note keeps merge pending until all cached threads sample");
  // Once all cached threads sampled, a subsequent steady tick skips merging.
  tick2[0].tid_ = 88;
  log.Note(std::span{tick2}.first(1), scratch, false, 1);
  Require(!std::ranges::binary_search(log.Threads(), 88u),
          "steady tick skips merge once pending dirty flag cleared");

  // Nested PID namespace: renames still register even when no thread was added.
  const auto nested_link = std::format("{}/pidns_nested", root);
  std::filesystem::create_symlink("pid:[4026532999]", nested_link);
  log.Watch(logger, kmsg.c_str(), nested_link.c_str());
  wire::Record renamed{};
  renamed.tid_ = 10;
  std::ranges::copy(std::string_view{"alpha"}, renamed.comm_.begin());
  log.Note(std::span{&renamed, 1}, scratch, true);
  renamed.comm_ = {};
  std::ranges::copy(std::string_view{"beta"}, renamed.comm_.begin());
  log.Note(std::span{&renamed, 1}, scratch, false);
  Require(log.Names().size() == 2,
          "nested namespace still tracks renamed threads on steady ticks");
  std::filesystem::remove_all(root);
}

// ParseHex fast-path (<=16 digits) and fallback (>16 digits) plus raw-wchan
// prefix/suffix edge cases.
void TestParseHexAndWchanEdgeCases()
{
  Require(ParseHex("0") == 0 &&
              ParseHex("0xffffffffffffffff") ==
                  std::numeric_limits<std::uint64_t>::max() &&
              ParseHex("0XAbCdEf0123456789") == 0xABCDEF0123456789ULL &&
              ParseHex("00000000000000001") == 1 &&
              !ParseHex("10000000000000000") && !ParseHex("") &&
              !ParseHex("0x") && !ParseHex("12g4"),
          "ParseHex fast path and fallback match on boundary inputs");
  const FakeThread fake;
  Thread thread{2, true, fake.Root()};
  fake.Write("wchan", "do_wait");
  Require(SampledUtime(fake, thread, 'S', 1) == 1, "initial full read");
  Require(SampledUtime(fake, thread, 'S', 2) == 1,
          "exact raw wchan without newline hits fast path");
  fake.Write("wchan", "do_wait.isra.0\n");
  Require(SampledUtime(fake, thread, 'S', 3) == 1,
          "compiler suffix falls back to ParseWchan and still matches kept");
  fake.Write("wchan", "do_wait_extra");
  Require(SampledUtime(fake, thread, 'S', 4) == 4,
          "longer wchan sharing kept prefix forces full read");
  fake.Write("wchan", "do_wait");
  Require(SampledUtime(fake, thread, 'S', 5) == 5,
          "shorter prefix of kept wchan forces full read");
}

// SendDatagramBatch must advance on partial sendmmsg returns, retry EINTR
// within bounds, skip a failing datagram and continue the rest of the batch,
// and warn only on hard errors (not EAGAIN/EWOULDBLOCK/ENOBUFS).
void TestSendDatagramBatch()
{
  // 1. Partial return: 2 sent, then remaining 3 sent.
  {
    std::array<mmsghdr, 5> messages{};
    std::vector<std::size_t> sent_indices;
    RateLimitedLogger logger;
    SendDatagramBatch(messages, logger,
                      [&](mmsghdr* p_batch, unsigned int p_count) -> int
                      {
                        const auto offset =
                            static_cast<std::size_t>(p_batch - messages.data());
                        const unsigned int take = offset == 0 ? 2 : p_count;
                        for (unsigned int index = 0; index < take; ++index)
                        {
                          sent_indices.push_back(offset + index);
                        }
                        return static_cast<int>(take);
                      });
    Require(sent_indices == std::vector<std::size_t>{0, 1, 2, 3, 4} &&
                !logger.Warned(),
            "partial sendmmsg delivers every remaining datagram");
  }
  // 2. Mid-batch hard error (EPERM): datagram 0 succeeds, 1 fails with EPERM
  //    (warns and skips), datagrams 2 and 3 still go out.
  {
    std::array<mmsghdr, 4> messages{};
    std::vector<std::size_t> sent_indices;
    RateLimitedLogger logger;
    SendDatagramBatch(messages, logger,
                      [&](mmsghdr* p_batch, unsigned int p_count) -> int
                      {
                        const auto offset =
                            static_cast<std::size_t>(p_batch - messages.data());
                        if (offset == 0)
                        {
                          sent_indices.push_back(0);
                          return 1;
                        }
                        if (offset == 1)
                        {
                          errno = EPERM;
                          return -1;
                        }
                        for (unsigned int index = 0; index < p_count; ++index)
                        {
                          sent_indices.push_back(offset + index);
                        }
                        return static_cast<int>(p_count);
                      });
    Require(
        sent_indices == std::vector<std::size_t>{0, 2, 3} && logger.Warned(),
        "mid-batch hard error warns, skips failed datagram, and sends rest");
  }
  // 3. EAGAIN on first datagram skips without warning and continues; EINTR
  //    retries the same datagram.
  {
    std::array<mmsghdr, 3> messages{};
    std::vector<std::size_t> sent_indices;
    bool injected_eintr = false;
    RateLimitedLogger logger;
    SendDatagramBatch(messages, logger,
                      [&](mmsghdr* p_batch, unsigned int p_count) -> int
                      {
                        const auto offset =
                            static_cast<std::size_t>(p_batch - messages.data());
                        if (offset == 0)
                        {
                          errno = EAGAIN;
                          return -1;
                        }
                        if (offset == 1 && !injected_eintr)
                        {
                          injected_eintr = true;
                          errno = EINTR;
                          return -1;
                        }
                        for (unsigned int index = 0; index < p_count; ++index)
                        {
                          sent_indices.push_back(offset + index);
                        }
                        return static_cast<int>(p_count);
                      });
    Require(
        sent_indices == std::vector<std::size_t>{1, 2} && !logger.Warned(),
        "EAGAIN skips silently, EINTR retries, and remaining datagrams send");
  }
}

// /proc/PID/comm pre-filter must match ParseStat's 15-byte truncation for long
// kernel thread names and fall back to /proc/PID/stat on escaped characters.
void TestDiscoveryCommPreFilterParity()
{
  const auto long_comm = NormalizeCommPreFilter("kworker/0:0H-kblockd\n");
  const auto stat = ParseStat(FakeStat(11, "kworker/0:0H-kblockd", 'S', 1));
  Require(long_comm && stat && *long_comm == Text(stat->name_),
          "long kernel-thread comm truncates to 15 bytes like ParseStat");
  Config config;
  config.process_patterns_ = {"kworker/0:0H-kb"};
  Require(Selection(config, *long_comm) == target_wire::kOtherRuleSelected,
          "15-byte rule matches normalized long kernel-thread comm");
  Require(!NormalizeCommPreFilter("has\\slash\n") &&
              !NormalizeCommPreFilter("has\nnewline\n"),
          "comm with backslash or embedded newline forces /proc/PID/stat read");
}

// Verifies same-host peer process resolution across TCP4, TCP6, UDP4,
// dual-stack IPv4->IPv6, TCP LISTEN fallback, Unix, and self-connections,
// plus resumable scan bounds, negative caching, cooldown, TTL expiry, and
// multi-target fairness (no starvation).
void TestResourceProbePeerProcess()
{
  // Self-connected TCP4 loopback socket inside this process.
  FileDescriptor self_listener{
      ::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
  sockaddr_in self_addr{};
  self_addr.sin_family = AF_INET;
  self_addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
  socklen_t self_len = sizeof(self_addr);
  auto* self_sa = reinterpret_cast<sockaddr*>(&self_addr);
  Require(::bind(self_listener.Get(), self_sa, self_len) == 0 &&
              ::listen(self_listener.Get(), 4) == 0 &&
              ::getsockname(self_listener.Get(), self_sa, &self_len) == 0,
          "self listener");
  FileDescriptor self_client{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
  Require(::connect(self_client.Get(), self_sa, self_len) == 0, "self connect");
  FileDescriptor self_accepted{
      ::accept4(self_listener.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
  Require(static_cast<bool>(self_accepted), "self accept");

  // Unix socketpair shared across parent and child.
  int unix_pair[2]{};
  Require(::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, unix_pair) == 0,
          "peer unix socketpair");
  FileDescriptor parent_unix{unix_pair[0]};
  FileDescriptor child_unix{unix_pair[1]};

  // Parent UDP4 socket bound on loopback so child can connect() back to it.
  FileDescriptor parent_udp{::socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0)};
  sockaddr_in parent_udp_addr{};
  parent_udp_addr.sin_family = AF_INET;
  parent_udp_addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
  socklen_t parent_udp_len = sizeof(parent_udp_addr);
  Require(
      ::bind(parent_udp.Get(), reinterpret_cast<sockaddr*>(&parent_udp_addr),
             parent_udp_len) == 0 &&
          ::getsockname(parent_udp.Get(),
                        reinterpret_cast<sockaddr*>(&parent_udp_addr),
                        &parent_udp_len) == 0,
      "parent udp bind");
  const std::uint16_t parent_udp_port = ::ntohs(parent_udp_addr.sin_port);

  struct ChildPorts
  {
    std::uint16_t tcp4_port_ = 0;
    std::uint16_t unaccepted_tcp4_port_ = 0;
    std::uint16_t udp4_port_ = 0;
    std::uint16_t dual_v6_port_ = 0;
    std::uint16_t tcp6_port_ = 0;
  };

  int ready_pipe[2]{};
  int stop_pipe[2]{};
  Require(
      ::pipe2(ready_pipe, O_CLOEXEC) == 0 && ::pipe2(stop_pipe, O_CLOEXEC) == 0,
      "peer test pipes");

  const pid_t child = ::fork();
  Require(child >= 0, "fork peer worker");
  if (child == 0)
  {
    parent_unix.Reset();
    parent_udp.Reset();
    self_listener.Reset();
    self_client.Reset();
    self_accepted.Reset();
    ::close(ready_pipe[0]);
    ::close(stop_pipe[1]);
    ::prctl(PR_SET_NAME, "peer-worker", 0, 0, 0);

    ChildPorts ports{};
    // 1) TCP4 accepted server
    FileDescriptor child_listener{
        ::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    socklen_t len = sizeof(addr);
    auto* sa = reinterpret_cast<sockaddr*>(&addr);
    if (!child_listener || ::bind(child_listener.Get(), sa, len) != 0 ||
        ::listen(child_listener.Get(), 4) != 0 ||
        ::getsockname(child_listener.Get(), sa, &len) != 0)
    {
      ::_exit(1);
    }
    ports.tcp4_port_ = ::ntohs(addr.sin_port);

    // 2) TCP4 unaccepted listener (tests Pass 2 LISTEN fallback)
    FileDescriptor unaccepted_listener{
        ::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    sockaddr_in uaddr{};
    uaddr.sin_family = AF_INET;
    uaddr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    socklen_t ulen = sizeof(uaddr);
    auto* usa = reinterpret_cast<sockaddr*>(&uaddr);
    if (!unaccepted_listener ||
        ::bind(unaccepted_listener.Get(), usa, ulen) != 0 ||
        ::listen(unaccepted_listener.Get(), 4) != 0 ||
        ::getsockname(unaccepted_listener.Get(), usa, &ulen) != 0)
    {
      ::_exit(2);
    }
    ports.unaccepted_tcp4_port_ = ::ntohs(uaddr.sin_port);

    // 3) Connected UDP4 socket
    FileDescriptor child_udp{::socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0)};
    sockaddr_in cudpa{};
    cudpa.sin_family = AF_INET;
    cudpa.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    socklen_t cudplen = sizeof(cudpa);
    sockaddr_in pudpa{};
    pudpa.sin_family = AF_INET;
    pudpa.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    pudpa.sin_port = ::htons(parent_udp_port);
    if (!child_udp ||
        ::bind(child_udp.Get(), reinterpret_cast<sockaddr*>(&cudpa), cudplen) !=
            0 ||
        ::getsockname(child_udp.Get(), reinterpret_cast<sockaddr*>(&cudpa),
                      &cudplen) != 0 ||
        ::connect(child_udp.Get(), reinterpret_cast<const sockaddr*>(&pudpa),
                  sizeof(pudpa)) != 0)
    {
      ::_exit(3);
    }
    ports.udp4_port_ = ::ntohs(cudpa.sin_port);

    // 4) Dual-stack IPv6 [::] listener (IPV6_V6ONLY = 0) & IPv6 ::1 listener
    FileDescriptor dual_listener{
        ::socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    FileDescriptor v6_listener{
        ::socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    if (dual_listener && v6_listener)
    {
      const int v6only_off = 0;
      static_cast<void>(::setsockopt(dual_listener.Get(), IPPROTO_IPV6,
                                     IPV6_V6ONLY, &v6only_off,
                                     sizeof(v6only_off)));
      sockaddr_in6 daddr{};
      daddr.sin6_family = AF_INET6;
      daddr.sin6_addr = in6addr_any;
      socklen_t dlen = sizeof(daddr);
      if (::bind(dual_listener.Get(), reinterpret_cast<sockaddr*>(&daddr),
                 dlen) == 0 &&
          ::listen(dual_listener.Get(), 4) == 0 &&
          ::getsockname(dual_listener.Get(),
                        reinterpret_cast<sockaddr*>(&daddr), &dlen) == 0)
      {
        ports.dual_v6_port_ = ::ntohs(daddr.sin6_port);
      }
      sockaddr_in6 a6{};
      a6.sin6_family = AF_INET6;
      a6.sin6_addr = in6addr_loopback;
      socklen_t len6 = sizeof(a6);
      if (::bind(v6_listener.Get(), reinterpret_cast<sockaddr*>(&a6), len6) ==
              0 &&
          ::listen(v6_listener.Get(), 4) == 0 &&
          ::getsockname(v6_listener.Get(), reinterpret_cast<sockaddr*>(&a6),
                        &len6) == 0)
      {
        ports.tcp6_port_ = ::ntohs(a6.sin6_port);
      }
    }

    if (::write(ready_pipe[1], &ports, sizeof(ports)) !=
        static_cast<ssize_t>(sizeof(ports)))
    {
      ::_exit(4);
    }
    FileDescriptor accepted{
        ::accept4(child_listener.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
    FileDescriptor accepted_dual;
    if (ports.dual_v6_port_ != 0)
    {
      accepted_dual = FileDescriptor{
          ::accept4(dual_listener.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
    }
    FileDescriptor accepted_v6;
    if (ports.tcp6_port_ != 0)
    {
      accepted_v6 = FileDescriptor{
          ::accept4(v6_listener.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
    }
    if (!accepted)
    {
      ::_exit(5);
    }
    const std::uint8_t ok = 1;
    static_cast<void>(::write(ready_pipe[1], &ok, sizeof(ok)));
    char stop = 0;
    static_cast<void>(::read(stop_pipe[0], &stop, 1));
    ::_exit(0);
  }
  child_unix.Reset();
  ::close(ready_pipe[1]);
  ::close(stop_pipe[0]);
  FileDescriptor ready_fd{ready_pipe[0]};
  FileDescriptor stop_fd{stop_pipe[1]};

  ChildPorts ports{};
  Require(::read(ready_fd.Get(), &ports, sizeof(ports)) ==
                  static_cast<ssize_t>(sizeof(ports)) &&
              ports.tcp4_port_ != 0 && ports.unaccepted_tcp4_port_ != 0 &&
              ports.udp4_port_ != 0,
          "child reports test ports");

  const auto connect_v4 = [](std::uint16_t p_port)
  {
    FileDescriptor fd{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
    addr.sin_port = ::htons(p_port);
    Require(fd && ::connect(fd.Get(), reinterpret_cast<const sockaddr*>(&addr),
                            sizeof(addr)) == 0,
            "connect v4");
    return fd;
  };
  FileDescriptor tcp_to_child = connect_v4(ports.tcp4_port_);
  // Connects to a listener that never calls accept(): peer socket sits in the
  // kernel accept queue (inode 0), exercising Pass 2 TCP LISTEN fallback.
  FileDescriptor tcp_unaccepted = connect_v4(ports.unaccepted_tcp4_port_);

  // Connect parent UDP4 socket to child UDP4 socket.
  sockaddr_in child_udp_addr{};
  child_udp_addr.sin_family = AF_INET;
  child_udp_addr.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
  child_udp_addr.sin_port = ::htons(ports.udp4_port_);
  Require(::connect(parent_udp.Get(),
                    reinterpret_cast<const sockaddr*>(&child_udp_addr),
                    sizeof(child_udp_addr)) == 0,
          "connect parent udp4");

  FileDescriptor tcp4_to_dual_v6;
  if (ports.dual_v6_port_ != 0)
  {
    tcp4_to_dual_v6 = connect_v4(ports.dual_v6_port_);
  }
  FileDescriptor tcp6_to_child;
  if (ports.tcp6_port_ != 0)
  {
    tcp6_to_child =
        FileDescriptor{::socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    sockaddr_in6 addr6{};
    addr6.sin6_family = AF_INET6;
    addr6.sin6_addr = in6addr_loopback;
    addr6.sin6_port = ::htons(ports.tcp6_port_);
    Require(
        tcp6_to_child && ::connect(tcp6_to_child.Get(),
                                   reinterpret_cast<const sockaddr*>(&addr6),
                                   sizeof(addr6)) == 0,
        "connect tcp6");
  }

  std::uint8_t ok = 0;
  Require(::read(ready_fd.Get(), &ok, sizeof(ok)) == 1 && ok == 1,
          "child accepted TCP connections");

  // Put bytes into every test socket so all of them rank in the top 24.
  const std::string payload(512, 'x');
  Require(::write(tcp_to_child.Get(), payload.data(), payload.size()) ==
                  static_cast<ssize_t>(payload.size()) &&
              ::write(tcp_unaccepted.Get(), payload.data(), payload.size()) ==
                  static_cast<ssize_t>(payload.size()) &&
              ::write(parent_unix.Get(), payload.data(), payload.size()) ==
                  static_cast<ssize_t>(payload.size()) &&
              ::write(self_client.Get(), payload.data(), payload.size()) ==
                  static_cast<ssize_t>(payload.size()),
          "queue bytes for peer process ranking");
  if (tcp4_to_dual_v6)
  {
    Require(::write(tcp4_to_dual_v6.Get(), payload.data(), payload.size()) ==
                static_cast<ssize_t>(payload.size()),
            "queue bytes on dual-stack socket");
  }
  if (tcp6_to_child)
  {
    Require(::write(tcp6_to_child.Get(), payload.data(), payload.size()) ==
                static_cast<ssize_t>(payload.size()),
            "queue bytes on tcp6 socket");
  }

  HostMemoryProbe host;
  host.Refresh(Nanoseconds{0}, Nanoseconds{0});
  const auto has_child_peer = [&](const ResourceSample& p_sample, int p_fd)
  {
    const auto* sock = FindSocket(p_sample, p_fd);
    return sock != nullptr &&
           resource_wire::HasFlag(sock->flags_,
                                  resource_wire::SocketFlags::PeerProcess) &&
           sock->peer_pid_ == static_cast<std::uint32_t>(child) &&
           std::string_view{sock->peer_comm_.data()} == "peer-worker";
  };
  const auto sample_until_resolved =
      [&](ResourceProbe& p_probe, bool p_shared, ResourceTargetState* p_state,
          Nanoseconds p_base_now) -> ResourceSample
  {
    ResourceSample latest;
    for (int step = 0; step < 64; ++step)
    {
      latest = p_probe.Sample(
          ::getpid(), host,
          ResourceSampleOptions{.now_ = p_base_now + step * 100ms,
                                .share_sockets_ = p_shared,
                                .refresh_socket_cache_ = p_shared && step == 0,
                                .target_state_ = p_state});
      const bool all_resolved =
          has_child_peer(latest, tcp_to_child.Get()) &&
          has_child_peer(latest, tcp_unaccepted.Get()) &&
          has_child_peer(latest, parent_udp.Get()) &&
          has_child_peer(latest, parent_unix.Get()) &&
          (!tcp4_to_dual_v6 || has_child_peer(latest, tcp4_to_dual_v6.Get())) &&
          (!tcp6_to_child || has_child_peer(latest, tcp6_to_child.Get()));
      if (all_resolved)
      {
        return latest;
      }
    }
    return latest;
  };
  const auto check_all =
      [&](const ResourceSample& p_sample, std::string_view p_mode)
  {
    Require(has_child_peer(p_sample, tcp_to_child.Get()),
            std::string{"TCP4 peer ("} + std::string{p_mode} + ")");
    Require(
        has_child_peer(p_sample, tcp_unaccepted.Get()),
        std::string{"TCP4 LISTEN fallback peer ("} + std::string{p_mode} + ")");
    Require(has_child_peer(p_sample, parent_udp.Get()),
            std::string{"UDP4 peer ("} + std::string{p_mode} + ")");
    Require(has_child_peer(p_sample, parent_unix.Get()),
            std::string{"Unix peer ("} + std::string{p_mode} + ")");
    if (tcp4_to_dual_v6)
    {
      Require(has_child_peer(p_sample, tcp4_to_dual_v6.Get()),
              std::string{"Dual-stack IPv4->IPv6 peer ("} +
                  std::string{p_mode} + ")");
    }
    if (tcp6_to_child)
    {
      Require(has_child_peer(p_sample, tcp6_to_child.Get()),
              std::string{"TCP6 peer ("} + std::string{p_mode} + ")");
    }
    const auto* self_sock = FindSocket(p_sample, self_accepted.Get());
    Require(
        self_sock != nullptr &&
            resource_wire::HasFlag(self_sock->flags_,
                                   resource_wire::SocketFlags::PeerProcess) &&
            self_sock->peer_pid_ == static_cast<std::uint32_t>(::getpid()),
        std::string{"self-connected peer ("} + std::string{p_mode} + ")");
    if (const auto* listen_sock = FindSocket(p_sample, self_listener.Get()))
    {
      Require(!resource_wire::HasFlag(listen_sock->flags_,
                                      resource_wire::SocketFlags::PeerProcess),
              "listener socket has no peer process");
    }
  };

  // 1) Direct path + warm cache hit + O(1) FD revalidation across TTL expiry
  // at the production 2 s sample interval (name never flickers off and no
  // /proc scan runs while the peer's FD still holds the socket).
  ResourceProbe direct_probe{ResourceProbe::kSocketCacheCapacities,
                             PeerScanBounds{.max_entries_per_step_ = 64,
                                            .max_links_per_step_ = 64,
                                            .cache_ttl_ = 4s}};
  check_all(sample_until_resolved(direct_probe, false, nullptr, 100s),
            "direct");
  const auto steps_after_resolve = direct_probe.PeerScanSteps();
  for (int i = 1; i <= 6; ++i)
  {
    const auto steady = direct_probe.Sample(
        ::getpid(), host, ResourceSampleOptions{.now_ = 110s + i * 2s});
    check_all(steady, "direct-revalidated");
  }
  Require(direct_probe.PeerScanSteps() == steps_after_resolve,
          "O(1) FD revalidation keeps peer names across TTL without /proc "
          "rescan");

  // 2) Shared-cache path.
  constexpr std::size_t kRoomy = 65536;
  ResourceProbe shared_probe{{kRoomy, kRoomy, kRoomy, kRoomy, kRoomy}};
  ResourceTargetState state;
  check_all(sample_until_resolved(shared_probe, true, &state, 200s), "shared");

  // 3) Resumable multi-step scan with tiny per-step caps proves progress is
  // preserved across ticks instead of restarting from PID 1.
  ResourceProbe tiny_probe{ResourceProbe::kSocketCacheCapacities,
                           PeerScanBounds{.max_entries_per_step_ = 32,
                                          .max_links_per_step_ = 32,
                                          .max_links_per_proc_ = 512,
                                          .cache_ttl_ = 30s,
                                          .pass_cooldown_ = 10s}};
  const auto first_step =
      tiny_probe.Sample(::getpid(), host, ResourceSampleOptions{.now_ = 300s});
  Require(tiny_probe.PeerScanSteps() == 1 &&
              !has_child_peer(first_step, tcp_to_child.Get()),
          "tiny step cap stops before reaching newly forked high PID");
  bool resolved_multi_step = false;
  for (int step = 1; step < 400 && !resolved_multi_step; ++step)
  {
    const auto s = tiny_probe.Sample(
        ::getpid(), host, ResourceSampleOptions{.now_ = 300s + step * 100ms});
    resolved_multi_step = has_child_peer(s, tcp_to_child.Get());
  }
  Require(resolved_multi_step && tiny_probe.PeerScanSteps() > 1,
          "resumable scan eventually reaches and resolves high PID");

  // 4) Negative caching & pass cooldown after a MULTI-STEP pass whose wall
  // duration exceeds pass_cooldown_: cooldown must be measured from pass
  // completion, not pass start.
  ResourceProbe neg_probe{ResourceProbe::kSocketCacheCapacities,
                          PeerScanBounds{.max_entries_per_step_ = 64,
                                         .max_links_per_step_ = 64,
                                         .max_links_per_proc_ = 0,
                                         .cache_ttl_ = 2s,
                                         .negative_cache_ttl_ = 6s,
                                         .pass_cooldown_ = 6s}};
  Nanoseconds neg_now = 400s;
  while (neg_probe.PeerScanPasses() == 0 && neg_now < 500s)
  {
    const auto s = neg_probe.Sample(::getpid(), host,
                                    ResourceSampleOptions{.now_ = neg_now});
    Require(!has_child_peer(s, tcp_to_child.Get()),
            "zero per-proc link cap leaves peer unresolved");
    neg_now += 2s;
  }
  const auto pass_finished_at = neg_now - 2s;
  Require(neg_probe.PeerScanPasses() == 1 && neg_probe.PeerScanSteps() > 1 &&
              pass_finished_at - 400s >= 6s,
          "multi-step unresolved pass outlasts pass_cooldown_");
  const auto steps_after_neg = neg_probe.PeerScanSteps();
  // Immediately after completion (+2 s, inside 6 s cooldown from completion):
  // neither negative cache nor cooldown may start another pass.
  static_cast<void>(neg_probe.Sample(
      ::getpid(), host, ResourceSampleOptions{.now_ = pass_finished_at + 2s}));
  Require(neg_probe.PeerScanSteps() == steps_after_neg,
          "post-completion cooldown suppresses rescan even when pass outlasted "
          "cooldown");
  // Past completion + 6 s: both negative cache and cooldown expired.
  static_cast<void>(neg_probe.Sample(
      ::getpid(), host, ResourceSampleOptions{.now_ = pass_finished_at + 8s}));
  Require(neg_probe.PeerScanSteps() > steps_after_neg,
          "expired negative cache + post-completion cooldown allows next pass");

  // 5) Dual-stack NeedsDualStackPeer test on a child process that has ONLY a
  // single TCP4 socket connected to the parent's dual-stack IPv6 [::] server
  // (no IPv6 sockets of its own -> would skip TCP6 without NeedsDualStackPeer).
  if (ports.dual_v6_port_ != 0)
  {
    FileDescriptor parent_dual{
        ::socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0)};
    const int v6only_off = 0;
    static_cast<void>(::setsockopt(parent_dual.Get(), IPPROTO_IPV6, IPV6_V6ONLY,
                                   &v6only_off, sizeof(v6only_off)));
    sockaddr_in6 pdaddr{};
    pdaddr.sin6_family = AF_INET6;
    pdaddr.sin6_addr = in6addr_any;
    socklen_t pdlen = sizeof(pdaddr);
    Require(
        parent_dual &&
            ::bind(parent_dual.Get(), reinterpret_cast<sockaddr*>(&pdaddr),
                   pdlen) == 0 &&
            ::listen(parent_dual.Get(), 4) == 0 &&
            ::getsockname(parent_dual.Get(),
                          reinterpret_cast<sockaddr*>(&pdaddr), &pdlen) == 0,
        "parent dual-stack listener");
    const std::uint16_t pdport = ::ntohs(pdaddr.sin6_port);
    int ds_ready[2]{};
    int ds_stop[2]{};
    Require(
        ::pipe2(ds_ready, O_CLOEXEC) == 0 && ::pipe2(ds_stop, O_CLOEXEC) == 0,
        "dual-stack test pipes");
    const pid_t v4_client_pid = ::fork();
    Require(v4_client_pid >= 0, "fork v4-only client");
    if (v4_client_pid == 0)
    {
      // Close all inherited sockets so the child owns ONLY one TCP4 socket.
      self_listener.Reset();
      self_client.Reset();
      self_accepted.Reset();
      parent_unix.Reset();
      parent_udp.Reset();
      tcp_to_child.Reset();
      tcp_unaccepted.Reset();
      tcp4_to_dual_v6.Reset();
      tcp6_to_child.Reset();
      parent_dual.Reset();
      ready_fd.Reset();
      stop_fd.Reset();
      ::close(ds_ready[0]);
      ::close(ds_stop[1]);
      FileDescriptor cfd{::socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)};
      sockaddr_in dst{};
      dst.sin_family = AF_INET;
      dst.sin_addr.s_addr = ::htonl(INADDR_LOOPBACK);
      dst.sin_port = ::htons(pdport);
      if (!cfd || ::connect(cfd.Get(), reinterpret_cast<const sockaddr*>(&dst),
                            sizeof(dst)) != 0)
      {
        ::_exit(1);
      }
      const std::uint32_t fd_num = static_cast<std::uint32_t>(cfd.Get());
      static_cast<void>(::write(ds_ready[1], &fd_num, sizeof(fd_num)));
      char ch = 0;
      static_cast<void>(::read(ds_stop[0], &ch, 1));
      ::_exit(0);
    }
    ::close(ds_ready[1]);
    ::close(ds_stop[0]);
    FileDescriptor ds_ready_fd{ds_ready[0]};
    FileDescriptor ds_stop_fd{ds_stop[1]};
    FileDescriptor ds_accepted{
        ::accept4(parent_dual.Get(), nullptr, nullptr, SOCK_CLOEXEC)};
    std::uint32_t v4_client_fd = 0;
    Require(ds_accepted && ::read(ds_ready_fd.Get(), &v4_client_fd,
                                  sizeof(v4_client_fd)) ==
                               static_cast<ssize_t>(sizeof(v4_client_fd)),
            "v4-only client connected to parent dual-stack listener");
    ResourceProbe ds_probe;
    bool ds_matched = false;
    for (int step = 0; step < 64 && !ds_matched; ++step)
    {
      const auto s =
          ds_probe.Sample(v4_client_pid, host,
                          ResourceSampleOptions{.now_ = 500s + step * 100ms});
      const auto* sock = FindSocket(s, static_cast<int>(v4_client_fd));
      ds_matched = sock != nullptr &&
                   resource_wire::HasFlag(
                       sock->flags_, resource_wire::SocketFlags::PeerProcess) &&
                   sock->peer_pid_ == static_cast<std::uint32_t>(::getpid());
    }
    Require(ds_matched,
            "TCP4-only target resolves dual-stack IPv6 peer via "
            "NeedsDualStackPeer");

    // 5b) Optional peer-only dual-stack dump failure must NEVER discard the
    // already-complete IPv4 socket rows/totals or set SocketDiagFailed, in
    // either the direct or shared-cache path (R1-6 / R2-3).
    {
      ResourceProbe fail_direct;
      const auto direct_fail = fail_direct.Sample(
          v4_client_pid, host,
          ResourceSampleOptions{.now_ = 550s, .fail_peer_only_dump_ = true});
      Require(
          FindSocket(direct_fail, static_cast<int>(v4_client_fd)) != nullptr &&
              direct_fail.summary_[Field("tcp_sockets")] >= 1 &&
              !resource_wire::HasFlag(direct_fail.flags_,
                                      resource_wire::Flags::SocketDiagFailed),
          "direct peer-only dual-stack dump failure keeps IPv4 sample");

      ResourceProbe fail_shared{{kRoomy, kRoomy, kRoomy, kRoomy, kRoomy}};
      ResourceTargetState fail_state;
      const auto shared_fail = fail_shared.Sample(
          v4_client_pid, host,
          ResourceSampleOptions{.now_ = 560s,
                                .share_sockets_ = true,
                                .refresh_socket_cache_ = true,
                                .target_state_ = &fail_state,
                                .fail_peer_only_dump_ = true});
      Require(
          FindSocket(shared_fail, static_cast<int>(v4_client_fd)) != nullptr &&
              shared_fail.summary_[Field("tcp_sockets")] >= 1 &&
              !resource_wire::HasFlag(shared_fail.flags_,
                                      resource_wire::Flags::SocketDiagFailed),
          "shared peer-only dual-stack dump failure keeps IPv4 sample");
    }

    // 6) Multi-target fairness: alternating two targets (parent + child)
    // shares one pending queue and resolves BOTH without starvation.
    ResourceProbe fair_probe{ResourceProbe::kSocketCacheCapacities,
                             PeerScanBounds{.max_entries_per_step_ = 64,
                                            .max_links_per_step_ = 64,
                                            .max_links_per_proc_ = 512,
                                            .cache_ttl_ = 30s,
                                            .pass_cooldown_ = 10s}};
    bool t0_resolved = false;
    bool t1_resolved = false;
    for (int step = 0; step < 128 && !(t0_resolved && t1_resolved); ++step)
    {
      const auto t = 600s + step * 200ms;
      const auto s0 =
          fair_probe.Sample(::getpid(), host, ResourceSampleOptions{.now_ = t});
      if (has_child_peer(s0, tcp_to_child.Get()))
      {
        t0_resolved = true;
      }
      const auto s1 = fair_probe.Sample(
          v4_client_pid, host, ResourceSampleOptions{.now_ = t + 100ms});
      const auto* sock1 = FindSocket(s1, static_cast<int>(v4_client_fd));
      if (sock1 != nullptr &&
          resource_wire::HasFlag(sock1->flags_,
                                 resource_wire::SocketFlags::PeerProcess) &&
          sock1->peer_pid_ == static_cast<std::uint32_t>(::getpid()))
      {
        t1_resolved = true;
      }
    }
    Require(t0_resolved && t1_resolved,
            "shared pending queue resolves both targets without starvation");

    const char ds_done = 'q';
    static_cast<void>(::write(ds_stop_fd.Get(), &ds_done, 1));
    int ds_status = 0;
    ::waitpid(v4_client_pid, &ds_status, 0);
  }

  const char done = 'q';
  static_cast<void>(::write(stop_fd.Get(), &done, 1));
  int status = 0;
  ::waitpid(child, &status, 0);
}

int main()
{
  try
  {
    TestParsing();
    TestConfig();
    TestRemovedTargetKeys();
    TestDiscoveryConfig();
    TestGlobMatch();
    TestConfigWatchEvents();
    TestConfigWatchStartupEdit();
    TestDiscoveryRenameBeforeReload();
    TestDiscoveryTransitions();
    TestDiscoveryCapacity();
    TestDiscoveryIgnoresChildren();
    TestDiscoveryCommPreFilterParity();
    TestDirectoryReadErrors();
    TestUncertainIdentity();
    TestFindTargetTaskFallback();
    TestThreadRescanReadFailure();
    TestQuietThreadSkip();
    TestParseHexAndWchanEdgeCases();
    TestSendDatagramBatch();
    TestFullReadEveryTick();
    TestExitedThreadIsSilent();
    TestSharedDescriptorBudget();
    TestCpuBudget();
    TestCriticalConfig();
    TestCriticalBudget();
    TestCriticalFlapping();
    TestWire();
    TestRaii();
    TestTimestamp();
    TestBurstLimiter();
    TestLogName();
    TestWarningSink();
    TestDescriptorBudget();
    TestResourceParsing();
    TestMemoryCgroupAndInterfaceParsing();
    TestSocketRanking();
    TestResourceProbe();
    TestResourceProbeSharedSocketCache();
    TestResourceProbePeerProcess();
    TestMemoryParsing();
    TestMemoryProbe();
    TestMemoryProbePartialMaps();
    TestSharedMemoryStateIsolation();
    TestProcessInfoParsing();
    TestProcessInfoProbe();
    TestNextDeadline();
    TestHeavySchedule();
    TestExitMessages();
    TestKernelLogNoteSkipAndNestedNames();
    TestExitStatus();
    std::puts(
        "C++ sampler tests passed (parsing, configuration, discovery, wire "
        "compatibility, "
        "RAII, descriptor budget, resource parsing and probe, memory map, "
        "process identity, exit messages and status)");
  }
  catch (const std::exception& error)
  {
    std::fprintf(stderr, "%s\n", error.what());
    return 1;
  }
}
