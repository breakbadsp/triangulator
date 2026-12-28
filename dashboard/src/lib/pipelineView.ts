import type {
  PipelineHistory,
  PipelineSeriesPoint,
  PipelineSpan,
  PipelineSpans,
  PipelineStage,
} from "../api/pipeline";

/**
 * - `main`: a step of the message.
 * - `part`: a step inside a main step. Its time is also in the main step.
 * - `background`: work that no message waits for in a queue, with no limit.
 */
export type StageKind = "main" | "part" | "background";

export interface Row {
  readonly stage: PipelineStage;
  readonly kind: StageKind;
  readonly points: readonly PipelineSeriesPoint[];
}

export interface Peak {
  /** Start of the time bucket that holds it. */
  readonly ts: number;
  readonly stage: PipelineStage;
  readonly ns: number;
  readonly activity: "work" | "wait";
}

/** Neighbouring time buckets in which a message lost more than the allowance. */
export interface Stall {
  readonly start: number;
  readonly end: number;
  readonly peak: Peak;
  /** All main stages with a delay over the allowance in this time. */
  readonly stages: readonly PipelineStage[];
}

export function stageKind(
  stage: PipelineStage,
  stages: readonly PipelineStage[],
): StageKind {
  if (stage.is_substage) return "part";
  const limited = stages.some((s) => s.sla_ns > 0);
  return limited && stage.sla_ns === 0 && stage.queue_capacity === 0
    ? "background"
    : "main";
}

export function pipelineRows(history: PipelineHistory): Row[] {
  const points = new Map<number, PipelineSeriesPoint[]>();
  for (const point of history.series) {
    const list = points.get(point.stage_id);
    if (list) list.push(point);
    else points.set(point.stage_id, [point]);
  }
  return history.stages.map((stage) => ({
    stage,
    kind: stageKind(stage, history.stages),
    points: points.get(stage.id) ?? [],
  }));
}

/**
 * The limits of the main stages together: the time that one message may take.
 * A message that loses more than this in one stage is a stall. A limit of one
 * stage is too strict for that: a tenth of a percent of the messages is over it
 * in a healthy program. Null when a program sets no limits.
 */
export function allowance(rows: readonly Row[]): number | null {
  let total = 0;
  for (const { stage, kind } of rows)
    if (kind === "main") total += stage.sla_ns;
  return total > 0 ? total : null;
}

export const delayOf = (point: PipelineSeriesPoint) =>
  Math.max(point.wait_max_ns, point.svc_max_ns);

/** The stage held messages for the whole time and finished none. */
export const isHeld = (point: PipelineSeriesPoint) =>
  point.rate_hz === 0 && point.max_queue_depth > 0;

function peakOf(stage: PipelineStage, point: PipelineSeriesPoint): Peak {
  const { ts, svc_max_ns, wait_max_ns } = point;
  return svc_max_ns >= wait_max_ns
    ? { ts, stage, ns: svc_max_ns, activity: "work" }
    : { ts, stage, ns: wait_max_ns, activity: "wait" };
}

/** Prefers the work that others waited for to the longest of their waits. */
function worse(a: Peak, b: Peak): Peak {
  if (a.activity !== b.activity) {
    const [work, wait] = a.activity === "work" ? [a, b] : [b, a];
    return work.ns >= wait.ns / 2 ? work : wait;
  }
  return b.ns > a.ns ? b : a;
}

export function findStalls(
  rows: readonly Row[],
  limitNs: number | null,
  bucketSecs: number,
): Stall[] {
  if (limitNs === null) return [];
  const slow = rows
    .filter((row) => row.kind === "main")
    .flatMap(({ stage, points }) =>
      points
        .filter((point) => delayOf(point) > limitNs)
        .map((point) => ({ ts: point.ts, peak: peakOf(stage, point) })),
    )
    .sort((a, b) => a.ts - b.ts);
  const stalls: Stall[] = [];
  for (const { ts, peak } of slow) {
    const last = stalls.at(-1);
    if (last && ts <= last.end + bucketSecs / 2)
      stalls[stalls.length - 1] = {
        start: last.start,
        end: ts + bucketSecs,
        peak: worse(last.peak, peak),
        stages: last.stages.includes(peak.stage)
          ? last.stages
          : [...last.stages, peak.stage],
      };
    else
      stalls.push({
        start: ts,
        end: ts + bucketSecs,
        peak,
        stages: [peak.stage],
      });
  }
  return stalls;
}

/**
 * How many messages lost more than the limit in this stage, at least: the
 * histogram bucket that holds the limit is left out. A message with both a long
 * wait and long work counts once, so this is the higher of the two counts.
 */
