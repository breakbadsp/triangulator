import { useEffect, useRef, useState } from "react";
import { getJson } from "../api/client";
import { Help } from "../help/Help";
import { bytes, clock, date, duration, num, pct, perSec } from "../lib/format";
import {
  metrics,
  recordedProfile,
  type Profile,
  type ProfileRun,
  type Metric,
  type ProfileWindow,
} from "../lib/profile";
import "./profile.css";

const labels: Record<Metric, string> = {
  cpu_pct: "CPU",
  user_pct: "User",
  system_pct: "System",
  run_delay_pct: "Runnable delay",
  timeslices_per_s: "Scheduler timeslices/s",
  voluntary_switches_per_s: "Voluntary switches/s",
  major_faults_per_s: "Major faults/s",
  read_bps: "Read",
  write_bps: "Write",
};
const format = (key: string, value?: number) =>
  key.endsWith("_pct")
    ? pct(value)
    : key.endsWith("_bps")
      ? perSec(value)
      : key.endsWith("_bytes")
        ? bytes(value)
        : num(value);
const local = (at: number) =>
  new Date(at * 1000 - new Date(at * 1000).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, -1);
type Inspect = (at: number) => void;
type State =
  | { kind: "idle" }
  | { kind: "running"; start: number }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: Profile; window: ProfileWindow };

