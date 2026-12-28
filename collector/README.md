# Collector

Receive sampler data. Build thread summaries. Store history and serve the dashboard.

<p align="center">
  <img src="../docs/assets/collector-flow.svg" alt="Sampler data arrives over UDP. The collector builds thread state and summaries, writes SQLite day files, and serves the dashboard over HTTP." width="100%">
</p>

## Quick start

1. Run from the repository root:

   ```sh
   scripts/start.sh
   ```

2. Open <http://127.0.0.1:9401>.

The script builds and starts both programs with local configuration files.

## Run separately

Use an existing local configuration:

```sh
make build/triangulator-collector
build/triangulator-collector ~/triangulator/config/collector.toml --check-config
scripts/start.sh collector
```

[Configuration example](../config/collector.toml) ·
[Design decisions](../docs/design-decisions.md) ·
[Sampler](../sampler/README.md) ·
[Performance](../docs/collector-comparison.md)

[Dashboard HTTP server animation](../docs/dashboard-http-animation.html) shows
the HTTP listener and workers, embedded page, live snapshots, and SQLite
history requests.
Download the HTML file and open it in a browser. It needs no build or network.

[HTTP server](../docs/http-server.md) explains the library choice, the limits
the collector enforces, and the open decisions.

## Multiple viewers

Live views share one collector monitoring up to `max_targets` targets at once.
Each browser tab selects its own viewed target via `?target=<host>/<id>`
without affecting other viewers, and keeps its own filters, selected recording,
and live chart buffer. Only changing the monitored target set (**Add target**,
**Remove**, or **Remove from Targets**) or saving watched-thread rules affects
all viewers.

All mutating HTTP endpoints (`POST /api/watches`, `POST /api/watches/reset`,
`POST /api/targets`, and `POST /api/targets/retained/remove`) require the
header `X-Triangulator: 1` (and a matching `Origin` when sent) or return
HTTP 403.

The HTTP listener runs up to 64 connection workers. A slow connection does not
hold up other workers. A complete request must arrive within 5 seconds, including
headers and body. Sending a response has a separate 5-second total deadline.
The listener backlog is 128. Additional connections receive HTTP 503 when all
worker slots are in use. These are connection limits, not a supported user count.
Sample ingestion stays in the main loop, separate from HTTP requests.

Watched-thread settings are shared. `GET /api/watches` includes an opaque
`revision`. Send that value in quotes as the `If-Match` header for every
`POST /api/watches` or `POST /api/watches/reset`. A successful response includes
the rules and revision from that change. A stale revision returns HTTP 409
without changing the rules. A missing header returns HTTP 428. A collector
restart invalidates earlier revisions. Reload old dashboard pages after an
upgrade before changing settings.

The dashboard keeps unsaved edits after a conflict. Select **Reload current
rules** to review the saved list. It asks before discarding an edited draft.
Cancel or a failed read keeps the draft. Copy any edits you need before reloading.

## Dashboard layout

The dashboard opens on **Targets**: an **Active issues** summary above the grid
(sorted worst first), the active target tile grid (ordered by user-saved drag
or `Alt`+Arrow order, defaulting to alphabetical by key), and a collapsible
**Inactive targets** section for ended or archived targets. A tile shows the
process name, host and target ID, and an assessment dot. Open its dashboard for
measurements. Point at a tile with findings, or focus it, to see up to four
findings. Select a tile to open that process; **All targets** in its header
returns. A link with `?target=host/id` opens one process directly. With a local
sampler, **Add target** asks for an exact Linux process name (1–15 bytes),
confirms monitoring every process with that exact name, and adds it to
`process_names` in `sampler.toml`; **Remove** on an active tile removes that
exact-name rule.

On a process page, **Summary** starts with Assessment, then key measurements, process load, and
memory use. Assessment shows up to eight findings, most severe first. Select
**Show … more findings** to read the rest.

