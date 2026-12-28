# Measurement limits

## Sampling and history

- Samples can miss brief activity, short-lived processes (discovery starts at most once every 10 seconds), and short-lived threads. Churn counts are lower bounds.
- Quiet sleeping threads whose `schedstat` counters and `wchan` have not changed reuse their prior `stat` and `io` values; a rename via `/proc/PID/task/TID/comm` is not picked up until the thread runs or changes `wchan`.
- Hard per-sample bounds apply: at most 2,550 threads per target, 16 targets per sampler, 15-byte process names, 4,096 descriptor links scanned, 24 fullest sockets, and 1,000 coalesced VMA regions (truncation flags report when a cap is hit).
- Unavailable is not zero. Counter resets require a new rate baseline.
- Wait channels do not prove deadlock or identify a lock owner.
- Host, network namespace, and cgroup counters can include other processes.
- Rollups cannot reconstruct a complete process view. Replay needs recordings; a gap is not idle time.
- Past assessments inspect selected recordings. Brief findings can be missed, and rules that need live trends cannot run.
- Older periods use wider check intervals. A missing recording ends an episode because its state is unknown.
- Findings are computed again after reload. Session and thread generation must remain separate because Linux can reuse IDs.

## Memory and observer cost

- Virtual mappings do not show resident pages, heap leaks, allocation sites, or stack depth.
- Reading `maps` takes the target's `mmap_lock`. Incremental reads limit each hold but cannot remove interference. Every second memory sample is summary-only, so `maps` layout and `vma_count` update every 2nd `memory_interval_s`.
- Older kernels can delay page faults during mapping reads. Measure on the intended host before choosing rates.
- Resource cost grows with descriptors and namespace sockets. See [heavy-probe measurements](sampler-performance-optimisations.md#heavy-probe-measurements) and [target impact](target-impact.md).

## Sockets

- Diagnostics describe queues and transport state, not per-thread application consumption. The sampler must share the target's network namespace.
- The shared multi-target `sock_diag` cache serves snapshots up to `min(resource_interval / 2, 1 s)` old (`TcpLimited` percentages are suppressed if sample age shifts by more than 5% of the interval, and cache overflow falls back to per-target filtering for 10 seconds).

## Pipeline stages (`--enable-pipeline`)

- Each target drains at most 65,536 trace events per tick; excess events are dropped in the producer's SHM rings (stage counters stay exact, while histograms and tail spans omit dropped events).
- Latency histograms use 96 fixed logarithmic buckets (~12% max bin width above 512 ns, saturating around 3.76 s); collector percentiles are bucket-midpoint approximations.
- Tail spans are bounded to at most 4 per stage and 16 per tick across all stages; inflight tracking caps at 8,192 entries (evicting oldest on collision) and alias mapping at 4,096 entries.
- A 1 ms settle window defers very recent events to the next tick, and `/dev/shm/pipemon_<pid>` requires a single reader running as the producer's effective UID.

## Process exits

- Kernel logs can be restricted or absent. Broad log access is a host-policy change, not a monitoring requirement.
- Nested PID namespaces can require matching by process name because kernel messages use outer PIDs.
- Exit-status support depends on the kernel. An unknown reason does not prove normal exit; a signal does not identify its sender.
