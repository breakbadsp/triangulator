import { useGraph } from "../hooks/graphTime";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getJson } from "../api/client";
import { fetchReplaySeries } from "../api/graphHistory";
import type { ReplayBounds } from "../api/replay";
import type { ResourceHistory } from "../api/types";
import { asResourcePoints, type ResourcePoint } from "../lib/assess/memory";
import { niceBytes } from "../lib/chart";
import { date, duration, isNum, num } from "../lib/format";
import {
  SEVERITY_LABELS,
  computeMultiSeriesStats,
  computeStats,
  evaluateSeverity,
  memoryZoomTrend,
  worstSeverity,
  type GraphDescriptor,
  type GraphSeverity,
} from "../lib/graphAnalysis";
import { restartTimes } from "../lib/memoryTrend";
import type { Point, Series } from "../lib/series";
import { TimeChart } from "./TimeChart";
import "./graphInspector.css";

const RESOURCE_PRESETS = [
  [900, "15 min"],
  [3600, "1 h"],
  [21600, "6 h"],
  [86400, "24 h"],
  [7 * 86400, "7 d"],
] as const;

const PROCESS_LIVE_PRESETS = [
  [60, "1 min"],
  [300, "5 min"],
  [900, "15 min"],
] as const;

const PROCESS_REPLAY_PRESETS = [
  [3600, "1 h"],
  [21600, "6 h"],
  [86400, "24 h"],
  [7 * 86400, "7 d"],
] as const;

function localInput(milliseconds: number): string {
  const offset = new Date(milliseconds).getTimezoneOffset() * 60000;
  return new Date(milliseconds - offset).toISOString().slice(0, 19);
}

interface FetchRequest {
  readonly seq: number;
  readonly start: number;
  readonly end: number;
}

type ResourceFetchState =
  | {
      readonly seq: number;
      readonly rows: readonly ResourcePoint[];
      readonly bucketS: number;
      readonly truncated: boolean;
    }
  | { readonly seq: number; readonly error: string };

type ProcessFetchState =
  | {
      readonly seq: number;
      readonly points: readonly Point[];
      readonly fromReplay: boolean;
      readonly note: string;
    }
  | { readonly seq: number; readonly error: string };

export interface GraphInspectorProps {
  descriptor: GraphDescriptor | null;
  now: number;
  recorded: boolean;
  series: Series;
  bounds?: ReplayBounds | null;
  onInspectTimeline?: (at: number) => void;
  onClose: () => void;
}

export function GraphInspector(props: GraphInspectorProps) {
  if (!props.descriptor) return null;
  return (
    <GraphInspectorInner
      key={props.descriptor.id}
      {...props}
      descriptor={props.descriptor}
    />
  );
}

