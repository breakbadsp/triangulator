import {
  parseRollupSummary,
  type RollupSessionSummary,
  type RollupSummaryResponse,
  type SavedGroupMetricRow,
  type SavedOverlayPoint,
  type SavedPipelineSummary,
} from "../api/performance";
import { parsePipelineHistory, type PipelineHistory } from "../api/pipeline";
import { object, parseReplay } from "../api/replay";
import type { LiveResponse, ResourceRow, Thread } from "../api/types";
import { fleetAssessment } from "./assess";
import { LEVEL_ORDER, type Finding } from "./findings";
import { isNum } from "./format";
import { family } from "./threads";

export type ProfileWindow = { start: number; end: number };
export const metrics = [
  "cpu_pct",
  "user_pct",
  "system_pct",
  "run_delay_pct",
  "timeslices_per_s",
  "voluntary_switches_per_s",
  "major_faults_per_s",
  "read_bps",
  "write_bps",
] as const;
export type Metric = (typeof metrics)[number];
type Frame = LiveResponse & { recorded_at: number };
export type Stat = { mean: number; peak: number; at: number; n: number };
export type Stats = Partial<Record<Metric, Stat>>;

export interface AffectedMetric {
  readonly metric: string;
  readonly reason: string;
}

export interface ProfileRollupCoverage {
  readonly available: boolean;
  readonly window_s: number | null;
  readonly observed_timestamps: number;
  readonly observed_duration_s: number;
  readonly excluded_transition_timestamps: number;
  readonly valid_rows: number;
  readonly invalid_rows: number;
  readonly samples: number;
  readonly expected_samples: number;
  readonly missing_samples: number;
  readonly observed_sample_ratio: number | null;
  readonly thread_lifetimes_total: number;
  readonly short_lived_threads: number;
  readonly threads_truncated: boolean;
  readonly discovery_capped: boolean;
  readonly truncated: boolean;
  readonly read_error: boolean;
  readonly timeslices_total: number;
  readonly voluntary_switches_total: number;
  readonly major_faults_total: number;
  readonly totals: Stats;
}

export interface ProfileCoverage {
  readonly replay_snapshots: number;
  readonly largest_observation_gap_s: number | null;
  readonly rollup_available: boolean;
  readonly rollup_valid_rows: number;
  readonly rollup_invalid_rows: number;
  readonly rollup_missing_samples: number;
  readonly rollup_observed_sample_ratio: number | null;
  readonly rollup_truncated: boolean;
  readonly short_lived_threads: number;
  readonly discovery_capped: boolean;
  readonly resource_history_available: boolean;
  readonly resource_readings: number;
  readonly resource_truncated: boolean;
  readonly pipeline_available: boolean;
  readonly pipeline_ring_drops: number;
  readonly pipeline_truncated: boolean;
  readonly straddles_start: boolean;
  readonly straddles_end: boolean;
  readonly affected_metrics: readonly AffectedMetric[];
  readonly unknowns: readonly string[];
}

export interface ProfileFinding {
  readonly title: string;
  readonly detail: string;
  readonly level: Finding["level"];
  readonly type: Finding["type"];
  readonly key?: string;
  readonly at: number;
  readonly first_at: number;
  readonly last_at: number;
  readonly observations: number;
  readonly tid?: number;
  readonly magnitude?: number;
}

export interface ProfileThreadRow {
  tid: number;
  generation: number | null;
  name: string;
  group: string;
  first: number;
  last: number;
  observations: number;
  source: "replay" | "rollup" | "replay+rollup";
  short_lived: boolean;
  valid_rows?: number;
  invalid_rows?: number;
  metrics: Stats;
  states: { name: string; n: number }[];
  waits: { name: string; n: number }[];
}

function add(stat: Stat | undefined, value: number, at: number): Stat {
  if (!stat) return { mean: value, peak: value, at, n: 1 };
  stat.mean += (value - stat.mean) / ++stat.n;
  if (value > stat.peak) {
    stat.peak = value;
    stat.at = at;
  }
  return stat;
}

function reading(t: Thread, key: Metric) {
  // In Engine::Snapshot both rates use the same elapsed interval. A null
  // delay alongside a switch rate identifies status fallback. Older views
  // without the delay field cannot identify the counter.
  if (key === "timeslices_per_s")
    return isNum(t.run_delay_pct) ? t.switches_per_s : null;
  if (key === "voluntary_switches_per_s")
    return t.run_delay_pct === null ? t.switches_per_s : null;
  return t[key];
}

function threadRow(t: Thread, at: number) {
  return {
    tid: t.tid,
    generation: t.generation ?? null,
    name: t.name,
    group: t.group && t.group.length > 0 ? t.group : "ungrouped",
    first: at,
    last: at,
    observations: 0,
    source: "replay" as const,
    short_lived: false,
    metrics: {} as Stats,
    states: new Map<string, number>(),
    waits: new Map<string, number>(),
  };
}

function count(counts: Map<string, number>, key?: string) {
  if (key && key !== "0" && key !== "-")
    counts.set(key, (counts.get(key) ?? 0) + 1);
}

function most(counts: Map<string, number>) {
  return Array.from(counts, ([name, n]) => ({ name, n })).sort(
    (a, b) => b.n - a.n,
  );
}

type MemoryReading = {
  at: number;
  minor_faults?: number | null;
  major_faults?: number | null;
};

function counter(
  readings: MemoryReading[],
  key: "minor_faults" | "major_faults",
) {
  const valid = readings.filter((r) => isNum(r[key]));
  const first = valid[0],
    last = valid.at(-1);
  if (!first || !last) return null;
  const reset = valid.some(
    (r, i) => i > 0 && Number(r[key]) < Number(valid[i - 1]?.[key]),
  );
  const delta =
    !reset && last.at > first.at
      ? Number(last[key]) - Number(first[key])
      : null;
  return {
    first: first.at,
    last: last.at,
    n: valid.length,
    total: last[key],
    delta,
    reset,
    per_s:
      delta !== null && last.at > first.at
        ? delta / (last.at - first.at)
        : null,
  };
}

export function roleKey(
  group: string,
  name: string,
): {
  role: string;
  group: string;
  family: string;
} {
  const fam = family(name || "unnamed");
  const normalizedGroup = group && group !== "ungrouped" ? group : "ungrouped";
  const role =
    normalizedGroup !== "ungrouped" ? `${normalizedGroup}:${fam}` : fam;
  return { role, group: normalizedGroup, family: fam };
}

