import type { LiveResponse, PressureScope, Resources } from "../api/types";
import { hasCgroup, stall } from "./assess/resources";
import type { ResourcePoint } from "./assess/memory";
import { axisBytes, niceBytes, niceMax } from "./chart";
import type { Level } from "./findings";
import {
  bytes,
  clock,
  isNum,
  memoryBytes,
  num,
  pct,
  perSec,
  signed,
} from "./format";
import { DROP_COLUMNS, scopeOf } from "./resourceView";
import { ingest, emptySeries, type Point } from "./series";
import { STATES } from "./threads";

export type GraphSeverity =
  "neutral" | "good" | "warning" | "serious" | "critical";

export interface SeverityThresholds {
  readonly direction: "above" | "below";
  readonly warning?: number;
  readonly serious?: number;
  readonly critical?: number;
  /** Short description shown in the deep-dive legend, e.g. "PSI some stall". */
  readonly basis?: string;
  readonly signal?: string;
}

const SEVERITY_RANK: Readonly<Record<GraphSeverity, number>> = {
  neutral: 0,
  good: 1,
  warning: 2,
  serious: 3,
  critical: 4,
};

export const SEVERITY_LABELS: Readonly<Record<GraphSeverity, string>> = {
  neutral: "Observed",
  good: "Below threshold",
  warning: "Warning",
  serious: "Serious",
  critical: "Critical",
};

export function severityColor(
  level: GraphSeverity,
  fallback = "var(--series-1)",
): string {
  switch (level) {
    case "critical":
      return "var(--critical)";
    case "serious":
      return "var(--serious)";
    case "warning":
      return "var(--warning)";
    case "good":
      return "var(--good)";
    case "neutral":
      return fallback;
  }
}

export function worstSeverity(levels: readonly GraphSeverity[]): GraphSeverity {
  let worst: GraphSeverity = "neutral";
  for (const level of levels)
    if (SEVERITY_RANK[level] > SEVERITY_RANK[worst]) worst = level;
  return worst;
}

export function evaluateSeverity(
  value: number | null | undefined,
  thresholds?: SeverityThresholds | null,
): GraphSeverity {
  if (!thresholds) return "neutral";
  if (!isNum(value)) return "neutral";
  const { direction, warning, serious, critical } = thresholds;
  if (direction === "above") {
    if (isNum(critical) && value >= critical) return "critical";
    if (isNum(serious) && value >= serious) return "serious";
    if (isNum(warning) && value >= warning) return "warning";
    return "good";
  }
  if (isNum(critical) && value <= critical) return "critical";
  if (isNum(serious) && value <= serious) return "serious";
  if (isNum(warning) && value <= warning) return "warning";
  return "good";
}

/** Severity of the most recent valid sample, or neutral if none. */
export function latestSeverity(
  values: readonly (number | null | undefined)[],
  thresholds?: SeverityThresholds | null,
): GraphSeverity {
  if (!thresholds) return "neutral";
  for (let index = values.length - 1; index >= 0; index--) {
    const value = values[index];
    if (isNum(value)) return evaluateSeverity(value, thresholds);
  }
  return "neutral";
}

/** Worst severity seen across a window of samples. */
export function peakSeverity(
  values: readonly (number | null | undefined)[],
  thresholds?: SeverityThresholds | null,
): GraphSeverity {
  if (!thresholds) return "neutral";
  let worst: GraphSeverity = "neutral";
  for (const value of values) {
    if (!isNum(value)) continue;
    const level = evaluateSeverity(value, thresholds);
    if (SEVERITY_RANK[level] > SEVERITY_RANK[worst]) worst = level;
  }
  return worst;
}

export function findingLevelToSeverity(level: Level): GraphSeverity {
  return level === "info" ? "neutral" : level;
}

/** Thresholds aligned with src/lib/assess/ rules. */
export const GRAPH_THRESHOLDS = {
  cpuPressureSome: {
    direction: "above",
    warning: 20,
    serious: 40,
    critical: 70,
    basis: "CPU PSI some ≥ 20% warns of runnable threads waiting for CPU",
  },
  memoryPressureSome: {
    direction: "above",
    warning: 5,
    serious: 15,
    critical: 40,
    basis: "Memory PSI some ≥ 5% warns of reclaim or swap stalls",
  },
  ioPressureSome: {
    direction: "above",
    warning: 10,
    serious: 25,
    critical: 50,
    basis: "I/O PSI some ≥ 10% warns of tasks stalled waiting on storage",
  },
  memoryPressureFull: {
    direction: "above",
    serious: 2,
    critical: 10,
    basis:
      "Memory PSI full ≥ 2% means all tasks stalled on reclaim or swap at once",
  },
  ioPressureFull: {
    direction: "above",
    serious: 5,
    critical: 20,
    basis:
      "I/O PSI full ≥ 5% means all non-idle tasks stalled on storage at once",
  },
  majorFaults: {
    direction: "above",
    warning: 0.01,
    serious: 10,
    critical: 50,
    basis:
      "Any major page fault (> 0/s) stalls threads reading from disk; ≥ 10/s is serious",
  },
  networkDrops: {
    direction: "above",
    warning: 0.01,
    serious: 5,
    critical: 50,
    basis: "Drops from 0.01/s warrant checking queues and backlogs",
  },
  tcpRetransmits: {
    direction: "above",
    warning: 0.01,
    serious: 10,
    critical: 100,
    basis: "TCP retransmits indicate packet loss or path congestion",
  },
  closeWait: {
    direction: "above",
    signal: "Many CLOSE-WAIT sockets",
    warning: 10,
    serious: 50,
    critical: 200,
    basis:
      "At least 10 sockets await local close after the peer closed. Check whether the count keeps growing.",
  },
  socketQueueBytes: {
    direction: "above",
    signal: "Large queue",
    warning: 256 * 1024,
    serious: 2 * 1024 * 1024,
    critical: 16 * 1024 * 1024,
    basis:
      "Queued socket bytes indicate slow readers (Recv-Q) or peer/network backpressure (Send-Q)",
  },
  contextSwitches: {
    direction: "above",
    signal: "High switch rate",
    warning: 50000,
    serious: 200000,
    basis:
      "High context-switch rates increase scheduler overhead and cache churn",
  },
  threadChurnPerSample: {
    direction: "above",
    warning: 2,
    serious: 10,
    critical: 30,
    basis:
      "Counts are a lower bound on thread creation and exit between live samples",
  },
  threadCpu: {
    direction: "above",
    warning: 90,
    signal: "High utilization",
    basis:
      "At least 90% of one core in use. Check run delay and pressure for contention.",
  },
  threadRunDelay: {
    direction: "above",
    warning: 20,
    serious: 50,
    critical: 80,
    basis:
      "≥ 20% run delay means runnable threads wait significantly for a CPU core",
  },
} as const satisfies Record<string, SeverityThresholds>;

