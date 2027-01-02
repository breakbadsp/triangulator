# What Triangulator Monitors — and How It Helps Catch Issues Early

A candid technical guide to the Linux signals Triangulator collects, where each value comes from, how combining independent signals separates competing root causes, which findings can warn you before a failure (and which can actually page you), what collection costs, and what remains invisible.

> **Summary:** Triangulator runs a single **unprivileged** C++23 sampler per host (as the target process user) that reads Linux kernel state across threads, scheduler delay, wait channels, cgroup v2 limits, PSI pressure, memory residency and VMAs, sockets and TCP diagnostics, process identity/exits, and optional C++ pipeline stage rings. It sends bounded UDP datagrams with **no local telemetry storage** to a separate C++23 collector for live inspection, replay, ranked performance diagnosis, equivalent-work run comparison, standalone alerting, and optional read-only AI agent triage (`tri-scout`).

**Jump to:**
[Why triangulation matters](#why-triangulation-matters) ·
[How collection works & effective cadence](#how-collection-works-and-effective-cadence) ·
[Triangulation playbooks](#what-production-problems-you-can-investigate-triangulation-playbooks) ·
[Early warning & what can page you](#early-warning-active-degradation-and-what-can-actually-page-you) ·
[Diagnosis, baselines & agent triage](#diagnosis-equivalent-work-baselines-and-agent-triage) ·
[Signal reference (domains 1–8)](#monitored-signals-sources-and-significance) ·
[Container & kernel compatibility](#container-and-kernel-compatibility) ·
[Measured production cost](#measured-production-cost) ·
[Honest boundaries](#honest-boundaries-where-triangulator-shines-and-what-remains-unknown)

---

## Why triangulation matters

No single Linux counter proves a root cause on its own:

- A thread waiting in `futex` can be a **deadlock**, a **lock convoy**, or a **healthy idle worker** waiting for work.
- Rising `VmRSS` can be a **memory leak**, **expected cache warm-up**, or **file-backed page cache**.
- Slow responses on a multi-threaded server can be **one saturated thread** (while whole-process CPU looks modest), **cgroup `cpu.max` throttling** (while host cores sit idle), **host CPU contention**, or a **downstream peer advertising a zero TCP receive window**.
- An `ENOMEM` failure can happen with plenty of free RAM when a process exhausts `vm.max_map_count` or its soft `RLIMIT_AS`.

Almost every counter Triangulator reads can be checked by hand with `ps`, `ss`, `cat /proc/...`, or `dmesg`. Triangulator's practical usefulness is that it **continuously samples these orthogonal layers of the same process on one synchronized clock**, keeps bounded history for replay and before-and-after comparison, and lets you cross-check competing explanations — **application code, cgroup limits, host contention, or network peers** — without requiring root, eBPF/BTF, or kernel modules on the production host.

---

## How collection works and effective cadence

Triangulator separates low-overhead production collection from storage and analysis across two static C++23 binaries with zero runtime dependencies on the production host:

```mermaid
flowchart LR
  subgraph Prod["Production host (unprivileged, target user)"]
    K["Linux kernel sources<br/>/proc · /sys/fs/cgroup · sock_diag · pidfd · /dev/kmsg"]
    SHM["Optional C++17+ SDK<br/>/dev/shm/pipemon_&lt;pid&gt;"]
    S["triangulator-sampler<br/>1 process · 1 thread · adaptive CPU budget (10% default)<br/>No local telemetry storage · non-blocking UDP"]
    K --> S
    SHM -. "--enable-pipeline" .-> S
  end

  subgraph Mon["Monitoring host (separate machine or loopback)"]
    C["triangulator-collector<br/>Rates · 5 s rollups · 1 s replay · SQLite day files"]
    UI["Embedded Dashboard<br/>Live · Timeline · Profiles · Baselines · Compare"]
    A["alerting/ daemon (optional)<br/>Polls /api/fleet · 15 pager rules · Webhook/SMTP"]
    SC["tri-scout (optional)<br/>Read-only MCP tools · Continuous incident scan"]
    C --> UI
    C -. "GET /api/fleet" .-> A
    C -. "Read-only SQLite + HTTP" .-> SC
  end

  S -- "7 bounded UDP wire formats<br/>TMON · TRES · TVMA · TPIN · TEND · TTGT · TPIP" --> C
```

*Note on sampler I/O:* The sampler writes **no local telemetry storage** to disk; it only emits non-blocking UDP datagrams plus rate-limited stderr warnings (at most once per 60 s per warning kind) and bounded startup/reload/target lifecycle lines (at most 10 per 60 s per target), which `scripts/start.sh` redirects to `logs/sampler.log`.

### The seven telemetry streams

Datagrams are bounded and MTU-safe (≤ 1,400 bytes per packet, variable-length where chunked or partial), sent over non-blocking UDP. Most missing sources are explicitly flagged on the wire so unavailable values are not mistaken for zero — with specific exceptions noted below.

| Stream | Wire format | Default cadence | Primary sources | Hard safety bounds & caveats |
| --- | --- | --- | --- | --- |
| **Threads & scheduler** | `TMON` v2 | **5 Hz** (0.2–10 Hz) | `/proc/PID/task/TID/{stat,schedstat,wchan,io}` | ≤ 2,550 threads/target (excess threads are omitted with a sampler stderr warning; `TMON` has no thread-truncation wire bit); quiet sleepers skip `stat`+`io` |
| **Resources, PSI & sockets** | `TRES` v2 | **2 s** (1–60 s, or off) | `/proc/pressure/*`, cgroup v2, `/proc/PID/{fd,limits,io,status}`, `/proc/meminfo`, `sock_diag`, `/proc/PID/net/*` | 140 summary counters; ≤ 4,096 FD links scanned; top 24 fullest sockets; ≤ 1 heavy scan/tick across all targets |
| **Virtual address space** | `TVMA` v1 | **30 s** summary / **60 s** `maps` (or off) | `/proc/PID/{status,stat,limits,maps}`, `/proc/sys/vm/max_map_count` | ≤ 1,000 coalesced VMA regions; `maps` read every 2nd memory sample in bounded turns (≤ 50 ms/turn) |
| **Process identity & posture** | `TPIN` v1 | **10 s** (and session start) | `/proc/PID/{cmdline,exe,cwd,stat,status,oom_score_adj}` | Text caps excluding NUL: command ≤ 383 B, `exe`/`cwd` ≤ 159 B, CPU list ≤ 47 B (truncation/hidden flags set) |
| **Exit forensics** | `TEND` v2 | **On exit** (repeated 5×) | `pidfd_open`/`PIDFD_GET_INFO` (Linux 6.15+) or zombie `stat` field 52; best-effort `/dev/kmsg` | ≤ 6 kernel log lines (≤ 191 B text each); `/dev/kmsg` time cap `min(tick/4, 50 ms)` |
| **Target & sampler health** | `TTGT` v1 | **10 s** (and state changes) | Discovery (`/proc/PID/comm`), `CLOCK_THREAD_CPUTIME_ID` | ≤ 16 targets/sampler (default 8); ≤ 512 `/proc` entries/tick; discovery starts ≥ 10 s apart |
| **App pipeline stages** *(opt-in)* | `TPIP` v1 | **Per tick** (`--enable-pipeline`) | `/dev/shm/pipemon_<pid>` lock-free rings (`sdk/pipemon.hpp`) | ≤ 32 stages; ≤ 65,536 events/tick drained; 96-bucket histograms; ≤ 4 tail spans/stage (16/tick) |

### Effective cadence under multi-target load and CPU budgeting

The configured intervals (`rate_hz = 5`, `resource_interval_s = 2`, `memory_interval_s = 30`) are targets, not rigid guarantees:

- **One heavy scan per tick across all targets:** Resource scans and `maps` scans share a single heavy-scan slot per sampler tick. With **16 targets at 5 Hz** and `resource_interval_s = 2`, each target's actual resource interval stretches evenly to **~3.2–3.4 s**, a memory turn arrives about every **~54 s**, and because full `/proc/PID/maps` scans run on every second memory sample, full `maps` layout updates can approach **~109 s** (and longer if a target's `maps` takes multiple 50 ms turns). The collector measures and displays the actual observed interval next to the configured one.
- **Adaptive CPU budget (not a hard kernel cap):** `cpu_budget_pct` defaults to **10%** of one core, measured in ~5-second windows via `CLOCK_THREAD_CPUTIME_ID`. When total sampler CPU exceeds the budget, the sampler lowers its effective rate down to a floor of **0.2 Hz** (slowing non-critical targets first when `critical_names` are configured, with `critical_extra_budget_pct` defaulting to +5%). At the 0.2 Hz floor, CPU use can still exceed the budget if the configured targets are too expensive to scan.

---

## What production problems you can investigate: triangulation playbooks

The table below shows 12 failure classes and how combining independent signals narrows competing explanations. Triangulator includes synthetic fixtures for these failure shapes in [`bug-lab/bugbench.c`](../bug-lab/bugbench.c) to evaluate detection — fixture availability is not a detection guarantee, and recorded manual QA results live in [docs/qa/test-cases.md](qa/test-cases.md#current-results).

| Failure class (and `bugbench` fixture) | Primary signals | Corroborating / disambiguating signals | Competing explanation this rules out |
| --- | --- | --- | --- |
| **Single hot thread** (`cpu-spin`) | One thread `cpu_pct ≥ 90%`, `utime` dominant | Other threads idle; low host/cgroup PSI; high single-thread CPU share | Whole-process CPU looks modest ("12% of an 8-core box") while work queues behind one thread |
| **Kernel spin / yield loop** (`yield-storm`) | Thread `cpu_pct ≥ 90%` + `≥ 50%` kernel (`stime`) share + `≥ 100` switches/s | Low thread syscall I/O (`< 1 MB/s`) and low major faults (`< 10/s`) | Distinguishes `sched_yield` / zero-timeout poll loops from genuine computation or heavy I/O |
| **Cgroup CPU quota throttle** (`cpu-throttle`) | Cgroup `cpu.stat` `throttled_pct ≥ 5%` + thread `run_delay_pct` elevated | Low **host** CPU PSI (`< 5%`) alongside a finite `cpu.max` quota | Separates container quota clipping from host-wide oversubscription |
| **Host CPU oversubscription** (`cpu-oversub`) | Elevated `run_delay_pct` across runnable threads + elevated **host** CPU PSI | No cgroup quota throttling (or `cpu.max = max`) | Points to host or CPU-affinity contention rather than a container quota |
| **Worker hang / deadlock** (`deadlock`) | Configured `[[watch]]` thread exceeds `2 × wake_ms + 2 × interval` (or unwatched thread quiet ≥ 30 s) | `wchan` stuck in `futex` with zero CPU and zero switches while PID stays alive | Process still passes PID/liveness checks while workers are wedged (note: `/proc` still cannot prove lock ownership; confirm with a stack dump) |
| **Lock convoy** (`lock-convoy`) | `≥ 75%` of a ≥ 4-thread family spends `≥ 70%` in `futex` and wakes `≥ 5` times/s | Combined family CPU `≤ 10%` of one core; inspect what another thread waits on (`D` state, socket, `nanosleep`) | Low CPU looks "idle" despite collapsed throughput (caveat: tiny-task worker pools can look similar) |
| **Memory leak → OOM** (`mem-leak`, `mem-oom`) | Sustained `VmRSS` slope (`≥ 80%` rising steps, `≥ 1 MiB/min`, `≥ 1 MiB` fitted gain over 30–180 s) + `RssAnon` growth | `/proc/PID/maps` layout diff shows which category grew; cgroup `memory.current`, `memory.events` (`max`), and memory PSI climb before `oom_kill` | Separates sustained resident growth from cold start or reclaimable file cache (caveat: slope does not prove a leak or predict exact OOM time) |
| **VMA / virtual bloat** (`vm-bloat`) | `vma_count ≥ 75%` of `vm.max_map_count` or `VmSize ≥ 75%` of soft `RLIMIT_AS` | `VmRSS` may stay small while `maps` shows anonymous + guard VMA surge | Explains `ENOMEM` failures on `mmap()`/`pthread_create()` when RAM graphs look fine |
| **FD & socket leak** (`fd-leak`, `close-wait`) | `/proc/PID/fd ≥ 75%` of soft `RLIMIT_NOFILE` or TCP `CLOSE-WAIT ≥ 10` | `sock_diag` + best-effort counterparty resolution name the affected peer/port | Exposes accumulating descriptors and unclosed sockets before `EMFILE` hits |
| **Synchronous disk / NFS stall** (`disk-sync`) | Threads in state `D` with kernel `wchan` symbol | Cgroup/host I/O PSI (`some`/`full`) + `/proc/PID/io` block `read_bytes`/`write_bytes` | Separates storage/driver stalls from user-space CPU or lock waits |
| **Major-fault thrashing** (`major-faults`) | Thread `majflt/s` elevated alongside memory PSI `some ≥ 5%` | `RssFile`/`VmSwap` context; Diagnosis downgrades brief startup bursts (`≤ 30 s` from start, no PSI) to `info` | Separates active reclaim/swap-in thrashing from benign cold-start binary paging |
| **Slow local reader vs. stalled peer** (`tcp-slow`, `udp-drop`, `listen-full`) | Local reader: `rx_fill_pct ≥ 80%`, `accept_fill_pct ≥ 80%`, or `Udp RcvbufErrors`. Downstream stall: `tx_queue > 0` with `tx_fill_pct ≥ 80%` or `peer_window == 0` | `tcp_info` (`ca_state`, `rtt`, `total_retrans`) + best-effort counterparty name | Narrows whether *this* process isn't draining, the peer advertised a zero window, or the network path is losing segments (a full send buffer alone without `peer_window == 0` can also be network loss) |

---

## Early warning, active degradation, and what can actually page you

> [!IMPORTANT]
> **Dashboard findings and pager alerts are not the same engine.**
> The dashboard (and `tri-scout`) evaluates the full TypeScript rule set in `dashboard/src/lib/assess/`. The optional standalone Python alerting daemon (`alerting/`) polls `GET /api/fleet` and implements **15 specific rules** — it does **not** currently fire pager alerts for RSS growth, VMA/`RLIMIT_AS`/stack pressure, thread growth/churn/convoys, cgroup CPU throttling, PSI stalls, cgroup memory headroom (only post-kill `cgroup_oom`), socket buffer fill/zero-window/`CLOSE-WAIT`/retransmits, or pipeline SLA breaches.

Available warning time before an outage depends on **remaining headroom, growth rate, effective sampling cadence, and whether the relevant signal has a configured alert-delivery rule**. For example, in `bugbench.c`'s `fd-leak` fixture (300-FD limit, 4 FDs/s), the 75% warning leaves ~19 seconds of headroom and 90% leaves ~7.5 seconds before sampling and delivery lag; a slower production leak (e.g., 1 FD/min on a 4,096 limit) leaves hours.

### Condition-by-condition detection and paging matrix

| Looming or active issue | Dashboard assessment rule (exact conditions) | Can standalone `alerting/` page on it? | Horizon & practical caveat |
| --- | --- | --- | --- |
| **FD exhaustion (`EMFILE`)** | Warning at **≥ 75%**, critical at **≥ 90%** of soft `RLIMIT_NOFILE` | **Yes** (`fd_exhaustion`, configurable `fd_warn_pct`/`fd_crit_pct`) | **Ahead of failure** while headroom remains; FD link scan caps at 4,096 entries |
| **Watched worker hang or spin** | Serious if quiet `> 2 × wake_ms + 2 × sample_interval`, or if CPU `≥ 90%`; warning if a rule matches no live thread | **Yes** (`watched_stuck`) | **Seconds after missed wake** (before upstream queues overflow); requires configuring `[[watch]]` prefixes |
| **Thread CPU saturation / spin loop** | Serious at `≥ 90%` of 1 core (kernel spin called out when `system/cpu ≥ 50%`, switches `≥ 100/s`, I/O `< 1 MB/s`, major faults `< 10/s`). Info at `≥ 60%` process CPU share on one thread (when total CPU `≥ 1%`, `> 1` thread, none saturated) | **Yes** (`cpu_warn` default 50%, `cpu_critical` default 90%, sustained `cpu_sustain_secs` = 5 s) | **Early bottleneck warning** (60% share / 50% alert) to **active saturation** (90%) |
| **CPU run-queue starvation** | Warning if process `cpu ≥ 10%` and `run_delay > 25%` of CPU; else fallback warning if any thread `run_delay ≥ 20%` | **Yes** (`starved`: thread `run_delay ≥ 20%`, sustained 3 × 5 s windows by default) | **Active / early latency pressure**; unavailable if `status_fallback = true` |
| **Uninterruptible kernel wait (`D`)** | Warning if any thread is in `D`; serious if all available `state_mix` samples of a `D` thread are `kernel` | **Yes** (`kernel_wait`: all samples in `D` for `kernel_wait_secs` = 5 s) | **Active I/O or driver stall** within seconds |
| **Process frozen (`SIGSTOP`/debugger)** | Critical if all active threads are `stopped`; warning if a subset are `stopped` | **Yes** (`process_frozen`, all active threads stopped) | **Immediate active outage** |
| **Process exited / cgroup OOM kill** | Critical on recorded `TEND` exit or `cgroup memory.events oom_kill_delta > 0` | **Yes** (`process_exited`, `cgroup_oom`) | **Post-event forensic notice** (exit code 0 sends no reminders in `alerting/`) |
| **Listen overflows & UDP receive drops** | Serious on `ListenOverflows`/`ListenDrops` delta `> 0` or `Udp/Udp6 RcvbufErrors` delta `> 0` | **Yes** (`socket_drops`) | **Active drops** (namespace-wide counters) |
| **Monitor health / visibility loss** | Critical if `sampler_silent` or `target_absent`; warning if `packet_loss_pct > 1%` or `> 50%` threads unreadable (`no_access`) | **Yes** (`sampler_silent`, `target_absent`, `packet_loss` default 20%, `access_lost`, `collector_unreachable`) | **Self-health** — tells you when the monitor itself is degraded |
| **Sustained RSS growth** | Warning when ≥ 6 contiguous same-PID non-stale points spanning ≥ 30 s within 60/120/180 s windows have `≥ 80%` rising steps, slope `≥ 1 MiB/min`, and fitted gain `≥ 1 MiB` (overview also requires available, non-stale memory summary) | **No** *(dashboard & `tri-scout` only)* | **Ahead of OOM** on sustained growth; does not prove a leak or predict exact OOM time |
| **Cgroup memory headroom & reclaim** | Warning at `≥ 90% memory.max` or `memory.events max` delta `> 0`; memory PSI warning `some ≥ 5%`, serious `full ≥ 2%` | **No** *(only post-kill `cgroup_oom` pages)* | **Ahead of OOM kill** while reclaim is still coping; `memory.current` includes page cache |
| **VMA / `RLIMIT_AS` / stack exhaustion** | Warning at `≥ 75%`, critical at `≥ 90%` for `vma_count / max_map_count` and `VmSize / RLIMIT_AS` (soft); warning at `≥ 75%` for `[stack] / RLIMIT_STACK` (soft) | **No** *(dashboard & `tri-scout` only)* | **Ahead of `ENOMEM` / `SIGSEGV`**; pthread stacks are fixed anonymous ranges, not `[stack]` |
| **Thread leak & thread churn** | Growth warning (serious at `≥ 75% pids.max` or ETA `≤ 10 min`) using 15 s minima (`≥ 8` bins over `≥ 120 s`, `≥ +20` threads, `≥ +10%`, `≥ 60%` rises, `≤ 20%` falls, ≥ 2 rises in last 3, ≥ 25% growth in each half); `pids.current ≥ 90% pids.max`; churn info at `≥ 10` born+died/min | **No** *(dashboard & `tri-scout` only)* | **Ahead of `EAGAIN`** with conditional ETA when `pids.max` is known |
| **Cgroup CPU throttling & PSI** | Cgroup throttle warning `≥ 5%`, serious `≥ 25%`; CPU PSI warning `some ≥ 20%`; I/O PSI warning `some ≥ 10%`, serious `full ≥ 5%` | **No** *(dashboard & `tri-scout` only)* | **Early / active quota and resource contention** |
| **Socket buffer fill, zero-window, `CLOSE-WAIT`, retransmits, TCP pressure** | Warning at accept queue `≥ 80%`, `rx_fill ≥ 80%` (serious if that socket also has `drops_delta > 0`), `tx_queue > 0` with `tx_fill ≥ 80%` or `peer_window == 0` (data-moving TCP states), `CLOSE-WAIT ≥ 10`, TCP queue drops `> 0`, retransmits `≥ 2%` (on `≥ 100` out segs), NIC drops/errors `> 0`; serious on `tcp_mem` pressure | **No** *(only `ListenOverflows`/`ListenDrops` and `Udp RcvbufErrors` page via `socket_drops`)* | **Ahead of drops** (80% buffers, `CLOSE-WAIT`, `peer_window == 0`) or **active loss** |
| **Major page faults & swap** | Overview warning on any summed thread `major_faults_per_s > 0`; Memory tab serious at `≥ 10/s` + memory PSI `some ≥ 5%`, warning at `≥ 50/s` alone; info when `VmSwap ≥ 10%` of positive RSS | **No** *(dashboard & `tri-scout` only)* | **Active paging stalls**; cold swap alone is `info` only |
| **Lock convoy / unwatched quiet threads / replaced code** | Info findings: convoy (`≥ 75%` of ≥ 4-thread family on `futex`, `≥ 5` switches/s, `≤ 10%` combined CPU); unwatched quiet `≥ 30 s`; deleted mapped code/library regions (shown in Memory tab, filtered out of Summary overview) | **No** *(dashboard only)* | **Diagnostic hints**, not high-certainty alarms |
| **Pipeline stalls & SLA breaches** | Pipeline live/history views: exact drop counts, lower-bound SLA breaches, stall intervals vs summed stage work SLAs, background-work overlap | **No** *(Pipeline UI, Profiles & `tri-scout` only)* | **Ahead of client timeouts** when instrumented with `sdk/pipemon.hpp` |

### Live vs. recorded vs. stored evidence

Understanding the difference between Triangulator's three views avoids false confidence during post-incident reviews:

- **Live dashboard view:** Holds the last 10 s of thread samples in collector memory plus browser live series (`thread churn` requires consecutive live updates; process-level fault fallback uses two live memory summaries). When a target disappears after a populated observation, the tab preserves the **Final process view** so crash evidence stays readable — though a rapid PID replacement before an absent transition can bypass it, and a known clean exit (code 0) auto-resumes when a replacement reports threads.
- **Recorded replay (`/api/replay`, Timeline):** Complete dashboard snapshots default to **1 s** cadence (configurable 0.5–60 s, or `0` to disable; raw tick storage `store_raw` defaults to **off**). Replay points you to the *first affected recorded frame*, not necessarily exact sub-second onset. Recorded assessments start with an empty live series and have no live memory history, and browser Past Assessments sample at most **120 recordings** per period (so brief spikes can be missed).
- **Continuous incident store (`tri-scout scan`):** Scans recordings in batches of 256 per file per pass (logging and skipping malformed recordings) and stores episodes in `incidents.sqlite3` (90-day default `retention_days`, configurable). It supplies historical RSS points from SQLite resource rows, but does not have the browser's cached memory layout. `list_incidents` caps responses at 20 incidents / 16 KiB and reports unknown data completeness because the incident store has no coverage, packet-loss, access, or throttle history.

---

## Diagnosis, equivalent-work baselines, and agent triage

Beyond single-moment checks, three higher-level capabilities turn raw history into engineering decisions:

1. **Ranked Performance Diagnosis (`Profile` tab & `diagnose_performance`):** Combines full-window 5 s `thread_rollup` summaries (which include short-lived workers between snapshots and exclude `valid = 0` rows from means) with up to 64 stratified `/api/replay` snapshots, `/api/resources` history, and optional `/api/pipeline/history` histograms. It **groups related symptoms** (for example, cgroup CPU throttling + runnable delay + pipeline p99 regression become one ranked item), separates **severity**, **confidence**, and **scope** (`application`, `cgroup`, `host`, `mixed`, `monitor`), surfaces **conflicting signals**, downgrades brief startup major-fault bursts to `info`, and explicitly notes that parallel thread waits must not be summed into wall-clock savings.
2. **Saved Baselines & Equivalent-Work Run Comparison (`Compare runs` & `compare_runs`):** One of Triangulator's strongest practical uses is **verifying performance changes before full rollout**. You can save a self-contained run summary — metrics, thread-group breakdown, 96-bucket histograms, elapsed-time overlay, and user-entered context (build label, workload, goal, completed work count) — under `data_dir/baselines/` (bounded to **100 baselines of up to 256 KiB each**), outside the 7-day day-file retention window.
   - Saved summaries stay comparable even after original recordings expire (with lost timeline drill-down marked explicitly).
   - Comparison checks **comparability warnings first** (different hosts, durations, workloads, coverage gaps), separates raw rates/totals from **per-operation cost** (computed only when completed-work counts exist), merges compatible 96-bucket histograms bucket-by-bucket before computing percentiles (never averaging per-second p99s), and avoids bogus percentage deltas on zero baselines.
3. **Read-Only AI Agent Triage (`tri-scout serve`):** Optional Node.js 24+ MCP server (off by default, not bundled in sampler/collector release tarballs) exposing 12 bounded, read-only tools (`list_targets`, `status_now`, `list_sessions`, `performance_profile`, `diagnose_performance`, `list_baselines`, `compare_runs`, `timeseries`, `top_threads`, `compare`, `list_incidents`, `get_incident`) that import the dashboard's assessment, diagnosis, and comparison code. Triangulator holds no API keys and calls no LLM; every tool stays within 16 KiB and reports omissions and coverage limits (note: `status_now` can still return a clean verdict when resource history is unavailable, conditional on observed evidence).

---

## Monitored signals, sources, and significance

This reference maps each monitored domain to its exact Linux or shared-memory source so any reading can be verified directly on the host.

### 1. Threads, CPU, scheduler delay, and wait channels (`TMON` v2 · default 5 Hz)

| Signal | Exact Linux source | Significance | Honest caveat |
| --- | --- | --- | --- |
| **Per-thread CPU (`utime`, `stime`)** | `/proc/PID/task/TID/stat` fields 14 & 15 | Identifies hot threads and user vs. kernel split (`utime` vs. `stime`). | Clock-tick resolution (usually 10 ms) smooths sub-tick bursts. |
| **Run-queue delay & timeslices** | `/proc/PID/task/TID/schedstat` fields 2 (ns runnable waiting) & 3 (timeslices); or `voluntary_ctxt_switches` in `status` if `status_fallback = true` | Measures scheduler contention directly (time ready to run without a CPU) and wakeup/switch rate. | Run delay is unavailable under `status_fallback = true`. High switch rates alone are normal for busy I/O workers and do not trigger an alarm by themselves. |
| **State & wait channel (`wchan`)** | `/proc/PID/task/TID/stat` field 3 + `/proc/PID/task/TID/wchan` | Classifies threads into Running, Kernel wait (`D`), Stopped (`T`/`t`), Futex, Poll/epoll, Socket, Pipe/eventfd, Sleep (`nanosleep`), Other, or No access. | `wchan` cannot prove deadlock or name a mutex owner; running threads read `0`; cross-user or `kptr_restrict` hides `wchan`. |
| **Last CPU core (`processor`)** | `/proc/PID/task/TID/stat` field 39 | Shows core placement and detects hot threads piled onto the same CPU. | Instantaneous last-CPU sample at tick time, not a full migration trace. |
| **Per-thread major faults & syscall I/O** | `stat` field 12 (`majflt`); `/proc/PID/task/TID/io` (`rchar`, `wchar`) | Attributes paging stalls and read/write syscall volume to individual threads. | `rchar`/`wchar` include sockets, pipes, and cached files; `io` requires running as the target user. |
| **Thread count, churn & generation** | `/proc/PID/task` directory entries across ticks | Tracks thread growth (leak detection) and creation/exit churn; collector increments `generation` on TID reuse. | Threads created and exited between ticks are missed; churn is strictly a lower bound. |
| **Watched-thread liveness** | Collector `last_ran` (latest `schedstat` switch or `stat` CPU tick change) vs. `[[watch]]` `wake_ms` | Detects periodic workers that stop waking or start spinning at `≥ 90%` CPU. | Requires configuring thread-name prefixes (`1–15` bytes, up to 64 rules). |
| **Process load** | Dashboard EWMA of summed CPU + run delay + `D`-state count | Process-scoped equivalent of `/proc/loadavg`. | Computed in the browser from live updates. |

*Quiet-thread optimization:* Sleeping threads (`S`) whose `schedstat` (including runtime ns) and `wchan` match their prior full read skip `stat` and `io` (2 reads instead of 4, cutting sampler CPU ~33–52% on quiet/waking workloads). Trade-off: an external rename via `/proc/PID/task/TID/comm` is not picked up until the thread next runs or changes `wchan`.

### 2. Host & cgroup PSI and resource limits (`TRES` v2 · default 2 s)

| Signal | Exact Linux source | Significance | Honest caveat |
| --- | --- | --- | --- |
| **Host & cgroup PSI (`cpu`, `memory`, `io`)** | `/proc/pressure/{cpu,memory,io}` and `/sys/fs/cgroup/<cgroup>/*.pressure` (interval deltas from cumulative `total=` μs; `avg10` on first sample) | Kernel-measured wall-time percentage that *some* or *all* (`full`) tasks stalled for CPU, memory reclaim, or I/O. | System-wide CPU `full` PSI is undefined in Linux (reported as zero). High cgroup CPU PSI indicates contention inside the cgroup — check `cpu.stat` throttling to confirm quota exhaustion. Host and shared-cgroup PSI include sibling processes. |
| **Cgroup v2 memory, CPU & PIDs** | `memory.{current,max,high,events}` (`max`, `oom_kill`), `cpu.{max,stat}` (`nr_periods`, `nr_throttled`, `throttled_usec`), `pids.{current,max}` | Tracks container/service quotas, reclaim hits, CFS throttling share, and spawn headroom. | Cgroup v2 only; reads the target's immediate cgroup without walking ancestor limits. `memory.current` includes reclaimable page cache. |
| **File descriptors** | `/proc/PID/fd` count vs. `/proc/PID/limits` (`Max open files` soft & hard) | Measures open FD headroom against `RLIMIT_NOFILE`. | Link scanning caps at 4,096 descriptors (`DescriptorScanTruncated` flag set if exceeded). |

### 3. Memory residency, virtual address space, and layout diffs (`TRES` v2 · 2 s & `TVMA` v1 · 30 s / 60 s)

| Signal | Exact Linux source | Significance | Honest caveat |
| --- | --- | --- | --- |
| **Resident memory & swap** | `/proc/PID/status`: `VmRSS`, `RssAnon`, `RssFile`, `RssShmem`, `VmHWM`, `VmSwap` | Separates private anonymous RAM from file-backed and shared pages, peak RSS, and swapped bytes. | `VmSwap` alone is `info`-only (when `≥ 10%` of positive RSS); cold swapped pages have no runtime cost until faulted back in. |
| **Host memory headroom** | `/proc/meminfo`: `MemTotal`, `MemAvailable`, `MemFree`, `Cached`, `SwapTotal`, `SwapFree` (shared read across targets) | Shows host RAM and swap pressure when cgroup limits are unset or shared. | Host-wide, not attributable to one target. |
| **Virtual memory & soft limits** | `/proc/PID/status`: `VmSize`, `VmPeak`, `VmData`, `VmStk`, `VmExe`, `VmLib`, `VmPTE`, `VmLck`; `/proc/PID/limits` (soft `RLIMIT_AS`, soft `RLIMIT_STACK`) | Tracks address-space reservation, page-table size (`VmPTE`), locked pages (`VmLck`), and soft limits. | Virtual size is reservation, not physical RAM; pthread stacks are fixed anonymous ranges, not `[stack]`. |
| **Process fault totals** | `/proc/PID/stat` fields 10 (`minflt`) & 12 (`majflt`) | Cumulative process minor and major faults including exited threads. | Used as fallback major-fault rate from two live memory summaries when per-thread rates are unavailable (not available in recorded mode). |
| **VMA count, coalesced map & diffs** | `/proc/PID/maps` (every 2nd memory sample) + `/proc/sys/vm/max_map_count` | Counts VMAs against kernel cap, classifies regions (`[heap]`, `[stack]`, code, `.so` libraries, files, anonymous, `PROT_NONE` guards, kernel), diffs against earliest retained complete layout (or user-reset baseline), and flags `(deleted)` code/library mappings. | Does **not** show resident pages per VMA, heap allocation sites, or stack depth. Capped at 1,000 coalesced regions; retained baseline may postdate process startup; reading `maps` acquires the target's `mmap_lock` (self-instrumented via `maps_read_us`, `maps_read_max_us`, `maps_reads`). |

### 4. Sockets, backpressure, counterparties, and network stack (`TRES` v2 · default 2 s)

| Signal | Exact Linux source | Significance | Honest caveat |
| --- | --- | --- | --- |
| **Per-socket queues, memory & states** | Netlink `sock_diag` (TCP4/6, UDP4/6, Unix stream/dgram/seqpacket) matched via `/proc/PID/fd` `socket:[INODE]` | `Recv-Q`, `Send-Q`, listener accept backlog (`rx_queue` vs. `tx_queue` + `somaxconn`), `SO_MEMINFO` (`rmem_alloc`/`rcvbuf`, `max(wmem_queued, wmem_alloc)/sndbuf`, per-socket `drops`), matched/unmatched socket totals, and per-target TCP state counts (`ESTAB`, `CLOSE-WAIT`, `SYN-RECV`, `CLOSE`, etc.). | Top **24 fullest sockets** only (truncated flag set if exceeded); shared `sock_diag` cache serves snapshots up to `min(resource_interval / 2, 1 s)` old; requires sharing the target's network namespace. |
| **Per-socket `tcp_info`** | `sock_diag` `INET_DIAG_INFO`: `rtt`, `rttvar`, `ca_state`, `total_retrans`, `unacked`, `lost`, `notsent_bytes`, `last_data_sent/recv`, `busy`/`rwnd_limited`/`sndbuf_limited` (4.10+), `peer_window` (detected by returned struct length; Linux 5.4+) | Pinpoints specific TCP connections with congestion (`Disorder`/`CWR`/`Recovery`/`Loss`), retransmits, high RTT, or zero-window stalls. | `TcpLimited` percentages are suppressed if shared cache age shifts by `> 5%` of the interval. |
| **Counterparty resolution** | Same-host peer inode → `/proc/PID/fd` + `/proc/PID/comm`; collector reverse 4-tuple & monitored `LISTEN` matching; `[endpoints]` labels in `collector.toml` | Attaches readable peer target, local process, or static endpoint names to sockets and findings. | Best-effort: bounded scans, cache expiry, shared private IPs across container networks can mis-match cross-host peers, and idle listeners outside a peer's top 24 can miss listener fallback. |
| **Network namespace drops & memory** | `/proc/PID/net/{netstat,snmp,snmp6,sockstat,dev}` + `/proc/sys/net/{ipv4/tcp_mem,ipv4/udp_mem,core/rmem_max,core/wmem_max,core/somaxconn}` | Tracks 18+ drop/overflow/prune/timeout/reset/UDP/NIC counters plus namespace TCP/UDP memory pages vs. kernel pressure thresholds. | **Network-namespace-wide:** includes traffic and drops from sibling processes sharing that namespace. |

### 5. Storage and syscall I/O (`TRES` v2 · 2 s & `TMON` v2 · 5 Hz)

- **`/proc/PID/io` (all 7 counters):** `rchar`, `wchar`, `syscr`, `syscw`, `read_bytes`, `write_bytes`, `cancelled_write_bytes`. Comparing `rchar`/`wchar` (includes sockets, pipes, and cached files) against `read_bytes`/`write_bytes` (block-layer I/O) separates page-cache hits/syscall chatter from physical disk traffic; `cancelled_write_bytes` highlights short-lived temp-file writes truncated or unlinked before flush. Readable only as the target user.

### 6. Process identity, security posture, and exit forensics (`TPIN` v1 · 10 s & `TEND` v2 · on exit)

- **Identity & posture (`TPIN`):** Command line (≤ 383 B), `exe` symlink (≤ 159 B, with `ExeDeleted` flag if replaced), `cwd` (≤ 159 B), `ppid` (linked to a monitored same-host parent target if present), `starttime`, real/effective `Uid`/`Gid`, `CapEff` decoded Linux capabilities, `Seccomp` mode, `NoNewPrivs`, `Cpus_allowed_list` (≤ 47 B), and `oom_score_adj`. Useful for catching bad affinity masks, unexpected OOM priority, or unintended privileges; text fields can be truncated or hidden (flagged).
- **Exit forensics (`TEND`):** `pidfd_open` + `PIDFD_GET_INFO` (Linux 6.15+) or zombie `/proc/PID/stat` field 52 (`exit_code`), plus up to 6 best-effort `/dev/kmsg` lines matching PID/TID (or comm across nested PID namespaces), repeated for 5 ticks over UDP. **Caveats:** `/dev/kmsg` may require `CAP_SYSLOG` when `kernel.dmesg_restrict = 1`; on kernels `< 6.15`, a rapidly reaped child can vanish before zombie `stat` is read; a terminating signal does not identify its sender; exit evidence can still be unknown or lost.

### 7. Application-internal pipeline stages (`TPIP` v1 · opt-in `--enable-pipeline`)

For C++17/20/23 processes instrumented with the header-only [`sdk/pipemon.hpp`](../sdk/pipemon.hpp) and monitored with `triangulator-sampler ... --enable-pipeline`:

- **Hot-path contract & operational cost:** After calling `PIPE_REGISTER_THREAD` on each worker thread, hooks perform zero locks, zero syscalls, and zero heap allocations (an unregistered thread's *first* hook performs syscalls and one heap allocation to claim a ring). Default SHM allocation is **~32 MiB per instrumented process** (`16` default / `32` max threads, `65,536` × 32 B slots per ring; configurable via `InitConfig`), with runtime mode switching (`Off`, `CountersOnly`, `FullTrace`) or compile-time removal (`-DPIPEMON_DISABLED`).
- **What it measures:** Exact per-stage counters (`enqueued`, `dequeued`, `exited`, `dropped`, `queue_depth`, `in_service`), `max_queue_depth` (observed from drained trace events), aggregated producer `ring_drops`, **96-bucket logarithmic wait and service-time histograms** (buckets `0..3` are linear 128 ns steps `[0..512 ns)`; buckets `4..95` are 23 power-of-2 octaves × 4 sub-buckets up to saturation at `≥ 3.76 s` — the first sub-bucket of each octave, e.g. 512–640 ns, spans 25% of its lower edge, giving up to 12.5% midpoint error in the logarithmic range, while linear low buckets and the saturated top bucket have different error properties; `max` is exact), up to **4 slowest tail spans per stage** (16/tick), nested sub-stages (`MakePart`), background work correlation (`MakeBackground`), late ID aliasing (`PIPE_ALIAS`), collector Little's Law (`L`), lower-bound SLA breach counts, and Perfetto-compatible Chrome Trace JSON export.
- **Operational caveats:** Same-UID single reader only. Drains at most **65,536 events/tick per target** (327,680 events/s at 5 Hz); above that, producer rings build backlog and then drop trace events into `ring_drops` rather than blocking the target (stage counters stay exact while histograms/spans omit dropped events). Inflight tracking caps at **8,192** entries, alias mapping at **4,096**, and a **1 ms settle window** defers brand-new events to the next tick. Custom `PIPE_DROP` reason codes travel on retained tail spans (not full per-reason counters), and inferred stage thread IDs come only from tail spans (a lower bound, not a full load breakdown).

### 8. Monitor self-health (`TTGT` v1 + collector counters)

- Reports sampler CPU usage vs. `cpu_budget_pct`, configured vs. effective rate, discovery `excluded` count (capped at 255), target `access` (`Full`/`Limited`), and collector `capacity_drops`, bad/duplicate/late datagram counts, `sampler_silent`, `target_absent`, and 1-minute UDP packet-loss percentage (**computed from `TMON` thread-tick sequence/chunk gaps**, not all seven streams).

---

## Container and kernel compatibility

Before deploying Triangulator into containerized or mixed-kernel fleets, check four OS boundaries:

1. **Cgroup v2 only (immediate cgroup):** Cgroup limits and cgroup PSI are read from `/sys/fs/cgroup<path>` using cgroup v2 (`0::` entry in `/proc/PID/cgroup`). Cgroup v1 hierarchies are not parsed, and Triangulator reads only the target's immediate cgroup directory — it does **not** walk ancestor cgroups for inherited parent limits.
2. **Network namespace boundary:** If a target runs in a different network namespace from the sampler (for example, a host sampler watching a container with its own netns), `OtherNetworkNamespace` is flagged: per-socket `sock_diag` queues/`tcp_info` and `sockstat`/sysctl socket limits are disabled, while `/proc/PID/net/{netstat,snmp,snmp6,dev}` namespace drop counters remain readable where permissions allow. For full per-socket visibility, run the sampler in the target's network namespace.
3. **Same-user `/proc` visibility:** Run the sampler as the target process's effective user. Cross-user monitoring loses `/proc/PID/io`, `/proc/PID/maps`, `/proc/PID/fd` socket matching, `wchan` (and disables the quiet-thread skip), and `/proc/PID/exe`/`cwd`.
4. **Linux kernel feature tiers:**
   - Core `/proc` thread, resource, memory, and `sock_diag` collection works on modern Linux kernels (tested in CI on EL8/EL9 and newer kernels; sampler benchmark driver requires Linux 5.1+ for `SO_TIMESTAMPNS_NEW`).
   - `tcp_info` `busy`/`rwnd_limited`/`sndbuf_limited` (`TcpLimited`): Linux **4.10+**.
   - `tcp_info` `peer_window`: detected dynamically from returned `tcp_info` struct length (available since Linux **5.4+**).
   - Post-reap exit status via `pidfd_open` + `PIDFD_GET_INFO`: Linux **6.15+** (older kernels fall back to zombie `/proc/PID/stat` field 52).
   - `/dev/kmsg` exit log lines: optional; requires `CAP_SYSLOG` if `kernel.dmesg_restrict = 1`.

---

## Measured production cost

All measurements below are recorded in this repository (Intel Core i5-9500, 6 cores, Linux 7.2.x, static `-O2 -flto=auto` builds; see [sampler performance optimisations](sampler-performance-optimisations.md), [target impact](target-impact.md), and [collector comparison](collector-comparison.md)). They are host- and workload-specific evidence, not universal production guarantees.

### Thread-sampling and multi-target sampler cost

| Workload | Measured CPU (% of 1 core) | Conditions & caveats |
| --- | ---: | --- |
| **100 / 300 / 500 quiet threads @ 5 Hz** | **0.26% / 0.62% / 0.99%** | Quiet-thread skip active (~97–98% kept records); p50 full 500-thread tick = **1.84 ms** |
| **100 / 300 / 500 waking threads @ 5 Hz** | **0.31% / 0.77% / 1.25%** | Sleepers wake every 0.1–1.6 s for 50 µs (~75% kept records) |
| **100 / 300 / 500 all-busy threads @ 5 Hz** | **0.54% / 1.30% / 2.07%** | Worst case: 0% kept records; every thread pays all 4 `/proc` reads |
| **16 targets × 50 threads (800 threads) @ 5 Hz** | **3.80%** | Short 10 s trials, 1 busy thread/process, CPU budget raised to 100%; median 16-target thread delivery = **6.71 ms** (p95 **7.24 ms**), excluding subsequent heavy scans |

### Heavy-probe cost (socket- and map-heavy targets)

Isolated 500-thread single-target probe measurements (100 samples × 2 repeats) show how cost scales with descriptors, sockets, and VMAs:

| Target shape | Resource probe CPU mean | Memory-map probe CPU mean |
| --- | ---: | ---: |
| **Threads only, 60 map lines** | **0.30 ms** | **0.07 ms** |
| **300 files, 100 sockets, 5,061 map lines** | **4.14 ms** | **3.00 ms** |
| **1,000 files, 400 sockets, 30,061 map lines** | **7.21 ms** | **17.11 ms** |

### Collector cost (runs off the production host)

- **1,000 threads @ 10 Hz:** **4.08%** of 1 core and **0.89 ms** dashboard API p95 in the historical comparison that included integrated alerting; a later run after removing collector-embedded alerting measured **2.18%** CPU. (At 2,500 threads @ 10 Hz with historical alerting: 12.3% CPU, 1.69 ms API p95.)

> [!WARNING]
> **Two production-cost realities to plan for:**
> 1. **Core placement matters more than nice priority:** In [target-impact testing](target-impact.md), running the sampler on a *separate* core at 1 or 10 Hz produced target effects indistinguishable from host noise. Sharing a core with a busy or latency-sensitive target thread markedly increased stalls and roughly doubled late timer wakeups — even at lower priority. Keep the sampler off latency-critical cores, and measure on your production Xeon/RHEL kernel before trusting desktop results.
> 2. **`/proc/PID/maps` takes the target's `mmap_lock`:** Triangulator reads `maps` incrementally (≤ 50 ms per turn, every 2nd memory interval) and reports its own `maps_read_max_us`, but older kernels can still delay concurrent page faults or `mmap()` calls. Measure on your target host, or set `memory_interval_s = 0` for `mmap`-sensitive processes.

---

## Honest boundaries: where Triangulator shines, and what remains unknown

### Where Triangulator is genuinely useful

- **Always-on, unprivileged process depth:** Thread-level CPU, run-delay, `wchan`, cgroup/host PSI, per-socket queues and `tcp_info`, counterparties, VMA diffs, and exit reports with no root, no eBPF/BTF, no kernel modules, and no local telemetry storage on production hosts.
- **Fast blame narrowing:** Synchronizing thread, process, cgroup, host, and socket-peer evidence on one clock makes it far easier to separate application bottlenecks from cgroup quotas, host contention, and slow remote peers.
- **Early visibility into accumulating pressure:** Surfaces growing FDs, `CLOSE-WAIT` leaks, steady RSS growth, VMA/`RLIMIT_AS`/stack headroom, thread leaks, socket/accept backpressure, and watched-thread hangs while you can still intervene (with the alerting vs. dashboard distinction above kept clearly in mind).
- **Replay and comparable performance investigations:** 1-second replay, ranked diagnosis with explicit confidence and conflicting signals, saved baselines with equivalent-work per-op comparison, and optional C++ stage histograms let teams both investigate past incidents and verify optimizations across builds.

### What remains unknown (and what to pair with Triangulator)

| Blind spot or boundary | Why it exists | What to use alongside Triangulator |
| --- | --- | --- |
| **No call stacks, hot functions, mutex addresses, or heap allocation sites** | Reading user-space stacks, symbols, or allocator hooks requires intrusive profiling or elevated privileges outside the unprivileged `/proc` model (evaluated under deferred `REQ-0030`). | Once Triangulator names the hot/blocked/leaking thread or mapping, run `perf`, `pstack`/`gdb`, `async-profiler`, eBPF uprobes, or a heap profiler selectively. |
| **Sub-tick bursts and short-lived processes/threads** | Default 5 Hz polling (200 ms) and ≥ 10 s discovery cadence can miss brief spikes and short-lived tasks; quiet-thread skip delays visibility of external `comm` renames. | For C++17+ services where microsecond/millisecond stalls matter, enable `--enable-pipeline` (`sdk/pipemon.hpp`); otherwise pair with application-level latency metrics. |
| **Partial pager coverage in `alerting/`** | The standalone Python daemon currently evaluates 15 named rules, not every dashboard/Scout assessment (no RSS, VMA, thread-growth, PSI, cgroup-throttle, socket-fill, or pipeline alerts yet). | Rely on `alerting/` for its 15 supported rules, and use the dashboard, `tri-scout`, or external monitoring for the rest until alerting coverage expands. |
| **Namespace/host attribution & hard caps** | `/proc/PID/net/*` and host PSI include sibling processes; hard bounds (2,550 threads, 4,096 FD links, 24 fullest sockets, 1,000 coalesced VMA regions, 16 targets/sampler) protect host overhead, and `TMON` omits > 2,550 threads via stderr warning rather than a wire bit. | Watch dashboard coverage flags and sampler logs; see [measurement limits](measurement-limits.md). |
| **No distributed tracing, log aggregation, or built-in network auth** | Focused on single-host Linux process/kernel evidence; UDP and HTTP have no authentication or encryption so the sampler stays simple and non-blocking. | Pair with structured logs / distributed tracing; keep collector HTTP on `127.0.0.1` behind SSH or an authenticated proxy, and firewall UDP `9400` to known sampler IPs. |
| **Separate opt-in deployment for alerting & `tri-scout`** | Kept outside the C++ collector loop so slow webhooks or queries never stall ingestion; neither is bundled in the default sampler/collector release tarballs. | Deploy `python3 -m alerting` and/or `tri-scout.mjs` separately as needed. |

---

## Further reading

- [Measurement limits](measurement-limits.md) — every sampling, memory, socket, pipeline, and exit caveat in one place.
- [Design decisions](design-decisions.md) & [multi-target design](multi-target-design.md) — why Triangulator is architected the way it is.
- [Sampler](../sampler/README.md) · [Collector and API](../collector/README.md) · [Pipeline SDK](../sdk/README.md) · [Alerting](../alerting/README.md) · [Bug lab](../bug-lab/README.md)
- [Target impact](target-impact.md) & [Sampler performance optimisations](sampler-performance-optimisations.md) — measured overhead, heavy-probe costs, and reproduction commands.
- [QA results](qa/test-cases.md#current-results) — current recorded manual QA status.