function groupsFromRollups(
  groups: readonly RollupSessionSummary["groups"][number][],
): SavedGroupMetricRow[] {
  return groups
    .map((g) => {
      const normalizedGroup =
        g.group && g.group !== "ungrouped" ? g.group : "ungrouped";
      const fam = g.family || g.role || g.group || "unnamed";
      const role =
        g.role ||
        (normalizedGroup !== "ungrouped" ? `${normalizedGroup}:${fam}` : fam);
      return {
        role,
        group: normalizedGroup,
        family: fam,
        thread_lifetimes: g.thread_lifetimes,
        cpu_pct: g.metrics.cpu_pct?.mean ?? null,
        run_delay_pct: g.metrics.run_delay_pct?.mean ?? null,
        timeslices_per_s: g.metrics.timeslices_per_s?.mean ?? null,
        voluntary_switches_per_s:
          g.metrics.voluntary_switches_per_s?.mean ?? null,
        major_faults_per_s: g.metrics.major_faults_per_s?.mean ?? null,
        read_bps: g.metrics.read_bps?.mean ?? null,
        write_bps: g.metrics.write_bps?.mean ?? null,
      };
    })
    .sort((a, b) => (b.cpu_pct ?? -1) - (a.cpu_pct ?? -1));
}

function emptyRollupCoverage(): ProfileRollupCoverage {
  return {
    available: false,
    window_s: null,
    observed_timestamps: 0,
    observed_duration_s: 0,
    excluded_transition_timestamps: 0,
    valid_rows: 0,
    invalid_rows: 0,
    samples: 0,
    expected_samples: 0,
    missing_samples: 0,
    observed_sample_ratio: null,
    thread_lifetimes_total: 0,
    short_lived_threads: 0,
    threads_truncated: false,
    discovery_capped: false,
    truncated: false,
    read_error: false,
    timeslices_total: 0,
    voluntary_switches_total: 0,
    major_faults_total: 0,
    totals: {},
  };
}

function buildCoverage(input: {
  window?: ProfileWindow;
  frames: number;
  largestGap: number | null;
  first: number;
  last: number;
  rollups: ProfileRollupCoverage;
  resourceHistoryAvailable: boolean;
  resourceReadings: number;
  resourceTruncated: boolean;
  pipeline: SavedPipelineSummary | null;
  minorFaults: ReturnType<typeof counter>;
  majorFaults: ReturnType<typeof counter>;
  unknownGeneration: number;
  unknownSwitchSource: number;
  skippedThreadSamples: number;
  peakLoss: number | null;
  hasFallbackSwitches: boolean;
  hasRunDelay: boolean;
  liveAccess?: string;
  liveThrottled?: boolean;
}): ProfileCoverage {
  const affected: AffectedMetric[] = [];
  const unknowns: string[] = [];
  if (input.window) {
    unknowns.push(
      "Historical sampler throttling and /proc access changes are not stored in day files.",
    );
  }
  unknowns.push(
    "Threads that start and exit between sampler ticks are not observed.",
  );
  if (input.liveAccess === "limited") {
    affected.push({
      metric: "read_bps, write_bps, memory_maps",
      reason: "Sampler reported limited access to /proc/PID/io or maps.",
    });
  }
  if (input.liveThrottled) {
    affected.push({
      metric: "all thread rates",
      reason: "Sampler was throttled under its CPU budget.",
    });
  }
  if ((input.peakLoss ?? 0) > 0) {
    affected.push({
      metric: "all thread rates",
      reason: `Peak packet loss ${input.peakLoss?.toFixed(1) ?? "0"}% observed.`,
    });
  }
  if (input.unknownSwitchSource > 0) {
    affected.push({
      metric: "timeslices_per_s / voluntary_switches_per_s",
      reason: `${String(input.unknownSwitchSource)} switch readings lacked run_delay_pct metadata and were excluded.`,
    });
  }
  if (input.hasFallbackSwitches && !input.hasRunDelay) {
    affected.push({
      metric: "run_delay_pct",
      reason:
        "Sampler ran in status-fallback mode; runnable delay is unavailable (unknown, not zero).",
    });
  }
  if (input.unknownGeneration > 0) {
    affected.push({
      metric: "thread lifetimes",
      reason: `${String(input.unknownGeneration)} observations lacked generation IDs and were kept separate.`,
    });
  }
  if (input.minorFaults?.reset || input.majorFaults?.reset) {
    affected.push({
      metric: "process minor/major fault rates",
      reason: "Counter reset detected; fault rate suppressed.",
    });
  } else if (
    (input.minorFaults?.n ?? 0) < 2 &&
    (input.majorFaults?.n ?? 0) < 2
  ) {
    affected.push({
      metric: "process minor/major fault rates",
      reason:
        "Fewer than two distinct memory updates in this window; process fault rates unavailable.",
    });
  }
  if (input.rollups.available) {
    if (input.rollups.invalid_rows > 0) {
      affected.push({
        metric: "rollup means",
        reason: `${String(input.rollups.invalid_rows)} invalid rollup rows excluded from means (${String(input.rollups.short_lived_threads)} short-lived thread lifetimes).`,
      });
    }
    if (input.rollups.excluded_transition_timestamps > 0) {
      affected.push({
        metric: "process rollup totals",
        reason: `${String(input.rollups.excluded_transition_timestamps)} TID-reuse transition timestamps excluded from totals.`,
      });
    }
    if (input.rollups.truncated || input.rollups.discovery_capped) {
      affected.push({
        metric: "thread discovery",
        reason:
          "Rollup query hit its safety bound; narrow the window for complete coverage.",
      });
    }
    if (input.rollups.read_error) {
      affected.push({
        metric: "rollup history",
        reason: "One or more day files could not be read.",
      });
    }
  } else if (input.window) {
    unknowns.push(
      "Rollup summary unavailable; historical view used at most 64 stratified replay snapshots and may miss short-lived workers.",
    );
  }
  if (input.resourceTruncated) {
    affected.push({
      metric: "resource context",
      reason:
        "Resource history query hit its row limit; newest samples may be omitted.",
    });
  }
  if (input.pipeline && input.pipeline.ring_drops > 0) {
    affected.push({
      metric: "pipeline histograms",
      reason: `${String(input.pipeline.ring_drops)} events were dropped in producer SHM rings.`,
    });
  }
  const straddlesStart = Boolean(
    input.window &&
    ((input.frames > 0 && input.first - input.window.start < 10) ||
      (input.rollups.available &&
        input.rollups.window_s !== null &&
        input.first - input.window.start < input.rollups.window_s)),
  );
  const straddlesEnd = Boolean(
    input.window &&
    input.rollups.available &&
    input.rollups.window_s !== null &&
    input.window.end - input.last < input.rollups.window_s,
  );
  return {
    replay_snapshots: input.frames,
    largest_observation_gap_s: input.largestGap,
    rollup_available: input.rollups.available,
    rollup_valid_rows: input.rollups.valid_rows,
    rollup_invalid_rows: input.rollups.invalid_rows,
    rollup_missing_samples: Math.round(input.rollups.missing_samples),
    rollup_observed_sample_ratio: input.rollups.observed_sample_ratio,
    rollup_truncated: input.rollups.truncated,
    short_lived_threads: input.rollups.short_lived_threads,
    discovery_capped: input.rollups.discovery_capped,
    resource_history_available: input.resourceHistoryAvailable,
    resource_readings: input.resourceReadings,
    resource_truncated: input.resourceTruncated,
    pipeline_available: input.pipeline !== null,
    pipeline_ring_drops: input.pipeline?.ring_drops ?? 0,
    pipeline_truncated: input.pipeline?.truncated ?? false,
    straddles_start: straddlesStart,
    straddles_end: straddlesEnd,
    affected_metrics: affected,
    unknowns,
  };
}