export function fdThresholds(
  softLimit: number | null | undefined,
): SeverityThresholds | undefined {
  if (!isNum(softLimit) || softLimit <= 0) return undefined;
  return {
    direction: "above",
    warning: Math.round(softLimit * 0.75),
    critical: Math.round(softLimit * 0.9),
    basis: `Soft RLIMIT_NOFILE is ${String(softLimit)} (75% warning, 90% critical before EMFILE)`,
  };
}

export function memoryLimitThresholds(
  limitBytes: number | null | undefined,
  limitName: string,
): SeverityThresholds | undefined {
  if (!isNum(limitBytes) || limitBytes <= 0) return undefined;
  return {
    direction: "above",
    warning: Math.round(limitBytes * 0.75),
    serious: Math.round(limitBytes * 0.9),
    critical: Math.round(limitBytes * 0.95),
    basis: `${limitName} is ${memoryBytes(limitBytes)} (75% warning, 90% serious)`,
  };
}

export function loadSeverity(points: readonly Point[]): GraphSeverity {
  const last = points.at(-1);
  if (!last) return "neutral";
  if ((last.s.kernel ?? 0) > 0) {
    const sustained =
      points.length >= 3 &&
      points.slice(-3).every((point) => (point.s.kernel ?? 0) > 0);
    return sustained ? "serious" : "warning";
  }
  const cpu = last.cpu ?? 0;
  const rd = last.rd ?? 0;
  if (cpu >= 10 && rd > cpu * 0.5) return "serious";
  if (cpu >= 10 && rd > cpu * 0.25) return "warning";
  return isNum(last.cpu) ? "good" : "neutral";
}

export function threadStatesSeverity(points: readonly Point[]): GraphSeverity {
  const last = points.at(-1);
  if (!last) return "neutral";
  if ((last.s.kernel ?? 0) > 0) {
    const sustained =
      points.length >= 3 &&
      points.slice(-3).every((point) => (point.s.kernel ?? 0) > 0);
    return sustained ? "serious" : "warning";
  }
  if ((last.s.stopped ?? 0) > 0) return "warning";
  return last.n > 0 ? "good" : "neutral";
}

export function pressureChartSeverity(
  resources: Resources | undefined,
  scope: PressureScope,
): GraphSeverity {
  if (!resources?.available) return "neutral";
  const actual = scopeOf(resources, scope);
  const p = resources.pressure?.[actual];
  if (!p) return "neutral";
  const ioFull = stall(p.io?.full) ?? 0;
  const memFull = stall(p.memory?.full) ?? 0;
  const levels: GraphSeverity[] = [
    evaluateSeverity(stall(p.cpu?.some), GRAPH_THRESHOLDS.cpuPressureSome),
    evaluateSeverity(
      stall(p.memory?.some),
      GRAPH_THRESHOLDS.memoryPressureSome,
    ),
    evaluateSeverity(stall(p.io?.some), GRAPH_THRESHOLDS.ioPressureSome),
  ];
  if (ioFull >= 20 || memFull >= 10) levels.push("critical");
  else if (ioFull >= 5 || memFull >= 2) levels.push("serious");
  return worstSeverity(levels);
}