The section links are **Summary**, **Timeline**, **Pipeline** (shown when
`pipeline_available` is true for the target), **Threads**, **Resources**,
**Memory**, **Monitor**, and **Settings**. Open **Timeline** for recordings and
**Past assessments**. Charts share a linked time toolbar and **Analyze history
↗** view. Settings currently edits only [watched-thread rules](../config/collector.toml).

Use **Theme** in the header to select **System**, **Light**, or **Dark**, and
**Help** for a short overview, keyboard shortcuts, and the collector build
version (`GET /api/version`). Theme, tile order, and panel open/closed choices
are saved in the browser. See the
[measurement limits](../docs/measurement-limits.md) for replay constraints.

## Dashboard help

Section headings, **Targets**, **Process details**, **Add target**, and the
thread detail drawer provide an info button (`i`) that opens the **Source**
panel on click or keyboard activation. Each measurement topic shows its source
(Linux file and counter, collector calculation, API, or browser calculation);
UI control topics show a brief description. Measurement help intentionally
omits examples, measurement limits, related-topic links, and chart data tables
(see [contextual help design](../docs/contextual-help-design.md)).

Hovering a chart, bar, or grid tile for 3 seconds opens a readout card with the
hovered values and its source; press Escape or move away to close it. At the
bottom of the page, **Data sources** → **Page source** opens the page guide.
Separately, the **Help** button in the top bar shows the application overview,
keyboard shortcuts (`/`, `Alt`+Arrow, `Esc`), and the build version from
`GET /api/version`.

### Sampler senders

Use `sampler_ips = ["127.0.0.1", "10.0.0.2"]` to allow several sampler
hosts. The legacy `sampler_ip` key remains valid. Use only one form. Without
either key, the collector accepts and pins the first valid sender.

The collector keeps each target's monitors, replay recorder, and published
views in target slots. `max_targets` defaults to 8 and permits 1..64.
Each slot keeps up to `max_live_samples` samples from the last 10 seconds; the
product of the two settings is at most 10,000,000. Hidden sessions
that await TTGT also use slots. `/api/targets` reports rejected datagrams
and capacity drops. A target can move between addresses in the sender list.
Its host and ID remain its key.

A target slot whose sampler has been silent for longer than
`target_idle_expiry_s` is released, so a replaced or removed target does not
hold its slot. The default is 600 seconds; the range is 1..86400. The check
runs in the periodic refresh. The released target disappears from
`/api/targets`; its stored history remains. The Targets overview keeps the
last published view of up to 64 released or archived targets. When replay
recording is enabled, startup also restores up to 64 most recently recorded
targets from `data_dir/targets/*/replay` (marked `archived: true, restored:
true`) unless explicitly removed. These entries use no live slots. The oldest
entry is removed first; a returning key replaces its retained view.
`/api/fleet` includes these entries with `archived: true`, and explicit target
reads can inspect their final data. Use **Remove from Targets** to remove a
retained tile for every viewer (this writes a `removed` marker under the target
directory so it stays hidden across restarts, while keeping sampler rules,
stored history, and recordings). The removal request matches the target key and
session so it cannot remove a replacement. A sampler that returns later takes a
free slot as a new session.

Use `GET /api/version` for the collector build version, `GET /api/targets` to
list targets, and `GET /api/fleet` for that list plus the live view of each
target from one publication, so the overview needs one request each poll. Add
`?target=<host>/<id>` to API requests to select one target (`GET /api/live`,
`GET /api/last-target`, `GET /api/memory-map`, `GET /api/history`,
`GET /api/resources`, `GET /api/replay`, `GET /api/watches`, and the pipeline
routes below). Without this parameter, the collector uses a `default` target if
present, then the first key by host and ID. Unknown keys return HTTP 404.

### Pipeline telemetry