function summarize(frames: Frame[], window?: ProfileWindow) {
  const first = frames[0],
    last = frames.at(-1);
  if (!first || !last) throw Error("No observations in session.");
  const { session, pid } = first.health;
  const rows = new Map<string, ReturnType<typeof threadRow>>();
  const memory = new Map<number, MemoryReading>();
  const resources = new Set<number>();
  const context: Record<string, Stat> = {};
  const totals: Stats = {};
  // Per-timestamp role aggregation prevents summing sequential non-overlapping
  // thread lifetimes (e.g. recycled workers or rows without generation IDs).
  const roleAgg = new Map<
    string,
    {
      role: string;
      group: string;
      family: string;
      lifetimes: Set<string>;
      metrics: Stats;
    }
  >();
  const findings = new Map<
    string,
    {
      title: string;
      detail: string;
      level: Finding["level"];
      type: Finding["type"];
      key?: string;
      at: number;
      first_at: number;
      last_at: number;
      observations: number;
      tid?: number;
      magnitude?: number;
    }
  >();
  let skippedThreads = 0,
    unknownGeneration = 0,
    unknownSwitches = 0;
  let peakLoss: number | null = null;
  let executable: string | null = null;
  let command: string | null = null;
  let startedAt: number | null = null;
  let activeThreadsSum = 0;
  let activeThreadsN = 0;
  const snapshotSeries: SavedOverlayPoint[] = [];

  const inside = (at?: number): at is number =>
    isNum(at) && (!window || (at >= window.start && at < window.end));

  for (const frame of frames) {
    const at = frame.recorded_at;
    const loss = frame.health.packet_loss_pct;
    if (isNum(loss)) peakLoss = Math.max(peakLoss ?? 0, loss);
    if (frame.process && frame.process.session === session) {
      if (frame.process.executable) executable = frame.process.executable;
      if (frame.process.command) command = frame.process.command;
      if (isNum(frame.process.started_at)) startedAt = frame.process.started_at;
    }
    const sum: Partial<Record<Metric, number>> = {};
    const frameRoles = new Map<
      string,
      {
        role: string;
        group: string;
        family: string;
        sum: Partial<Record<Metric, number>>;
      }
    >();
    const current = frame.threads.filter(
      (t) => !t.stale && (!isNum(t.last_sample) || inside(t.last_sample)),
    );
    skippedThreads += frame.threads.length - current.length;
    if (current.length > 0) {
      activeThreadsSum += current.length;
      activeThreadsN++;
    }
    for (const t of current) {
      if (t.generation == null) unknownGeneration++;
      if (t.run_delay_pct === undefined && isNum(t.switches_per_s))
        unknownSwitches++;
      const id = JSON.stringify([
        t.tid,
        t.generation ?? null,
        t.generation == null ? at : null,
      ]);
      const row = rows.get(id) ?? threadRow(t, at);
      rows.set(id, row);
      row.last = at;
      if (t.group && t.group.length > 0) row.group = t.group;
      row.observations++;
      count(row.states, t.state);
      count(row.waits, t.wchan);
      const rk = roleKey(row.group, t.name);
      let aggRole = roleAgg.get(rk.role);
      if (!aggRole) {
        aggRole = {
          role: rk.role,
          group: rk.group,
          family: rk.family,
          lifetimes: new Set<string>(),
          metrics: {},
        };
        roleAgg.set(rk.role, aggRole);
      }
      aggRole.lifetimes.add(id);
      let fRole = frameRoles.get(rk.role);
      if (!fRole) {
        fRole = { ...rk, sum: {} };
        frameRoles.set(rk.role, fRole);
      }
      for (const key of metrics) {
        const value = reading(t, key);
        if (!isNum(value)) continue;
        row.metrics[key] = add(row.metrics[key], value, at);
        sum[key] = (sum[key] ?? 0) + value;
        fRole.sum[key] = (fRole.sum[key] ?? 0) + value;
      }
    }
    for (const fRole of frameRoles.values()) {
      const aggRole = roleAgg.get(fRole.role);
      if (!aggRole) continue;
      for (const key of metrics) {
        const value = fRole.sum[key];
        if (isNum(value))
          aggRole.metrics[key] = add(aggRole.metrics[key], value, at);
      }
    }
    for (const key of metrics) {
      const value = sum[key];
      if (isNum(value)) totals[key] = add(totals[key], value, at);
    }
    const m = frame.memory;
    if (
      m?.available &&
      !m.stale &&
      m.pid === pid &&
      inside(m.updated) &&
      m.updated <= at &&
      m.values
    ) {
      memory.set(m.updated, {
        at: m.updated,
        minor_faults: m.values.minor_faults,
        major_faults: m.values.major_faults,
      });
    }
    const r = frame.resources;
    let freshResource = false;
    if (
      r?.available &&
      !r.stale &&
      r.pid === pid &&
      r.session === session &&
      inside(r.updated) &&
      r.updated <= at &&
      !resources.has(r.updated)
    ) {
      freshResource = true;
      resources.add(r.updated);
      const values = {
        rss_bytes: r.memory?.rss,
        swap_bytes: r.memory?.swap,
        cgroup_throttled_pct: r.cgroup_limits?.cpu?.throttled_pct,
        cgroup_quota_us: r.cgroup_limits?.cpu?.quota_us,
        cgroup_period_us: r.cgroup_limits?.cpu?.period_us,
        cgroup_memory_max_bytes: r.cgroup_limits?.memory?.max,
        host_cpu_pressure_pct: r.pressure?.host?.cpu?.some?.pct,
        host_memory_pressure_pct: r.pressure?.host?.memory?.some?.pct,
        host_io_pressure_pct: r.pressure?.host?.io?.some?.pct,
        cgroup_cpu_pressure_pct: r.pressure?.cgroup?.cpu?.some?.pct,
        cgroup_memory_pressure_pct: r.pressure?.cgroup?.memory?.some?.pct,
        cgroup_io_pressure_pct: r.pressure?.cgroup?.io?.some?.pct,
        tcp_rx_queue: r.sockets?.tcp?.rx_queue,
        tcp_tx_queue: r.sockets?.tcp?.tx_queue,
        storage_read_bps: r.io?.read_bps,
        storage_write_bps: r.io?.write_bps,
      };
      for (const [key, value] of Object.entries(values))
        if (isNum(value)) context[key] = add(context[key], value, at);
    }
    if (window) {
      snapshotSeries.push({
        elapsed_s: at - window.start,
        cpu_pct: sum.cpu_pct ?? null,
        user_pct: sum.user_pct ?? null,
        system_pct: sum.system_pct ?? null,
        run_delay_pct: sum.run_delay_pct ?? null,
        read_bps: sum.read_bps ?? null,
        write_bps: sum.write_bps ?? null,
        rss_bytes: freshResource ? (r?.memory?.rss ?? null) : null,
        cgroup_throttled_pct: freshResource
          ? (r?.cgroup_limits?.cpu?.throttled_pct ?? null)
          : null,
        host_cpu_pressure_pct: freshResource
          ? (r?.pressure?.host?.cpu?.some?.pct ?? null)
          : null,
        cgroup_cpu_pressure_pct: freshResource
          ? (r?.pressure?.cgroup?.cpu?.some?.pct ?? null)
          : null,
        host_memory_pressure_pct: freshResource
          ? (r?.pressure?.host?.memory?.some?.pct ?? null)
          : null,
        cgroup_memory_pressure_pct: freshResource
          ? (r?.pressure?.cgroup?.memory?.some?.pct ?? null)
          : null,
      });
    }
    // Whole-process findings need the same full view as replay. Filtering
    // the numeric samples first can leave just one stopped thread.
    for (const item of fleetAssessment(frame, at)?.findings ?? []) {
      if (item.level === "info") continue;
      const key = item.key ?? item.title;
      const previous = findings.get(key);
      if (!previous) {
        findings.set(key, {
          title: item.title,
          level: item.level,
          type: item.type,
          key: item.key,
          detail: item.detail,
          at,
          first_at: at,
          last_at: at,
          observations: 1,
          tid: item.action?.tid,
          magnitude: item.magnitude,
        });
      } else {
        previous.observations++;
        previous.first_at = Math.min(previous.first_at, at);
        previous.last_at = Math.max(previous.last_at, at);
        const betterLevel =
          LEVEL_ORDER.indexOf(item.level) < LEVEL_ORDER.indexOf(previous.level);
        const higherMag =
          item.level === previous.level &&
          isNum(item.magnitude) &&
          (!isNum(previous.magnitude) || item.magnitude > previous.magnitude);
        if (betterLevel || higherMag) {
          previous.title = item.title;
          previous.level = item.level;
          previous.detail = item.detail;
          previous.at = at;
          previous.tid = item.action?.tid;
          previous.magnitude = item.magnitude;
        }
      }
    }
  }

  const readings = [...memory.values()].sort((a, b) => a.at - b.at);
  const threads: ProfileThreadRow[] = Array.from(
    rows.values(),
    ({ states, waits, ...row }) => ({
      ...row,
      states: most(states),
      waits: most(waits),
    }),
  ).sort(
    (a, b) => (b.metrics.cpu_pct?.mean ?? -1) - (a.metrics.cpu_pct?.mean ?? -1),
  );
  const peaks = computePeaks(threads);
  const largestGap = window
    ? Math.max(
        first.recorded_at - window.start,
        window.end - last.recorded_at,
        ...frames
          .slice(1)
          .map(
            (frame, i) =>
              frame.recorded_at - (frames[i]?.recorded_at ?? frame.recorded_at),
          ),
      )
    : null;
  const minorFaults = counter(readings, "minor_faults");
  const majorFaults = counter(readings, "major_faults");
  const rollups = emptyRollupCoverage();
  const coverage = buildCoverage({
    window,
    frames: frames.length,
    largestGap,
    first: first.recorded_at,
    last: last.recorded_at,
    rollups,
    resourceHistoryAvailable: false,
    resourceReadings: resources.size,
    resourceTruncated: false,
    pipeline: null,
    minorFaults,
    majorFaults,
    unknownGeneration,
    unknownSwitchSource: unknownSwitches,
    skippedThreadSamples: skippedThreads,
    peakLoss,
    hasFallbackSwitches: totals.voluntary_switches_per_s !== undefined,
    hasRunDelay: totals.run_delay_pct !== undefined,
  });

  const roleMean = (
    stat: Stat | undefined,
    totalStat: Stat | undefined,
  ): number | null => {
    if (!stat || stat.n <= 0) return null;
    const denom = Math.max(stat.n, totalStat?.n ?? stat.n);
    return (stat.mean * stat.n) / denom;
  };
  const groups: SavedGroupMetricRow[] = Array.from(roleAgg.values(), (g) => ({
    role: g.role,
    group: g.group,
    family: g.family,
    thread_lifetimes: g.lifetimes.size,
    cpu_pct: roleMean(g.metrics.cpu_pct, totals.cpu_pct),
    run_delay_pct: roleMean(g.metrics.run_delay_pct, totals.run_delay_pct),
    timeslices_per_s: roleMean(
      g.metrics.timeslices_per_s,
      totals.timeslices_per_s,
    ),
    voluntary_switches_per_s: roleMean(
      g.metrics.voluntary_switches_per_s,
      totals.voluntary_switches_per_s,
    ),
    major_faults_per_s: roleMean(
      g.metrics.major_faults_per_s,
      totals.major_faults_per_s,
    ),
    read_bps: roleMean(g.metrics.read_bps, totals.read_bps),
    write_bps: roleMean(g.metrics.write_bps, totals.write_bps),
  })).sort((a, b) => (b.cpu_pct ?? -1) - (a.cpu_pct ?? -1));

  return {
    session: session ?? "",
    pid,
    process_start: null as number | null,
    started_at: startedAt,
    executable,
    command,
    first: first.recorded_at,
    last: last.recorded_at,
    frames: frames.length,
    largest_observation_gap_s: largestGap,
    recording_interval_s: last.recording_interval_s ?? null,
    memory_interval_s: last.memory?.interval_s ?? null,
    resource_interval_s: last.resources?.interval_s ?? null,
    cpus_allowed:
      last.process?.session === session
        ? (last.process?.cpus_allowed ?? null)
        : null,
    sample_interval_ms: last.health.sample_interval_ms ?? null,
    peak_packet_loss_pct: peakLoss,
    skipped_thread_samples: skippedThreads,
    unknown_generation: unknownGeneration,
    unknown_switch_source: unknownSwitches,
    resource_readings: resources.size,
    active_threads_mean:
      activeThreadsN > 0 ? activeThreadsSum / activeThreadsN : null,
    context,
    minor_faults: minorFaults,
    major_faults: majorFaults,
    observed_thread_sums: totals,
    peaks,
    findings: [...findings.values()].sort(
      (a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level),
    ) as ProfileFinding[],
    threads,
    groups,
    series: snapshotSeries,
    pipeline: null as SavedPipelineSummary | null,
    rollups,
    coverage,
  };
}