/** Adaptive X-axis timestamp: HH:MM:SS for short spans, compact date+time for ≥ 18 h. */
export function formatAxisTime(t: number, spanSeconds: number): string {
  if (!Number.isFinite(t)) return "—";
  if (spanSeconds < 18 * 3600) return clock(t);
  return new Date(t * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Compact X-axis timestamp for small sparkline widgets. */
export function formatCompactTime(t: number, spanSeconds: number): string {
  if (!Number.isFinite(t)) return "—";
  if (spanSeconds < 600) return clock(t);
  if (spanSeconds < 18 * 3600)
    return new Date(t * 1000).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  return new Date(t * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface SeriesStats {
  readonly count: number;
  readonly latest: number | null;
  readonly min: number | null;
  readonly mean: number | null;
  readonly p95: number | null;
  readonly max: number | null;
  readonly peakAt: number | null;
  readonly worstAt: number | null;
  readonly breachCount: number;
  readonly breachPct: number | null;
  readonly worst: GraphSeverity;
  readonly latestLevel: GraphSeverity;
}

export function computeStats<P extends { t: number }>(
  points: readonly P[],
  get: (point: P) => number | null | undefined,
  thresholds?: SeverityThresholds | null,
): SeriesStats {
  const samples: { t: number; v: number }[] = [];
  for (const point of points) {
    const value = get(point);
    if (isNum(value)) samples.push({ t: point.t, v: value });
  }
  if (!samples.length)
    return {
      count: 0,
      latest: null,
      min: null,
      mean: null,
      p95: null,
      max: null,
      peakAt: null,
      worstAt: null,
      breachCount: 0,
      breachPct: null,
      worst: "neutral",
      latestLevel: "neutral",
    };
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let peakAt: number | null = null;
  let worstAt: number | null = null;
  let worstRank = -1;
  let worstVal = -Infinity;
  let breachCount = 0;
  let worst: GraphSeverity = thresholds ? "good" : "neutral";
  for (const sample of samples) {
    sum += sample.v;
    if (sample.v < min) min = sample.v;
    if (sample.v > max) {
      max = sample.v;
      peakAt = sample.t;
    }
    if (thresholds) {
      const level = evaluateSeverity(sample.v, thresholds);
      const rank = SEVERITY_RANK[level];
      if (rank >= SEVERITY_RANK.warning) breachCount++;
      if (rank > SEVERITY_RANK[worst]) worst = level;
      if (
        rank >= SEVERITY_RANK.warning &&
        (rank > worstRank || (rank === worstRank && sample.v > worstVal))
      ) {
        worstRank = rank;
        worstVal = sample.v;
        worstAt = sample.t;
      }
    }
  }
  const sorted = samples.map((sample) => sample.v).sort((a, b) => a - b);
  const p95Index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
  );
  const latest = samples.at(-1)?.v ?? null;
  return {
    count: samples.length,
    latest,
    min,
    mean: sum / samples.length,
    p95: sorted[p95Index] ?? null,
    max,
    peakAt,
    worstAt,
    breachCount,
    breachPct: thresholds ? (100 * breachCount) / samples.length : null,
    worst,
    latestLevel: evaluateSeverity(latest, thresholds),
  };
}

/**
 * Evaluate multi-series stats where each series may have its own severity
 * thresholds (e.g., combined PSI CPU/Memory/I/O, or some+full PSI).
 * `max` and `peakAt` always refer to the same sample; `worstAt` tracks the
 * highest-severity breaching sample when distinct.
 */
export function computeMultiSeriesStats<P extends { t: number }>(
  points: readonly P[],
  series: readonly {
    readonly get: (point: P) => number | null | undefined;
    readonly thresholds?: SeverityThresholds;
  }[],
): SeriesStats {
  const perPoint: {
    t: number;
    v: number;
    sev: GraphSeverity;
    sevVal: number;
  }[] = [];
  const hasAnyThreshold = series.some((item) => !!item.thresholds);
  for (const point of points) {
    let bestVal: number | null = null;
    let rowSev: GraphSeverity = "neutral";
    let rowSevVal = -Infinity;
    for (const item of series) {
      const value = item.get(point);
      if (!isNum(value)) continue;
      if (bestVal === null || value > bestVal) bestVal = value;
      if (item.thresholds) {
        const level = evaluateSeverity(value, item.thresholds);
        const rank = SEVERITY_RANK[level];
        if (
          rank > SEVERITY_RANK[rowSev] ||
          (rank === SEVERITY_RANK[rowSev] && value > rowSevVal)
        ) {
          rowSev = level;
          rowSevVal = value;
        }
      }
    }
    if (bestVal !== null)
      perPoint.push({ t: point.t, v: bestVal, sev: rowSev, sevVal: rowSevVal });
  }
  if (!perPoint.length)
    return {
      count: 0,
      latest: null,
      min: null,
      mean: null,
      p95: null,
      max: null,
      peakAt: null,
      worstAt: null,
      breachCount: 0,
      breachPct: null,
      worst: "neutral",
      latestLevel: "neutral",
    };
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let peakAt: number | null = null;
  let worstAt: number | null = null;
  let worstRank = -1;
  let worstVal = -Infinity;
  let breachCount = 0;
  let worst: GraphSeverity = hasAnyThreshold ? "good" : "neutral";
  for (const sample of perPoint) {
    sum += sample.v;
    if (sample.v < min) min = sample.v;
    if (sample.v > max) {
      max = sample.v;
      peakAt = sample.t;
    }
    const rank = SEVERITY_RANK[sample.sev];
    if (rank >= SEVERITY_RANK.warning) breachCount++;
    if (rank > SEVERITY_RANK[worst]) worst = sample.sev;
    if (
      rank >= SEVERITY_RANK.warning &&
      (rank > worstRank || (rank === worstRank && sample.sevVal > worstVal))
    ) {
      worstRank = rank;
      worstVal = sample.sevVal;
      worstAt = sample.t;
    }
  }
  const sorted = perPoint.map((sample) => sample.v).sort((a, b) => a - b);
  const p95Index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
  );
  const latestSample = perPoint.at(-1);
  return {
    count: perPoint.length,
    latest: latestSample?.v ?? null,
    min,
    mean: sum / perPoint.length,
    p95: sorted[p95Index] ?? null,
    max,
    peakAt,
    worstAt,
    breachCount,
    breachPct: hasAnyThreshold ? (100 * breachCount) / perPoint.length : null,
    worst,
    latestLevel: latestSample?.sev ?? "neutral",
  };
}

/**
 * Compute an explicit Y-axis range for memory-zoom charts (including negative
 * downward stack offsets) so lines never fall outside the SVG plot.
 */
export function memoryZoomTrend(
  points: readonly { v: number | null }[],
  isOffset: boolean,
): { min: number; max: number; base: number | null } | null {
  const values = points.map((point) => point.v).filter(isNum);
  if (!values.length) return null;
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (isOffset) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  if (low === high) {
    const pad = Math.max(4096, Math.abs(low) * 0.1);
    return {
      min: isOffset ? low - pad : Math.max(0, low - pad),
      max: high + pad,
      base: isOffset ? 0 : null,
    };
  }
  const pad = (high - low) * 0.1;
  const min = isOffset ? low - pad : Math.max(0, low - pad);
  const max = high + pad;
  return { min, max, base: isOffset ? 0 : null };
}

/** Formatters with explicit units for small sparklines and axes. */
export const formatRate = (value: unknown) =>
  isNum(value) ? `${num(value, value < 10 && value > 0 ? 1 : 0)}/s` : "—";
export const formatCount = (value: unknown) =>
  isNum(value) ? num(value, 0) : "—";
export const formatCores = (value: unknown) =>
  isNum(value) ? `${String(+value.toFixed(2))} c` : "—";

/**
 * Evenly spaced sample timestamps across [start, end] for bounded historical
 * `/api/replay` sampling.
 */
export function sampleReplayTimes(
  start: number,
  end: number,
  maxSamples = 36,
): number[] {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    return [];
  const count = Math.max(2, Math.min(maxSamples, Math.floor(end - start) + 1));
  const step = (end - start) / (count - 1);
  return Array.from({ length: count }, (_, index) =>
    index === count - 1 ? end : start + index * step,
  );
}

/** Convert a recorded LiveResponse snapshot into a Point for process-level graphs. */
export function replaySnapshotToPoint(
  snapshot: LiveResponse & { recorded_at: number },
): Point | null {
  const result = ingest(emptySeries, snapshot);
  const point = result.points.at(-1);
  if (!point) return null;
  return { ...point, t: snapshot.recorded_at, l1: null };
}

/**
 * Discriminated union describing any graph that can be opened in the
 * deep-dive GraphInspector.
 */
export type GraphDescriptor =
  | {
      readonly kind: "resource";
      readonly id: string;
      readonly title: string;
      readonly subtitle: string;
      readonly yUnit: string;
      readonly format: (value: unknown) => string;
      readonly nice?: (value: number) => number;
      readonly minMax?: number;
      readonly thresholds?: SeverityThresholds;
      readonly thresholdNote?: string;
      readonly severityStroke?: boolean;
      readonly stacked?: boolean;
      readonly filterPid?: number | null;
      /** Optional aggregate accessor for stats/severity (e.g. rx + tx bytes). */
      readonly statsGet?: (point: ResourcePoint) => number | null | undefined;
      readonly series: readonly {
        readonly label: string;
        readonly color: string;
        readonly get: (point: ResourcePoint) => number | null | undefined;
        readonly thresholds?: SeverityThresholds;
        readonly primary?: boolean;
      }[];
    }
  | {
      readonly kind: "process";
      readonly id: string;
      readonly title: string;
      readonly subtitle: string;
      readonly yUnit: string;
      readonly format: (value: unknown) => string;
      readonly nice?: (value: number) => number;
      readonly minMax?: number;
      readonly thresholds?: SeverityThresholds;
      readonly thresholdNote?: string;
      readonly severityStroke?: boolean;
      readonly stacked?: boolean;
      /** False for metrics that require consecutive live ticks (e.g. thread churn). */
      readonly replayable?: boolean;
      /** Optional aggregate accessor for stats/severity (e.g. born + died). */
      readonly statsGet?: (point: Point) => number | null | undefined;
      readonly overlay?: {
        readonly label: string;
        readonly color: string;
        readonly get: (point: Point) => number | null | undefined;
      };
      readonly series: readonly {
        readonly label: string;
        readonly color: string;
        readonly get: (point: Point) => number | null | undefined;
        readonly thresholds?: SeverityThresholds;
        readonly primary?: boolean;
      }[];
    }
  | {
      readonly kind: "memory-zoom";
      readonly id: string;
      readonly title: string;
      readonly subtitle: string;
      readonly yUnit: string;
      readonly offset: boolean;
      readonly format: (value: unknown) => string;
      readonly color: string;
      readonly points: readonly { t: number; v: number | null }[];
      readonly thresholds?: SeverityThresholds;
    };

export function sumDropRate(point: ResourcePoint): number | null {
  let sum: number | null = null;
  for (const key of DROP_COLUMNS) {
    const value = point.per(key);
    if (isNum(value)) sum = (sum ?? 0) + value;
  }
  return sum;
}

/** Build a GraphDescriptor for any Resource tile by its label. */
export function resourceTileDescriptor(
  label: string,
  r: Resources,
  chosen: PressureScope,
): GraphDescriptor {
  const scope = scopeOf(r, chosen);
  const scopeText = scope === "cgroup" ? "target's cgroup" : "whole host";
  const pid = r.pid ?? null;
  switch (label) {
    case "CPU pressure":
      return {
        kind: "resource",
        id: "res-cpu-pressure",
        title: "CPU pressure (PSI)",
        subtitle: `Time runnable tasks waited for CPU (${scopeText}).`,
        yUnit: "%",
        format: pct,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "CPU some",
            color: "var(--s-running)",
            get: (point) => point[`${scope}_cpu_some_pct`],
            thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
            primary: true,
          },
          {
            label: "CPU full",
            color: "var(--series-2)",
            get: (point) => point[`${scope}_cpu_full_pct`],
            thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
          },
        ],
      };
    case "Memory pressure":
      return {
        kind: "resource",
        id: "res-mem-pressure",
        title: "Memory pressure (PSI)",
        subtitle: `Time tasks waited on memory reclaim or swap (${scopeText}).`,
        yUnit: "%",
        format: pct,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
        thresholdNote:
          "Memory PSI some ≥ 5% warns of reclaim/swap stalls; full ≥ 2% is serious (all tasks stalled).",
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "Memory some",
            color: "var(--s-futex)",
            get: (point) => point[`${scope}_memory_some_pct`],
            thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
            primary: true,
          },
          {
            label: "Memory full",
            color: "var(--critical)",
            get: (point) => point[`${scope}_memory_full_pct`],
            thresholds: GRAPH_THRESHOLDS.memoryPressureFull,
          },
        ],
      };
    case "I/O pressure":
      return {
        kind: "resource",
        id: "res-io-pressure",
        title: "I/O pressure (PSI)",
        subtitle: `Time tasks stalled waiting on storage I/O (${scopeText}).`,
        yUnit: "%",
        format: pct,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.ioPressureSome,
        thresholdNote:
          "I/O PSI some ≥ 10% warns of storage stalls; full ≥ 5% is serious (all non-idle tasks stalled).",
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "I/O some",
            color: "var(--s-poll)",
            get: (point) => point[`${scope}_io_some_pct`],
            thresholds: GRAPH_THRESHOLDS.ioPressureSome,
            primary: true,
          },
          {
            label: "I/O full",
            color: "var(--critical)",
            get: (point) => point[`${scope}_io_full_pct`],
            thresholds: GRAPH_THRESHOLDS.ioPressureFull,
          },
        ],
      };
    case "Memory (RSS)":
      return {
        kind: "resource",
        id: "res-rss",
        title: "Resident memory (RSS)",
        subtitle: "Process resident memory (RSS) stored in collector history.",
        yUnit: "bytes",
        format: axisBytes,
        nice: niceBytes,
        thresholds: memoryLimitThresholds(
          r.cgroup_limits?.memory?.max,
          "Cgroup memory.max",
        ),
        severityStroke: isNum(r.cgroup_limits?.memory?.max),
        filterPid: pid,
        series: [
          {
            label: "Resident (RSS)",
            color: "var(--series-1)",
            get: (point) => point.rss_bytes,
            primary: true,
          },
        ],
      };
    case "Open files":
      return {
        kind: "resource",
        id: "res-fds",
        title: "Open file descriptors",
        subtitle: "Open FDs of the target process vs soft RLIMIT_NOFILE.",
        yUnit: "FDs",
        format: formatCount,
        minMax: 10,
        thresholds: fdThresholds(r.fds?.soft_limit),
        severityStroke: isNum(r.fds?.soft_limit),
        filterPid: pid,
        series: [
          {
            label: "Open FDs",
            color: "var(--series-1)",
            get: (point) => point.fd_open,
            primary: true,
          },
        ],
      };
    case "Disk I/O":
      return {
        kind: "resource",
        id: "res-disk-io",
        title: "Disk I/O (block layer)",
        subtitle: "Read and write throughput from /proc/PID/io stored history.",
        yUnit: "B/s",
        format: perSec,
        nice: niceBytes,
        minMax: 1024,
        filterPid: pid,
        series: [
          {
            label: "Read/s",
            color: "var(--series-1)",
            get: (point) => point.read_bps,
            primary: true,
          },
          {
            label: "Write/s",
            color: "var(--series-2)",
            get: (point) => point.write_bps,
          },
        ],
      };
    case "Queued in sockets":
      return {
        kind: "resource",
        id: "res-socket-queues",
        title: "Bytes waiting in sockets",
        subtitle:
          "Receive queue (unread by app) and send queue (unsent to peer).",
        yUnit: "bytes",
        format: bytes,
        nice: niceBytes,
        minMax: 1024,
        thresholds: GRAPH_THRESHOLDS.socketQueueBytes,
        filterPid: pid,
        statsGet: (point) =>
          isNum(point.rx_queue_bytes) || isNum(point.tx_queue_bytes)
            ? (point.rx_queue_bytes ?? 0) + (point.tx_queue_bytes ?? 0)
            : null,
        series: [
          {
            label: "Receive queue",
            color: "var(--series-1)",
            get: (point) => point.rx_queue_bytes,
            thresholds: GRAPH_THRESHOLDS.socketQueueBytes,
            primary: true,
          },
          {
            label: "Send queue",
            color: "var(--series-2)",
            get: (point) => point.tx_queue_bytes,
            thresholds: GRAPH_THRESHOLDS.socketQueueBytes,
          },
        ],
      };
    case "Network drops":
      return {
        kind: "resource",
        id: "res-net-drops",
        title: "Network drops",
        subtitle:
          "Dropped connections and packets across the target's network namespace.",
        yUnit: "/s",
        format: formatRate,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.networkDrops,
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "Drops/s",
            color: "var(--critical)",
            get: sumDropRate,
            primary: true,
          },
        ],
      };
    case "TCP retransmits":
      return {
        kind: "resource",
        id: "res-tcp-retrans",
        title: "TCP retransmits",
        subtitle:
          "Retransmitted TCP segments/s across the target's network namespace.",
        yUnit: "/s",
        format: formatRate,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.tcpRetransmits,
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "Retransmits/s",
            color: "var(--warning)",
            get: (point) => point.per("tcp_retrans_segs_delta"),
            primary: true,
          },
        ],
      };
    case "CLOSE-WAIT":
      return {
        kind: "resource",
        id: "res-close-wait",
        title: "CLOSE-WAIT sockets",
        subtitle: "Sockets closed by peer that the application has not closed.",
        yUnit: "sockets",
        format: formatCount,
        minMax: 10,
        thresholds: GRAPH_THRESHOLDS.closeWait,
        severityStroke: true,
        filterPid: pid,
        series: [
          {
            label: "CLOSE-WAIT",
            color: "var(--warning)",
            get: (point) => point.tcp_close_wait,
            primary: true,
          },
        ],
      };
    default:
      return {
        kind: "resource",
        id: "res-pressure",
        title: "Pressure stalls (PSI)",
        subtitle: `Time lost waiting for CPU, memory, or I/O (${scopeText}).`,
        yUnit: "%",
        format: pct,
        minMax: 5,
        thresholdNote:
          "Per-resource PSI some thresholds: CPU ≥ 20%, Memory ≥ 5%, I/O ≥ 10%.",
        filterPid: pid,
        series: [
          {
            label: "CPU some",
            color: "var(--s-running)",
            get: (point) => point[`${scope}_cpu_some_pct`],
            thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
            primary: true,
          },
          {
            label: "Memory some",
            color: "var(--s-futex)",
            get: (point) => point[`${scope}_memory_some_pct`],
            thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
          },
          {
            label: "I/O some",
            color: "var(--s-poll)",
            get: (point) => point[`${scope}_io_some_pct`],
            thresholds: GRAPH_THRESHOLDS.ioPressureSome,
          },
        ],
      };
  }
}