function GraphInspectorInner({
  descriptor,
  now,
  recorded,
  series,
  bounds,
  onInspectTimeline,
  onClose,
}: Omit<GraphInspectorProps, "descriptor"> & { descriptor: GraphDescriptor }) {
  const graph = useGraph(descriptor.id, descriptor.title);
  const closeRef = useRef<HTMLButtonElement>(null);
  const hasRecordings = bounds?.first != null && bounds.last != null;
  const replayable =
    descriptor.kind === "process" ? descriptor.replayable !== false : false;
  const defaultRange =
    descriptor.kind === "resource"
      ? 3600
      : descriptor.kind === "process"
        ? recorded && hasRecordings && replayable
          ? 3600
          : 900
        : 900;

  const [initialWindow] = useState<{ start: number; end: number }>(() => {
    if (
      graph.range &&
      (graph.fixed || graph.range.end - graph.range.start > defaultRange)
    )
      return { start: graph.range.start, end: graph.range.end };
    const end =
      now > 0
        ? now
        : descriptor.kind === "process"
          ? (series.points.at(-1)?.t ?? Date.now() / 1000)
          : Date.now() / 1000;
    return { start: Math.max(0, end - defaultRange), end };
  });
  const [preset, setPreset] = useState<number>(
    graph.fixed ? 0 : Math.round(initialWindow.end - initialWindow.start),
  );
  const [windowStart, setWindowStart] = useState<number>(initialWindow.start);
  const [windowEnd, setWindowEnd] = useState<number>(initialWindow.end);
  const [fromInput, setFromInput] = useState<string>(() =>
    localInput(initialWindow.start * 1000),
  );
  const [toInput, setToInput] = useState<string>(() =>
    localInput(initialWindow.end * 1000),
  );
  const [zoomStack, setZoomStack] = useState<
    readonly { start: number; end: number }[]
  >([]);
  const [selectedTime, setSelectedTime] = useState<number | null>(null);
  const [requestSeq, setRequestSeq] = useState<number>(1);
  const [resourceResult, setResourceResult] =
    useState<ResourceFetchState | null>(null);
  const [processResult, setProcessResult] = useState<ProcessFetchState | null>(
    null,
  );
  const [currentPidOnly, setCurrentPidOnly] = useState<boolean>(false);

  const request: FetchRequest = useMemo(
    () => ({ seq: requestSeq, start: windowStart, end: windowEnd }),
    [requestSeq, windowStart, windowEnd],
  );

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // Fetch historical resource samples when inspecting a resource descriptor.
  useEffect(() => {
    if (descriptor.kind !== "resource") return;
    const controller = new AbortController();
    const query = new URLSearchParams({
      start: String(request.start),
      end: String(request.end),
    });
    getJson<ResourceHistory>(
      `/api/resources?${String(query)}`,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        const rows = asResourcePoints(
          data.rows.filter(
            (row) => row.ts >= request.start && row.ts <= request.end,
          ),
        );
        setResourceResult({
          seq: request.seq,
          rows,
          bucketS: data.bucket_s,
          truncated: data.truncated,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResourceResult({
          seq: request.seq,
          error:
            error instanceof ApiError || !(error instanceof Error)
              ? "Unable to load resource history for this time range."
              : error.message,
        });
      });
    return () => {
      controller.abort();
    };
  }, [descriptor.kind, request]);

  // Fetch sampled /api/replay history when inspecting a replayable process descriptor beyond live buffer.
  const bufferStart =
    graph.fixed?.recent[0]?.t ?? series.points[0]?.t ?? Infinity;
  const needsReplay =
    descriptor.kind === "process" &&
    replayable &&
    hasRecordings &&
    (recorded || request.start < bufferStart - 15 || series.points.length < 2);

  useEffect(() => {
    if (descriptor.kind !== "process" || !needsReplay) return;
    const controller = new AbortController();
    fetchReplaySeries(request.start, request.end, controller.signal)
      .then((points) => {
        if (controller.signal.aborted) return;
        setProcessResult({
          seq: request.seq,
          points,
          fromReplay: true,
          note: points.length
            ? `${String(points.length)} recorded snapshots sampled across ${duration(request.end - request.start)}.`
            : "No recorded snapshots found in this time range.",
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setProcessResult({
          seq: request.seq,
          error:
            error instanceof Error
              ? error.message
              : "Unable to load recorded process history.",
        });
      });
    return () => {
      controller.abort();
    };
  }, [descriptor.kind, needsReplay, request]);

  function applyRange(
    start: number,
    end: number,
    nextPreset: number,
    pushZoom = false,
  ) {
    const cappedEnd = now > 0 ? Math.min(end, now) : end;
    const safeStart = Math.max(0, Math.min(start, cappedEnd - 1));
    if (pushZoom)
      setZoomStack((prev) => [...prev, { start: windowStart, end: windowEnd }]);
    else setZoomStack([]);
    setPreset(nextPreset);
    setWindowStart(safeStart);
    setWindowEnd(cappedEnd);
    setFromInput(localInput(safeStart * 1000));
    setToInput(localInput(cappedEnd * 1000));
    setSelectedTime(null);
    setRequestSeq((seq) => seq + 1);
  }

  function selectPreset(seconds: number) {
    const anchor = now > 0 ? now : windowEnd;
    applyRange(anchor - seconds, anchor, seconds);
  }

  function pan(direction: -1 | 1) {
    const span = Math.max(10, windowEnd - windowStart);
    const shift = Math.round(span * 0.5) * direction;
    const maxEnd = now > 0 ? now : windowEnd;
    let nextEnd = windowEnd + shift;
    let nextStart = windowStart + shift;
    if (nextEnd > maxEnd) {
      nextEnd = maxEnd;
      nextStart = Math.max(0, nextEnd - span);
    }
    if (nextStart < 0) {
      nextStart = 0;
      nextEnd = Math.min(maxEnd, span);
    }
    applyRange(nextStart, nextEnd, 0);
  }

  function loadCustom() {
    const start = new Date(fromInput).getTime() / 1000;
    const end = new Date(toInput).getTime() / 1000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
      return;
    applyRange(start, end, 0);
  }

  function resetZoom() {
    const first = zoomStack[0];
    if (!first) return;
    applyRange(first.start, first.end, 0);
  }

  // Derive displayed points, loading/error note, stats, and chart props by descriptor kind.
  let loading = false;
  let errorText: string | null = null;
  let statusNote = "";
  let markers: readonly number[] = [];

  const resourceState =
    resourceResult && resourceResult.seq === request.seq
      ? resourceResult
      : null;
  const processState =
    processResult && processResult.seq === request.seq ? processResult : null;

  const resourcePoints = useMemo(() => {
    if (
      descriptor.kind !== "resource" ||
      !resourceState ||
      "error" in resourceState
    )
      return [];
    return currentPidOnly && isNum(descriptor.filterPid)
      ? resourceState.rows.filter((row) => row.pid === descriptor.filterPid)
      : resourceState.rows;
  }, [descriptor, resourceState, currentPidOnly]);

  const processPoints = useMemo(() => {
    if (descriptor.kind !== "process") return [];
    const liveInWindow = recorded
      ? []
      : (graph.fixed &&
        windowStart >= graph.fixed.start &&
        windowEnd <= graph.fixed.end
          ? graph.fixed.recent
          : series.points
        ).filter((point) => point.t >= windowStart && point.t <= windowEnd);
    if (!needsReplay) return liveInWindow;
    if (!processState || "error" in processState) return liveInWindow;
    const merged = new Map<number, Point>();
    for (const point of processState.points) merged.set(point.t, point);
    for (const point of liveInWindow) merged.set(point.t, point);
    return [...merged.values()].sort((a, b) => a.t - b.t);
  }, [
    descriptor.kind,
    recorded,
    series.points,
    graph.fixed,
    windowStart,
    windowEnd,
    needsReplay,
    processState,
  ]);

  const memoryZoomPoints = useMemo(() => {
    if (descriptor.kind !== "memory-zoom") return [];
    if (!zoomStack.length && !graph.range) return descriptor.points;
    return descriptor.points.filter(
      (point) => point.t >= windowStart && point.t <= windowEnd,
    );
  }, [descriptor, zoomStack.length, windowStart, windowEnd, graph.range]);

  if (descriptor.kind === "resource") {
    if (!resourceState) {
      loading = true;
      statusNote = "Loading stored resource history…";
    } else if ("error" in resourceState) {
      errorText = resourceState.error;
    } else {
      markers = restartTimes(resourcePoints);
      statusNote =
        `${String(resourcePoints.length)} stored buckets (${String(resourceState.bucketS)} s each) from ${date(windowStart)} to ${date(windowEnd)}.` +
        (resourceState.truncated
          ? " Truncated: zoom in for finer detail."
          : "");
    }
  } else if (descriptor.kind === "process") {
    if (needsReplay) {
      if (!processState) {
        loading = true;
        statusNote = "Sampling recorded snapshots…";
      } else if ("error" in processState) {
        errorText = processState.error;
      } else {
        statusNote = processState.note;
      }
    } else {
      statusNote = !replayable
        ? `${String(processPoints.length)} live samples in this tab (${duration(windowEnd - windowStart)} window). Computed from consecutive live ticks (up to 15 min); sparse recordings cannot measure per-second churn.`
        : `${String(processPoints.length)} live samples in this tab (${duration(windowEnd - windowStart)} window).${hasRecordings ? " Select 1 h+ or a custom range to query collector recordings." : ""}`;
    }
  } else {
    statusNote = `${String(memoryZoomPoints.length)} memory-map samples kept in this tab (up to 15 min).`;
  }

  // Compute performance-engineering statistics across primary, aggregate, or per-series thresholds.
  const hasSeriesThresholds =
    descriptor.kind !== "memory-zoom" &&
    descriptor.series.some((item) => !!item.thresholds);
  const hasAnyThresholds = !!descriptor.thresholds || hasSeriesThresholds;
  const stats = useMemo(() => {
    if (descriptor.kind === "resource") {
      if (descriptor.statsGet)
        return computeStats(
          resourcePoints,
          descriptor.statsGet,
          descriptor.thresholds,
        );
      if (descriptor.series.some((item) => !!item.thresholds))
        return computeMultiSeriesStats(resourcePoints, descriptor.series);
      const primary =
        descriptor.series.find((s) => s.primary) ?? descriptor.series[0];
      if (!primary) return computeStats([], () => null);
      return computeStats(resourcePoints, primary.get, descriptor.thresholds);
    }
    if (descriptor.kind === "process") {
      if (descriptor.statsGet)
        return computeStats(
          processPoints,
          descriptor.statsGet,
          descriptor.thresholds,
        );
      if (descriptor.series.some((item) => !!item.thresholds))
        return computeMultiSeriesStats(processPoints, descriptor.series);
      if (descriptor.stacked) {
        const sumOf = (point: Point) => {
          let total = 0;
          let seen = false;
          for (const item of descriptor.series) {
            const val = item.get(point);
            if (isNum(val)) {
              total += val;
              seen = true;
            }
          }
          return seen ? total : null;
        };
        return computeStats(processPoints, sumOf, descriptor.thresholds);
      }
      const primary =
        descriptor.series.find((s) => s.primary) ?? descriptor.series[0];
      if (!primary) return computeStats([], () => null);
      return computeStats(processPoints, primary.get, descriptor.thresholds);
    }
    return computeStats(
      memoryZoomPoints,
      (point) => point.v,
      descriptor.thresholds,
    );
  }, [descriptor, resourcePoints, processPoints, memoryZoomPoints]);

  const zoomTrend = useMemo(
    () =>
      descriptor.kind === "memory-zoom"
        ? memoryZoomTrend(memoryZoomPoints, descriptor.offset)
        : null,
    [descriptor, memoryZoomPoints],
  );

  const badgeSeverity: GraphSeverity =
    stats.worst !== "neutral" && stats.worst !== "good"
      ? stats.worst
      : stats.latestLevel;

  const canJumpToTimeline = !!(onInspectTimeline && hasRecordings);
  const jumpTo = (at: number) => {
    if (!onInspectTimeline) return;
    onInspectTimeline(at);
    onClose();
  };

  // Build table rows (newest first, up to 200).
  const tableRows = useMemo(() => {
    if (descriptor.kind === "resource") {
      return [...resourcePoints]
        .reverse()
        .slice(0, 200)
        .map((point) => {
          const vals = descriptor.series.map((s) => s.get(point));
          const severity = descriptor.statsGet
            ? evaluateSeverity(
                descriptor.statsGet(point),
                descriptor.thresholds,
              )
            : descriptor.series.some((s) => !!s.thresholds)
              ? worstSeverity(
                  descriptor.series.map((s, idx) =>
                    evaluateSeverity(vals[idx], s.thresholds),
                  ),
                )
              : evaluateSeverity(vals[0], descriptor.thresholds);
          return {
            t: point.t,
            values: vals.map((val) => descriptor.format(val)),
            severity,
          };
        });
    }
    if (descriptor.kind === "process") {
      return [...processPoints]
        .reverse()
        .slice(0, 200)
        .map((point) => {
          const vals = descriptor.series.map((s) => s.get(point));
          const severity = descriptor.statsGet
            ? evaluateSeverity(
                descriptor.statsGet(point),
                descriptor.thresholds,
              )
            : descriptor.series.some((s) => !!s.thresholds)
              ? worstSeverity(
                  descriptor.series.map((s, idx) =>
                    evaluateSeverity(vals[idx], s.thresholds),
                  ),
                )
              : evaluateSeverity(vals[0], descriptor.thresholds);
          return {
            t: point.t,
            values: vals.map((val) => descriptor.format(val)),
            severity,
          };
        });
    }
    return [...memoryZoomPoints]
      .reverse()
      .slice(0, 200)
      .map((point) => ({
        t: point.t,
        values: [descriptor.format(point.v)],
        severity: evaluateSeverity(point.v, descriptor.thresholds),
      }));
  }, [descriptor, resourcePoints, processPoints, memoryZoomPoints]);

  const thresholdBasis =
    (descriptor.kind !== "memory-zoom"
      ? descriptor.thresholdNote
      : undefined) ?? descriptor.thresholds?.basis;

  const seriesHeaders =
    descriptor.kind === "memory-zoom"
      ? [descriptor.title]
      : descriptor.series.map((s) => s.label);

  return (
    <>
      <div className="scrim open" onClick={onClose} />
      <aside
        id="graph-inspector"
        className="inspector-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Analyze ${descriptor.title}`}
      >
        <div className="inspector-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="inspector-title-row">
              <h2>{descriptor.title}</h2>
              <span className="sev-badge" data-severity={badgeSeverity}>
                {descriptor.thresholds?.signal &&
                badgeSeverity !== "neutral" &&
                badgeSeverity !== "good"
                  ? descriptor.thresholds.signal +
                    " · " +
                    SEVERITY_LABELS[badgeSeverity] +
                    " threshold"
                  : SEVERITY_LABELS[badgeSeverity]}
              </span>
              {descriptor.yUnit && (
                <span className="target-badge">Unit: {descriptor.yUnit}</span>
              )}
            </div>
            <p className="inspector-sub">{descriptor.subtitle}</p>
          </div>
          <button
            ref={closeRef}
            id="inspector-close"
            type="button"
            className="icon-btn"
            aria-label="Close graph analyzer"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="inspector-body">
          {graph.clock && (
            <div className="inspector-controls">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  graph.clock?.zoom(descriptor.id, windowStart, windowEnd);
                  onClose();
                }}
              >
                Pin this interval
              </button>
              <button
                type="button"
                onClick={() => {
                  graph.clock?.zoom(null, windowStart, windowEnd);
                  onClose();
                }}
              >
                Zoom linked graphs
              </button>
              <span className="muted">
                Other pinned graphs keep their ranges.
              </span>
            </div>
          )}
          {descriptor.kind !== "memory-zoom" && (
            <div className="inspector-controls">
              <div className="seg" role="group" aria-label="Historical range">
                {(descriptor.kind === "resource"
                  ? RESOURCE_PRESETS
                  : [
                      ...PROCESS_LIVE_PRESETS,
                      ...(hasRecordings && replayable
                        ? PROCESS_REPLAY_PRESETS
                        : []),
                    ]
                ).map(([seconds, label]) => (
                  <button
                    key={seconds}
                    type="button"
                    aria-pressed={preset === seconds && !zoomStack.length}
                    onClick={() => {
                      selectPreset(seconds);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {(descriptor.kind === "resource" || replayable) && (
                <>
                  <div className="nav-group">
                    <button
                      type="button"
                      aria-label="Pan earlier"
                      onClick={() => {
                        pan(-1);
                      }}
                    >
                      ◀ Earlier
                    </button>
                    <button
                      type="button"
                      aria-label="Pan later"
                      onClick={() => {
                        pan(1);
                      }}
                    >
                      Later ▶
                    </button>
                  </div>
                  <input
                    type="datetime-local"
                    step="1"
                    aria-label="Analysis start time"
                    value={fromInput}
                    onChange={(event) => {
                      setFromInput(event.target.value);
                    }}
                  />
                  <input
                    type="datetime-local"
                    step="1"
                    aria-label="Analysis end time"
                    value={toInput}
                    onChange={(event) => {
                      setToInput(event.target.value);
                    }}
                  />
                  <button type="button" onClick={loadCustom}>
                    Load
                  </button>
                </>
              )}
              {zoomStack.length > 0 && (
                <button type="button" onClick={resetZoom}>
                  Reset zoom
                </button>
              )}
              {descriptor.kind === "resource" &&
                isNum(descriptor.filterPid) && (
                  <label className="muted" style={{ fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={currentPidOnly}
                      onChange={(event) => {
                        setCurrentPidOnly(event.target.checked);
                      }}
                    />{" "}
                    Current PID only
                  </label>
                )}
            </div>
          )}

          {descriptor.kind === "memory-zoom" && zoomStack.length > 0 && (
            <div className="inspector-controls">
              <button type="button" onClick={resetZoom}>
                Reset zoom
              </button>
            </div>
          )}

          <p
            id="inspector-status"
            role="status"
            className={`inspector-status${errorText ? " bad" : ""}`}
          >
            {errorText ?? statusNote}
          </p>

          <div className="inspector-stats" aria-label="Summary statistics">
            <div className="inspector-stat">
              <div className="k">Latest</div>
              <div className="v">{descriptor.format(stats.latest)}</div>
              <div className="s">{SEVERITY_LABELS[stats.latestLevel]}</div>
            </div>
            <div className="inspector-stat">
              <div className="k">Min</div>
              <div className="v">{descriptor.format(stats.min)}</div>
              <div className="s">{String(stats.count)} samples</div>
            </div>
            <div className="inspector-stat">
              <div className="k">Mean</div>
              <div className="v">{descriptor.format(stats.mean)}</div>
              <div className="s">window average</div>
            </div>
            <div className="inspector-stat">
              <div className="k">p95</div>
              <div className="v">{descriptor.format(stats.p95)}</div>
              <div className="s">95th percentile</div>
            </div>
            <div className="inspector-stat">
              <div className="k">
                {needsReplay ? "Highest observed" : "Peak"}
              </div>
              <div className="v">{descriptor.format(stats.max)}</div>
              <div className="s">
                {stats.peakAt !== null ? date(stats.peakAt) : "—"}
              </div>
              {canJumpToTimeline && stats.peakAt !== null && (
                <button
                  type="button"
                  className="jump-link"
                  onClick={() => {
                    if (stats.peakAt !== null) jumpTo(stats.peakAt);
                  }}
                >
                  Inspect peak on Timeline →
                </button>
              )}
            </div>
            {hasAnyThresholds && (
              <div className="inspector-stat">
                <div className="k">Above threshold</div>
                <div className="v">
                  {stats.breachPct !== null
                    ? `${num(stats.breachPct, 1)}%`
                    : "—"}
                </div>
                <div className="s">
                  {`${String(stats.breachCount)} of ${String(stats.count)} samples`}
                </div>
                {canJumpToTimeline &&
                  stats.worstAt !== null &&
                  stats.worstAt !== stats.peakAt && (
                    <button
                      type="button"
                      className="jump-link"
                      onClick={() => {
                        if (stats.worstAt !== null) jumpTo(stats.worstAt);
                      }}
                    >
                      Inspect worst on Timeline →
                    </button>
                  )}
              </div>
            )}
          </div>

          <div className="inspector-chart-card">
            {descriptor.kind === "resource" && (
              <TimeChart
                id="inspector-chart"
                topic="pressure"
                points={resourcePoints}
                connectNulls
                stacked={descriptor.stacked ?? false}
                series={descriptor.series}
                markers={markers}
                format={descriptor.format}
                yUnit={descriptor.yUnit}
                thresholds={descriptor.thresholds}
                severityStroke={descriptor.severityStroke ?? false}
                nice={descriptor.nice}
                minMax={descriptor.minMax ?? 0}
                from={windowStart}
                to={windowEnd}
                height={280}
                onZoomRange={(from, to) => {
                  applyRange(from, to, 0, true);
                }}
                onSelectTime={(at) => {
                  setSelectedTime(at);
                }}
                empty={
                  loading
                    ? "Loading history…"
                    : "No stored samples in this time range."
                }
              />
            )}
            {descriptor.kind === "process" && (
              <TimeChart
                id="inspector-chart"
                topic="load"
                points={processPoints}
                stacked={descriptor.stacked ?? false}
                overlay={descriptor.overlay ?? null}
                series={descriptor.series}
                format={descriptor.format}
                yUnit={descriptor.yUnit}
                thresholds={descriptor.thresholds}
                severityStroke={descriptor.severityStroke ?? false}
                nice={descriptor.nice}
                minMax={descriptor.minMax ?? 0}
                from={windowStart}
                to={windowEnd}
                height={280}
                onZoomRange={(from, to) => {
                  applyRange(from, to, 0, true);
                }}
                onSelectTime={(at) => {
                  setSelectedTime(at);
                }}
                empty={
                  loading
                    ? "Sampling recordings…"
                    : "No samples available in this time range."
                }
              />
            )}
            {descriptor.kind === "memory-zoom" && (
              <TimeChart
                id="inspector-chart"
                topic="memzoom"
                points={memoryZoomPoints}
                from={windowStart}
                to={windowEnd}
                series={[
                  {
                    label: descriptor.title,
                    color: descriptor.color,
                    get: (point: { t: number; v: number | null }) => point.v,
                  },
                ]}
                format={descriptor.format}
                nice={niceBytes}
                trend={zoomTrend}
                yUnit={descriptor.yUnit}
                thresholds={descriptor.thresholds}
                height={280}
                onZoomRange={(from, to) => {
                  applyRange(from, to, 0, true);
                }}
                onSelectTime={(at) => {
                  setSelectedTime(at);
                }}
                empty="Not enough memory-map samples yet."
              />
            )}

            <div className="legend">
              {descriptor.kind === "memory-zoom" ? (
                <span>
                  <i
                    className="sw line"
                    style={{ background: descriptor.color }}
                  />
                  {descriptor.title}
                </span>
              ) : (
                descriptor.series.map((item) => (
                  <span key={item.label}>
                    <i
                      className={descriptor.stacked ? "sw" : "sw line"}
                      style={{ background: item.color }}
                    />
                    {item.label}
                  </span>
                ))
              )}
              {descriptor.kind === "process" && descriptor.overlay && (
                <span>
                  <i
                    className="sw line"
                    style={{ background: descriptor.overlay.color }}
                  />
                  {descriptor.overlay.label}
                </span>
              )}
            </div>

            <div className="inspector-hint">
              <span>
                Drag horizontally across the chart to zoom in.
                {canJumpToTimeline
                  ? " Click any point to inspect full system state on the Timeline."
                  : ""}
              </span>
              {markers.length > 0 && (
                <span>Dashed vertical lines mark process restarts.</span>
              )}
            </div>

            {thresholdBasis && (
              <p className="inspector-threshold-note">
                <strong>Severity basis:</strong> {thresholdBasis}
              </p>
            )}
          </div>

          {selectedTime !== null && (
            <div
              className="inspector-jump-bar"
              role="region"
              aria-label="Selected timestamp"
            >
              <span>
                Selected sample: <strong>{date(selectedTime)}</strong>
              </span>
              {canJumpToTimeline ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    jumpTo(selectedTime);
                  }}
                >
                  Inspect system state on Timeline →
                </button>
              ) : (
                <span className="muted">
                  Enable collector recordings to replay full system state.
                </span>
              )}
            </div>
          )}

          <details>
            <summary>Sample table ({String(tableRows.length)} rows)</summary>
            <div className="table-wrap inspector-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    {seriesHeaders.map((label) => (
                      <th key={label} className="num">
                        {label}
                      </th>
                    ))}
                    {hasAnyThresholds && <th>Severity</th>}
                    {canJumpToTimeline && <th />}
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((row) => (
                    <tr key={row.t}>
                      <td>{date(row.t)}</td>
                      {row.values.map((val, idx) => (
                        <td key={String(idx)} className="num">
                          {val}
                        </td>
                      ))}
                      {hasAnyThresholds && (
                        <td>
                          <span
                            className="sev-badge"
                            data-severity={row.severity}
                          >
                            {SEVERITY_LABELS[row.severity]}
                          </span>
                        </td>
                      )}
                      {canJumpToTimeline && (
                        <td className="num">
                          <button
                            type="button"
                            className="row-inspect"
                            onClick={() => {
                              jumpTo(row.t);
                            }}
                          >
                            Timeline
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                  {!tableRows.length && (
                    <tr>
                      <td
                        className="muted"
                        colSpan={
                          seriesHeaders.length +
                          1 +
                          (hasAnyThresholds ? 1 : 0) +
                          (canJumpToTimeline ? 1 : 0)
                        }
                      >
                        No samples in this range.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </aside>
    </>
  );
}