function computePeaks(threads: readonly ProfileThreadRow[]) {
  return metrics.flatMap((metric) => {
    let peak:
      | {
          metric: Metric;
          tid: number;
          generation: number | null;
          name: string;
          value: number;
          at: number;
        }
      | undefined;
    for (const t of threads) {
      const stat = t.metrics[metric];
      if (stat && (!peak || stat.peak > peak.value))
        peak = {
          metric,
          tid: t.tid,
          generation: t.generation,
          name: t.name,
          value: stat.peak,
          at: stat.at,
        };
    }
    return peak ? [peak] : [];
  });
}

export type ProfileRun = ReturnType<typeof summarize>;

export function profile(frames: Frame[], window?: ProfileWindow) {
  const groups = new Map<string, Frame[]>();
  let skipped = 0;
  for (const frame of frames) {
    const h = frame.health;
    if (!h.session || !h.pid || h.sampler_silent || h.target_absent) {
      skipped++;
      continue;
    }
    const id = JSON.stringify([h.session, h.pid]);
    const group = groups.get(id) ?? [];
    group.push(frame);
    groups.set(id, group);
  }
  return {
    window,
    recordings: frames.length,
    skipped,
    runs: Array.from(groups.values(), (group) => summarize(group, window)),
  };
}

export type Profile = ReturnType<typeof profile>;