/** Build a GraphDescriptor for any Summary tile by its topic. */
export function summaryTileDescriptor(
  topic: "active" | "switches" | "sysio" | "faults" | "churn",
): GraphDescriptor {
  switch (topic) {
    case "active":
      return {
        kind: "process",
        id: "sum-active",
        title: "Active threads",
        subtitle: "Non-idle threads over time (active vs total threads).",
        yUnit: "threads",
        format: formatCount,
        minMax: 5,
        series: [
          {
            label: "Active threads",
            color: "var(--series-1)",
            get: (point) => point.active,
            primary: true,
          },
          {
            label: "Total threads",
            color: "var(--muted)",
            get: (point) => point.n,
          },
        ],
      };
    case "switches":
      return {
        kind: "process",
        id: "sum-switches",
        title: "Context switches",
        subtitle:
          "Voluntary and involuntary context switches per second across all threads.",
        yUnit: "/s",
        format: formatRate,
        minMax: 10,
        thresholds: GRAPH_THRESHOLDS.contextSwitches,
        severityStroke: true,
        series: [
          {
            label: "Switches/s",
            color: "var(--series-1)",
            get: (point) => point.sw,
            primary: true,
          },
        ],
      };
    case "sysio":
      return {
        kind: "process",
        id: "sum-sysio",
        title: "Disk & syscall I/O",
        subtitle: "Read and write throughput summed across all threads.",
        yUnit: "B/s",
        format: perSec,
        nice: niceBytes,
        minMax: 1024,
        series: [
          {
            label: "Read/s",
            color: "var(--series-1)",
            get: (point) => point.rb,
            primary: true,
          },
          {
            label: "Write/s",
            color: "var(--series-2)",
            get: (point) => point.wb,
          },
        ],
      };
    case "faults":
      return {
        kind: "process",
        id: "sum-faults",
        title: "Major page faults",
        subtitle:
          "Pages read back from disk or swap, stalling the faulting thread.",
        yUnit: "/s",
        format: formatRate,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.majorFaults,
        severityStroke: true,
        series: [
          {
            label: "Major faults/s",
            color: "var(--warning)",
            get: (point) => point.mf,
            primary: true,
          },
        ],
      };
    case "churn":
      return {
        kind: "process",
        id: "sum-churn",
        title: "Thread churn",
        subtitle:
          "Threads observed starting or exiting per sample (lower bound, live buffer only).",
        yUnit: "threads",
        format: formatCount,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.threadChurnPerSample,
        replayable: false,
        statsGet: (point) => point.born + point.died,
        series: [
          {
            label: "Started",
            color: "var(--series-1)",
            get: (point) => point.born,
            thresholds: GRAPH_THRESHOLDS.threadChurnPerSample,
            primary: true,
          },
          {
            label: "Exited",
            color: "var(--series-2)",
            get: (point) => point.died,
            thresholds: GRAPH_THRESHOLDS.threadChurnPerSample,
          },
        ],
      };
  }
}

