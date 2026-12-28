# Sampler impact: measured limits

- Measured on 2026-10-13: Intel Core i5-9500, six cores, Linux 7.2.5, desktop load, 500 target threads. Each scenario ran three 30-second trials.
- Thread sampling took about 4.4 ms per tick on a separate core. At 10 Hz it used 4.43% of one core; at 1 Hz, 0.45%.
- On a separate core, target effects could not be distinguished from host noise at 1 or 10 Hz.
- Sharing a busy core at 10 Hz increased target time lost from 1.7% to 6.7%, and stalls of at least 1 ms from 41 to about 1,900 per minute.
- Sharing a sleeping, latency-sensitive thread's core roughly doubled late timer wakeups. Lower priority did not remove this effect.
- Signal-lock and address-space-lock effects did not repeat reliably. This does not establish safety on other kernels.
- Keep the sampler away from latency-critical target cores when possible. Priority is not a substitute for CPU placement.
- These 2026-10-13 measurements predate automatic CPU throttling, the quiet-thread skip optimisation (2026-11-05), later hot-path optimisations, and the current 5 Hz / 2 s resource defaults. They are historical evidence about core placement, not the current default CPU budget.
- Reproduce with `make benchmark-target-impact` (which also includes an `apart-5hz-res-2s` scenario). Method and exact probes: [driver](../tests/benchmark_target_impact.py), [victim](../tests/benchmark_victim.cpp).
- Measure production Xeon and RHEL hosts separately. Desktop results provide no production tail-latency guarantee.
- For a 16-target profile, resource/memory-map probe costs ([heavy-probe measurements](sampler-performance-optimisations.md#heavy-probe-measurements)), and optimisation history, see [sampler performance optimisations](sampler-performance-optimisations.md).
