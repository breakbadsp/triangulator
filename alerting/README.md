# Alerting

Standalone production alerting daemon for Triangulator. Following `../AGENTS.md`,
it runs completely outside the collector main loop, reads only the collector's
HTTP API (`GET /api/fleet`), and stores its own alert history and settings under
`<data_dir>/alerts/` so the collector's SQLite day files stay read-only.

## Quick start

```sh
# Validate [alerts] settings and delivery destinations in collector.toml
python3 -m alerting --config ~/triangulator/config/collector.toml --check-config

# Run one poll pass, drain delivery, and exit (0 healthy, 1 error)
python3 -m alerting --config ~/triangulator/config/collector.toml --once

# Run continuously (2 s poll interval) with optional local status/control API
python3 -m alerting --config ~/triangulator/config/collector.toml --poll-secs 2 --status-port 9402
```

## Components

| File | Contents |
|---|---|
| `settings.py` | Rule definitions (`RULES`), defaults, validation, `collector.toml` loader, and `alert-settings.json` overrides |
| `engine.py` | `AlertEngine`: sustained/resolve streaks, severity escalation, duplicate suppression, reminders, acknowledgements and maintenance silences (persisted in `<data_dir>/alerts/alert-state.json`), thread/target retirement, and crash recovery |
| `monitor.py` | `FleetAlertEvaluator`: multi-target rule evaluation from `/api/fleet` plus collector reachability self-health |
| `log.py` | `AlertLog`: SQLite day-file event log under `<data_dir>/alerts/` |
| `delivery.py` | `Delivery`: bounded worker queue for webhook JSON posts, readable SMTP emails, retry backoff, and 60 s `deadman_url` heartbeat |
| `daemon.py` / `__main__.py` | Polling loop, clean shutdown, CLI, and optional loopback HTTP API (`/api/alerts`, `/api/alert-settings`, `/api/alerts/ack`, `/api/alerts/silences`) |

## Rules

- **Thread rules:** `cpu_warn`, `cpu_critical` (sustained for `cpu_sustain_secs`, resets on sampling gaps), `starved` (`run_delay_pct >= starve_run_delay_pct` sustained for `window_s * sustain_windows` seconds, resolving over `window_s * resolve_windows` seconds, and resetting on sampling gaps), `kernel_wait` (all samples in state `D` for `kernel_wait_secs`).
- **Process & resource rules:** `process_frozen` (every active thread stopped), `process_exited` (recorded process exit; an exit with code 0 sends no reminders, and resolves when the target is released; a stopped target that reappears in a new sampler session without an exit report gets one notice that its last exit is unknown), `fd_exhaustion` (`fd_warn_pct` warning escalating to `fd_crit_pct` critical), `cgroup_oom` (`oom_kill_delta > 0`), `socket_drops` (listen overflows/drops or UDP receive drops), `watched_stuck` (watched thread overdue or spinning).
- **Monitor & self-health rules:** `sampler_silent`, `target_absent`, `packet_loss`, `access_lost` (>50% unreadable threads), `collector_unreachable` (collector HTTP API down for `collector_silent_secs`).

## Local HTTP API (`--status-port`)

Binds strictly to `127.0.0.1`. All endpoints validate `Host`
(`127.0.0.1:<port>` or `localhost:<port>`) and `Origin` (when sent), returning
403 otherwise. Mutating endpoints (`POST`/`DELETE`) also require header
`X-Triangulator: 1`:

- `GET /api/alerts` — open alerts (with ack state), recent events, active silences, collector reachability, `healthy`, `last_eval_error`, and delivery failure counters.
- `GET /api/alert-settings` — rule metadata, active values, and TOML defaults.
- `POST /api/alert-settings` — validate and persist overrides to `<data_dir>/alerts/alert-settings.json`.
- `POST /api/alerts/ack` — acknowledge an open alert (`{"rule","group","tid","by","note"}`) to suppress reminders until recovery.
- `POST /api/alerts/silences` / `DELETE /api/alerts/silences/<id>` — create or remove time-bounded maintenance silence windows (`target` and `rule` glob patterns).
