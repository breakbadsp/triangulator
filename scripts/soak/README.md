# Runs of days and weeks

Two layers find problems that a short test cannot: processes that stop and return on a schedule,
retention, restarts of the collector, and memory growth.

## Accelerated suites

They write a week of history into a temporary directory, then use the real binaries. Run them on
a quiet machine: they wait on real 1 Hz ticks.

```bash
make all scout
python3 tests/multiday_e2e.py      # storage, down and up, alerting, scout
node tests/prove_multiday_ui.mjs   # the dashboard in Chromium
```

A `FAIL` gives a nonzero exit status; `--report-only` does not. `UI-DOWNUP-03` stays a `WARN`:
the Resources charts show only the current process on purpose. Its 7-day graph (Analyze) shows
earlier processes.

## Soak

```bash
python3 scripts/soak/soak_ctl.py start --profile daily --with-scout
python3 scripts/soak/soak_ctl.py status   # check soak units and timers
python3 scripts/soak/soak_ctl.py report   # memory range and every finding so far
python3 scripts/soak/soak_ctl.py audit    # one audit now (--no-browser skips Chromium); timer runs every 30 min
python3 scripts/soak/soak_ctl.py stop     # keeps the results
```

`start` copies the build into `~/.local/state/triangulator-soak` and runs it as systemd user
services, so later builds do not change a running soak. It has its own ports and data. A sampler
that already runs on the host can discover the soak's own processes, such as `collector-main`.

The workload writes what it really did to `manifest.jsonl`, and the audit compares the collector,
the alerts and the dashboard with it:

| Process | Behavior | An error is |
| --- | --- | --- |
| `soak-steady` | Always healthy | any alert |
| `soak-daily` | Exact name, stops and returns | a wrong state or PID, or a `target_absent` alert / exit reminder after a planned stop |
| `soak-wk-batch` | Pattern, released while down | the same |
| `soak-fault` | Uses a full CPU for 20 s (`daily`; 18 s in `fast`) | a fault without its own alert, an alert that stays open |
| `soak-ch-dup` | A second instance for a short time | a `target_absent` alert or exit reminder after a planned stop |

`soak_ctl.py audit-live` checks the installation in `~/triangulator`. It only reads.
