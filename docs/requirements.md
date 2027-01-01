# Requirements and pending work

This file is the one list of requirements and unresolved work. The
[TODO](../TODO.md) file is an index of the open IDs. Measurement
constraints: [limits](measurement-limits.md).

Each item has a permanent ID, `REQ-NNNN`. Give a new item the next free
number, and add it to the TODO index. When an item is done or no longer
needed, remove it from this file and from the TODO index. Never reuse or
renumber an ID; gaps are expected.

Status values: `Open` (ready for work), `Owner decision` (decide first,
then give the item to one agent), `Accepted` (design agreed, not built).

## Incident analysis

### REQ-0001: Agent access to incident history

Status: Open (four-step PR #202 scope implemented; runbook, long-term tier,
read-only SQL, `list_sessions`, and `correlate` remain open). Priority: Highest.

#### Need

A production incident support team uses AI agents to find incidents, find
their root cause, find workarounds, and explain incidents. The agents must
answer these questions from the collected data:

- Was there an issue on a given day? What was it?
- Is something wrong now? What is the possible cause?
- When did it start? Is it still active? Is it getting worse?
- Which target, process, or thread is affected? Which other targets are affected?
- Is the cause in the application or in the host (for example, a noisy
  neighbour or pressure on the whole host)?
- Which resource is involved: CPU, scheduler, memory, I/O, or network?
- Did a process crash, restart, or get killed by OOM?
- What changed compared with the last good period?
- Did this happen before?
- Is the data complete enough for the answer?

#### Decisions

- Agents read history and a short summary of current state. They do not
  read the live stream: an agent step takes seconds, and raw ticks cost
  many tokens for little information.
- Incidents are found once, by a program, and stored as episodes. Agents do
  not find incidents again from raw metrics on each question. That would be
  slow, would cost many tokens, and could give different answers each time.
- The collector and its SQLite day files do not change. All new parts are
  separate programs that read the day files or the HTTP API, as
  `AGENTS.md` requires.
- No columnar database now. The questions need episodes, not faster scans.
  The collector appends small rows with autocommit, and columnar formats are
  slow for that. DuckDB also adds a dependency and allows only one writer.
  If analysis over many days becomes slow, use DuckDB to read the SQLite day
  files directly, or a nightly Parquet export by a separate program.
- Deploys, configuration changes, and application logs stay outside
  Triangulator. The agent combines the Triangulator tools with other tools
  for that data.

#### Scope

1. **Episode detector.** A separate program reads the day files and writes
   episodes: start, end, target, kind, severity, top contributing threads,
   comparison with a baseline, and references to the raw rows. Kinds include
   CPU saturation, run-queue delay, memory pressure or major faults, I/O
   stall, PSI pressure, process exit or OOM, thread stall, and socket
   backlog. *(Decided in PR #202: `tri-scout scan` is separate from `alerting/`
   and reuses `dashboard/src/lib/assess`.)*
2. **Agent tools.** One read-only program, for example an MCP server, with:
   - `list_targets` *(implemented)*, `list_sessions` *(open)*
   - `episodes(window)`, `episode_detail(id)` *(delivered as `list_incidents`, `get_incident`)*
   - `current_status()` *(delivered as `status_now`)*: open episodes, and recent minutes compared with a
     baseline
   - `correlate(episode)` *(open)*: first signal to move, contributing threads,
     exits, PSI, and changes compared with the last good period
   - `compare(window_a, window_b)`, `top_threads(metric, window, n)` *(implemented)*
   - `timeseries(target, thread, metric, window, step)`, downsampled in the
     tool *(implemented)*
   - read-only SQL with a row limit, and a schema glossary *(open)*
3. **Runbook.** For each episode kind: likely causes and workarounds.
4. **Long-term tier.** Episodes and 1-minute rollups kept longer than the
   7-day raw retention, for recurrence and trend questions.

#### Acceptance criteria

- An agent answers "was there an issue on day X, and what was it?" with
  one episode query, without reading raw rows.