export function processLoadDescriptor(): GraphDescriptor {
  return {
    kind: "process",
    id: "chart-load-deep",
    title: "Process load",
    subtitle:
      "Running on CPU, waiting for CPU, or blocked in kernel (D). 1.00 = one core of demand.",
    yUnit: "cores",
    format: (value) => (isNum(value) ? String(+value.toFixed(2)) : "—"),
    minMax: 0.05,
    stacked: true,
    overlay: {
      label: "1-min load average",
      color: "var(--ink-2)",
      get: (point) => point.l1,
    },
    series: [
      {
        label: "On CPU",
        color: "var(--series-1)",
        get: (point) => (point.cpu === null ? null : point.cpu / 100),
        primary: true,
      },
      {
        label: "Waiting for CPU",
        color: "var(--series-2)",
        get: (point) => (point.cpu === null ? null : (point.rd || 0) / 100),
      },
      {
        label: "Blocked in kernel (D)",
        color: "var(--s-kernel)",
        get: (point) => (point.cpu === null ? null : point.s.kernel || 0),
      },
    ],
  };
}

export function threadStatesDescriptor(
  stateLabels: Readonly<Record<string, string>>,
  stateColor: (state?: string) => string,
): GraphDescriptor {
  return {
    kind: "process",
    id: "chart-states-deep",
    title: "Thread activity & wait states",
    subtitle: "Thread count by activity and wait category, stacked.",
    yUnit: "threads",
    format: formatCount,
    minMax: 2,
    stacked: true,
    series: STATES.map((state) => ({
      label: String(stateLabels[state]),
      color: stateColor(state),
      get: (point: Point) => point.s[state] || 0,
      primary: state === "kernel",
    })),
  };
}