export function delayedMessages(
  { wait, svc }: PipelineStage,
  limitNs: number,
  edges: readonly { readonly lo_ns: number }[],
): number {
  const over = ({ buckets, max_ns }: PipelineStage["wait"]) => {
    let total = 0;
    buckets.forEach((count, index) => {
      if ((edges[index]?.lo_ns ?? 0) >= limitNs) total += count;
    });
    return Math.max(total, max_ns > limitNs ? 1 : 0);
  };
  return Math.max(over(wait), over(svc));
}

/** The share of the recorded time in which a stage without a queue worked. */
export function busyShare(
  rows: readonly Row[],
  stageId: number,
  bucketSecs: number,
): number {
  const seconds =
    new Set(rows.flatMap(({ points }) => points.map(({ ts }) => ts))).size *
    bucketSecs;
  const svc = rows.find(({ stage }) => stage.id === stageId)?.stage.svc;
  return svc && seconds > 0 ? (svc.mean_ns * svc.count) / 1e9 / seconds : 0;
}

/** The stretches of the range in which no stage has data. */
export function findGaps(
  rows: readonly Row[],
  { start, end }: { readonly start: number; readonly end: number },
  bucketSecs: number,
): { start: number; end: number }[] {
  const times = [
    ...new Set(rows.flatMap(({ points }) => points.map(({ ts }) => ts))),
  ].sort((a, b) => a - b);
  const gaps: { start: number; end: number }[] = [];
  let from = start;
  for (const ts of [...times, end]) {
    if (ts - from > bucketSecs * 2) gaps.push({ start: from, end: ts });
    from = ts + bucketSecs;
  }
  return gaps;
}

/** The latest seconds in which a stage held messages and finished none. */
export function findStuck(
  rows: readonly Row[],
  bucketSecs: number,
): { stage: PipelineStage; seconds: number; queue: number } | null {
  const latest = Math.max(...rows.map((row) => row.points.at(-1)?.ts ?? 0));
  let worst: { stage: PipelineStage; seconds: number; queue: number } | null =
    null;
  for (const { stage, kind, points } of rows) {
    if (kind !== "main" || points.at(-1)?.ts !== latest) continue;
    let count = 0;
    for (const point of [...points].reverse()) {
      if (point.rate_hz > 0) break;
      count++;
    }
    const seconds = count * bucketSecs;
    if (seconds >= 3 && seconds > (worst?.seconds ?? 0))
      worst = { stage, seconds, queue: points.at(-1)?.max_queue_depth ?? 0 };
  }
  return worst;
}

const decadeUnder = (ns: number) => 10 ** Math.floor(Math.log10(ns) + 1e-9);
const decadeOver = (ns: number) => 10 ** Math.ceil(Math.log10(ns) - 1e-9);

/**
 * One logarithmic height scale for all lanes. It goes by the allowance, so a
 * delay has the same height in a good and in a bad range, and small delays of a
 * healthy pipeline stay low. A longer delay adds decades at the top.
 */
export function delayScale(
  rows: readonly Row[],
  allowanceNs: number | null,
): { lo: number; hi: number } {
  const delays = rows
    .flatMap(({ points }) => points.map(delayOf))
    .filter((ns) => ns > 0);
  const longest = delays.reduce((a, b) => Math.max(a, b), 1e3);
  const lo = decadeUnder(
    allowanceNs === null
      ? delays.reduce((a, b) => Math.min(a, b), longest)
      : allowanceNs / 1000,
  );
  return {
    lo,
    hi: Math.max(lo * 10, decadeOver(longest), decadeOver(allowanceNs ?? 1)),
  };
}

export const scaled = ({ lo, hi }: { lo: number; hi: number }, ns: number) =>
  ns <= lo ? 0 : Math.min(1, Math.log(ns / lo) / Math.log(hi / lo));

export interface Bar extends PipelineSpan {
  readonly end_ns: number;
}

export interface Moment {
  /** The longest message of the moment. The other times are relative to it. */
  readonly anchor: Bar;
  /** The part of the anchor that was slow: its wait or its work. */
  readonly slow: {
    readonly start: number;
    readonly end: number;
    readonly activity: "work" | "wait";
  };
  readonly from: number;
  readonly to: number;
  readonly rows: readonly {
    readonly row: Row;
    readonly bars: readonly Bar[];
  }[];
  readonly overlaps: readonly {
    readonly stage: PipelineStage;
    readonly bar: Bar;
    /** The share of the slow part in which the background work ran. */
    readonly share: number;
  }[];
  /** Background work that ran for a smaller share of the slow part. */
  readonly brief: boolean;
  /** False when the reply left out shorter messages. */
  readonly complete: boolean;
}

const BARS_PER_STAGE = 5;
/** Background work must cover this much of a delay before the page names it. */
const NOTABLE_SHARE = 0.1;

