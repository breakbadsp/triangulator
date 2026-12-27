import { useCallback, useMemo, useState } from "react";
import { getJson } from "../api/client";
import {
  formatNs,
  parsePipelineHistory,
  parsePipelineLive,
  SPAN_FLAGS,
  type BucketEdge,
  type PipelineHistogram,
  type PipelineHistoryResponse,
  type PipelineHistoryStage,
  type PipelineLiveResponse,
  type PipelineSeriesPoint,
  type PipelineStageLive,
} from "../api/pipeline";
import { Help } from "../help/Help";
import { usePoll } from "../hooks/usePoll";
import { readPage } from "../page";
import "./pipeline.css";

function isLiveStage(
  stage: PipelineStageLive | PipelineHistoryStage,
): stage is PipelineStageLive {
  return "peak_3s_queue_depth" in stage;
}

type PipelineMode =
  | { readonly kind: "live"; readonly scope: "session" | "tick" }
  | { readonly kind: "history"; readonly rangeSecs: number };

const HISTORY_RANGES: readonly {
  readonly secs: number;
  readonly label: string;
}[] = [
  { secs: 300, label: "5m" },
  { secs: 900, label: "15m" },
  { secs: 3600, label: "1h" },
  { secs: 21600, label: "6h" },
  { secs: 86400, label: "24h" },
];

const loadPipelineLive = async (signal: AbortSignal) =>
  parsePipelineLive(await getJson<unknown>("/api/pipeline/live", signal));