- Tools hide day-file sharding, rows with `valid = 0`, `generation`, and
  TID reuse. A thread identity is never mixed across sessions.
- Every tool result has a size limit.
- Every answer states data completeness: gaps, invalid samples, and sampler
  throttling in the window.
- The collector receive path and the sampler have no new work.

#### Design (PR #202)

- **Questions come from the user's LLM client.** The user asks Claude Code
  or Codex. The client calls read-only MCP tools. Triangulator holds no API
  key, calls no LLM, and has no chat in the dashboard.
- **One optional program, `tri-scout`.** `tri` is short for triage or
  triangulation. It is TypeScript on the newest Node LTS (24 or later), in
  `dashboard/src/scout/`. It imports the dashboard incident rules in
  `dashboard/src/lib/assess`, so the dashboard and the agent give the same
  verdicts. `make scout` builds one file, `build/tri-scout.mjs`, with no
  runtime `node_modules`. It has two modes:
  - `tri-scout scan`: a long-running process on the collector host. It reads
    every recording in the day files in read-only mode, applies the rules,
    and stores incidents in `$TRIANGULATOR_HOME/data/scout/incidents.sqlite3`.
    It checks every recording, not the Timeline sample of at most 120
    recordings per period, so it does not miss a short incident.
  - `tri-scout serve`: the MCP server, on stdio. The client starts it, on the
    collector host or through `ssh`. Register it as `tri`, for example
    `claude mcp add tri -- node /opt/triangulator/tri-scout.mjs serve`.
- **Tools:** `list_targets`, `status_now`, `list_incidents`, `get_incident`,
  `timeseries`, `top_threads`, and `compare`. Each result has a size limit
  and states data completeness.
- **Optional deploy.** `make all`, `make release`, and the sampler and
  collector packages do not contain `tri-scout`. It is a separate release
  file. `scripts/start.sh` starts `tri-scout scan` only when the file is
  present and the switch is on, and says nothing when the file is absent
  (`scripts/stop.sh` stops only the sampler and collector).
- **Switch.** `[scout] enabled` in `collector.toml`, `false` by default. When
  it is off, both modes exit with status 2 at start. `serve` reads it again
  on each tool call and `scan` on each pass. The collector ignores the table.
- **Safety.** No collector, sampler, `common/`, or day-file format changes.
  For live and history tools, `serve` sends only GET requests that the
  dashboard already sends; `list_incidents` and `get_incident` read
  `incidents.sqlite3` directly in read-only mode. The day files use WAL, so a
  reader does not block the collector writer.
- **Delivery:** (1) switch, `list_targets`, `status_now`; (2) `scan` and the
  incident store; (3) `list_incidents`, `get_incident`; (4) `timeseries`,
  `top_threads`, `compare`, and the release file.
- **Not in this series:** `list_sessions`, `correlate`, read-only SQL, the
  runbook, and the long-term tier.

## Process performance

