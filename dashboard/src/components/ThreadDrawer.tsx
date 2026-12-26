import {
  GraphTime,
  useGraph,
  useGraphTime,
  withinRange,
  useLocalPoints,
} from "../hooks/graphTime";
import type { ComponentProps } from "react";
import { GuideContext } from "../help/guideContext";
import { ViewIdentityContext } from "../hooks/viewIdentityContext";
import { useContext } from "react";
import { useEffect, useRef, useState, useMemo } from "react";
import { ApiError, getJson } from "../api/client";
import type { HistoryResponse, HistoryRow, LiveResponse } from "../api/types";
import { useReadout } from "../hooks/useReadout";
import { Help, HelpEnabled } from "../help/Help";
import { type HelpTopicId } from "../help/topics";
import { watchLine } from "../lib/assess/watch";
import { bytes, clock, date, isNum, num, pct, perSec } from "../lib/format";
import { GRAPH_THRESHOLDS } from "../lib/graphAnalysis";
import type { Series } from "../lib/series";
import type { SelectedThread } from "../lib/threadView";
import {
  STATES,
  family,
  idleFor,
  isIdle,
  stateColor,
  stateLabels,
} from "../lib/threads";
import { wchanHint } from "../lib/wchan";
import { Mix, mixRows, StatePill } from "./ThreadTable";
import { TimeChart } from "./TimeChart";

const RANGES: readonly [number, string][] = [
  [900, "15 min"],
  [3600, "1 h"],
  [21600, "6 h"],
  [86400, "24 h"],
];
// A datetime-local value in the browser's time zone.
function localInput(milliseconds: number) {
  const offset = new Date(milliseconds).getTimezoneOffset() * 60000;
  return new Date(milliseconds - offset).toISOString().slice(0, 19);
}
interface HistoryRequest {
  seq: number;
  session: string;
  tid: number;
  from: string;
  to: string;
  cutoff: number | null;
}
interface HistoryPoint {
  t: number;
  cpu: number | null;
  user: number | null;
  sys: number | null;
  rd: number | null;
  rb: number | null;
  wb: number | null;
  s: Record<string, number>;
}
type HistoryResult =
  | {
      rows: readonly HistoryRow[];
      points: readonly HistoryPoint[];
      note: string;
    }
  | { error: string };

function cpuBreakdown(sample: {
  cpu_pct?: number | null;
  user_pct?: number | null;
  system_pct?: number | null;
}) {
  if (isNum(sample.user_pct) && isNum(sample.system_pct))
    return { user: sample.user_pct, sys: sample.system_pct };
  if (isNum(sample.cpu_pct) && isNum(sample.system_pct))
    return {
      user: Math.max(0, sample.cpu_pct - sample.system_pct),
      sys: sample.system_pct,
    };
  return null;
}

function historyPoints(rows: readonly HistoryRow[]): HistoryPoint[] {
  return rows.map((item) => {
    const counts = item.sample_counts,
      total = Object.values(counts).reduce((sum, value) => sum + value, 0) || 1,
      shares: Record<string, number> = {};
    for (const [state, count] of Object.entries(counts))
      shares[state] = (100 * count) / total;
    return {
      t: item.ts,
      cpu: item.cpu_pct,
      user: item.user_pct ?? null,
      sys: item.system_pct ?? null,
      rd: item.run_delay_pct,
      rb: item.read_bps,
      wb: item.write_bps,
      s: shares,
    };
  });
}

function useHistoryData(request: HistoryRequest | null) {
  const [result, setResult] = useState<
    (HistoryResult & { request: HistoryRequest }) | null
  >(null);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const start = new Date(request.from).getTime() / 1000,
      end = Math.min(
        new Date(request.to).getTime() / 1000,
        request.cutoff ?? Infinity,
      );
    const query = new URLSearchParams({
      session: request.session,
      tid: String(request.tid),
      start: String(start),
      end: String(end),
    });
    getJson<HistoryResponse>(`/api/history?${String(query)}`, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        const rows = data.rows.filter((row) => row.ts <= end);
        setResult({
          request,
          rows,
          points: historyPoints(rows),
          note: data.truncated
            ? "First 2,000 summaries shown; narrow the range."
            : `${String(rows.length)} summaries from ${request.from.replace("T", " ")} to ${localInput(end * 1000).replace("T", " ")}.`,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({
          request,
          error:
            error instanceof ApiError || !(error instanceof Error)
              ? "Unable to load history: check the time range."
              : error.message,
        });
      });
    return () => {
      controller.abort();
    };
  }, [request]);
  return result && request && result.request === request ? result : null;
}