// Inspect the entire span, including its last recording, even when it exceeds
// the request budget. 'previous' is strictly before the exclusive slot end.
export async function recordedProfile(
  window: ProfileWindow,
  get: (path: string) => Promise<unknown>,
  concurrency: 1 | 4 = 4,
) {
  const { start, end } = window;
  const slots = Math.max(1, Math.min(64, Math.ceil((end - start) * 2)));
  const frames = new Map<number, Frame>();
  let cursor = 0;
  async function worker() {
    while (cursor < slots) {
      const slot = ++cursor;
      const at = slot === slots ? end : start + ((end - start) * slot) / slots;
      const { snapshot } = parseReplay(
        await get(`/api/replay?direction=previous&at=${String(at)}`),
      );
      if (
        snapshot &&
        snapshot.recorded_at >= start &&
        snapshot.recorded_at < end
      )
        frames.set(snapshot.recorded_at, snapshot);
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(slots, concurrency) }, worker),
    );
  } catch (error) {
    cursor = slots;
    throw error;
  }
  return profile(
    [...frames.values()].sort((a, b) => a.recorded_at - b.recorded_at),
    window,
  );
}

function parseResourceHistoryRows(raw: unknown): {
  rows: readonly ResourceRow[];
  truncated: boolean;
  readError: boolean;
} | null {
  if (!object(raw) || !Array.isArray(raw.rows)) return null;
  const rows = raw.rows.filter(
    (r): r is ResourceRow => object(r) && isNum(r.ts) && isNum(r.pid),
  );
  return {
    rows,
    truncated: raw.truncated === true,
    readError: raw.read_error === true,
  };
}

function toSavedPipeline(history: PipelineHistory): SavedPipelineSummary {
  return {
    pipeline_name: history.pipeline_name,
    ring_drops: history.ring_drops,
    truncated: history.truncated,
    bucket_edges: history.bucket_edges,
    stages: history.stages.map((s) => ({
      id: s.id,
      name: s.name,
      enqueued: s.enqueued,
      exited: s.exited,
      dropped: s.dropped,
      rate_hz: s.rate_hz,
      sla_ns: s.sla_ns,
      sla_breaches: s.sla_breaches,
      max_queue_depth: s.max_queue_depth,
      wait: s.wait,
      svc: s.svc,
    })),
  };
}

