import { Fragment, useMemo, useState } from "react";
import {
  formatNs,
  formatRate,
  type PipelineLive,
  type PipelineLiveSpan,
  type PipelineSeenThread,
} from "../api/pipeline";
import type { Thread } from "../api/types";
import type { Interval } from "../hooks/graphTime";
import type { PipelineLiveState } from "../hooks/usePipelineLive";
import { clock } from "../lib/format";
import {
  buildLivePipelineModel,
  SPAN_FLAG_DROPPED,
  SPAN_FLAG_OVER_SLA,
  visibleThreads,
  type LiveStageNode,
  type StageTickSample,
} from "../lib/pipelineLiveView";
import { Sparkline } from "./Sparkline";

const SPAN_STREAM_LIMIT = 20;

function QueueLink({ node }: { readonly node: LiveStageNode }) {
  const { stage } = node;
  const cap = stage.queue_capacity;
  const depth = stage.queue_depth;
  const peak = stage.peak_3s_queue_depth;
  const fillPct =
    cap > 0 ? Math.min(100, (depth / cap) * 100) : depth > 0 ? 100 : 0;
  const peakPct = cap > 0 ? Math.min(100, (peak / cap) * 100) : 0;
  const hot =
    (cap > 0 && depth / cap >= 0.75) ||
    (stage.sla_ns > 0 && stage.peak_3s_wait_p999_ns > stage.sla_ns);
  const rhoPct = Math.round(stage.util_rho * 100);
  return (
    <div
      className="pl-queue-link"
      data-hot={hot}
      title={`Queue into ${stage.name}: depth ${String(depth)}${cap > 0 ? ` of ${String(cap)}` : ""}, 3s peak ${String(peak)}, wait p99.9 (3s) ${formatNs(stage.peak_3s_wait_p999_ns)}`}
    >
      <div className="pl-queue-head">
        <span>
          Q <b>{depth.toLocaleString()}</b>
          {cap > 0 ? `/${cap.toLocaleString()}` : ""}
        </span>
        {peak > 0 && (
          <span className="pl-queue-peak">3s {peak.toLocaleString()}</span>
        )}
      </div>
      <div className="pl-queue-track" aria-hidden="true">
        <div
          className="pl-queue-fill"
          style={{ width: `${String(fillPct)}%` }}
        />
        {cap > 0 && peak > 0 && (
          <i
            className="pl-queue-mark"
            style={{ left: `${String(peakPct)}%` }}
          />
        )}
      </div>
      <div className="pl-queue-foot">
        <span>
          wait {formatNs(stage.peak_3s_wait_p999_ns || node.waitP99Ns)}
        </span>
        {stage.util_rho > 0 && <span>ρ {String(rhoPct)}%</span>}
      </div>
    </div>
  );
}

