<p align="center">
  <img src="docs/assets/banner.svg" alt="Triangulator: see what every thread of a Linux process is doing, live and recorded." width="100%">
</p>

<p align="center">
  <a href="docs/what-triangulator-monitors.md"><strong>What it monitors</strong></a> ·
  <a href="#quick-start">Start</a> ·
  <a href="#two-host-setup">Two hosts</a> ·
  <a href="#dashboard-tour">Tour</a> ·
  <a href="#how-it-works">Architecture</a> ·
  <a href="#pipeline-monitoring">Pipeline</a> ·
  <a href="#time-travel">Replay</a> ·
  <a href="#performance">Performance</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://github.com/breakbadsp/triangulator/releases">Downloads</a>
</p>

Monitor a Linux process, its threads, CPU demand, wait channels, memory, and sockets.
Inspect live activity or return to a recorded moment.
One sampler monitors several targets on each host. See
[**What Triangulator monitors**](docs/what-triangulator-monitors.md) for
monitored signals, Linux sources, detection rules, and limitations, and
[multi-target decisions](docs/multi-target-design.md).

## Dashboard tour

<p align="center">
  <img src="docs/assets/dashboard-tour.gif" alt="Dashboard tour: process overview, thread activity, resource pressure, and thread details." width="880">
</p>

The animation shows an earlier layout. The current dashboard opens on
**Targets**: an **Active issues** summary at top (worst first), one tile per
monitored process (ordered by drag or `Alt`+Arrow), and a collapsible
**Inactive targets** list for ended or archived targets. Select a tile to open
that process on **Summary**: Assessment, key measurements, process load, and
memory use.
Use the section links for **Summary**, **Timeline**, **Pipeline** (when
`--enable-pipeline` is active), **Threads**, **Resources**, **Memory**,
**Monitor**, and **Settings**.

Assessment lists the most severe findings first. Select **Show … more findings** to read
the rest. Charts share a linked time toolbar and **Analyze history ↗** deep
view. Use **Settings** to edit watched-thread rules. Use **Theme** in the
header to select **System**, **Light**, or **Dark**, and **Help** for keyboard
shortcuts and the collector version. Section info buttons (`i`) open the
**Source** panel on request; hovering a chart, bar, or tile for 3 seconds shows
its readout and source. **Data sources** at the bottom of the page opens the
page source guide.

<p align="center">
  <img src="docs/assets/features.svg" alt="Animated examples: thread states, wait timelines, and resource pressure." width="100%">
</p>

- Read metric help in the dashboard for sources, units, and interpretation.
- See [measurement limits](docs/measurement-limits.md) before drawing conclusions from samples.
- See [collector settings](config/collector.toml) for watched threads.

## Quick start