function buildRollupRun(
  rs: RollupSessionSummary,
  window: ProfileWindow,
  rollupResponse: RollupSummaryResponse,
): ProfileRun {
  const threads: ProfileThreadRow[] = rs.threads.map((t) => ({
    tid: t.tid,
    generation: t.generation,
    name: t.name,
    group: t.group || "ungrouped",
    first: t.first_ts,
    last: t.last_ts,
    observations: t.valid_rows + t.invalid_rows,
    source: "rollup",
    short_lived: t.short_lived,
    valid_rows: t.valid_rows,
    invalid_rows: t.invalid_rows,
    metrics: { ...t.metrics },
    states: t.states.map((s) => ({ ...s })),
    waits: [],
  }));
  const rollups: ProfileRollupCoverage = {
    available: true,
    window_s: rs.window_s,
    observed_timestamps: rs.observed_timestamps,
    observed_duration_s: rs.observed_duration_s,
    excluded_transition_timestamps: rs.excluded_transition_timestamps,
    valid_rows: rs.valid_rows,
    invalid_rows: rs.invalid_rows,
    samples: rs.samples,
    expected_samples: rs.expected_samples,
    missing_samples: rs.missing_samples,
    observed_sample_ratio:
      rs.expected_samples > 0
        ? Math.min(1, rs.samples / rs.expected_samples)
        : null,
    thread_lifetimes_total: rs.thread_lifetimes_total,
    short_lived_threads: rs.short_lived_threads,
    threads_truncated: rs.threads_truncated,
    discovery_capped: rs.discovery_capped,
    truncated: rollupResponse.truncated,
    read_error: rollupResponse.read_error,
    timeslices_total: rs.timeslices_total,
    voluntary_switches_total: rs.voluntary_switches_total,
    major_faults_total: rs.major_faults_total,
    totals: { ...rs.totals },
  };
  const first = rs.first_ts ?? window.start;
  const last = rs.last_ts ?? first;
  const series: SavedOverlayPoint[] = rs.series.map((pt) => ({
    elapsed_s: pt.elapsed_s,
    cpu_pct: pt.cpu_pct,
    user_pct: pt.user_pct,
    system_pct: pt.system_pct,
    run_delay_pct: pt.run_delay_pct,
    read_bps: pt.read_bps,
    write_bps: pt.write_bps,
  }));
  const activeThreadsMean =
    rs.series.length > 0
      ? rs.series.reduce((sum, pt) => sum + pt.max_active_threads, 0) /
        rs.series.length
      : null;
  const coverage = buildCoverage({
    window,
    frames: 0,
    largestGap: null,
    first,
    last,
    rollups,
    resourceHistoryAvailable: false,
    resourceReadings: 0,
    resourceTruncated: false,
    pipeline: null,
    minorFaults: null,
    majorFaults: null,
    unknownGeneration: 0,
    unknownSwitchSource: 0,
    skippedThreadSamples: 0,
    peakLoss: null,
    hasFallbackSwitches: rs.voluntary_switches_total > 0,
    hasRunDelay: rs.totals.run_delay_pct !== undefined,
  });
  return {
    session: rs.session,
    pid: rs.pid,
    process_start: rs.process_start > 0 ? rs.process_start : null,
    started_at: null,
    executable: null,
    command: null,
    first,
    last,
    frames: 0,
    largest_observation_gap_s: null,
    recording_interval_s: null,
    memory_interval_s: null,
    resource_interval_s: null,
    cpus_allowed: null,
    sample_interval_ms: null,
    peak_packet_loss_pct: null,
    skipped_thread_samples: 0,
    unknown_generation: 0,
    unknown_switch_source: 0,
    resource_readings: 0,
    active_threads_mean: activeThreadsMean,
    context: {},
    minor_faults: null,
    major_faults: null,
    observed_thread_sums: { ...rs.totals },
    peaks: computePeaks(threads),
    findings: [],
    threads,
    groups: groupsFromRollups(rs.groups),
    series,
    pipeline: null,
    rollups,
    coverage,
  };
}