These proposals cover two questions. What is limiting a process, even when
it has triggered no incident? Did a change improve the same workload?
Start with [existing recordings and their limits](measurement-limits.md).
Keep analysis outside the collector receive loop and reuse the read-only
Scout tools and dashboard rules from [REQ-0001](#req-0001-agent-access-to-incident-history).
The order is proposed. Tool names, storage choices and thresholds are open.

### REQ-0025: Give agents access to performance measurements

Status: Owner decision. Brainstorm the first useful answer before implementation.

**User question.** “What are my busiest threads doing now, and how did
their CPU time, scheduling delays, switches and page faults look during
yesterday's load test?” An agent should be able to answer without knowing
the SQLite schema, fetching every recording or guessing what a value means.

**Starting point.** Scout already has [live assessments and history
tools](../README.md#ask-an-ai-agent). Historical queries cover CPU, run
delay and read/write rates. Discovery inspects up to 64 recordings and
64 session/thread pairs per window. A late-starting worker can be absent
from the result. Replay snapshots, resource samples and memory summaries
carry additional evidence at different cadences. Raw ticks are optional.

**Questions for the first discussion**

- Which question should one call answer? Compare a compact process summary
  with drill-down by metric and thread against extending the existing
  `timeseries` and `top_threads` calls alone. Sketch the answer on a
  healthy process and on a busy one with incomplete recordings.
- Which measurements deserve the first release? For each, identify its
  source, scope, units, sampling interval, valid aggregation and availability
  in live views, historical rollups and replay. Check older recordings too.
- Can the existing read-only interfaces give adequate coverage and query
  cost for a long window or a large thread pool? Identify what remains
  unknowable before proposing new collection or storage.

**Candidate scope**

- Start with user/system CPU, runnable time spent waiting for CPU, scheduler
  switches, major and minor faults, wait states and I/O. Distinguish
  scheduler timeslices from voluntary switches in fallback mode. A missing
  run-delay counter is unknown. Syscall byte counts include pipes, cached
  files and sockets.
- Show per-thread major fault rates separately from process-wide cumulative
  minor and major counters. Derive a process rate only from distinct,
  timestamped readings in the same lifetime. Never attribute process minor
  faults to a specific thread or add overlapping fault sources together.
- Assess what RSS, cgroup limits and throttling, host and cgroup pressure,
  socket backlogs and optional pipeline measurements add. Keep each scope
  visible so an agent can distinguish host conditions from process activity.

**Acceptance examples**

- In a test with known counter changes, an agent can identify the thread
  with the highest observed switch rate and report process fault rates
  with units, source, time range and coverage. One memory reading is
  insufficient for a rate. Repeated snapshots of it add no observations.
- A query across midnight preserves thread identity. A restart, reused
  TID or counter reset never creates a rate across the boundary. Overlapping
  rolling rates are never summed as independent event counts.
- A window with invalid samples, partial access, throttling, missing history
  or capped discovery names the affected metrics and omissions. Unknown
  coverage stays unknown. Verify late workers beyond the discovery cap.
- Replies stay within Scout's 16 KiB budget and indicate how to narrow a
  query. Existing callers continue to work. Exercise the default deployment
  with raw capture off and measure query cost on a large recording.

### REQ-0026: Rank performance problems

Status: Owner decision. Depends on REQ-0025.

**User question.** “What should I investigate first, when did it start,
and why do you think it matters?” Support a live interval, a historical
interval and an optional known-good reference, even without an incident.

- Reuse existing findings and stored episodes. Group related symptoms so
  one period of CPU starvation does not occupy several ranks. Compare with
  the reference over a comparable workload and identify affected threads.
- Prioritize measured impact on the user's goal, then duration, recurrence
  and breadth. When application timing is absent, explain which resource
  observations support the order. Keep confidence separate from severity.
- For each finding give the interval, measured values, baseline if known,
  supporting and conflicting signals, plausible explanations, the next
  discriminating check and a way to inspect the evidence. Separate host,
  cgroup and application effects. Avoid adding parallel thread waits to
  estimate elapsed time saved.
- Decide which ranking rules must be reproducible in Scout and which
  interpretation belongs in the agent. Keep the measurements inspectable.

**Acceptance examples.** Sustained runnable delay on a critical worker
during quota throttling and worsening latency ranks above a brief startup
fault burst. High switch rates on healthy workers alone do not imply a
problem. Major faults coinciding with memory pressure warrant investigation
without proving a cause. A quiet complete interval and a gap in recording
produce distinguishable answers.

### REQ-0027: Select runs and save baselines

Status: Owner decision. Uses REQ-0025 and the session discovery work in REQ-0001.

**User question.** “Can I save just the steady part of this test and
find it again after I restart with the optimized binary?”

- Let users choose an existing process lifetime, then a scenario interval
  within it. Show host, target, process start, observed bounds, executable
  when available and gaps. Reuse session discovery. A sampler reconnect
  may interrupt observation of the same process. Mark uncertain boundaries.
- Allow a name, build label, workload description, concurrency, offered load,
  work completed and goal metric. Distinguish user inputs from recorded
  values. A reused path or PID cannot establish the binary version.
- Keep startup, warm-up, measured work and shutdown distinct. Support a
  fixed amount of work as well as a fixed-duration test. Mark the actual
  measured interval and any samples that straddle its edges.
- Decide what to retain when day files expire, where a user saves it,
  storage bounds and deletion. Preserve enough evidence to reproduce the
  comparison. Make any lost drill-down explicit. Keep Scout read-only.

**Acceptance examples.** Save a range from an earlier recording without
preparing the test in advance. Restart twice with the same executable
path and select the intended run unambiguously. A range crossing a restart
requires separation. After simulated data expiry the saved summary remains
usable and clearly states which detail is still available.

### REQ-0028: Compare equivalent work

Status: Owner decision. Depends on REQ-0025 and REQ-0027.

**User question.** “Did the new binary improve latency or reduce the cost
of completing the same work? What got worse?”

- Check workload mix, duration, completed work, errors, concurrency, CPU
  affinity and quota, competing host load, warm-up and sampling coverage.
  Show mismatches and missing context before drawing a conclusion.
- Report both values, units, absolute and relative change, and which
  direction serves the stated goal. Use time-weighted measurements where
  the observed durations are known. Mark estimates and gaps. Report the
  absolute change alone for a zero baseline.
- Where reliable work counts exist, divide CPU seconds, switches, faults
  and bytes by successful completions in the same interval. Separate rate,
  total and per-operation cost. Without counts, describe resource changes
  and state which efficiency claims are unsupported.
- Compare throughput and latency when instrumented. Combine compatible
  histograms before calculating percentiles. Show resolution, missing
  events and sample counts. Never average per-second p99 values.
- Match threads by stable role or configured group across runs. Show
  added, removed or ambiguous groups. For repeated trials show spread
  and flag changes within normal variation. A single pair describes the
  observed difference and cannot establish repeatability.

**Acceptance examples.** A run using 20% less CPU time for 20% fewer
completions has unchanged CPU cost per completion. A faster run with
higher peak RSS shows both outcomes. Missing work counts, a changed
quota, a zero baseline and empty histogram buckets never yield a
misleading win or invented percentage.

### REQ-0029: Compare runs in the dashboard and through Scout

Status: Owner decision. Depends on REQ-0027 and REQ-0028. Use REQ-0026
for explanations when available.

**User journey.** Select a recorded interval, choose **Save as baseline**,
restart with a new build, repeat the scenario and choose **Compare with
baseline**. Also allow selecting two past intervals after the fact.

- Lead with the goal, both run labels, comparability warnings and the
  most consequential improvements and regressions. Keep unchanged metrics
  available. Show which figures came from user input.
- Open a metric to overlay both runs by elapsed time from the selected
  scenario start. Preserve gaps and unequal lengths. Let users inspect
  thread groups and jump to the original recordings where available.
- Give agents the same run selection, values, warnings and evidence in
  bounded read-only replies. Decide whether to extend `compare` or add a
  run-based query while preserving the current time-window behavior.

**Acceptance examples.** A user completes the journey without typing Unix
timestamps, PIDs or session IDs. An agent comparing the same pair reaches
the same numerical result and sees the same caveats. Swapping the runs
updates the reference and direction. Cover incomplete recordings and an
unavailable baseline in dashboard help and manual QA cases.

### REQ-0030: Evaluate gaps that need profiling

Status: Owner decision. Revisit after trying REQ-0025 through REQ-0029.

**Decision to make.** Which frequently unanswered questions justify
collecting more evidence? Record examples where a diagnosis stops at a
busy thread and the user needs a hot function, call stack or hardware
counter such as instructions, cycles or cache misses.

- Try a targeted external profile on the same workload. Check whether
  linking its results to the selected run resolves the question.
- Compare that workflow with optional collection only if a concrete gap
  remains. Consider permissions, platform support, sampling bias, overhead,
  data volume and compatibility with the sampler constraints.

**Exit criterion.** For each gap, document what was learned and whether
existing evidence, an external profile or a separately proposed change
is justified. This evaluation authorizes no sampler changes.
