import type {
  PipelineLive,
  PipelineLiveSpan,
  PipelineLiveStage,
  PipelineSeenThread,
} from "../api/pipeline";
import { stageKind } from "./pipelineView";

/** Bit 0 in pipeline_wire::SpanFlags: message was dropped. */
export const SPAN_FLAG_DROPPED = 1;
/** Bit 7 in collector/pipeline.hpp: service time exceeded stage SLA. */
export const SPAN_FLAG_OVER_SLA = 128;

export interface StageTickSample {
  readonly ts: number;
  readonly rate_hz: number;
  readonly queue_depth: number;
  readonly svc_p99_ns: number;
  readonly wait_p99_ns: number;
}

export interface DropReasonCount {
  readonly reason: number;
  readonly count: number;
}

export interface LiveStageNode {
  readonly stage: PipelineLiveStage;
  readonly parts: readonly PipelineLiveStage[];
  /** Latest svc p50/p99 from recent ticks (falls back to last-tick histogram). */
  readonly svcP50Ns: number;
  readonly svcP99Ns: number;
  readonly waitP50Ns: number;
  readonly waitP99Ns: number;
  /** Non-null when active completions are mostly untimed (e.g. reused msg_id). */
  readonly untimedPct: number | null;
  readonly dropReasons: readonly DropReasonCount[];
}

export interface LiveThreadBlock {
  /** Primary tid when consecutive main stages share one thread, else null. */
  readonly primaryTid: number | null;
  readonly nodes: readonly LiveStageNode[];
}

export interface LivePipelineModel {
  readonly blocks: readonly LiveThreadBlock[];
  readonly background: readonly LiveStageNode[];
  /**
   * Unrelated stages sharing each tid, excluding parent/substage pairs.
   * Map key: `${stageId}:${tid}` -> other stage names.
   */
  readonly sharedThreadStages: ReadonlyMap<string, readonly string[]>;
  /** Deduplicated newest-first live spans. */
  readonly spans: readonly PipelineLiveSpan[];
}

const SPARKLINE_WINDOW_SECS = 60;
const SPARKLINE_MAX_POINTS = 300;
const UNTIMED_MIN_DONE = 10;
const UNTIMED_WARN_RATIO = 0.85;

/** Merges 5 Hz recent ticks from one poll into a bounded 60 s per-stage buffer. */
export function mergeRecentSeries(
  prev: ReadonlyMap<number, readonly StageTickSample[]>,
  live: PipelineLive,
): Map<number, readonly StageTickSample[]> {
  const next = new Map<number, readonly StageTickSample[]>();
  for (const stage of live.stages) {
    const existing = prev.get(stage.id) ?? [];
    const byTs = new Map<number, StageTickSample>();
    for (const sample of existing) {
      byTs.set(sample.ts, sample);
    }
    const { recent } = stage;
    const count = recent.ts.length;
    for (let i = 0; i < count; i++) {
      const ts = recent.ts[i];
      if (ts === undefined || ts <= 0) continue;
      byTs.set(ts, {
        ts,
        rate_hz: recent.rate_hz[i] ?? 0,
        queue_depth: recent.queue_depth[i] ?? 0,
        svc_p99_ns: recent.svc_p99_ns[i] ?? 0,
        wait_p99_ns: recent.wait_p99_ns[i] ?? 0,
      });
    }
    const sorted = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    const newest = sorted.at(-1)?.ts ?? 0;
    const cutoff = newest - SPARKLINE_WINDOW_SECS;
    const pruned = sorted
      .filter((item) => item.ts >= cutoff)
      .slice(-SPARKLINE_MAX_POINTS);
    next.set(stage.id, pruned);
  }
  return next;
}

export function spanKey(span: PipelineLiveSpan): string {
  return [
    span.ts.toFixed(6),
    String(span.stage_id),
    span.msg_id,
    String(span.tid),
    String(span.wait_ns),
    String(span.svc_ns),
    String(span.drop_reason),
    String(span.flags),
  ].join("|");
}

/** Deduplicates spans and sorts newest-first. */
export function dedupeSpans(
  spans: readonly PipelineLiveSpan[],
  limit = 60,
): PipelineLiveSpan[] {
  const seen = new Set<string>();
  const unique: PipelineLiveSpan[] = [];
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (!span) continue;
    const key = spanKey(span);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(span);
    if (unique.length >= limit) break;
  }
  return unique.sort((a, b) => b.ts - a.ts);
}

function buildDropReasons(
  spans: readonly PipelineLiveSpan[],
): Map<number, DropReasonCount[]> {
  const byStage = new Map<number, Map<number, number>>();
  for (const span of spans) {
    if ((span.flags & SPAN_FLAG_DROPPED) === 0) continue;
    let reasons = byStage.get(span.stage_id);
    if (!reasons) {
      reasons = new Map<number, number>();
      byStage.set(span.stage_id, reasons);
    }
    reasons.set(span.drop_reason, (reasons.get(span.drop_reason) ?? 0) + 1);
  }
  const out = new Map<number, DropReasonCount[]>();
  for (const [stageId, reasons] of byStage) {
    out.set(
      stageId,
      [...reasons.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason - b.reason),
    );
  }
  return out;
}