Use Linux and run as the monitored process user.
Source builds need a C++23 compiler with `<bit>` (`std::byteswap`),
`std::expected`, and `std::format` (GCC 13+ or Clang 17+), Make,
SQLite development files, and static C/C++ runtime libraries.
Target control needs Python 3.11+. Building the collector needs Node.js 24+ and npm.
Prefer binaries, or a separate production host? See [Two-host setup](#two-host-setup).

```sh
git clone https://github.com/breakbadsp/triangulator.git
cd triangulator
scripts/start.sh
```

Set `process_names` in `~/triangulator/config/sampler.toml` to the Linux names
of the processes to monitor. The sampler reloads the file when it changes.

Open **<http://127.0.0.1:9401>**. On the **Targets** overview, use **Add target**
and the **Remove** button on a tile to change the monitored processes. The
target selector on a process page changes only the current tab.

| Default | Value |
| --- | --- |
| Sampling | Threads: up to 5 Hz · CPU budget: 10% of one core · Resources: 2 s · Memory: 30 s |
| History | Recordings: 1 s · Retention: 7 days · Raw samples: off |
| Runtime files | `~/triangulator/` |

Use `scripts/stop.sh` to stop. Use `scripts/restart.sh all` after source changes.
Active configuration, logs, and data are under `~/triangulator/`.
Use `TRIANGULATOR_HOME` for an isolated installation.
Recordings (and optional raw samples when enabled) can use substantial disk
space; configure retention in [collector.toml](config/collector.toml).

Monitor several processes with one sampler:

```toml
process_names = ["orders-api", "billing"]
```

Each matching process is a target. Its ID is the process name, then
`orders-api.2` for a second instance. Keep at least one name or pattern. See
[multiple-target configuration](sampler/README.md#multiple-targets) and
[per-target collector settings](collector/README.md#per-target-settings).

To trace internal queue wait and service times of a C++17+ process, include the
header-only [pipeline SDK](sdk/README.md) and start the sampler with
`--enable-pipeline`. See
[pipeline stages](sampler/README.md#pipeline-stages-of-an-instrumented-process).

## Two-host setup

Run the sampler on the production host, where the monitored processes run.
Run the collector, the dashboard, and the optional `tri-scout` on a separate
monitoring host. The sampler sends UDP datagrams to port 9400 on the
monitoring host. The dashboard stays on loopback on the monitoring host.

| Host | Programs | Package |
| --- | --- | --- |
| Production host | `triangulator-sampler` only | `triangulator-sampler-VERSION-LABEL.tar.gz` |
| Monitoring host | `triangulator-collector` (includes the dashboard), optional `tri-scout` | `triangulator-collector-VERSION-LABEL.tar.gz` |

The binaries are static and have no runtime dependencies. The production host
needs no compiler, Node.js, SQLite, or open port.

### 1. Get the packages

Download the matching sampler and collector archives and their `.sha256` files
from [Releases](https://github.com/breakbadsp/triangulator/releases). Choose
`el8` or `el9` for the platform. A release can be older than `master`. To get
the latest code, build the packages on a build machine with the
[Quick start](#quick-start) tools:

```sh
make sqlite-amalgamation
make release SQLITE_SOURCE=build/sqlite/sqlite3.c
scripts/package.sh "$(git describe --tags --always)" "$(uname -m)"
```

`scripts/package.sh` writes both archives and their `.sha256` files to `dist/`.
Copy the sampler archive to the production host and the collector archive to
the monitoring host.

### 2. Monitoring host: collector

Install and start the collector first. Older collectors reject the target
announcements of newer samplers.

```sh
sha256sum -c triangulator-collector-VERSION-LABEL.tar.gz.sha256
tar -xzf triangulator-collector-VERSION-LABEL.tar.gz -C ~
~/triangulator/scripts/start.sh
```

`start.sh` creates `~/triangulator/config/collector.toml` for one host
(loopback UDP only). Set these keys for a remote sampler:

```toml
udp_host = "0.0.0.0"             # or the monitoring host's own IP address
udp_port = 9400
sampler_ip = "PRODUCTION_HOST_IP" # several hosts: sampler_ips = ["IP1", "IP2"]
clock_ticks = 100                 # `getconf CLK_TCK` on the production host
http_host = "127.0.0.1"           # keep the dashboard on loopback
http_port = 9401
```

Use `sampler_ip` or `sampler_ips`, not both. Then apply the change:

```sh
~/triangulator/scripts/restart.sh collector
```

`restart.sh` checks the configuration first. If the check fails, the old
collector continues to run. Allow inbound UDP port 9400 only from the
production host. For example, with firewalld:

```sh
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="PRODUCTION_HOST_IP" port port="9400" protocol="udp" accept'
sudo firewall-cmd --reload
```

### 3. Production host: sampler

Log in as the user that runs the monitored processes. The sampler needs no
root access.

```sh
sha256sum -c triangulator-sampler-VERSION-LABEL.tar.gz.sha256
tar -xzf triangulator-sampler-VERSION-LABEL.tar.gz -C ~
~/triangulator/scripts/start.sh
```

`start.sh` creates `~/triangulator/config/sampler.toml` and starts the
sampler. Set the collector address and the processes to monitor:

```toml
collector = "MONITORING_HOST_IP:9400"   # numeric IPv4 or [IPv6]; no host names
process_names = ["orders-api", "billing"]
```

The sampler reloads the file when you save it. A restart is not necessary.
Run one sampler on each production host.

### 4. Open the dashboard and verify

From your workstation, open an SSH tunnel to the monitoring host:

```sh
ssh -L 9401:127.0.0.1:9401 USER@MONITORING_HOST
```

Open <http://127.0.0.1:9401>. **Targets** shows one tile for each monitored
process, with the production host name. On the monitoring host,
`curl -s http://127.0.0.1:9401/api/targets` lists the same targets and the
count of rejected datagrams. If no target appears, examine
`~/triangulator/logs/sampler.log` on the production host and
`~/triangulator/logs/collector.log` on the monitoring host, and examine the
`sampler_ip` and firewall settings.

**Add target** and **Remove** work only with a sampler on the collector host.
For a remote sampler, edit `process_names` on the production host.

### 5. Optional: run as user services

Each package includes a systemd user unit in `~/triangulator/services/`. On the
production host, use `sampler`. On the monitoring host, use `collector`:

```sh
app=sampler   # or collector
~/triangulator/scripts/stop.sh "$app"
mkdir -p ~/.config/systemd/user ~/triangulator/logs
cp ~/triangulator/services/triangulator-$app.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now triangulator-$app
sudo loginctl enable-linger "$USER"   # start at boot without a login
```

To add `tri-scout` on the monitoring host, see [Ask an AI agent](#ask-an-ai-agent).
To run both programs on one host, extract both archives in `~` and run
`~/triangulator/scripts/start.sh`. [Service files](deploy/).

**Limits:** [Alerting](alerting/README.md) runs as a separate standalone Python
daemon (`python3 -m alerting`) that polls `GET /api/fleet`; it is not built
into the collector, started by `scripts/start.sh`, or bundled in the release
archives. UDP and HTTP have no authentication; use loopback HTTP, the SSH
tunnel, and a firewall rule for UDP port 9400.

## How it works

<p align="center">
  <img src="docs/assets/architecture.svg" alt="The sampler reads /proc and sends UDP to the collector. The collector stores SQLite day files and serves the dashboard over HTTP. Alerting is not connected." width="100%">
</p>

[Design decisions](docs/design-decisions.md) · [Requirements](docs/requirements.md) ·
[Sampler impact](docs/target-impact.md) ·
[Sampler](sampler/README.md) · [Collector and API](collector/README.md) ·
[Pipeline SDK](sdk/README.md) · [Alerting](alerting/README.md)

<details>
<summary>Inside the collector: animated data flow and packet recovery</summary>

<img src="docs/assets/collector-internals.svg" alt="UDP receive, tick assembly, per-thread state, five-second rollups, SQLite storage, and live HTTP snapshots." width="100%">

<img src="docs/assets/resilience.svg" alt="The collector reorders datagrams and uses partial ticks when packets are lost." width="100%">

[Measurement limits](docs/measurement-limits.md) · [Wire format overview](docs/wire-format-overview.html) (open the HTML file locally)

</details>

## Pipeline monitoring

<p align="center">
  <a href="docs/pipeline-events.html">
    <img src="docs/assets/pipeline-events.gif" alt="Animated walkthrough of pipemon.hpp events: target process queues and rings in /dev/shm, 200 ms sampler compaction, TPIP UDP envelopes, collector deltas and SQLite storage, and the dashboard Pipeline stall view." width="880">
  </a>
</p>

Instrument a C++17, C++20, or C++23 process with the header-only
[`sdk/pipemon.hpp`](sdk/pipemon.hpp) to trace per-stage queue wait times, work
durations, stalls, and slowest message spans—with zero locks, zero syscalls,
and zero heap allocations on the hot path. Open the
[**interactive pipeline guide**](docs/pipeline-events.html) locally in any
browser for an animated walkthrough, a runnable 10-stage demo, and a full hook
reference, or see [`sdk/README.md`](sdk/README.md) for the SDK reference.

### 1. Add the headers

`pipemon` needs no library to link—only two headers that keep their relative
path (`sdk/pipemon.hpp` includes `../common/pipemon_shm.hpp`):

```text
your-repo/third_party/triangulator/
├── common/pipemon_shm.hpp
└── sdk/pipemon.hpp
```

Point your compiler at the parent directory (`-I` or `-isystem`). Use
`-isystem` when building with `-Wpedantic -Werror` (timestamp conversion uses
`__int128`). Build with `-DPIPEMON_DISABLED` to compile every hook away.

```cmake
# CMakeLists.txt
target_include_directories(my_app SYSTEM PRIVATE third_party/triangulator)
# Optional: compile all hooks out in builds that do not need tracing
# target_compile_definitions(my_app PRIVATE PIPEMON_DISABLED)
```

### 2. Instrument your stages and queues

Define your stages once, call `PIPE_INIT` at startup, call `PIPE_ENQUEUE`
**before** pushing onto a queue, wrap stage work in `PIPE_STAGE_GUARD`, and
call `PIPE_SHUTDOWN` on exit:

```cpp
#include <array>
#include <chrono>
#include <cstdint>
#include <thread>

#include "sdk/pipemon.hpp"

namespace pipemon = triangulator::pipemon;
using namespace std::chrono_literals;

// Stage IDs must be 0..31; names keep up to 23 characters.
constexpr std::uint16_t kParse = 1;
constexpr std::uint16_t kRisk = 2;

// MakeStage(id, name, work_sla, queue_capacity)
// Set work_sla on main stages so the dashboard can detect stalls.
constexpr std::array kStages{
    pipemon::MakeStage(kParse, "parse", 100us, 0),    // no input queue
    pipemon::MakeStage(kRisk, "risk", 200us, 1024),   // fed by a 1024-slot queue
};

void RiskWorker(MessageQueue& queue) {
  PIPE_REGISTER_THREAD("risk");  // optional: claims a ring before the first message
  while (auto msg = queue.Pop()) {
    // Records Dequeue now, and Exit automatically when the scope ends.
    PIPE_STAGE_GUARD(guard, kRisk, msg.id, msg.type, msg.size_bytes);
    RunRiskChecks(msg);
  }
}

int main() {
  pipemon::InitConfig cfg;
  cfg.pipeline_name_ = "orders";
  cfg.stages_ = kStages;
  // Safe if Init fails or is skipped: hooks stay valid no-ops.
  (void)PIPE_INIT(cfg);

  PIPE_REGISTER_THREAD("parse");
  std::thread worker{RiskWorker, std::ref(queue)};

  for (auto msg : IncomingMessages()) {
    {
      PIPE_STAGE_GUARD(parse, kParse, msg.id, msg.type, msg.size_bytes);
      ParseMessage(msg);
    }
    // Always call PIPE_ENQUEUE before pushing so Dequeue never precedes Enqueue.
    PIPE_ENQUEUE(kRisk, msg.id, msg.type, msg.size_bytes);
    queue.Push(msg);
  }

  queue.Close();
  worker.join();
  PIPE_SHUTDOWN();
}
```

Compile as usual (`g++ -std=c++17 -O2 -pthread -I/path/to/triangulator my_app.cpp -o my_app`).
See [`tests/pipemon_producer.cpp`](tests/pipemon_producer.cpp) for a complete,
build-tested example.

### 3. Run the sampler with `--enable-pipeline`

Add your process's Linux comm name (`/proc/<pid>/comm`, at most 15 bytes) to
`sampler.toml`:

```toml
collector = "127.0.0.1:9400"
process_names = ["my_app"]
```

Start the collector as usual (it needs no extra flag), then start the sampler
**directly** with `--enable-pipeline` as the same user that runs `my_app`:

```sh
build/triangulator-sampler ~/triangulator/config/sampler.toml --enable-pipeline
```

> **Note:** `scripts/start.sh` does not pass `--enable-pipeline`, and a config
> reload cannot turn it on. Start `triangulator-sampler` directly when using
> pipeline monitoring.

Open the dashboard (default `http://127.0.0.1:9401`), select **`my_app`**, and
open the **Pipeline** tab.

### Common integration patterns

- **Sub-stages (`MakePart`) and background work (`MakeBackground`)** — break a
  slow stage into sub-steps, and track background loops (disk sync, GC,
  compaction) so the dashboard shows whether they ran during a stall:

  ```cpp
  constexpr auto kRiskStage = pipemon::MakeStage(kRisk, "risk", 200us, 1024);
  constexpr std::array kStages{
      kRiskStage,
      pipemon::MakePart(kRules, kRiskStage, "rules", 100us),  // nested inside risk
      pipemon::MakeBackground(kWalSync, "wal_sync"),          // no queue, no SLA
  };

  // Inside the risk worker:
  {
    PIPE_STAGE_GUARD(risk, kRisk, msg.id, 0, 0);
    {
      PIPE_STAGE_GUARD(rules, kRules, msg.id, 0, 0);
      CheckRules(msg);
    }
  }

  // On a separate background thread:
  {
    PIPE_STAGE_GUARD(sync, kWalSync, ++flush_seq, 0, 0);
    FsyncWal();
  }
  ```

- **Early drops (`PIPE_DROP`)** — mark a rejected message with your own numeric
  reason code instead of counting it as a normal exit:

  ```cpp
  PIPE_STAGE_GUARD(auth, kAuth, msg.id, msg.type, 0);
  if (!IsAuthorized(msg)) {
    PIPE_DROP(auth, 403);  // records Drop with reason 403; destructor will not emit Exit
    return;
  }
  ```

- **Late message IDs (`PIPE_NEXT_CORR_ID` + `PIPE_ALIAS`)** — when a real
  business ID is only known after parsing, start with a temporary correlation ID
  and link the two once parsed:

  ```cpp
  const std::uint64_t corr_id = PIPE_NEXT_CORR_ID();
  PIPE_STAGE_GUARD(parse, kParse, corr_id, 0, 0);
  const std::uint64_t order_id = DecodeOrderId(raw_bytes);
  PIPE_ALIAS(kParse, corr_id, order_id, msg_type);
  // Downstream stages can now use order_id directly.
  ```

- **Runtime opt-in and memory sizing** — before `PIPE_INIT` runs, hooks read one
  atomic flag and return immediately, so you can gate tracing on an environment
  variable or switch modes at runtime:

  ```cpp
  if (std::getenv("ENABLE_PIPEMON") != nullptr) {
    pipemon::InitConfig cfg;
    cfg.pipeline_name_ = "orders";
    cfg.stages_ = kStages;
    cfg.max_threads_ = 8;       // default 16 (max 32); ~2 MiB/thread at default ring size
    cfg.ring_capacity_ = 16384; // default 65536 (power of 2 >= 2); 32 B/slot
    (void)PIPE_INIT(cfg);
  }

  // Lower overhead at runtime without restarting:
  PIPE_SET_MODE(pipemon::Mode::CountersOnly);  // atomic counters only, no ring writes
  PIPE_SET_MODE(pipemon::Mode::FullTrace);     // resume histograms and tail spans
  PIPE_SET_MODE(pipemon::Mode::Off);           // pause all hooks
  ```

For a step-by-step trace of all 22 events of one message, a runnable 10-stage
demo, and troubleshooting, open
[**`docs/pipeline-events.html`**](docs/pipeline-events.html) or read
[`sdk/README.md`](sdk/README.md) and
[pipeline reader limits](sampler/README.md#pipeline-stages-of-an-instrumented-process).

## Time travel

<p align="center">
  <img src="docs/assets/replay.svg" alt="Animated replay: a timeline cursor selects a recorded moment and the thread tiles show the stored states." width="100%">
</p>

Select **Timeline** in the section bar (or below the Summary charts). Open
**Past assessments** and select a finding, or drag the timeline handle back and
release it, to inspect a recorded moment. Filter past findings by severity and
type. Scroll the list or select **Load earlier** to check an earlier period.
Select **Live** to return. Past assessments check selected recordings in the
browser. They can miss brief problems and are computed again after a page
reload.
[Recording and replay limits](docs/measurement-limits.md#sampling-and-history)

## Performance profiles

On a target page, select **Profile** to inspect a process lifetime, start a
timed interval (**Start profiling** / **End profiling**), or choose local
**From** and **To** bounds. The **Process lifetime** picker discovers recorded
runs automatically from `/api/sessions` (grouping sampler reconnects while
keeping restarts separate) and offers warm-up trimming.

The profile combines bounded full-window 5 s `thread_rollup` summaries (which
catch short-lived workers between snapshots and exclude invalid rows from
means) with up to 64 `/api/replay` snapshots, `/api/resources` history, and
optional `/api/pipeline/history` histograms. **Ranked diagnosis** groups
related symptoms, keeps severity, confidence, and host/cgroup/application scope
separate, and links to peak recordings.

Choose **Save as baseline** to store a self-contained run summary, thread-group
breakdown, histograms, elapsed-time overlay, and user-entered context (build
label, workload, goal, completed work) under `data_dir/baselines/` outside
day-file retention. After restarting with a new build and repeating the
scenario, choose **Compare with baseline** (or compare any two saved runs in
**Compare runs**) to inspect comparability warnings, per-operation cost vs raw
rates/totals, multi-outcome improvements and regressions, elapsed-time
overlays, and matched thread groups. Saved summaries stay usable after original
recordings expire, with lost timeline drill-down marked explicitly.

## Ask an AI agent

`tri-scout` is an optional program that gives an LLM client, such as Claude
Code or Codex, read-only tools for the monitored processes. The client asks
the LLM. Triangulator holds no API key and calls no LLM. `make all`,
`make release`, and the packages do not contain `tri-scout`.

1. Download `tri-scout.mjs` from the [latest release](https://github.com/breakbadsp/triangulator/releases/latest/download/tri-scout.mjs)
   to the collector host. Install Node.js 24 or later. To build from source,
   `make scout` writes `build/tri-scout.mjs`.
2. Set the switch in `~/triangulator/config/collector.toml`:

   ```toml
   [scout]
   enabled = true
   ```

3. Register it with your client:

   ```sh
   claude mcp add tri -- node /path/to/tri-scout.mjs serve
   codex mcp add tri -- node /path/to/tri-scout.mjs serve
   ```

   From another machine, use `ssh collector-host node /path/to/tri-scout.mjs serve`
   as the command.

`tri-scout serve` exposes twelve read-only MCP tools:

- **Live status:** `list_targets` and `status_now`. Ask, for example, "Is
  something wrong with my processes now?". `status_now` fetches stored resource
  samples (`/api/resources`) per target so its verdicts and findings match a
  process's **Summary** page (including RSS growth), and states data gaps.
- **Session discovery:** `list_sessions(target?, window?)` discovers process
  lifetimes across day files, grouping sampler reconnects under one
  `(host, target, pid, process_start)` while keeping restarts separate.
- **Performance profiles & ranked diagnosis:** `performance_profile(target,
  window?, session?, detail?, tid?, metric?, run?, offset?)` combines bounded
  full-window thread rollups (including short-lived workers), up to 64 replay
  snapshots, resource history, and optional pipeline histograms with explicit
  coverage and affected-metric limits. `diagnose_performance(target, window?,
  session?, goal?, reference_baseline_id?, reference_window?)` ranks grouped
  performance problems using the same rules as the dashboard, incorporating
  overlapping stored incidents when available.
- **Saved baselines & run comparison:** `list_baselines(target?)` lists saved
  baselines (read-only) with retention/drill-down availability.
  `compare_runs(baseline, candidate, goal?, include_unchanged?)` compares saved
  baselines, recorded windows, or repeated trial arrays using the exact
  dashboard engine (comparability warnings first, separated rate/total/per-op
  cost, compatible 96-bucket histogram merging, zero-baseline protection, and
  matched thread groups).
- **Recorded history:** `timeseries(target, thread?, metric, window, step?)`,
  `top_threads(target, metric, window, n)`, and `compare(target, window_a,
  window_b)`. Use an exact target key from `list_targets`. Windows use
  inclusive start and exclusive end in Unix seconds. Metrics are `cpu_pct`,
  `run_delay_pct`, `read_bps`, and `write_bps`. Values are rollup means. Target
  values sum simultaneous thread values. Compare returns each metric for both
  windows and the absolute change, B minus A. Timeseries has at most 100 bucket
  means; step is seconds and increases as needed. Top threads caps `n` at 20
  and returns opaque lifetime tokens for use as thread selectors. Separate
  sessions and reused TIDs have separate tokens. Each result stays within
  16 KiB and reports omissions and unknown coverage. Discovery inspects at most
  64 recordings and 64 session/thread pairs per window. Threads absent from
  those recordings can be missed. Invalid rollups do not enter means. Missing
  samples, collector truncation, and unknown sampler throttle history are
  explicit.
- **Incident log:** `list_incidents` and `get_incident` (described below).

With `enabled = false` (the default), `tri-scout` exits with status 2 and sends
no request. `--config <path>` selects another `collector.toml`.

On the collector host, run `node build/tri-scout.mjs scan` to store incidents
from every recording. `scripts/start.sh collector` also starts it when the
built file is present and the switch is on (`scripts/stop.sh` stops only the
sampler and collector). It writes only to
`$TRIANGULATOR_HOME/data/scout/incidents.sqlite3`. Set `[scout] retention_days`
to change the 90-day default. Each pass reads the switch again. An edit to
`false` stops the scan at its next pass.

Ask "Was there an issue on 2026-10-29, and what was it?". One
`list_incidents` call with `window: {start: 1793232000, end: 1793318400}`
checks that UTC day. Bounds are Unix seconds; start is inclusive and end
is exclusive. An optional `target` selects an exact stored target key.
Results include overlapping incidents, newest first, with `start`, `end`,
`last_observed`, `state` (`open`, `recovered`, `process_ended`, or `stale`),
target, kind, severity, short summary, and ID. Use `get_incident` with that ID
for the stored rule evidence, first/worst/last observation timeline, and any
thread identified by the rule.

Both tools open the store read-only while scan writes. A missing store
explains that `tri-scout scan` has not run. Results stay within 16 KiB,
with at most 20 listed incidents, and report omissions. They state unknown
data completeness because the store has no coverage, packet-loss, access,
or throttle history. An empty list does not prove that no issue occurred.
The store has no per-sample timeline or contributor ranking. `open` means
active at the last scan (switching to `stale` after 120 s without newer
recordings), and `end` is the last finding time, not a confirmed recovery time.

## Performance

<p align="center">
  <img src="docs/assets/performance.svg" alt="Benchmark at 1,000 threads and 10 Hz: C++ collector CPU use was 4.08% of one core versus 32.2% for the former Python collector. Dashboard p95 latency was 0.89 ms versus 78.8 ms." width="100%">
</p>

[Benchmark method, results, and limits](docs/collector-comparison.md)

### Sampler performance lab

[![Measured sampler latency and throughput for 100, 300, and 500 native threads at 10 Hz](docs/assets/sampler-benchmark.svg)](docs/sampler-benchmark.html)

[**Open the interactive benchmark page**](docs/sampler-benchmark.html).
Download the HTML file and open it in a browser, or serve the repository with
`python3 -m http.server 8000` and visit
`http://localhost:8000/docs/sampler-benchmark.html`. The page works offline.
Select **1, 2, 5, or 10 Hz** to compare latency, delivered thread records per
second, CPU, and resident memory. Inspect the frequency grid and all 12 cases.

Measured with 100, 300, and 500 native threads: one busy thread; all others
sleep. Each case has three 30-second trials after at least five seconds of
warm-up. Latency includes `/proc` reads and loopback UDP delivery. Throughput
is the delivered rate at the configured frequency. Results apply to this host
and workload. The page defines each metric and its limits.

The driver timestamps datagrams with the kernel (`SO_TIMESTAMPNS_NEW`), so it
needs Linux 5.1 or later (or a vendor backport). On older kernels, such as the
4.18 kernel in AlmaLinux 8, it stops with "kernel receive timestamp is missing".
A tick that starts late or has latency over one period is counted
(`late_ticks`, `latencies_over_period`) and stays in the percentiles. Only a
lost or incomplete tick stops the run.

```sh
make benchmark-sampler-matrix  # About 22 minutes; writes build/sampler-benchmark.json
```

[Raw trials and host details](docs/sampler-benchmark.json) ·
[Benchmark driver](tests/benchmark_sampler.py) ·
[Native thread workload](tests/benchmark_target.cpp)

For continuous full-path thread-record capacity with the CPU budget disabled,
see [Sampler capacity benchmark](docs/sampler-capacity.md).

### Thread sampling throughput and latency

Measured directly on the same host on 2026-10-12. Each target has one busy
thread; its remaining threads sleep. Each row contains **30,000 timed batches**:
three repeats of 10,000 batches, each after a 5-second warm-up.

| Threads | Thread records/s | Mean batch (ms) | p50 (ms) | p90 (ms) | p99 (ms) | p100 (ms) | Mean/thread (µs) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 64,539 | 0.015 | 0.015 | 0.015 | 0.031 | 0.054 | 15.494 |
| 100 | 160,215 | 0.624 | 0.614 | 0.656 | 0.747 | 1.106 | 6.242 |
| 200 | 154,751 | 1.292 | 1.244 | 1.437 | 1.669 | 4.974 | 6.462 |
| 300 | 149,685 | 2.004 | 1.901 | 2.337 | 2.641 | 5.725 | 6.681 |
| 500 | 153,726 | 3.253 | 3.152 | 3.525 | 4.435 | 9.008 | 6.505 |

A batch validates the PID, scans the thread list, reads each thread's
`schedstat` and `wchan`, and then its `stat` and `io` unless the thread did not
run since its last full read. It then constructs the sample record. The table
was measured before this skip existed, when every thread had four reads. The benchmark
uses the production sampler functions and keeps their file descriptors open.
`CLOCK_MONOTONIC` measures each batch. Timing ends when the thread records are
complete. UDP, collector processing, resource scans, and memory-map scans are
outside this measurement.

Throughput is total thread records divided by total timed sampling duration.
The loop runs without a frequency limit. Percentiles use the nearest rank across
all three repeats; **p100 is the observed maximum**. Mean/thread is mean batch
time divided by the thread count, including the shared batch costs. All five
thread counts were measured directly. Keep host load comparable between runs.

Run the sampling benchmark:

```sh
make benchmark-sampling
```

After a performance change, rebuild and compare with the saved baseline:

```sh
make build/benchmark-sampling build/benchmark-target
python3 tests/benchmark_sampling.py --compare docs/sampling-performance.json
```

The test writes `build/sampling-performance.json` and prints throughput and
latency changes. It rejects comparisons with different case settings, host
metadata, build options, or target binaries. The saved results include summaries
for each repeat, pooled percentiles, source and binary hashes, and the method.
[Saved baseline](docs/sampling-performance.json) ·
[Test driver](tests/benchmark_sampling.py) · [Timed sampling path](tests/benchmark_sampling.cpp)

## Test results

Run `make check` for the normal checks. The dashboard check (`npm --prefix
dashboard run check`) runs type-checking, linting, formatting, Vitest, and the
pinned `777cf3a` parity oracle; it needs no Git history or network after
dependencies are installed. `npm --prefix dashboard run check:oracle-source`
verifies the fixture extraction and needs that pinned Git commit locally.

After `make check`, run `node tests/prove_dashboard.mjs` for the real collector
and Chromium proof. It uses owned fixtures and ports. Set `CHROMIUM` to select
the browser executable. This script does not record manual package QA passes.

Manual browser QA results are kept in the repository and checked in CI. Each case links to a
dated run record with its package version, steps, and evidence.
These results describe the tested versions. Cases marked `NOT_RUN` have no
recorded execution result.

<!-- qa-summary:start -->
| Status | Cases | Case IDs |
| --- | ---: | --- |
| PASSED | 15 | - |
| FAILED | 1 | QA-154 |
| BLOCKED | 16 | QA-126, QA-127, QA-128, QA-129, QA-130, QA-131, QA-132, QA-133, QA-005, QA-102, QA-104, QA-105, QA-109, QA-112, QA-113, QA-118 |
| NOT_RUN | 133 | QA-174, QA-173, QA-171, QA-170, QA-169, QA-168, QA-167, QA-166, QA-165, QA-164, QA-163, QA-162, QA-161, QA-160, QA-159, QA-158, QA-157, QA-156, QA-155, QA-153, QA-152, QA-151, QA-150, QA-149, QA-148, QA-147, QA-146, QA-145, QA-144, QA-143, QA-142, QA-141, QA-123, QA-124, QA-125, QA-134, QA-135, QA-136, QA-137, QA-138, QA-139, QA-140, QA-004, QA-006, QA-007, QA-008, QA-009, QA-010, QA-011, QA-012, QA-013, QA-014, QA-015, QA-016, QA-017, QA-018, QA-019, QA-020, QA-021, QA-022, QA-023, QA-024, QA-025, QA-026, QA-028, QA-029, QA-030, QA-031, QA-032, QA-033, QA-034, QA-035, QA-036, QA-037, QA-038, QA-039, QA-045, QA-046, QA-047, QA-048, QA-049, QA-050, QA-051, QA-052, QA-053, QA-054, QA-055, QA-056, QA-057, QA-058, QA-059, QA-060, QA-061, QA-062, QA-063, QA-064, QA-065, QA-067, QA-068, QA-069, QA-070, QA-071, QA-072, QA-073, QA-074, QA-075, QA-076, QA-077, QA-078, QA-079, QA-080, QA-081, QA-082, QA-083, QA-084, QA-085, QA-086, QA-087, QA-088, QA-089, QA-090, QA-091, QA-092, QA-093, QA-094, QA-095, QA-096, QA-098, QA-099, QA-100, QA-107, QA-121, QA-122 |
| **Total** | **165** | |
<!-- qa-summary:end -->

[All case results](docs/qa/test-cases.md#current-results) ·
[Run records](docs/qa/runs/) ·
[CI check](https://github.com/breakbadsp/triangulator/actions/workflows/qa-results.yml) ·
[How QA runs](docs/manual-qa.md)

## Documentation

- [**What Triangulator monitors**](docs/what-triangulator-monitors.md) — monitored signals, Linux sources, detection rules, triangulation playbooks, measured cost, and limitations.
- [Design decisions](docs/design-decisions.md), [multi-target decisions](docs/multi-target-design.md), [collector decisions](docs/collector-reference.md), and [HTTP server](docs/http-server.md).
- [Measurement limits](docs/measurement-limits.md), [C++ standards](docs/cpp-coding-standards.md), [mutation testing](docs/mutation-testing.md), and [self-hosted CI runner](docs/self-hosted-runner.md).
- [Sampler](sampler/README.md), [collector](collector/README.md), [pipeline SDK](sdk/README.md), [alerting](alerting/README.md), and [configuration](config/).
- [Sampler performance optimisations](docs/sampler-performance-optimisations.md), [target impact](docs/target-impact.md), and [sampler capacity](docs/sampler-capacity.md).
- [Pipeline events animation](docs/pipeline-events.html), [HTTP server animation](docs/dashboard-http-animation.html), and [wire format animation](docs/wire-format-overview.html).
- [Bug lab](bug-lab/README.md), [long-running soak tests](scripts/soak/README.md), [manual QA](docs/manual-qa.md), [test cases](docs/qa/test-cases.md), and [planned work](TODO.md).

[MIT license](LICENSE)