export function memoryUseDescriptor(
  which: "rss" | "vm",
  resources?: Resources,
  addressSpaceLimit?: number | null,
): GraphDescriptor {
  if (which === "rss") {
    return {
      kind: "resource",
      id: "mem-rss-deep",
      title: "Resident memory (RSS)",
      subtitle: "Process resident memory (RSS) over stored collector history.",
      yUnit: "bytes",
      format: axisBytes,
      nice: niceBytes,
      thresholds: memoryLimitThresholds(
        resources?.cgroup_limits?.memory?.max,
        "Cgroup memory.max",
      ),
      severityStroke: isNum(resources?.cgroup_limits?.memory?.max),
      series: [
        {
          label: "Resident (RSS)",
          color: "var(--series-1)",
          get: (point) => point.rss_bytes,
          primary: true,
        },
      ],
    };
  }
  return {
    kind: "resource",
    id: "mem-vm-deep",
    title: "Virtual address space (VmSize)",
    subtitle: "Total virtual memory mapped by the target process.",
    yUnit: "bytes",
    format: axisBytes,
    nice: niceBytes,
    thresholds: memoryLimitThresholds(addressSpaceLimit, "RLIMIT_AS"),
    severityStroke: isNum(addressSpaceLimit),
    series: [
      {
        label: "Virtual (VmSize)",
        color: "var(--series-2)",
        get: (point) => point.vm_size_bytes,
        primary: true,
      },
    ],
  };
}