function mergeRollupIntoRun(
  run: ProfileRun,
  rs: RollupSessionSummary,
  rollupResponse: RollupSummaryResponse,
  window: ProfileWindow,
): ProfileRun {
  const byKey = new Map<string, ProfileThreadRow>();
  for (const t of run.threads) {
    const key =
      t.generation !== null
        ? `${String(t.tid)}:${String(t.generation)}`
        : `${String(t.tid)}:null:${String(t.first)}`;
    byKey.set(key, {
      ...t,
      metrics: { ...t.metrics },
      states: t.states.map((s) => ({ ...s })),
      waits: t.waits.map((w) => ({ ...w })),
    });
  }
  for (const rt of rs.threads) {
    const key = `${String(rt.tid)}:${String(rt.generation)}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.source = "replay+rollup";
      existing.first = Math.min(existing.first, rt.first_ts);
      existing.last = Math.max(existing.last, rt.last_ts);
      if (rt.group && rt.group !== "ungrouped") existing.group = rt.group;
      existing.valid_rows = rt.valid_rows;
      existing.invalid_rows = rt.invalid_rows;
      // Prefer full-window rollup statistics over sparse replay samples when
      // valid rollup rows exist; retain replay metrics when rollups lack them.
      for (const m of metrics) {
        const rStat = rt.metrics[m];
        if (rStat) existing.metrics[m] = { ...rStat };
      }
      if (existing.states.length === 0 && rt.states.length > 0)
        existing.states = rt.states.map((s) => ({ ...s }));
    } else {
      byKey.set(key, {
        tid: rt.tid,
        generation: rt.generation,
        name: rt.name,
        group: rt.group || "ungrouped",
        first: rt.first_ts,
        last: rt.last_ts,
        observations: rt.valid_rows + rt.invalid_rows,
        source: "rollup",
        short_lived: rt.short_lived,
        valid_rows: rt.valid_rows,
        invalid_rows: rt.invalid_rows,
        metrics: { ...rt.metrics },
        states: rt.states.map((s) => ({ ...s })),
        waits: [],
      });
    }
  }
  const mergedThreads = [...byKey.values()].sort(
    (a, b) =>
      (b.metrics.cpu_pct?.mean ?? -1) - (a.metrics.cpu_pct?.mean ?? -1) ||
      b.observations - a.observations,
  );
  const rollups: ProfileRollupCoverage = {
    available: true,
    window_s: rs.window_s,
    observed_timestamps: rs.observed_timestamps,
    observed_duration_s: rs.observed_duration_s,
    excluded_transition_timestamps: rs.excluded_transition_timestamps,
    valid_rows: rs.valid_rows,
    invalid_rows: rs.invalid_rows,
    samples: rs.samples,
    expected_samples: rs.expected_samples,
    missing_samples: rs.missing_samples,
    observed_sample_ratio:
      rs.expected_samples > 0
        ? Math.min(1, rs.samples / rs.expected_samples)
        : null,
    thread_lifetimes_total: rs.thread_lifetimes_total,
    short_lived_threads: rs.short_lived_threads,
    threads_truncated: rs.threads_truncated,
    discovery_capped: rs.discovery_capped,
    truncated: rollupResponse.truncated,
    read_error: rollupResponse.read_error,
    timeslices_total: rs.timeslices_total,
    voluntary_switches_total: rs.voluntary_switches_total,
    major_faults_total: rs.major_faults_total,
    totals: { ...rs.totals },
  };
  const totals: Stats = { ...run.observed_thread_sums };
  for (const m of metrics) {
    const rStat = rs.totals[m];
    if (rStat) totals[m] = { ...rStat };
  }
  const series: SavedOverlayPoint[] =
    rs.series.length > 0
      ? rs.series.map((pt) => ({
          elapsed_s: pt.elapsed_s,
          cpu_pct: pt.cpu_pct,
          user_pct: pt.user_pct,
          system_pct: pt.system_pct,
          run_delay_pct: pt.run_delay_pct,
          read_bps: pt.read_bps,
          write_bps: pt.write_bps,
        }))
      : run.series;
  const activeThreadsMean =
    rs.series.length > 0
      ? rs.series.reduce((sum, pt) => sum + pt.max_active_threads, 0) /
        rs.series.length
      : run.active_threads_mean;
  const first =
    rs.first_ts !== null ? Math.min(run.first, rs.first_ts) : run.first;
  const last = rs.last_ts !== null ? Math.max(run.last, rs.last_ts) : run.last;
  return {
    ...run,
    process_start: rs.process_start > 0 ? rs.process_start : run.process_start,
    first,
    last,
    active_threads_mean: activeThreadsMean,
    observed_thread_sums: totals,
    peaks: computePeaks(mergedThreads),
    threads: mergedThreads,
    groups: rs.groups.length > 0 ? groupsFromRollups(rs.groups) : run.groups,
    series,
    rollups,
    coverage: buildCoverage({
      window,
      frames: run.frames,
      largestGap: run.largest_observation_gap_s,
      first,
      last,
      rollups,
      resourceHistoryAvailable: run.coverage.resource_history_available,
      resourceReadings: run.resource_readings,
      resourceTruncated: run.coverage.resource_truncated,
      pipeline: run.pipeline,
      minorFaults: run.minor_faults,
      majorFaults: run.major_faults,
      unknownGeneration: run.unknown_generation,
      unknownSwitchSource: run.unknown_switch_source,
      skippedThreadSamples: run.skipped_thread_samples,
      peakLoss: run.peak_packet_loss_pct,
      hasFallbackSwitches:
        totals.voluntary_switches_per_s !== undefined ||
        rs.voluntary_switches_total > 0,
      hasRunDelay: totals.run_delay_pct !== undefined,
    }),
  };
}

function mergeResourcesAndPipeline(
  run: ProfileRun,
  window: ProfileWindow,
  resourceRows: readonly ResourceRow[] | null,
  resourceTruncated: boolean,
  pipelineHistory: PipelineHistory | null,
): ProfileRun {
  const context: Record<string, Stat> = { ...run.context };
  let resourceReadings = run.resource_readings;
  let resourceHistoryAvailable = false;
  const series = run.series.map((pt) => ({ ...pt }));

  if (resourceRows && resourceRows.length > 0) {
    const matching = resourceRows.filter(
      (r) =>
        r.pid === run.pid &&
        r.ts >= Math.max(window.start, run.first - 5) &&
        r.ts <= Math.min(window.end, run.last + 5),
    );
    if (matching.length > 0) {
      resourceHistoryAvailable = true;
      resourceReadings = Math.max(resourceReadings, matching.length);
      const historyContext: Record<string, Stat> = {};
      for (const row of matching) {
        const mapped: Record<string, number | null | undefined> = {
          rss_bytes: row.rss_bytes,
          host_cpu_pressure_pct: row.host_cpu_some_pct,
          host_memory_pressure_pct: row.host_memory_some_pct,
          host_io_pressure_pct: row.host_io_some_pct,
          cgroup_cpu_pressure_pct: row.cgroup_cpu_some_pct,
          cgroup_memory_pressure_pct: row.cgroup_memory_some_pct,
          cgroup_io_pressure_pct: row.cgroup_io_some_pct,
          tcp_rx_queue: row.rx_queue_bytes,
          tcp_tx_queue: row.tx_queue_bytes,
          storage_read_bps: row.read_bps,
          storage_write_bps: row.write_bps,
        };
        for (const [key, value] of Object.entries(mapped))
          if (isNum(value))
            historyContext[key] = add(historyContext[key], value, row.ts);
      }
      for (const [key, stat] of Object.entries(historyContext))
        context[key] = stat;
      // Align resource points into the elapsed-time overlay series.
      if (series.length === 0) {
        const step = Math.max(1, Math.ceil(matching.length / 120));
        for (let i = 0; i < matching.length; i += step) {
          const row = matching[i];
          if (!row) continue;
          series.push({
            elapsed_s: row.ts - window.start,
            rss_bytes: row.rss_bytes ?? null,
            host_cpu_pressure_pct: row.host_cpu_some_pct ?? null,
            cgroup_cpu_pressure_pct: row.cgroup_cpu_some_pct ?? null,
            host_memory_pressure_pct: row.host_memory_some_pct ?? null,
            cgroup_memory_pressure_pct: row.cgroup_memory_some_pct ?? null,
          });
        }
      } else {
        for (const pt of series) {
          const ptTs = window.start + pt.elapsed_s;
          let nearest: ResourceRow | undefined;
          let bestDist = Infinity;
          for (const row of matching) {
            const d = Math.abs(row.ts - ptTs);
            if (d < bestDist) {
              bestDist = d;
              nearest = row;
            }
          }
          const maxDist = Math.max(15, (window.end - window.start) / 30);
          if (nearest && bestDist <= maxDist) {
            if (isNum(nearest.rss_bytes)) pt.rss_bytes = nearest.rss_bytes;
            if (isNum(nearest.host_cpu_some_pct))
              pt.host_cpu_pressure_pct = nearest.host_cpu_some_pct;
            if (isNum(nearest.cgroup_cpu_some_pct))
              pt.cgroup_cpu_pressure_pct = nearest.cgroup_cpu_some_pct;
            if (isNum(nearest.host_memory_some_pct))
              pt.host_memory_pressure_pct = nearest.host_memory_some_pct;
            if (isNum(nearest.cgroup_memory_some_pct))
              pt.cgroup_memory_pressure_pct = nearest.cgroup_memory_some_pct;
          }
        }
      }
    }
  }

  const savedPipeline = pipelineHistory
    ? toSavedPipeline(pipelineHistory)
    : null;
  if (
    pipelineHistory &&
    pipelineHistory.series.length > 0 &&
    series.length > 0
  ) {
    // Map total throughput and worst stage p99 into overlay points.
    const byTs = new Map<number, { rate: number; p99: number }>();
    for (const pt of pipelineHistory.series) {
      const cur = byTs.get(pt.ts) ?? { rate: 0, p99: 0 };
      cur.rate += pt.rate_hz;
      cur.p99 = Math.max(cur.p99, pt.wait_p99_ns + pt.svc_p99_ns);
      byTs.set(pt.ts, cur);
    }
    const pipePoints = [...byTs.entries()];
    for (const pt of series) {
      const ptTs = window.start + pt.elapsed_s;
      let best: { rate: number; p99: number } | undefined;
      let bestDist = Infinity;
      for (const [ts, val] of pipePoints) {
        const d = Math.abs(ts - ptTs);
        if (d < bestDist) {
          bestDist = d;
          best = val;
        }
      }
      if (best && bestDist <= Math.max(15, (window.end - window.start) / 30)) {
        pt.pipeline_rate_hz = best.rate;
        pt.pipeline_p99_ns = best.p99;
      }
    }
  }

  return {
    ...run,
    resource_readings: resourceReadings,
    context,
    series,
    pipeline: savedPipeline,
    coverage: buildCoverage({
      window,
      frames: run.frames,
      largestGap: run.largest_observation_gap_s,
      first: run.first,
      last: run.last,
      rollups: run.rollups,
      resourceHistoryAvailable,
      resourceReadings,
      resourceTruncated,
      pipeline: savedPipeline,
      minorFaults: run.minor_faults,
      majorFaults: run.major_faults,
      unknownGeneration: run.unknown_generation,
      unknownSwitchSource: run.unknown_switch_source,
      skippedThreadSamples: run.skipped_thread_samples,
      peakLoss: run.peak_packet_loss_pct,
      hasFallbackSwitches:
        run.observed_thread_sums.voluntary_switches_per_s !== undefined ||
        run.rollups.voluntary_switches_total > 0,
      hasRunDelay: run.observed_thread_sums.run_delay_pct !== undefined,
    }),
  };
}

export interface FullProfileOptions {
  readonly concurrency?: 1 | 4;
  readonly session?: string;
  readonly includePipeline?: boolean;
  readonly includeRollups?: boolean;
  readonly includeResources?: boolean;
}

/**
 * Full recorded profile combining stratified replay snapshots, bounded
 * full-window SQLite thread rollups (catching short-lived workers between
 * snapshots), full-window resource history, and optional pipeline histograms.
 * Gracefully falls back when an endpoint is unavailable on an older collector.
 */
export async function fullRecordedProfile(
  window: ProfileWindow,
  get: (path: string) => Promise<unknown>,
  options: FullProfileOptions = {},
): Promise<Profile> {
  const {
    concurrency = 4,
    session,
    includePipeline = true,
    includeRollups = true,
    includeResources = true,
  } = options;
  const bestEffort = async (path: string): Promise<unknown> => {
    try {
      return await get(path);
    } catch {
      return null;
    }
  };
  const rollupParams = new URLSearchParams({
    start: String(window.start),
    end: String(window.end),
    limit: "200",
    buckets: "120",
  });
  if (session) rollupParams.set("session", session);

  const resourceParams = new URLSearchParams({
    start: String(window.start),
    end: String(window.end),
  });
  const pipelineParams = new URLSearchParams({
    start: String(window.start),
    end: String(window.end),
  });
  if (session) pipelineParams.set("session", session);

  let base: Profile;
  let rawRollups: unknown = null;
  let rawResources: unknown = null;
  let rawPipeline: unknown = null;
  if (concurrency === 1) {
    base = await recordedProfile(window, get, 1);
    if (includeRollups)
      rawRollups = await bestEffort(
        `/api/rollups/summary?${rollupParams.toString()}`,
      );
    if (includeResources)
      rawResources = await bestEffort(
        `/api/resources?${resourceParams.toString()}`,
      );
    if (includePipeline)
      rawPipeline = await bestEffort(
        `/api/pipeline/history?${pipelineParams.toString()}`,
      );
  } else {
    [base, rawRollups, rawResources, rawPipeline] = await Promise.all([
      recordedProfile(window, get, concurrency),
      includeRollups
        ? bestEffort(`/api/rollups/summary?${rollupParams.toString()}`)
        : Promise.resolve(null),
      includeResources
        ? bestEffort(`/api/resources?${resourceParams.toString()}`)
        : Promise.resolve(null),
      includePipeline
        ? bestEffort(`/api/pipeline/history?${pipelineParams.toString()}`)
        : Promise.resolve(null),
    ]);
  }

  const rollupSummary = parseRollupSummary(rawRollups);
  const resourceHistory = parseResourceHistoryRows(rawResources);
  const pipelineHistory = parsePipelineHistory(rawPipeline);

  // Count distinct sessions BEFORE applying the optional `session` filter so
  // an unfiltered multi-session pipeline reply from an older collector can
  // never be attached to one filtered run.
  const unfilteredSessions = new Set<string>([
    ...base.runs.map((r) => r.session),
    ...(rollupSummary?.sessions.map((s) => s.session) ?? []),
  ]);

  const runsBySession = new Map<string, ProfileRun>();
  for (const run of base.runs) {
    if (session && run.session !== session) continue;
    runsBySession.set(run.session, run);
  }
  if (rollupSummary) {
    for (const rs of rollupSummary.sessions) {
      if (session && rs.session !== session) continue;
      const existing = runsBySession.get(rs.session);
      if (existing) {
        runsBySession.set(
          rs.session,
          mergeRollupIntoRun(existing, rs, rollupSummary, window),
        );
      } else {
        runsBySession.set(
          rs.session,
          buildRollupRun(rs, window, rollupSummary),
        );
      }
    }
  }

  // Attach pipeline history only when it is provably scoped to this single
  // session (either the unfiltered window has one session, or the collector
  // echoed back the matching session filter).
  const safePipelineFor = (runSession: string): PipelineHistory | null => {
    if (!pipelineHistory) return null;
    if (pipelineHistory.session === runSession) return pipelineHistory;
    if (unfilteredSessions.size === 1 && runsBySession.size === 1)
      return pipelineHistory;
    return null;
  };
  const runs = [...runsBySession.values()]
    .map((run) =>
      mergeResourcesAndPipeline(
        run,
        window,
        resourceHistory?.rows ?? null,
        resourceHistory?.truncated ?? false,
        safePipelineFor(run.session),
      ),
    )
    .sort((a, b) => a.first - b.first);

  return {
    window,
    recordings: base.recordings,
    skipped: base.skipped,
    runs,
  };
}