function latestNonZero(values: readonly number[], fallback: number): number {
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i];
    if (value !== undefined && value > 0) return value;
  }
  return fallback;
}

function isParentChild(a: PipelineLiveStage, b: PipelineLiveStage): boolean {
  return (
    (a.is_substage && a.parent_id === b.id) ||
    (b.is_substage && b.parent_id === a.id)
  );
}

function buildSharedThreads(
  stages: readonly PipelineLiveStage[],
): Map<string, readonly string[]> {
  const byTid = new Map<number, PipelineLiveStage[]>();
  for (const stage of stages) {
    for (const thread of stage.threads) {
      const list = byTid.get(thread.tid);
      if (list) list.push(stage);
      else byTid.set(thread.tid, [stage]);
    }
  }
  const shared = new Map<string, readonly string[]>();
  for (const [tid, owners] of byTid) {
    if (owners.length < 2) continue;
    for (const stage of owners) {
      const others = owners
        .filter(
          (other) => other.id !== stage.id && !isParentChild(stage, other),
        )
        .map((other) => other.name || `stage ${String(other.id)}`);
      if (others.length > 0) {
        shared.set(`${String(stage.id)}:${String(tid)}`, others);
      }
    }
  }
  return shared;
}

function makeNode(
  stage: PipelineLiveStage,
  parts: readonly PipelineLiveStage[],
  dropReasons: ReadonlyMap<number, readonly DropReasonCount[]>,
): LiveStageNode {
  const untimedPct =
    stage.done_1s >= UNTIMED_MIN_DONE &&
    stage.timed_1s / stage.done_1s < UNTIMED_WARN_RATIO
      ? Math.round((stage.timed_1s / stage.done_1s) * 100)
      : null;
  return {
    stage,
    parts,
    svcP50Ns: latestNonZero(stage.recent.svc_p50_ns, stage.svc.p50_ns),
    svcP99Ns: latestNonZero(stage.recent.svc_p99_ns, stage.svc.p99_ns),
    waitP50Ns: latestNonZero(stage.recent.wait_p50_ns, stage.wait.p50_ns),
    waitP99Ns: latestNonZero(stage.recent.wait_p99_ns, stage.wait.p99_ns),
    untimedPct,
    dropReasons: dropReasons.get(stage.id) ?? [],
  };
}

function primaryThreadOf(stage: PipelineLiveStage): number | null {
  if (stage.threads.length !== 1) return null;
  return stage.threads[0]?.tid ?? null;
}

export function buildLivePipelineModel(live: PipelineLive): LivePipelineModel {
  const spans = dedupeSpans(live.tail_spans);
  const dropReasons = buildDropReasons(spans);
  const partsByParent = new Map<number, PipelineLiveStage[]>();
  const mainStages: PipelineLiveStage[] = [];
  const bgStages: PipelineLiveStage[] = [];

  for (const stage of live.stages) {
    const kind = stageKind(stage, live.stages);
    if (kind === "part") {
      const list = partsByParent.get(stage.parent_id);
      if (list) list.push(stage);
      else partsByParent.set(stage.parent_id, [stage]);
    } else if (kind === "background") {
      bgStages.push(stage);
    } else {
      mainStages.push(stage);
    }
  }

  // Group consecutive single-thread main stages that share the same OS tid
  // (e.g. Read + Parse on Receiver), unless a queue sits between them.
  const blocks: LiveThreadBlock[] = [];
  for (const stage of mainStages) {
    const node = makeNode(
      stage,
      partsByParent.get(stage.id) ?? [],
      dropReasons,
    );
    const tid = primaryThreadOf(stage);
    const prev = blocks.at(-1);
    const hasIncomingQueue =
      stage.queue_capacity > 0 ||
      stage.queue_depth > 0 ||
      stage.peak_3s_queue_depth > 0;
    if (prev && tid !== null && prev.primaryTid === tid && !hasIncomingQueue) {
      blocks[blocks.length - 1] = {
        primaryTid: tid,
        nodes: [...prev.nodes, node],
      };
    } else {
      blocks.push({ primaryTid: tid, nodes: [node] });
    }
  }

  return {
    blocks,
    background: bgStages.map((stage) =>
      makeNode(stage, partsByParent.get(stage.id) ?? [], dropReasons),
    ),
    sharedThreadStages: buildSharedThreads(live.stages),
    spans,
  };
}

/** Formats thread cap summary: at most `limit` chips + overflow count. */
export function visibleThreads(
  threads: readonly PipelineSeenThread[],
  limit = 8,
): { readonly shown: readonly PipelineSeenThread[]; readonly extra: number } {
  if (threads.length <= limit) return { shown: threads, extra: 0 };
  return { shown: threads.slice(0, limit), extra: threads.length - limit };
}