export function pressureChartDescriptor(
  r: Resources,
  chosen: PressureScope,
): GraphDescriptor {
  const scope = scopeOf(r, chosen);
  const scopeText = scope === "cgroup" ? "target's cgroup" : "whole host";
  return {
    kind: "resource",
    id: "chart-pressure-deep",
    title: "Pressure stalls (PSI)",
    subtitle: `CPU, memory, and I/O stall percentages (${scopeText}).`,
    yUnit: "%",
    format: pct,
    minMax: 5,
    thresholdNote:
      "Per-resource PSI some thresholds: CPU ≥ 20%, Memory ≥ 5%, I/O ≥ 10%.",
    filterPid: r.pid ?? null,
    series: [
      {
        label: "CPU some",
        color: "var(--s-running)",
        get: (point) => point[`${scope}_cpu_some_pct`],
        thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
        primary: true,
      },
      {
        label: "Memory some",
        color: "var(--s-futex)",
        get: (point) => point[`${scope}_memory_some_pct`],
        thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
      },
      {
        label: "I/O some",
        color: "var(--s-poll)",
        get: (point) => point[`${scope}_io_some_pct`],
        thresholds: GRAPH_THRESHOLDS.ioPressureSome,
      },
    ],
  };
}

export function queuesChartDescriptor(r: Resources): GraphDescriptor {
  return {
    ...resourceTileDescriptor(
      "Queued in sockets",
      r,
      hasCgroup(r) ? "cgroup" : "host",
    ),
    id: "chart-queues-deep",
  };
}

export function memoryZoomDescriptor(
  title: string,
  color: string,
  offset: boolean,
  points: readonly { t: number; value: number | null }[],
): GraphDescriptor {
  return {
    kind: "memory-zoom",
    id: `mem-zoom-${title}`,
    title,
    subtitle: offset
      ? "Boundary offset relative to the first available memory-map sample."
      : "Resident anonymous memory from recent memory-map samples.",
    yUnit: offset ? "offset" : "bytes",
    offset,
    format: (value) =>
      isNum(value) ? (offset ? signed(value) : memoryBytes(value)) : "—",
    color,
    points: points.map((point) => ({ t: point.t, v: point.value })),
  };
}

/** Unit and axis formatting metadata for each Summary tile. */
export function summaryTileMeta(
  topic: "active" | "switches" | "sysio" | "faults" | "churn",
  points: readonly Point[],
): {
  unit: string;
  format: (value: unknown) => string;
  nice: (value: number) => number;
  minMax: number;
  thresholds?: SeverityThresholds;
  severity: GraphSeverity;
} {
  switch (topic) {
    case "active":
      return {
        unit: "threads",
        format: formatCount,
        nice: niceMax,
        minMax: 2,
        severity: "neutral",
      };
    case "switches":
      return {
        unit: "/s",
        format: formatRate,
        nice: niceMax,
        minMax: 10,
        thresholds: GRAPH_THRESHOLDS.contextSwitches,
        severity: latestSeverity(
          points.map((point) => point.sw),
          GRAPH_THRESHOLDS.contextSwitches,
        ),
      };
    case "sysio":
      return {
        unit: "B/s",
        format: perSec,
        nice: niceBytes,
        minMax: 1024,
        severity: "neutral",
      };
    case "faults":
      return {
        unit: "/s",
        format: formatRate,
        nice: niceMax,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.majorFaults,
        severity: peakSeverity(
          points.slice(-10).map((point) => point.mf),
          GRAPH_THRESHOLDS.majorFaults,
        ),
      };
    case "churn":
      return {
        unit: "threads",
        format: formatCount,
        nice: niceMax,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.threadChurnPerSample,
        severity: peakSeverity(
          points.slice(-60).map((point) => point.born + point.died),
          GRAPH_THRESHOLDS.threadChurnPerSample,
        ),
      };
  }
}