function HistoryGraph({
  request,
  title,
  ...props
}: ComponentProps<typeof TimeChart<HistoryPoint>> & {
  title: string;
  request: HistoryRequest | null;
}) {
  const id =
    (props.id ?? title) +
    "-" +
    String(request?.session) +
    "-" +
    String(request?.tid);
  const graph = useGraph(id, title);
  const fixed = graph.fixed;
  const session = request?.session,
    tid = request?.tid,
    cutoff = request?.cutoff ?? null;
  const pinned = useMemo(
    () =>
      fixed && session && tid !== undefined
        ? {
            session,
            tid,
            cutoff,
            seq: fixed.start,
            from: localInput(fixed.start * 1000),
            to: localInput(fixed.end * 1000),
          }
        : null,
    [fixed, session, tid, cutoff],
  );
  const data = useHistoryData(pinned);
  const points = fixed
    ? data && "points" in data
      ? withinRange(data.points, fixed)
      : []
    : props.points;
  const note =
    fixed && !data
      ? "Loading…"
      : data && "error" in data
        ? data.error
        : "5s summaries";
  return <TimeChart {...props} graph={{ ...graph, note }} points={points} />;
}
function History({
  selected,
  now,
}: {
  selected: SelectedThread | null;
  now: number;
}) {
  // Each view retains its range when the drawer closes. 0 is a custom interval.
  const [ranges, setRanges] = useState({
    live: { range: 3600, from: "", to: "" },
    recorded: { range: 3600, from: "", to: "" },
  });
  const [request, setRequest] = useState<HistoryRequest | null>(null);

  const [opened, setOpened] = useState<string | null>(null);
  const observation = useContext(ViewIdentityContext);
  const mode = observation.recorded ? "recorded" : "live";
  const [previousMode, setPreviousMode] = useState(mode);
  const enteringRecording = mode === "recorded" && previousMode === "live";
  if (mode !== previousMode) {
    setPreviousMode(mode);
    if (enteringRecording)
      setRanges((previous) => ({ ...previous, recorded: previous.live }));
  }
  const { range, from, to } = enteringRecording ? ranges.live : ranges[mode];
  function updateRange(update: Partial<(typeof ranges)[typeof mode]>) {
    setRanges((previous) => ({
      ...previous,
      [mode]: { ...previous[mode], ...update },
    }));
  }
  const key = selected
    ? `${mode}|${observation.key}|${String(selected.session)}:${String(selected.tid)}:${String(selected.generation)}`
    : null;
  function load(fromValue: string, toValue: string) {
    if (!selected) return;
    setRequest({
      seq: (request?.seq ?? 0) + 1,
      session: String(selected.session),
      tid: selected.tid,
      from: fromValue,
      to: toValue,
      cutoff: observation.recorded ? now : null,
    });
  }
  function applyRange(seconds: number) {
    if (seconds <= 0) {
      updateRange({ range: seconds });
      load(from, to);
      return;
    }
    const end = now * 1000,
      fromValue = localInput(end - seconds * 1000),
      toValue = localInput(end);
    updateRange({ range: seconds, from: fromValue, to: toValue });
    load(fromValue, toValue);
  }
  function zoomTo(fromSec: number, toSec: number) {
    const fromValue = localInput(fromSec * 1000);
    const toValue = localInput(toSec * 1000);
    updateRange({ range: 0, from: fromValue, to: toValue });
    load(fromValue, toValue);
  }
  // Each opened thread loads once, with the range the reader chose last.
  if (key !== opened) {
    setOpened(key);
    if (key) applyRange(range);
    else {
      setRequest(null);
    }
  }
  const current = useHistoryData(request);
  const local = useGraphTime({
    now,
    span: range,
    buffer: [],
    recorded: observation.recorded,
    replay: false,
    resume: () => undefined,
  });
  const interval = request
    ? {
        start: new Date(request.from).getTime() / 1000,
        end: Math.min(now, new Date(request.to).getTime() / 1000),
      }
    : local.range;
  const clock = {
    ...local,
    linked: null,
    range: interval,
    zoom: (id: string | null, a: number, b: number) => {
      if (id) local.zoom(id, a, b);
      else zoomTo(a, b);
    },
    toggle: (id: string) => {
      if (local.pins[id]) local.toggle(id);
      else local.zoom(id, interval.start, interval.end);
    },
  };
  const data = current && "rows" in current ? current : null;
  const hasCpuSplit =
    data?.points.some((point) => isNum(point.user) || isNum(point.sys)) ??
    false;
  const empty = "No stored summaries in this range yet.";
  const seen = new Set(data?.points.flatMap((point) => Object.keys(point.s)));
  const selection = `${String(request?.seq)}|${String(range)}|${from}|${to}`;
  const { readout, show, clear } = useReadout(selection);
  function historyCell(
    event: React.MouseEvent,
    item: HistoryRow,
    column: string,
    topic: HelpTopicId,
    value: string,
  ) {
    show(
      event,
      `${topic}|${column}|${String(item.ts)}`,
      date(item.ts),
      column === "mix"
        ? mixRows(item.sample_counts)
        : [
            {
              color: "",
              value: value === "—" ? "Not available" : value,
              label: column,
            },
          ],
      item.ts,
      topic,
    );
  }
  return (
    <ViewIdentityContext
      value={{ ...observation, key: `${observation.key}|history|${selection}` }}
    >
      <GraphTime value={clock}>
        <div className="card" id="history">
          <div className="card-head">
            <div>
              <h3>History</h3>

              <p>5-second summaries stored by the collector.</p>
            </div>
          </div>
          <div className="range">
            <div className="seg" role="group" aria-label="History range">
              {RANGES.map(([seconds, label]) => (
                <button
                  key={seconds}
                  type="button"
                  data-range={seconds}
                  aria-pressed={range === seconds}
                  onClick={() => {
                    applyRange(seconds);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <input
              id="from"
              type="datetime-local"
              step="1"
              aria-label="From"
              value={from}
              onChange={(event) => {
                updateRange({ from: event.target.value });
              }}
            />

            <input
              id="to"
              type="datetime-local"
              step="1"
              aria-label="To"
              value={to}
              onChange={(event) => {
                updateRange({ to: event.target.value });
              }}
            />

            <button
              id="load-history"
              type="button"
              onClick={() => {
                updateRange({ range: 0 });
                load(from, to);
              }}
            >
              Load
            </button>
          </div>
          <p id="history-note" className="muted" style={{ fontSize: 12 }}>
            {!request
              ? ""
              : !current
                ? "Loading…"
                : "error" in current
                  ? current.error
                  : current.note}
          </p>
          {data && (
            <>
              <HistoryHeading>CPU</HistoryHeading>
              <HistoryGraph
                request={request}
                title="CPU"
                id="history-cpu"
                topic="cpu"
                points={data.points}
                series={
                  hasCpuSplit
                    ? [
                        {
                          label: "CPU",
                          color: "var(--series-1)",
                          get: (point: HistoryPoint) => point.cpu,
                        },
                        {
                          label: "User",
                          color: "var(--s-sleep)",
                          get: (point: HistoryPoint) => point.user,
                        },
                        {
                          label: "System",
                          color: "var(--s-kernel)",
                          get: (point: HistoryPoint) => point.sys,
                        },
                      ]
                    : [
                        {
                          label: "CPU",
                          color: "var(--series-1)",
                          get: (point: HistoryPoint) => point.cpu,
                        },
                      ]
                }
                format={pct}
                yUnit="%"
                thresholds={GRAPH_THRESHOLDS.threadCpu}
                severityStroke={!hasCpuSplit}
                height={130}
                minMax={5}
                empty={empty}
              />
              {hasCpuSplit && (
                <div className="legend">
                  <span>
                    <i
                      className="sw line"
                      style={{ background: "var(--series-1)" }}
                    />
                    Total CPU
                  </span>
                  <span>
                    <i
                      className="sw line"
                      style={{ background: "var(--s-sleep)" }}
                    />
                    User
                  </span>
                  <span>
                    <i
                      className="sw line"
                      style={{ background: "var(--s-kernel)" }}
                    />
                    System
                  </span>
                </div>
              )}
              <HistoryHeading>Run delay</HistoryHeading>
              <HistoryGraph
                request={request}
                title="Run delay"
                id="history-delay"
                topic="delay"
                points={data.points}
                series={[
                  {
                    label: "Run delay",
                    color: "var(--series-2)",
                    get: (point: HistoryPoint) => point.rd,
                  },
                ]}
                format={pct}
                yUnit="%"
                thresholds={GRAPH_THRESHOLDS.threadRunDelay}
                severityStroke
                height={100}
                minMax={1}
                empty={empty}
              />
              <HistoryHeading>State mix</HistoryHeading>
              <HistoryGraph
                request={request}
                title="State mix"
                id="history-states"
                topic="mix"
                points={data.points}
                stacked
                format={(value) =>
                  (typeof value === "number" ? value.toFixed(0) : "") + "%"
                }
                yUnit="% time"
                height={120}
                empty={empty}
                series={STATES.map((state) => ({
                  label: String(stateLabels[state]),
                  color: stateColor(state),
                  get: (point: HistoryPoint) => point.s[state] || 0,
                }))}
              />
              <div id="legend" className="legend">
                {STATES.filter((state) => seen.has(state)).map((state) => (
                  <span key={state}>
                    <i className={`sw ${state}`} />
                    {stateLabels[state]}
                  </span>
                ))}
              </div>
              <HistoryHeading>I/O</HistoryHeading>
              <HistoryGraph
                request={request}
                title="I/O"
                id="history-io"
                topic="sysio"
                points={data.points}
                series={[
                  {
                    label: "Read/s",
                    color: "var(--series-1)",
                    get: (point: HistoryPoint) => point.rb,
                  },
                  {
                    label: "Write/s",
                    color: "var(--series-2)",
                    get: (point: HistoryPoint) => point.wb,
                  },
                ]}
                format={perSec}
                yUnit="B/s"
                height={110}
                minMax={1}
                empty={empty}
              />
              <div className="legend">
                <span>
                  <i
                    className="sw line"
                    style={{ background: "var(--series-1)" }}
                  />
                  Read/s
                </span>
                <span>
                  <i
                    className="sw line"
                    style={{ background: "var(--series-2)" }}
                  />
                  Write/s
                </span>
              </div>
            </>
          )}
          {/* Uncontrolled, so the reader's open choice survives each load. */}
          <details style={{ marginTop: 12 }}>
            <summary>Table view</summary>
            <div
              className="table-wrap"
              style={{ maxHeight: 340, marginTop: 8 }}
            >
              <table>
                <thead>
                  <tr>
                    {(
                      [
                        ["Time", "history", ""],
                        ["CPU", "cpu", "num"],
                        ["Run delay", "delay", "num"],
                        ["Read/s", "sysio", "num"],
                        ["Write/s", "sysio", "num"],
                        ["Samples", "samples", ""],
                        ["State mix", "mix", ""],
                      ] as const
                    ).map(([label, , className]) => (
                      <th key={label} className={className || undefined}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <Help
                  as="tbody"
                  id="history-rows"
                  topic={readout?.topic ?? "history"}
                  readout={readout ?? undefined}
                >
                  {(data?.rows ?? []).map((item) => {
                    const split = cpuBreakdown(item);
                    const cpuText = split
                      ? `${pct(item.cpu_pct)} (u ${pct(split.user)} · s ${pct(split.sys)})`
                      : pct(item.cpu_pct);
                    return (
                      <tr key={item.ts} onMouseLeave={clear}>
                        {(
                          [
                            ["Time", "history", date(item.ts), null],
                            [
                              "CPU",
                              "cpu",
                              cpuText,
                              split
                                ? `user ${pct(split.user)} · sys ${pct(split.sys)}`
                                : null,
                            ],
                            [
                              "Run delay",
                              "delay",
                              pct(item.run_delay_pct),
                              null,
                            ],
                            ["Read/s", "sysio", bytes(item.read_bps), null],
                            ["Write/s", "sysio", bytes(item.write_bps), null],
                            [
                              "Samples",
                              "samples",
                              `${String(item.samples)}/${item.expected_samples.toFixed(1)}${item.valid ? "" : " · insufficient"}`,
                              null,
                            ],
                          ] as const
                        ).map(([column, topic, value, sub], index) => (
                          <td
                            key={column}
                            className={
                              index > 0 && index < 5 ? "num" : undefined
                            }
                            onMouseMove={(event) => {
                              historyCell(event, item, column, topic, value);
                            }}
                          >
                            {sub ? (
                              <>
                                <span>{pct(item.cpu_pct)}</span>
                                <small>{sub}</small>
                              </>
                            ) : (
                              value
                            )}
                          </td>
                        ))}
                        <td
                          onMouseMove={(event) => {
                            historyCell(event, item, "mix", "mix", "");
                          }}
                        >
                          <Mix counts={item.sample_counts} />
                        </td>
                      </tr>
                    );
                  })}
                </Help>
              </table>
            </div>
          </details>
        </div>
      </GraphTime>
    </ViewIdentityContext>
  );
}
function HistoryHeading({ children }: { children: string }) {
  return <h3 style={{ marginTop: children === "CPU" ? 6 : 12 }}>{children}</h3>;
}

const TILES: readonly [
  string,
  HelpTopicId,
  (
    | "cpu_pct"
    | "run_delay_pct"
    | "switches_per_s"
    | "read_bps"
    | "write_bps"
    | "major_faults_per_s"
  ),
  (value: unknown) => string,
][] = [
  ["CPU", "cpu", "cpu_pct", pct],
  ["Run delay", "delay", "run_delay_pct", pct],
  ["Switches/s", "switches", "switches_per_s", num],
  ["Read/s", "sysio", "read_bps", bytes],
  ["Write/s", "sysio", "write_bps", bytes],
  ["Maj. faults/s", "faults", "major_faults_per_s", num],
];

/** `aside#drawer`: one thread's live state, recent CPU, and stored history. */
export function ThreadDrawer({
  view,
  recorded = false,
  context,
  series,
  selected,
  now,
  onClose,
}: {
  view: LiveResponse | undefined;
  recorded?: boolean;
  context?: string | null;
  series: Series;
  selected: SelectedThread | null;
  now: number;
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const guide = useContext(GuideContext);
  const open = !!selected;
  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
    };
  }, [open, selected?.tid, onClose]);
  // The same thread: same session, TID, and generation.
  const thread =
    selected && view && view.health.session === selected.session
      ? view.threads.find(
          (item) =>
            item.tid === selected.tid &&
            item.generation === selected.generation,
        )
      : undefined;
  const watch = thread && view ? watchLine(thread, view.health) : null;
  const threadSplit = thread ? cpuBreakdown(thread) : null;
  const tiles: [string, HelpTopicId, string, string?][] = thread
    ? [
        ...TILES.filter(([, , field]) => (thread[field] ?? 0) > 0).map(
          ([label, topic, field, format]): [
            string,
            HelpTopicId,
            string,
            string?,
          ] => [
            label,
            topic,
            format(thread[field]),
            field === "cpu_pct" && threadSplit
              ? `user ${pct(threadSplit.user)} · sys ${pct(threadSplit.sys)}`
              : undefined,
          ],
        ),
        ...(isIdle(thread)
          ? [
              [
                "Activity",
                "active",
                (recorded ? null : idleFor(thread, series)) || "idle",
              ] as [string, HelpTopicId, string, string?],
            ]
          : []),
        ["Last core", "cores", "#" + String(thread.cpu)],
        ["Last sample", "health", clock(thread.last_sample ?? 0)],
      ]
    : [];
  const threadWchanHint = wchanHint(thread?.wchan);
  const points =
    selected &&
    selected.session === series.session &&
    series.seen.get(selected.tid)?.generation === selected.generation
      ? (series.cpu.get(selected.tid) ?? [])
      : [];
  const recent = useGraph(
    "drawer-" +
      String(selected?.session) +
      "-" +
      String(selected?.tid) +
      "-" +
      String(selected?.generation),
    "Recent thread CPU",
  );
  const recentPoints = useLocalPoints(recent, points);
  return (
    <ViewIdentityContext
      value={{
        key: `${context ?? ""}|thread|${String(selected?.session)}|${String(selected?.tid)}|${String(selected?.generation)}`,
        recorded,
      }}
    >
      <HelpEnabled value={open}>
        <div
          id="scrim"
          className={"scrim" + (open ? " open" : "")}
          onClick={onClose}
        />
        <aside
          id="drawer"
          hidden={!!guide?.request?.drawer}
          className={"drawer" + (open ? " open" : "")}
          aria-label="Thread details"
          aria-hidden={!open}
          inert={!open}
        >
          <div className="drawer-head">
            <div style={{ flex: 1, minWidth: 0 }}>
              <Help
                topic="thread"
                as="div"
                sources={["history", "cpu", "delay", "sysio"]}
              >
                <h2 id="history-title">{selected?.name ?? "Thread"}</h2>
              </Help>
              <div id="drawer-meta" className="muted">
                {selected &&
                  `TID ${String(selected.tid)}` +
                    (thread
                      ? ` · group ${String(thread.group)} · family ${family(thread.name)}`
                      : "")}
              </div>
            </div>

            <button
              ref={close}
              id="drawer-close"
              type="button"
              className="icon-btn"
              aria-label="Close thread details"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
          <div className="drawer-body">
            <div id="drawer-state">
              {selected && !thread && (
                <p className="muted">
                  This thread is no longer reported; it may have exited. Its
                  stored history is still available below.
                </p>
              )}
              {thread && (
                <>
                  <div>
                    <StatePill thread={thread} />
                    {thread.wchan && (
                      <>
                        <span className="muted"> in </span>
                        <code>{thread.wchan}</code>
                        {threadWchanHint && (
                          <span className="muted wchan-hint">
                            {" "}
                            ({threadWchanHint})
                          </span>
                        )}
                      </>
                    )}
                    <span className="muted"> · last 10 s: </span>
                    <Mix counts={thread.state_mix} inline />
                  </div>
                  {watch && <div className="muted">{watch}</div>}
                </>
              )}
            </div>
            <div id="drawer-tiles" className="mini-tiles">
              {tiles.map(([label, , value, sub]) => (
                <div key={label}>
                  <div className="k">{label}</div>
                  <div className="v">{value}</div>
                  {sub && <div className="sub">{sub}</div>}
                </div>
              ))}
            </div>
            <div className="card" hidden={recorded}>
              <div className="card-head">
                <div>
                  <h3>Recent live CPU</h3>

                  <p>Last two minutes from the live feed.</p>
                </div>
              </div>
              <TimeChart
                id="drawer-live"
                topic="cpu"
                graph={{ ...recent, note: "Tab only · 2 min" }}
                points={recentPoints}
                series={[
                  {
                    label: "CPU",
                    color: "var(--series-1)",
                    get: (point: { t: number; v: number | null }) => point.v,
                  },
                ]}
                format={pct}
                yUnit="%"
                thresholds={GRAPH_THRESHOLDS.threadCpu}
                severityStroke
                height={120}
                minMax={5}
              />
            </div>
            <History selected={selected} now={now} />
          </div>
        </aside>
      </HelpEnabled>
    </ViewIdentityContext>
  );
}