function ThreadChip({
  seen,
  osThread,
  sharedWith,
  onOpenThread,
}: {
  readonly seen: PipelineSeenThread;
  readonly osThread: Thread | undefined;
  readonly sharedWith: readonly string[] | undefined;
  readonly onOpenThread?: (thread: Thread) => void;
}) {
  const label = osThread?.name
    ? `${osThread.name} (${String(seen.tid)})`
    : `tid ${String(seen.tid)}`;
  const cpu =
    typeof osThread?.cpu_pct === "number" && Number.isFinite(osThread.cpu_pct)
      ? `${String(Math.round(osThread.cpu_pct))}%`
      : null;
  const title = [
    `Thread ${String(seen.tid)}${osThread?.name ? ` (${osThread.name})` : ""}`,
    "Seen finishing slowest spans (lower bound — not a share of load)",
    osThread?.state ? `State: ${osThread.state}` : null,
    cpu ? `CPU: ${cpu}` : null,
    seen.drops > 0 ? `Dropped spans seen: ${String(seen.drops)}` : null,
    sharedWith && sharedWith.length > 0
      ? `Also seen in: ${sharedWith.join(", ")}`
      : null,
  ]
    .filter((line): line is string => line !== null)
    .join(" · ");

  const content = (
    <>
      <span className="pl-tchip-id">{label}</span>
      {cpu && <span className="pl-tchip-cpu">{cpu}</span>}
      {seen.drops > 0 && <span className="pl-tchip-drop">-{seen.drops}</span>}
      {sharedWith && sharedWith.length > 0 && (
        <span className="pl-tchip-shared">also in {sharedWith[0]}</span>
      )}
    </>
  );

  if (osThread && onOpenThread) {
    return (
      <button
        type="button"
        className="pl-tchip"
        data-shared={Boolean(sharedWith && sharedWith.length > 0)}
        title={title}
        onClick={() => {
          onOpenThread(osThread);
        }}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      className="pl-tchip pl-tchip-plain"
      data-shared={Boolean(sharedWith && sharedWith.length > 0)}
      title={title}
    >
      {content}
    </span>
  );
}

function StageCard({
  node,
  series,
  osByTid,
  sharedThreadStages,
  onOpenThread,
  background = false,
}: {
  readonly node: LiveStageNode;
  readonly series: readonly StageTickSample[];
  readonly osByTid: ReadonlyMap<number, Thread>;
  readonly sharedThreadStages: ReadonlyMap<string, readonly string[]>;
  readonly onOpenThread?: (thread: Thread) => void;
  readonly background?: boolean;
}) {
  const { stage, parts, untimedPct, dropReasons } = node;
  const { shown, extra } = visibleThreads(stage.threads, 8);
  const rhoPct = Math.round(stage.util_rho * 100);
  const rateValues = useMemo(() => series.map((s) => s.rate_hz), [series]);
  const queueValues = useMemo(() => series.map((s) => s.queue_depth), [series]);
  const svcValues = useMemo(() => series.map((s) => s.svc_p99_ns), [series]);
  const hasQueue =
    stage.queue_capacity > 0 ||
    stage.queue_depth > 0 ||
    stage.peak_3s_queue_depth > 0;

  return (
    <div
      className="pl-stage-card"
      data-breach={stage.peak_3s_sla_breach}
      data-background={background}
    >
      <div className="pl-stage-top">
        <span className="pl-stage-title" title={stage.name}>
          {stage.name || `stage ${String(stage.id)}`}
        </span>
        {stage.sla_ns > 0 && (
          <span
            className="pl-sla-pill"
            data-breach={stage.peak_3s_sla_breach}
            title="Work SLA limit"
          >
            ≤ {formatNs(stage.sla_ns)}
          </span>
        )}
      </div>

      <div className="pl-kpis">
        <div>
          <span className="pl-kpi-label">Rate</span>
          <b className="pl-kpi-val">{formatRate(stage.rate_1s_hz)}</b>
        </div>
        <div>
          <span className="pl-kpi-label">Work p50 / p99</span>
          <b className="pl-kpi-val">
            {formatNs(node.svcP50Ns)} / {formatNs(node.svcP99Ns)}
          </b>
        </div>
        <div>
          <span className="pl-kpi-label">3s peak</span>
          <b className="pl-kpi-val" data-breach={stage.peak_3s_sla_breach}>
            {formatNs(stage.peak_3s_svc_p999_ns)}
          </b>
        </div>
        <div>
          <span className="pl-kpi-label">In svc / ρ</span>
          <b className="pl-kpi-val">
            {stage.in_service.toLocaleString()} · {String(rhoPct)}%
          </b>
        </div>
      </div>

      {(stage.drop_rate_1s_hz > 0 || stage.dropped > 0) && (
        <div className="pl-drop-bar">
          <span className="pl-drop-rate">
            Drops {formatRate(stage.drop_rate_1s_hz)} (
            {stage.dropped.toLocaleString()} total)
          </span>
          {dropReasons.length > 0 && (
            <span className="pl-drop-reasons">
              {dropReasons
                .slice(0, 3)
                .map((r) => `r${String(r.reason)}×${String(r.count)}`)
                .join(" ")}
            </span>
          )}
        </div>
      )}

      {untimedPct !== null && (
        <p
          className="pl-untimed"
          title="Counter completions exceeded timed spans in the last second. Common when fan-out reuses the same msg_id or when rings drop."
        >
          Only {String(untimedPct)}% of completions timed (check shared msg_id
          or ring drops)
        </p>
      )}

      {parts.length > 0 && (
        <div className="pl-parts">
          {parts.map((part) => (
            <div key={part.id} className="pl-part-row">
              <span>{part.name}</span>
              <span className="pl-part-nums">
                {formatNs(part.peak_3s_svc_p999_ns || part.svc.p99_ns)}
                {part.sla_ns > 0 ? ` / ${formatNs(part.sla_ns)}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}

      {series.length >= 2 && (
        <div
          className="pl-sparks"
          aria-label={`Live 60s trends for ${stage.name}`}
        >
          <div className="pl-spark">
            <span>rate</span>
            <Sparkline
              values={rateValues}
              color="var(--pl-work)"
              width={72}
              height={20}
            />
          </div>
          {hasQueue && (
            <div className="pl-spark">
              <span>queue</span>
              <Sparkline
                values={queueValues}
                color="var(--pl-queue)"
                width={72}
                height={20}
              />
            </div>
          )}
          <div className="pl-spark">
            <span>p99</span>
            <Sparkline
              values={svcValues}
              color={
                stage.peak_3s_sla_breach ? "var(--critical)" : "var(--pl-wait)"
              }
              width={72}
              height={20}
            />
          </div>
        </div>
      )}

      {shown.length > 0 && (
        <div
          className="pl-threads"
          aria-label={`Observed threads for ${stage.name}`}
        >
          {shown.map((seen) => (
            <ThreadChip
              key={seen.tid}
              seen={seen}
              osThread={osByTid.get(seen.tid)}
              sharedWith={sharedThreadStages.get(
                `${String(stage.id)}:${String(seen.tid)}`,
              )}
              onOpenThread={onOpenThread}
            />
          ))}
          {extra > 0 && <span className="pl-tchip-more">+{String(extra)}</span>}
        </div>
      )}
    </div>
  );
}

function LiveSpanFeed({
  spans,
  osByTid,
  onOpenThread,
}: {
  readonly spans: readonly PipelineLiveSpan[];
  readonly osByTid: ReadonlyMap<number, Thread>;
  readonly onOpenThread?: (thread: Thread) => void;
}) {
  const [paused, setPaused] = useState(false);
  const [filterMsgId, setFilterMsgId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<readonly PipelineLiveSpan[] | null>(
    null,
  );

  const activeSpans = paused && snapshot ? snapshot : spans;
  const filtered = filterMsgId
    ? activeSpans.filter((s) => s.msg_id === filterMsgId)
    : activeSpans.slice(0, SPAN_STREAM_LIMIT);
  const maxTotalNs = filtered.reduce(
    (best, s) => Math.max(best, s.wait_ns + s.svc_ns),
    1,
  );

  if (spans.length === 0) return null;

  return (
    <div
      className="pl-live-spans"
      onMouseEnter={() => {
        setSnapshot(spans);
        setPaused(true);
      }}
      onMouseLeave={() => {
        setPaused(false);
        setSnapshot(null);
      }}
      onFocus={() => {
        if (!paused) {
          setSnapshot(spans);
          setPaused(true);
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setPaused(false);
          setSnapshot(null);
        }
      }}
    >
      <div className="pl-live-spans-head">
        <span>
          Recent slow spans{" "}
          {paused && <em className="pl-paused-tag">(paused)</em>}
        </span>
        {filterMsgId && (
          <button
            type="button"
            className="pl-clear-filter"
            onClick={() => {
              setFilterMsgId(null);
            }}
          >
            Message #{filterMsgId} · Clear filter
          </button>
        )}
      </div>
      <div className="pl-span-rows">
        {filtered.map((span) => {
          const total = span.wait_ns + span.svc_ns;
          const waitPct =
            maxTotalNs > 0 ? (span.wait_ns / maxTotalNs) * 100 : 0;
          const svcPct = maxTotalNs > 0 ? (span.svc_ns / maxTotalNs) * 100 : 0;
          const dropped = (span.flags & SPAN_FLAG_DROPPED) !== 0;
          const overSla = (span.flags & SPAN_FLAG_OVER_SLA) !== 0;
          const osThread = osByTid.get(span.tid);
          return (
            <div
              key={`${span.ts.toFixed(6)}|${String(span.stage_id)}|${span.msg_id}|${String(span.tid)}`}
              className="pl-span-row"
              data-breach={overSla}
              data-dropped={dropped}
            >
              <span className="pl-span-ts">{clock(span.ts)}</span>
              <span className="pl-span-stage">
                {span.stage_name || `stage ${String(span.stage_id)}`}
              </span>
              <button
                type="button"
                className="pl-span-msg"
                title="Filter recent spans for this message ID (sparse across ticks)"
                onClick={() => {
                  setFilterMsgId((cur) =>
                    cur === span.msg_id ? null : span.msg_id,
                  );
                }}
              >
                #{span.msg_id}
              </button>
              <span
                className="pl-span-bar"
                title={`Wait ${formatNs(span.wait_ns)}, work ${formatNs(span.svc_ns)}`}
              >
                {span.wait_ns > 0 && (
                  <i
                    className="wait"
                    style={{ width: `${String(Math.max(2, waitPct))}%` }}
                  />
                )}
                <i
                  className={dropped ? "pl-drop-seg" : "work"}
                  style={{ width: `${String(Math.max(2, svcPct))}%` }}
                />
              </span>
              <span className="pl-span-dur">
                {formatNs(total)}
                {dropped ? ` drop:${String(span.drop_reason)}` : ""}
              </span>
              {osThread && onOpenThread ? (
                <button
                  type="button"
                  className="pl-span-tid"
                  onClick={() => {
                    onOpenThread(osThread);
                  }}
                >
                  {osThread.name || `tid ${String(span.tid)}`}
                </button>
              ) : (
                <span className="pl-span-tid pl-span-tid-plain">
                  {span.tid > 0 ? `tid ${String(span.tid)}` : ""}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LiveBody({
  live,
  series,
  osThreads,
  onOpenThread,
  staleLabel,
  endedLabel,
}: {
  readonly live: PipelineLive;
  readonly series: ReadonlyMap<number, readonly StageTickSample[]>;
  readonly osThreads: readonly Thread[];
  readonly onOpenThread?: (thread: Thread) => void;
  readonly staleLabel: string | null;
  readonly endedLabel: string | null;
}) {
  const model = useMemo(() => buildLivePipelineModel(live), [live]);
  const osByTid = useMemo(() => {
    const map = new Map<number, Thread>();
    for (const thread of osThreads) map.set(thread.tid, thread);
    return map;
  }, [osThreads]);
  const frozen = staleLabel !== null || endedLabel !== null;
  const statusText =
    endedLabel ?? staleLabel ?? `Live · ${clock(live.updated)}`;

  return (
    <div
      className="card pl-card pl-live-card"
      data-frozen={frozen}
      aria-label="Live pipeline"
    >
      <div className="pl-live-head">
        <div className="pl-live-title">
          <span
            className="pl-live-dot"
            data-frozen={frozen}
            aria-hidden="true"
          />
          <strong>{live.pipeline_name || "Pipeline"}</strong>
          <span className="pl-live-status">{statusText}</span>
        </div>
        <div className="pl-live-meta">
          <span>
            Threads shown: observed finishing slowest spans (lower bound)
          </span>
          {live.ring_drops > 0 && (
            <span className="pl-drop-rate">
              Ring drops: {live.ring_drops.toLocaleString()}
            </span>
          )}
        </div>
      </div>

      {frozen && (
        <p className="pl-sr" role="status">
          {statusText}
        </p>
      )}

      <div className="pl-flow">
        {model.blocks.map((block, blockIndex) => {
          const first = block.nodes[0];
          const showIncomingQueue =
            first !== undefined &&
            (first.stage.queue_capacity > 0 ||
              first.stage.queue_depth > 0 ||
              first.stage.peak_3s_queue_depth > 0);
          const blockThread =
            block.primaryTid !== null
              ? osByTid.get(block.primaryTid)
              : undefined;
          const groupedTid = block.nodes.length > 1 ? block.primaryTid : null;
          return (
            <Fragment key={first ? first.stage.id : blockIndex}>
              {blockIndex > 0 &&
                (showIncomingQueue ? (
                  <QueueLink node={first} />
                ) : (
                  <span className="pl-flow-arrow" aria-hidden="true">
                    →
                  </span>
                ))}
              {blockIndex === 0 && showIncomingQueue && (
                <QueueLink node={first} />
              )}
              <div
                className={
                  groupedTid !== null ? "pl-thread-block" : "pl-single-block"
                }
              >
                {groupedTid !== null && (
                  <div className="pl-thread-block-head">
                    <span>
                      {blockThread?.name
                        ? `${blockThread.name} (tid ${String(groupedTid)})`
                        : `tid ${String(groupedTid)}`}
                    </span>
                  </div>
                )}
                <div className="pl-thread-block-stages">
                  {block.nodes.map((node, nodeIndex) => (
                    <Fragment key={node.stage.id}>
                      {nodeIndex > 0 && (
                        <span className="pl-flow-arrow" aria-hidden="true">
                          →
                        </span>
                      )}
                      <StageCard
                        node={node}
                        series={series.get(node.stage.id) ?? []}
                        osByTid={osByTid}
                        sharedThreadStages={model.sharedThreadStages}
                        onOpenThread={onOpenThread}
                      />
                    </Fragment>
                  ))}
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      {model.background.length > 0 && (
        <div className="pl-bg-row">
          <span className="pl-bg-label">Background</span>
          <div className="pl-bg-cards">
            {model.background.map((node) => (
              <StageCard
                key={node.stage.id}
                node={node}
                series={series.get(node.stage.id) ?? []}
                osByTid={osByTid}
                sharedThreadStages={model.sharedThreadStages}
                onOpenThread={onOpenThread}
                background
              />
            ))}
          </div>
        </div>
      )}

      <LiveSpanFeed
        spans={model.spans}
        osByTid={osByTid}
        onOpenThread={onOpenThread}
      />
    </div>
  );
}

export function PipelineLivePanel({
  state,
  pausedRange,
  onResumeLive,
  osThreads,
  onOpenThread,
  samplerSilent,
  ended,
  now,
}: {
  readonly state: PipelineLiveState;
  readonly pausedRange: Interval | null;
  readonly onResumeLive?: () => void;
  readonly osThreads: readonly Thread[];
  readonly onOpenThread?: (thread: Thread) => void;
  readonly samplerSilent: boolean;
  readonly ended: boolean;
  readonly now: number;
}) {
  if (pausedRange) {
    return (
      <div className="card pl-live-paused" role="status">
        <span>
          Live paused — viewing {clock(pausedRange.start)}–
          {clock(pausedRange.end)}
        </span>
        {onResumeLive && (
          <button type="button" onClick={onResumeLive}>
            Back to live
          </button>
        )}
      </div>
    );
  }
  if (state.kind === "off") return null;
  if (state.kind === "loading") return null;
  if (state.kind === "error") {
    return (
      <div className="card pl-live-paused">
        <span className="pl-note">
          Live pipeline unavailable: {state.message}
        </span>
      </div>
    );
  }
  const { live, series } = state;
  const ageSecs =
    now > 0 && live.updated > 0
      ? Math.max(0, Math.round(now - live.updated))
      : 0;
  const endedLabel = ended ? `Stopped at ${clock(live.updated || now)}` : null;
  const staleLabel =
    !ended && (live.stale || samplerSilent)
      ? `No data for ${String(ageSecs)}s since ${clock(live.updated)}`
      : null;

  return (
    <LiveBody
      live={live}
      series={series}
      osThreads={osThreads}
      onOpenThread={onOpenThread}
      staleLabel={staleLabel}
      endedLabel={endedLabel}
    />
  );
}