export function PerformanceProfile({
  onInspect,
  recordedAt,
}: {
  onInspect: Inspect;
  recordedAt?: number;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [from, setFrom] = useState(() =>
    local(Math.floor(Date.now() / 1000) - 300),
  );
  const [to, setTo] = useState(() => local(Math.floor(Date.now() / 1000)));
  const [run, setRun] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (state.kind !== "running") return;
    const timer = setInterval(() => {
      setElapsed(Date.now() / 1000 - state.start);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [state]);
  async function load(window: ProfileWindow) {
    active.current?.abort();
    if (!(
      window.start >= 0 &&
      window.end > window.start &&
      window.end <= 253402214400
    )) {
      setState({
        kind: "error",
        message: "Choose a start before the end of the profile.",
      });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    try {
      const data = await recordedProfile(window, (path) =>
        getJson(path, controller.signal),
      );
      if (!controller.signal.aborted) {
        setRun(0);
        setState({ kind: "ready", data, window });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        controller.abort();
        setState({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not load recordings.",
        });
      }
    }
  }
  const running = state.kind === "running";
  const selected = state.kind === "ready" ? state.data.runs[run] : undefined;
  return (
    <section
      className="block card performance-profile"
      id="performance-profile"
    >
      <Help
        as="div"
        topic="profile"
        sources={["timeline", "switches", "delay"]}
      >
        <h2>Performance profile</h2>
      </Help>
      <div className="profile-controls">
        <button
          type="button"
          className="primary"
          onClick={() => {
            const now = Date.now() / 1000;
            if (running) {
              setTo(local(now));
              void load({ start: state.start, end: now });
            } else {
              active.current?.abort();
              setFrom(local(now));
              setElapsed(0);
              setState({ kind: "running", start: now });
            }
          }}
        >
          {running ? "End profiling" : "Start profiling"}
        </button>
        {running ? (
          <>
            <strong>
              Started {clock(state.start)} · {Math.floor(elapsed)} s
            </strong>
            <button
              type="button"
              onClick={() => {
                setState({ kind: "idle" });
              }}
            >
              Cancel
            </button>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void load({
                start: Date.parse(from) / 1000,
                end: Date.parse(to) / 1000,
              });
            }}
          >
            <label>
              From
              <input
                type="datetime-local"
                required
                step="any"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                }}
              />
            </label>
            <label>
              To
              <input
                type="datetime-local"
                required
                step="any"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                }}
              />
            </label>
            <button type="submit">View profile</button>
            {recordedAt !== undefined && (
              <button
                type="button"
                onClick={() => {
                  setFrom(local(recordedAt - 300));
                  setTo(local(recordedAt + 0.001));
                }}
              >
                Use 5 min to timeline cursor
              </button>
            )}
          </form>
        )}
      </div>
      <p className="profile-note">
        Marks a time range in existing recordings. Sampling stays unchanged.
        Times are local, end exclusive.
      </p>
      {state.kind === "loading" && (
        <p role="status">Reading recorded observations…</p>
      )}
      {state.kind === "error" && <p role="alert">{state.message}</p>}
      {state.kind === "ready" && (
        <>
          <p role="status">
            <strong>
              {date(state.window.start)} – {date(state.window.end)}
            </strong>{" "}
            · {duration(state.window.end - state.window.start)} ·{" "}
            {state.data.recordings}{" "}
            {state.data.recordings === 1
              ? "distinct recording"
              : "distinct recordings"}{" "}
            · {state.data.skipped} unavailable
          </p>
          {!selected ? (
            <p>
              No usable recordings in this period. Check recording settings or
              choose another range.
            </p>
          ) : (
            <>
              {state.data.runs.length > 1 && (
                <label>
                  Multiple sessions · inspect separately{" "}
                  <select
                    value={run}
                    onChange={(e) => {
                      setRun(Number(e.target.value));
                    }}
                  >
                    {state.data.runs.map((r, i) => (
                      <option key={i} value={i}>
                        PID {r.pid} · {date(r.first)} · session {r.session}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Report key={run} run={selected} onInspect={onInspect} />
            </>
          )}
        </>
      )}
    </section>
  );
}

function Report({ run, onInspect }: { run: ProfileRun; onInspect: Inspect }) {
  const [sort, setSort] = useState<Metric>("cpu_pct");
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(25);
  const rows = run.threads
    .filter(
      (t) =>
        t.name.toLowerCase().includes(filter.toLowerCase()) ||
        String(t.tid).includes(filter),
    )
    .sort(
      (a, b) => (b.metrics[sort]?.mean ?? -1) - (a.metrics[sort]?.mean ?? -1),
    );
  const totals = run.observed_thread_sums;
  const peaks = run.peaks.filter(
    (p) =>
      [
        "cpu_pct",
        "run_delay_pct",
        "timeslices_per_s",
        "voluntary_switches_per_s",
        "major_faults_per_s",
      ].includes(p.metric) && p.value > 0,
  );
  return (
    <>
      <p>
        PID {run.pid} · {run.threads.length}{" "}
        {run.threads.length === 1 ? "thread lifetime" : "thread lifetimes"} ·{" "}
        {run.frames} {run.frames === 1 ? "observation" : "observations"} from{" "}
        {date(run.first)} to {date(run.last)} · CPU affinity{" "}
        {run.cpus_allowed ?? "unknown"}
      </p>
      <div className="profile-summary">
        <span>
          Observed CPU <strong>{pct(totals.cpu_pct?.mean)}</strong>
        </span>
        <span>
          Process minor faults/s <strong>{num(run.minor_faults?.per_s)}</strong>
        </span>
        <span>
          Process major faults/s <strong>{num(run.major_faults?.per_s)}</strong>
        </span>
        <span>
          Peak RSS <strong>{bytes(run.context.rss_bytes?.peak)}</strong>
        </span>
      </div>
      <p className="profile-note">
        Up to 64 snapshots. The longest gap for this session was{" "}
        {num(run.largest_observation_gap_s)} s including window edges. Brief
        activity may be missed. A dash means unavailable.
      </p>
      <details>
        <summary>Sampling and coverage</summary>
        <p className="profile-note">
          Latest sampler interval {num(run.sample_interval_ms)} ms · Recording
          interval {num(run.recording_interval_s)} s · Resources{" "}
          {num(run.resource_interval_s)} s · Memory {num(run.memory_interval_s)}{" "}
          s
        </p>
        <p className="profile-note">
          Coverage, historical permissions and sampler throttling are unknown.
          Rolling rates can include earlier work. CPU sums observed threads,
          100% per core. Peak packet loss {pct(run.peak_packet_loss_pct)}.
          Skipped {run.skipped_thread_samples} stale or earlier thread
          observations. Scheduler timeslices come from schedstat. In fallback
          mode only voluntary context switches are available.
        </p>
        {(run.unknown_generation > 0 || run.unknown_switch_source > 0) && (
          <p>
            {run.unknown_generation} thread observations lack a generation and
            stay separate. {run.unknown_switch_source} switch readings lack a
            source and are excluded.
          </p>
        )}
        <p className="profile-note">
          Process fault rates need two distinct memory readings without a
          counter reset. Minor {run.minor_faults?.n ?? 0}, major{" "}
          {run.major_faults?.n ?? 0}.
          {(run.major_faults?.reset || run.minor_faults?.reset) &&
            " Counter reset detected."}
        </p>
      </details>
      <h3>Highlights</h3>
      {run.findings.length === 0 && (
        <p>
          {run.threads.length
            ? "No warnings in the sampled recordings."
            : "No fresh thread observations in this session."}
        </p>
      )}
      {run.findings.length > 0 && (
        <div className="profile-findings">
          {run.findings.map((f, i) => (
            <button
              type="button"
              key={i}
              onClick={() => {
                onInspect(f.at);
              }}
            >
              <strong className={f.level}>
                {clock(f.at)} · {f.title}
              </strong>{" "}
              {f.detail}
            </button>
          ))}
        </div>
      )}
      {peaks.length > 0 && (
        <>
          <p className="profile-note">
            Highest observed thread values. Select a peak to inspect its
            recording.
          </p>
          <div className="profile-peaks">
            {peaks.map((p) => (
              <button
                type="button"
                key={p.metric}
                onClick={() => {
                  onInspect(p.at);
                }}
              >
                {labels[p.metric]}
                <strong>{format(p.metric, p.value)}</strong>
                {p.name} · {p.tid} · {clock(p.at)}
              </button>
            ))}
          </div>
        </>
      )}
      <details>
        <summary>
          Resource context · {run.resource_readings} distinct readings
        </summary>
        {run.resource_readings === 0 ? (
          <p>No fresh resource readings in this interval.</p>
        ) : (
          <div className="profile-scroll">
            <table>
              <thead>
                <tr>
                  <th>Measurement</th>
                  <th>Mean</th>
                  <th>Peak</th>
                  <th>Peak time</th>
                  <th>Readings</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(run.context).map(([key, stat]) => (
                  <tr key={key}>
                    <th>{key.replaceAll("_", " ")}</th>
                    <td>{format(key, stat.mean)}</td>
                    <td>{format(key, stat.peak)}</td>
                    <td>{date(stat.at)}</td>
                    <td>{stat.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
      <div className="profile-controls">
        <h3>Thread means</h3>
        <input
          type="search"
          placeholder="Name or TID"
          aria-label="Filter profile threads"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
          }}
        />
        <label>
          Sort by{" "}
          <select
            value={sort}
            onChange={(e) => {
              setSort(metrics.find((m) => m === e.target.value) ?? "cpu_pct");
            }}
          >
            {metrics.map((key) => (
              <option key={key} value={key}>
                {labels[key]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="profile-note">
        Each observation has equal weight. Read and write include pipes, sockets
        and cached files. Wait channels are sampled. Select a value to inspect
        its peak.
      </p>
      <div className="profile-scroll">
        <table>
          <thead>
            <tr>
              <th>Thread · TID / generation</th>
              <th>Samples</th>
              {metrics.map((m) => (
                <th key={m}>{labels[m]}</th>
              ))}
              <th>States</th>
              <th>Wait channels</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((t) => (
              <tr key={JSON.stringify([t.tid, t.generation, t.first])}>
                <th>
                  {t.name} · {t.tid} / {t.generation ?? "?"}
                </th>
                <td>{t.observations}</td>
                {metrics.map((m) => {
                  const stat = t.metrics[m];
                  return (
                    <td key={m}>
                      {stat ? (
                        <button
                          type="button"
                          title={`Peak ${format(m, stat.peak)} at ${date(stat.at)} · ${String(stat.n)} readings`}
                          onClick={() => {
                            onInspect(stat.at);
                          }}
                        >
                          {format(m, stat.mean)}
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                  );
                })}
                {[t.states, t.waits].map((items, i) => (
                  <td key={i}>
                    {items.map((x) => x.name + " ×" + String(x.n)).join(", ") ||
                      "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p>No matching threads.</p>}
      {rows.length > limit && (
        <button
          type="button"
          onClick={() => {
            setLimit(limit + 25);
          }}
        >
          Show more threads ({rows.length - limit} remaining)
        </button>
      )}
    </>
  );
}