function LogHistogramChart({
  title,
  histogram,
  edges,
  slaNs,
  accent,
}: {
  readonly title: string;
  readonly histogram: PipelineHistogram;
  readonly edges: readonly BucketEdge[];
  readonly slaNs: number;
  readonly accent: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const { startIdx, endIdx, maxCount } = useMemo(() => {
    let first = -1;
    let last = -1;
    let peak = 0;
    for (let i = 0; i < histogram.buckets.length; i++) {
      const c = histogram.buckets[i] ?? 0;
      if (c > 0) {
        if (first < 0) first = i;
        last = i;
        if (c > peak) peak = c;
      }
    }
    if (first < 0) return { startIdx: 0, endIdx: 0, maxCount: 0 };
    return {
      startIdx: Math.max(0, first - 1),
      endIdx: Math.min(histogram.buckets.length - 1, last + 1),
      maxCount: peak,
    };
  }, [histogram.buckets]);

  const width = 460;
  const height = 160;
  const padL = 36;
  const padR = 10;
  const padT = 14;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const sliceLen = Math.max(1, endIdx - startIdx + 1);
  const barW = plotW / sliceLen;

  const xForNs = (ns: number): number | null => {
    if (ns <= 0 || edges.length === 0) return null;
    for (let i = startIdx; i <= endIdx; i++) {
      const edge = edges[i];
      if (edge && ns >= edge.lo_ns && ns <= edge.hi_ns) {
        return padL + (i - startIdx + 0.5) * barW;
      }
    }
    return null;
  };

  const p50X = xForNs(histogram.p50_ns);
  const p99X = xForNs(histogram.p99_ns);
  const slaX = slaNs > 0 ? xForNs(slaNs) : null;
  const hoverEdge = hoverIdx !== null ? edges[hoverIdx] : undefined;
  const hoverCount = hoverIdx !== null ? (histogram.buckets[hoverIdx] ?? 0) : 0;

  return (
    <div className="pipeline-hist-card">
      <div className="pipeline-hist-head">
        <h4>{title}</h4>
        <span className="pipeline-hist-stats">
          n={histogram.count.toLocaleString()} · p50=
          {formatNs(histogram.p50_ns)} · p99=
          {formatNs(histogram.p99_ns)} · p99.9={formatNs(histogram.p999_ns)} ·
          max=
          {formatNs(histogram.max_ns)}
        </span>
      </div>
      {maxCount === 0 ? (
        <p className="fold-note">No latency samples recorded in this window.</p>
      ) : (
        <svg
          className="pipeline-svg"
          viewBox={`0 0 ${String(width)} ${String(height)}`}
          role="img"
          aria-label={`${title} latency histogram`}
          onMouseLeave={() => {
            setHoverIdx(null);
          }}
        >
          <line
            x1={padL}
            y1={padT + plotH}
            x2={width - padR}
            y2={padT + plotH}
            stroke="currentColor"
            strokeOpacity={0.25}
          />
          {Array.from({ length: sliceLen }, (_, offset) => {
            const idx = startIdx + offset;
            const count = histogram.buckets[idx] ?? 0;
            const h = maxCount > 0 ? (count / maxCount) * plotH : 0;
            const x = padL + offset * barW;
            const y = padT + plotH - h;
            return (
              <rect
                key={idx}
                x={x + 0.5}
                y={y}
                width={Math.max(1, barW - 1)}
                height={h}
                fill={accent}
                fillOpacity={hoverIdx === idx ? 1 : 0.78}
                onMouseEnter={() => {
                  setHoverIdx(idx);
                }}
              />
            );
          })}
          {p50X !== null && (
            <line
              x1={p50X}
              y1={padT}
              x2={p50X}
              y2={padT + plotH}
              stroke="#22c55e"
              strokeWidth={1.5}
              strokeDasharray="3 2"
            />
          )}
          {p99X !== null && (
            <line
              x1={p99X}
              y1={padT}
              x2={p99X}
              y2={padT + plotH}
              stroke="#f59e0b"
              strokeWidth={1.5}
              strokeDasharray="3 2"
            />
          )}
          {slaX !== null && (
            <line
              x1={slaX}
              y1={padT}
              x2={slaX}
              y2={padT + plotH}
              stroke="#ef4444"
              strokeWidth={1.5}
            />
          )}
          {[startIdx, Math.floor((startIdx + endIdx) / 2), endIdx].map(
            (idx, pos) => {
              const edge = edges[idx];
              if (!edge) return null;
              const x = padL + (idx - startIdx + 0.5) * barW;
              return (
                <text
                  key={`${String(pos)}-${String(idx)}`}
                  x={x}
                  y={height - 6}
                  fontSize={10}
                  textAnchor={
                    pos === 0 ? "start" : pos === 2 ? "end" : "middle"
                  }
                  fill="currentColor"
                  fillOpacity={0.75}
                >
                  {formatNs(edge.lo_ns)}
                </text>
              );
            },
          )}
          <text
            x={padL - 4}
            y={padT + 8}
            fontSize={10}
            textAnchor="end"
            fill="currentColor"
            fillOpacity={0.7}
          >
            {maxCount}
          </text>
          {hoverEdge && (
            <text
              x={width - padR}
              y={padT + 9}
              fontSize={10}
              textAnchor="end"
              fill="currentColor"
            >
              [{formatNs(hoverEdge.lo_ns)}, {formatNs(hoverEdge.hi_ns)}):{" "}
              {hoverCount.toLocaleString()}
            </text>
          )}
        </svg>
      )}
    </div>
  );
}

function HistoryTrendChart({
  stageName,
  points,
}: {
  readonly stageName: string;
  readonly points: readonly PipelineSeriesPoint[];
}) {
  if (points.length < 2) return null;
  const width = 920;
  const height = 150;
  const padL = 56;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const minTs = points[0]?.ts ?? 0;
  const maxTs = Math.max(minTs + 1, points[points.length - 1]?.ts ?? minTs + 1);
  let maxNs = 1;
  for (const pt of points) {
    maxNs = Math.max(maxNs, pt.svc_p99_ns, pt.wait_p99_ns, pt.svc_max_ns);
  }
  const toX = (ts: number) => padL + ((ts - minTs) / (maxTs - minTs)) * plotW;
  const toY = (ns: number) => padT + plotH - (ns / maxNs) * plotH;
  const polyline = (pick: (p: PipelineSeriesPoint) => number) =>
    points
      .map((p) => `${toX(p.ts).toFixed(1)},${toY(pick(p)).toFixed(1)}`)
      .join(" ");

  return (
    <div className="pipeline-hist-card" style={{ marginTop: "1rem" }}>
      <div className="pipeline-hist-head">
        <h4>{stageName} — Historical Latency Trend</h4>
        <span className="pipeline-hist-stats">
          Service p50 (green) · Service p99 (blue) · Wait p99 (amber) · Max{" "}
          {formatNs(maxNs)}
        </span>
      </div>
      <svg
        className="pipeline-svg"
        viewBox={`0 0 ${String(width)} ${String(height)}`}
        role="img"
        aria-label={`${stageName} historical latency trend`}
      >
        <line
          x1={padL}
          y1={padT + plotH}
          x2={width - padR}
          y2={padT + plotH}
          stroke="currentColor"
          strokeOpacity={0.25}
        />
        <polyline
          fill="none"
          stroke="#f59e0b"
          strokeWidth={1.6}
          points={polyline((p) => p.wait_p99_ns)}
        />
        <polyline
          fill="none"
          stroke="#3b82f6"
          strokeWidth={1.8}
          points={polyline((p) => p.svc_p99_ns)}
        />
        <polyline
          fill="none"
          stroke="#22c55e"
          strokeWidth={1.6}
          points={polyline((p) => p.svc_p50_ns)}
        />
        <text
          x={padL - 6}
          y={padT + 9}
          fontSize={10}
          textAnchor="end"
          fill="currentColor"
          fillOpacity={0.75}
        >
          {formatNs(maxNs)}
        </text>
        <text
          x={padL - 6}
          y={padT + plotH}
          fontSize={10}
          textAnchor="end"
          fill="currentColor"
          fillOpacity={0.75}
        >
          0
        </text>
      </svg>
    </div>
  );
}

export function Pipeline({
  available,
  context,
}: {
  readonly available: boolean;
  readonly context: string | null;
}) {
  const [mode, setMode] = useState<PipelineMode>({
    kind: "live",
    scope: "session",
  });
  const [selectedStageId, setSelectedStageId] = useState<number | null>(null);

  const loadLive = useCallback(
    (signal: AbortSignal): Promise<PipelineLiveResponse> =>
      available
        ? loadPipelineLive(signal)
        : Promise.resolve({ available: false }),
    [available],
  );
  const livePoll = usePoll(loadLive, available ? 1000 : null);
  const liveData: PipelineLiveResponse = livePoll.data ?? { available: false };

  const historyRangeSecs = mode.kind === "history" ? mode.rangeSecs : null;
  const loadHistory = useCallback(
    async (signal: AbortSignal): Promise<PipelineHistoryResponse> => {
      if (!available || historyRangeSecs === null) {
        return { available: false };
      }
      const end = Math.floor(Date.now() / 1000);
      const start = end - historyRangeSecs;
      const raw = await getJson<unknown>(
        `/api/pipeline/history?start=${String(start)}&end=${String(end)}`,
        signal,
      );
      return parsePipelineHistory(raw);
    },
    [available, historyRangeSecs],
  );
  const historyPoll = usePoll(
    loadHistory,
    // A long range reads up to a million rows, and moves slowly.
    available && historyRangeSecs !== null
      ? Math.max(5000, historyRangeSecs * 5)
      : null,
  );
  const history: PipelineHistoryResponse = historyPoll.data ?? {
    available: false,
  };

  if (!available) return null;

  const activeStages: readonly (PipelineStageLive | PipelineHistoryStage)[] =
    mode.kind === "live"
      ? liveData.available
        ? liveData.stages
        : []
      : history.available
        ? history.stages
        : [];
  const edges =
    mode.kind === "live"
      ? liveData.available
        ? liveData.bucket_edges
        : []
      : history.available
        ? history.bucket_edges
        : [];

  const selectedStage =
    activeStages.find((s) => s.id === selectedStageId) ??
    activeStages[0] ??
    null;

  const traceHref = (() => {
    const page = readPage();
    const params = new URLSearchParams();
    if (page.kind === "target" && page.key) params.set("target", page.key);
    const end =
      mode.kind === "history" && history.available
        ? Math.floor(history.end)
        : liveData.available
          ? Math.floor(liveData.updated)
          : 0;
    const span = mode.kind === "history" ? mode.rangeSecs : 300;
    if (end > 0) {
      params.set("start", String(Math.max(0, end - span)));
      params.set("end", String(end));
    }
    const qs = params.toString();
    return qs ? `/api/pipeline/trace?${qs}` : "/api/pipeline/trace";
  })();

  const selectedWaitHist: PipelineHistogram | null =
    selectedStage === null
      ? null
      : mode.kind === "live" && isLiveStage(selectedStage)
        ? mode.scope === "session"
          ? selectedStage.session_wait
          : selectedStage.wait
        : selectedStage.wait;

  const selectedSvcHist: PipelineHistogram | null =
    selectedStage === null
      ? null
      : mode.kind === "live" && isLiveStage(selectedStage)
        ? mode.scope === "session"
          ? selectedStage.session_svc
          : selectedStage.svc
        : selectedStage.svc;

  const stageSeries =
    mode.kind === "history" && history.available && selectedStage !== null
      ? history.series.filter((pt) => pt.stage_id === selectedStage.id)
      : [];

  return (
    <section id="pipeline" className="block">
      <div className="section-head">
        <Help key={context ?? ""} topic="pipeline" as="div">
          <h2>Pipeline Stages &amp; Histograms</h2>
        </Help>
      </div>
      <div className="card">
        <div className="pipeline-controls">
          <div
            className="pipeline-btn-group"
            role="group"
            aria-label="Pipeline view mode"
          >
            <button
              type="button"
              className="pipeline-btn"
              aria-pressed={mode.kind === "live" && mode.scope === "session"}
              onClick={() => {
                setMode({ kind: "live", scope: "session" });
              }}
            >
              Live (Session)
            </button>
            <button
              type="button"
              className="pipeline-btn"
              aria-pressed={mode.kind === "live" && mode.scope === "tick"}
              onClick={() => {
                setMode({ kind: "live", scope: "tick" });
              }}
            >
              Live (Latest Tick)
            </button>
            {HISTORY_RANGES.map((r) => (
              <button
                key={r.secs}
                type="button"
                className="pipeline-btn"
                aria-pressed={
                  mode.kind === "history" && mode.rangeSecs === r.secs
                }
                onClick={() => {
                  setMode({ kind: "history", rangeSecs: r.secs });
                }}
              >
                History {r.label}
              </button>
            ))}
          </div>
          <a
            className="pipeline-btn"
            href={traceHref}
            download="pipeline-trace.json"
          >
            Download Perfetto JSON
          </a>
        </div>

        {liveData.available && (
          <div className="pipeline-meta">
            <span>
              Pipeline: <strong>{liveData.pipeline_name || "default"}</strong>
            </span>
            <span>PID: {liveData.pid}</span>
            <span>SHM Ring Drops: {liveData.ring_drops.toLocaleString()}</span>
            {liveData.stale && <span>Status: Stale</span>}
          </div>
        )}

        {mode.kind === "history" && history.available && history.truncated && (
          <p className="fold-note">
            This range has too much data. Only its first part is shown: select a
            shorter range.
          </p>
        )}
        {mode.kind === "history" &&
          history.available &&
          history.ring_drops > 0 && (
            <p className="fold-note">
              {history.ring_drops.toLocaleString()} events were lost in this
              range, so the latencies are incomplete. The counters are exact.
            </p>
          )}
        {activeStages.length === 0 ? (
          <p className="fold-note">Waiting for pipeline stage histograms…</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="pipeline-table">
              <thead>
                <tr>
                  <th>Stage (SLA)</th>
                  <th>Queue / 3s Peak</th>
                  <th>Rate</th>
                  <th>Exited / Drops</th>
                  <th>Queue Wait (p50 / p99 / max)</th>
                  <th>Service Time (p50 / p99 / max)</th>
                  <th>Little&apos;s L (cur / λW)</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {activeStages.map((stage) => {
                  const liveStage = isLiveStage(stage) ? stage : null;
                  const waitH =
                    liveStage !== null &&
                    mode.kind === "live" &&
                    mode.scope === "session"
                      ? liveStage.session_wait
                      : stage.wait;
                  const svcH =
                    liveStage !== null &&
                    mode.kind === "live" &&
                    mode.scope === "session"
                      ? liveStage.session_svc
                      : stage.svc;
                  const qPeak =
                    liveStage !== null
                      ? Math.max(
                          liveStage.queue_depth,
                          liveStage.peak_3s_queue_depth,
                        )
                      : stage.max_queue_depth;
                  // A capacity of 0 means that the stage has no queue.
                  const fillPct =
                    stage.queue_capacity > 0
                      ? Math.min(100, (qPeak / stage.queue_capacity) * 100)
                      : 0;
                  const breach =
                    liveStage !== null
                      ? liveStage.peak_3s_sla_breach || stage.sla_breaches > 0
                      : stage.sla_breaches > 0;
                  const fillClass =
                    fillPct > 50 ? "hot" : fillPct > 10 ? "warn" : "";
                  const statusClass = breach
                    ? "breach"
                    : fillPct > 10
                      ? "warn"
                      : "ok";
                  const statusLabel = breach
                    ? `SLA (${String(stage.sla_breaches)})`
                    : fillPct > 10
                      ? "QUEUING"
                      : "OK";
                  return (
                    <tr
                      key={stage.id}
                      className={`pipeline-stage-row${selectedStage?.id === stage.id ? " selected" : ""}`}
                      onClick={() => {
                        setSelectedStageId(stage.id);
                      }}
                    >
                      <td
                        className={
                          stage.is_substage ? "pipeline-substage" : undefined
                        }
                      >
                        {stage.is_substage ? "↳ " : ""}
                        <strong>
                          {stage.name || `stage_${String(stage.id)}`}
                        </strong>{" "}
                        {stage.sla_ns > 0 && (
                          <span style={{ opacity: 0.65 }}>
                            ({formatNs(stage.sla_ns)})
                          </span>
                        )}
                      </td>
                      <td>
                        {stage.is_substage || stage.queue_capacity === 0 ? (
                          "—"
                        ) : (
                          <span className="pipeline-gauge">
                            <span className="pipeline-gauge-track">
                              <span
                                className={`pipeline-gauge-fill ${fillClass}`}
                                style={{ width: `${String(fillPct)}%` }}
                              />
                            </span>
                            {liveStage !== null
                              ? `${String(liveStage.queue_depth)} / ${String(qPeak)}`
                              : String(qPeak)}
                          </span>
                        )}
                      </td>
                      <td>{stage.rate_hz.toFixed(0)}/s</td>
                      <td>
                        {stage.exited.toLocaleString()} /{" "}
                        {stage.dropped.toLocaleString()}
                      </td>
                      <td>
                        {stage.is_substage
                          ? "—"
                          : waitH.count === 0
                            ? "no queue"
                            : `${formatNs(waitH.p50_ns)} / ${formatNs(waitH.p99_ns)} / ${formatNs(waitH.max_ns)}`}
                      </td>
                      <td>
                        {formatNs(svcH.p50_ns)} / {formatNs(svcH.p99_ns)} /{" "}
                        {formatNs(svcH.max_ns)}
                      </td>
                      <td>
                        {liveStage !== null
                          ? `${String(liveStage.queue_depth + liveStage.in_service)} / ${liveStage.little_l.toFixed(2)}`
                          : "—"}
                      </td>
                      <td>
                        <span className={`pipeline-badge ${statusClass}`}>
                          {statusLabel}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {selectedStage && selectedWaitHist && selectedSvcHist && (
          <div className="pipeline-hist-grid">
            <LogHistogramChart
              title={`${selectedStage.name} — Queue Wait Distribution`}
              histogram={selectedWaitHist}
              edges={edges}
              slaNs={0}
              accent="#f59e0b"
            />
            <LogHistogramChart
              title={`${selectedStage.name} — Service Time Distribution`}
              histogram={selectedSvcHist}
              edges={edges}
              slaNs={selectedStage.sla_ns}
              accent="#3b82f6"
            />
          </div>
        )}

        {selectedStage && stageSeries.length >= 2 && (
          <HistoryTrendChart
            stageName={selectedStage.name}
            points={stageSeries}
          />
        )}

        {liveData.available && liveData.tail_spans.length > 0 && (
          <div className="pipeline-spans-wrap">
            <h4 style={{ margin: "0 0 0.4rem 0" }}>
              Recent Slowest &amp; SLA-Breach Spans
            </h4>
            <table className="pipeline-table">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Msg ID</th>
                  <th>Queue Wait</th>
                  <th>Service Time</th>
                  <th>OS TID</th>
                  <th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {[...liveData.tail_spans]
                  .sort((a, b) => b.wait_ns + b.svc_ns - (a.wait_ns + a.svc_ns))
                  .slice(0, 12)
                  .map((sp, idx) => (
                    <tr
                      key={`${String(sp.msg_id)}-${String(sp.stage_id)}-${String(idx)}`}
                    >
                      <td>{sp.stage_name || `stage_${String(sp.stage_id)}`}</td>
                      <td>{sp.msg_id}</td>
                      <td>{formatNs(sp.wait_ns)}</td>
                      <td>{formatNs(sp.svc_ns)}</td>
                      <td>{sp.tid}</td>
                      <td>
                        {(sp.flags & SPAN_FLAGS.dropped) !== 0
                          ? "DROPPED "
                          : ""}
                        {(sp.flags & SPAN_FLAGS.overSla) !== 0
                          ? "OVER SLA"
                          : ""}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
