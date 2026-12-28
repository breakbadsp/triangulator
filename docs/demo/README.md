# Demo graphics

Animated SVG graphics for demos and talks. Open each file in a browser to see
the animation.

| File | Shows |
| --- | --- |
| [architecture.svg](architecture.svg) | How a thread sample travels from the target to the dashboard. Copy of `docs/assets/architecture.svg` (predates the standalone `alerting/` daemon). |
| [sampling-rates.svg](sampling-rates.svg) | Default sampling and refresh rate of each section, on one 30 s timeline (snapshot showing the earlier 1% CPU budget; current default is 10%, and `--enable-pipeline` is not shown). |
| [benchmarks.svg](benchmarks.svg) | Sampler cost, C++ against Python collector, and the cost of slower samples. Numbers from `docs/sampler-benchmark.json`, `docs/collector-comparison.md`, and `docs/target-impact.md`. |
| [performance.svg](performance.svg) | Collector benchmark summary. Copy of `docs/assets/performance.svg`. |
| [constraints.svg](constraints.svg) | The sampler rules, initial blocking-read exceptions, and the split between core and separate programs (snapshot showing the earlier 1% CPU budget and predating the PR #222 lifecycle logging and `--enable-pipeline` exceptions). |

The current defaults are 5 Hz threads, 10% CPU budget, 2 s resources, and 30 s
memory. A local `sampler.toml` or `collector.toml` can set other values. See
[configuration](../../config/),
[sampler constraints](../../AGENTS.md#sampler-constraints),
[heavy-probe measurements](../sampler-performance-optimisations.md#heavy-probe-measurements),
and [target impact](../target-impact.md).