When the sampler runs with `--enable-pipeline`, the collector ingests `TPIP` v1
datagrams, computes rates, Little's Law metrics, SLA breaches, and percentiles
from the 96-bucket histograms, and stores 1-second stage rows
(`pipeline_stage_sample`) and tail spans (`pipeline_tail_span`) in the SQLite
day files. Targets with pipeline data set `pipeline_available: true` in
`/api/live` and expose:

- `GET /api/pipeline/live` — current stage metrics, histograms, stalls, and tail spans.
- `GET /api/pipeline/history` — time-window stage history from SQLite day files.
- `GET /api/pipeline/spans` — slowest recorded tail spans for a time range.
- `GET /api/pipeline/trace` — Chrome Trace Event JSON (Perfetto-compatible) download. Replay files
have a separate directory for each announced target. Only the `default` target
of one fixed sender keeps `data_dir/replay`: the smallest address in
`sampler_ips`, or the first sender the collector heard when the list is empty.
Set `sampler_ips` when several samplers can start in any order. Every other
target gets its own directory.

Upgrade the collector before installing a sampler that sends TTGT. Each day
file has a `session_target` mapping table. Existing files remain readable;
sessions without a mapping belong to the same `default` target that keeps
`data_dir/replay`.

### Per-target settings

In collector.toml, override the recording cadence with a target settings table:

```toml
[[target]]
host = "host-a"
id = "orders-api"
replay_interval_s = 0
```

The `id` is the ID that the sampler makes from the process name: `orders-api`
for the first instance, `orders-api.2` for a second one at the same time.

Use 0 to disable recording for that target, or 0.5..60 seconds. Other targets
use the global interval. Restart the collector after a configuration change.

### Endpoint labels

In `collector.toml`, add an `[endpoints]` table to attach friendly names to
unmonitored or remote TCP/UDP peers in `/api/live`, the Fullest sockets table,
and socket assessment findings:

```toml
[endpoints]
"10.0.0.5:5432" = "orders-db"
"[::1]:6379" = "local-redis"
```

Keys must be quoted IPv4 `ip:port` or IPv6 `[ip]:port` with port `1..65535`
(IPv4-mapped IPv6 addresses normalize to IPv4). Up to 256 unique endpoints are
allowed, with printable UTF-8 labels of 1 to 64 bytes. When a socket connects to
another monitored target, the collector resolves the target directly by reverse
4-tuple (scoping loopback and own-address connections to the same host) or by
matching a monitored TCP `LISTEN` socket whose host owns the destination IP, and
still attaches any configured label. Listeners share the same 24-socket budget
as active sockets ranked by queue fullness, so an idle listener on a peer with
more than 24 busy sockets may not appear in its top-24 list for listener
fallback.
When the target's own listener matches equally well, such as prefork workers on
one port, no target is named. Hosts that reuse the same private addresses, such
as container networks, can still produce a wrong match between hosts.

Watch rules saved from the dashboard are independent for each target. Files
use `data_dir/watch-rules/<hex-key>.json`, where the key is the UTF-8 bytes of
`host/id`, encoded as hexadecimal. The one `default` target that keeps
`data_dir/replay` (see above) also keeps `data_dir/watch-rules.json`. Every
other target, including another `default` target behind the same address,
has its own file.

The collector loads at most 1,024 saved target watch files at startup. New
settings use configuration rules until saved. `/api/targets` reports watch
settings limit hits. File reads do not run during target discovery.

Target testing controls verify the local runtime sampler executable, user,
and loopback collector endpoint. Remove also requires a target whose UDP
packets have a kernel-reported loopback source. Host names do not grant
access. `GET /api/targets/control` and `POST /api/targets` require a loopback
HTTP client unless `network_target_control = true` is set. This option is off
by default and has no authentication. Enable it only for testing on a trusted
network. The browser can then be remote; the sampler must still be local.
Remote samplers require edits to `sampler.toml` on their hosts.
`POST /api/targets/retained/remove` does not use the loopback check; it
enforces `X-Triangulator: 1` and a same-host `Origin` when sent.