/**
 * The messages of both replies. A reply holds what ended in its time, so work
 * that ran beside a moment and ended later is only in the one for more time.
 */
export function mergeSpans(
  around: PipelineSpans,
  range: PipelineSpans,
): PipelineSpans {
  const shift = Number(BigInt(range.base_ns) - BigInt(around.base_ns));
  const key = (span: PipelineSpan) =>
    `${String(span.stage_id)} ${span.msg_id} ${String(span.start_ns)}`;
  const spans = new Map(around.spans.map((span) => [key(span), span]));
  for (const span of range.spans) {
    const moved = { ...span, start_ns: span.start_ns + shift };
    spans.set(key(moved), moved);
  }
  return { ...around, spans: [...spans.values()] };
}

/** The stored messages around the longest one that ended in [start, end]. */
export function buildMoment(
  rows: readonly Row[],
  spans: PipelineSpans,
  { start, end }: { readonly start: number; readonly end: number },
): Moment | null {
  const base = Number(spans.base_ns);
  const kinds = new Map(rows.map((row) => [row.stage.id, row]));
  const bars: Bar[] = spans.spans.map((span) => ({
    ...span,
    end_ns: span.start_ns + span.wait_ns + span.svc_ns,
  }));
  // The sampler reads each message up to one tick after it ended.
  const from = start * 1e9 - base - 1.2e9;
  const to = end * 1e9 - base;
  const longest = (bar: Bar) => Math.max(bar.wait_ns, bar.svc_ns);
  let anchor: Bar | null = null;
  for (const bar of bars) {
    if (
      kinds.get(bar.stage_id)?.kind === "main" &&
      bar.end_ns >= from &&
      bar.end_ns <= to &&
      longest(bar) > (anchor ? longest(anchor) : 0)
    )
      anchor = bar;
  }
  if (!anchor) return null;
  const slow =
    anchor.svc_ns >= anchor.wait_ns
      ? {
          start: anchor.start_ns + anchor.wait_ns,
          end: anchor.end_ns,
          activity: "work" as const,
        }
      : {
          start: anchor.start_ns,
          end: anchor.start_ns + anchor.wait_ns,
          activity: "wait" as const,
        };
  const length = slow.end - slow.start;
  const window = {
    from: slow.start - length * 0.06,
    to: slow.end + length * 0.3,
  };
  const overlaps = bars.flatMap((bar) => {
    const row = kinds.get(bar.stage_id);
    if (row?.kind !== "background") return [];
    const share =
      (Math.min(slow.end, bar.end_ns) - Math.max(slow.start, bar.start_ns)) /
      length;
    return share > 0 ? [{ stage: row.stage, bar, share }] : [];
  });
  const notable = overlaps.filter(({ share }) => share >= NOTABLE_SHARE);
  return {
    anchor,
    slow,
    ...window,
    overlaps: notable.sort((a, b) => b.share - a.share),
    brief: overlaps.length > notable.length,
    complete: !spans.truncated,
    rows: rows.flatMap((row) => {
      const own = bars
        .filter(
          (bar) =>
            bar.stage_id === row.stage.id &&
            bar.end_ns > window.from &&
            bar.start_ns < window.to &&
            bar.end_ns - bar.start_ns > length * 0.02,
        )
        .sort((a, b) => longest(b) - longest(a))
        .slice(0, BARS_PER_STAGE)
        .sort((a, b) => a.start_ns - b.start_ns);
      return own.length ? [{ row, bars: own }] : [];
    }),
  };
}

/** Background stages that ran during most of a stall, for all stalls. */
export function commonOverlap(
  moments: readonly (Moment | null)[],
): { stage: PipelineStage; count: number } | null {
  const counts = new Map<number, { stage: PipelineStage; count: number }>();
  for (const moment of moments) {
    const seen = new Set<number>();
    for (const { stage, share } of moment?.overlaps ?? []) {
      if (share < 0.9 || seen.has(stage.id)) continue;
      seen.add(stage.id);
      const entry = counts.get(stage.id) ?? { stage, count: 0 };
      entry.count++;
      counts.set(stage.id, entry);
    }
  }
  const [best] = [...counts.values()].sort((a, b) => b.count - a.count);
  return best && best.count > 1 ? best : null;
}

export const DECADES = [1e4, 1e5, 1e6, 1e7, 1e8, Infinity] as const;

/** Messages in each decade of time. A bucket on an edge goes by its start. */
export function byDecade(
  buckets: readonly number[],
  edges: readonly { readonly lo_ns: number }[],
): number[] {
  const counts = DECADES.map(() => 0);
  buckets.forEach((count, index) => {
    const lo = edges[index]?.lo_ns ?? 0;
    const at = DECADES.findIndex((top) => lo < top);
    counts[at] = (counts[at] ?? 0) + count;
  });
  return counts;
}