/** Unit, axis formatting, and severity metadata for each Resource tile. */
export function resourceTileMeta(
  label: string,
  r: Resources,
  values: readonly (number | null | undefined)[],
  chosen: PressureScope,
): {
  unit: string;
  format: (value: unknown) => string;
  nice: (value: number) => number;
  minMax: number;
  thresholds?: SeverityThresholds;
  severity: GraphSeverity;
} {
  const scope = scopeOf(r, chosen);
  const p = r.pressure?.[scope];
  switch (label) {
    case "CPU pressure": {
      const value = stall(p?.cpu?.some);
      return {
        unit: "%",
        format: pct,
        nice: niceMax,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
        severity: evaluateSeverity(value, GRAPH_THRESHOLDS.cpuPressureSome),
      };
    }
    case "Memory pressure": {
      const some = stall(p?.memory?.some);
      const full = stall(p?.memory?.full) ?? 0;
      const base = evaluateSeverity(some, GRAPH_THRESHOLDS.memoryPressureSome);
      const fullLevel: GraphSeverity =
        full >= 10 ? "critical" : full >= 2 ? "serious" : "neutral";
      return {
        unit: "%",
        format: pct,
        nice: niceMax,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
        severity: worstSeverity([base, fullLevel]),
      };
    }
    case "I/O pressure": {
      const some = stall(p?.io?.some);
      const full = stall(p?.io?.full) ?? 0;
      const base = evaluateSeverity(some, GRAPH_THRESHOLDS.ioPressureSome);
      const fullLevel: GraphSeverity =
        full >= 20 ? "critical" : full >= 5 ? "serious" : "neutral";
      return {
        unit: "%",
        format: pct,
        nice: niceMax,
        minMax: 5,
        thresholds: GRAPH_THRESHOLDS.ioPressureSome,
        severity: worstSeverity([base, fullLevel]),
      };
    }
    case "Memory (RSS)": {
      const thresholds = memoryLimitThresholds(
        r.cgroup_limits?.memory?.max,
        "Cgroup memory.max",
      );
      return {
        unit: "bytes",
        format: axisBytes,
        nice: niceBytes,
        minMax: 1024,
        thresholds,
        severity: thresholds
          ? evaluateSeverity(r.memory?.rss, thresholds)
          : "neutral",
      };
    }
    case "Open files": {
      const thresholds = fdThresholds(r.fds?.soft_limit);
      return {
        unit: "FDs",
        format: formatCount,
        nice: niceMax,
        minMax: 10,
        thresholds,
        severity: evaluateSeverity(r.fds?.open, thresholds),
      };
    }
    case "Disk I/O":
      return {
        unit: "B/s",
        format: perSec,
        nice: niceBytes,
        minMax: 1024,
        severity: "neutral",
      };
    case "Queued in sockets": {
      const top = r.sockets?.top ?? [];
      const maxFill = top.reduce(
        (best, item) =>
          Math.max(
            best,
            item.rx_fill_pct ?? 0,
            item.tx_fill_pct ?? 0,
            item.accept_fill_pct ?? 0,
          ),
        0,
      );
      const fillSev: GraphSeverity =
        maxFill >= 90
          ? "critical"
          : maxFill >= 80
            ? "serious"
            : maxFill >= 75
              ? "warning"
              : "neutral";
      const byteSev = latestSeverity(values, GRAPH_THRESHOLDS.socketQueueBytes);
      return {
        unit: "bytes",
        format: bytes,
        nice: niceBytes,
        minMax: 1024,
        thresholds: GRAPH_THRESHOLDS.socketQueueBytes,
        severity: worstSeverity([byteSev, fillSev]),
      };
    }
    case "Network drops":
      return {
        unit: "/s",
        format: formatRate,
        nice: niceMax,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.networkDrops,
        severity: peakSeverity(values.slice(-3), GRAPH_THRESHOLDS.networkDrops),
      };
    case "TCP retransmits":
      return {
        unit: "/s",
        format: formatRate,
        nice: niceMax,
        minMax: 1,
        thresholds: GRAPH_THRESHOLDS.tcpRetransmits,
        severity: latestSeverity(values, GRAPH_THRESHOLDS.tcpRetransmits),
      };
    case "CLOSE-WAIT":
      return {
        unit: "sockets",
        format: formatCount,
        nice: niceMax,
        minMax: 10,
        thresholds: GRAPH_THRESHOLDS.closeWait,
        severity: evaluateSeverity(
          r.sockets?.tcp_states?.close_wait,
          GRAPH_THRESHOLDS.closeWait,
        ),
      };
    default:
      return {
        unit: "",
        format: formatCount,
        nice: niceMax,
        minMax: 1,
        severity: "neutral",
      };
  }
}
