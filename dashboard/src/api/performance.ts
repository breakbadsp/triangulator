import { object } from "./replay";
import type { PipelineHistogram, BucketEdge } from "./pipeline";

export interface SessionExitSummary {
  readonly ended_at: number;
  readonly name: string;
  readonly reason: string;
}

export interface SessionRecord {
  readonly session: string;
  readonly host: string;
  readonly target: string;
  readonly target_key: string;
  readonly pid: number;
  readonly process_start: number;
  readonly first_seen: number | null;
  readonly first_ts: number | null;
  readonly last_ts: number | null;
  readonly detail_truncated?: boolean;
  readonly rollup_rows: number | null;
  readonly valid_rollups: number | null;
  readonly invalid_rollups: number | null;
  readonly samples: number;
  readonly expected_samples: number;
  readonly thread_lifetimes: number | null;
  readonly resource_samples: number;
  readonly peak_rss_bytes: number | null;
  readonly has_pipeline: boolean | null;
  readonly exit: SessionExitSummary | null;
}

export interface SessionsResponse {
  readonly sessions: readonly SessionRecord[];
  readonly window_s: number;
  readonly truncated: boolean;
  readonly read_error: boolean;
}

export interface ReconnectGap {
  readonly from_session: string;
  readonly to_session: string;
  readonly start: number;
  readonly end: number;
  readonly gap_s: number;
}

/**
 * One OS process lifetime grouped by (host, target, pid, process_start).
 * Multiple sessions share a lifetime when the sampler reconnected without
 * the process restarting; a restarted process with a reused PID has a
 * different process_start and stays separate.
 */
export interface ProcessLifetime {
  readonly id: string;
  readonly host: string;
  readonly target: string;
  readonly target_key: string;
  readonly pid: number;
  readonly process_start: number;
  readonly sessions: readonly SessionRecord[];
  readonly first_ts: number | null;
  readonly last_ts: number | null;
  readonly detail_truncated: boolean;
  readonly rollup_rows: number | null;
  readonly valid_rollups: number | null;
  readonly invalid_rollups: number | null;
  readonly thread_lifetimes: number | null;
  readonly resource_samples: number;
  readonly peak_rss_bytes: number | null;
  readonly has_pipeline: boolean | null;
  readonly exit: SessionExitSummary | null;
  readonly reconnect_gaps: readonly ReconnectGap[];
  readonly boundary_uncertain: boolean;
}

export interface RollupStat {
  readonly mean: number;
  readonly peak: number;
  readonly at: number;
  readonly n: number;
}

export type RollupMetricsMap = Partial<
  Record<
    | "cpu_pct"
    | "user_pct"
    | "system_pct"
    | "run_delay_pct"
    | "timeslices_per_s"
    | "voluntary_switches_per_s"
    | "major_faults_per_s"
    | "read_bps"
    | "write_bps",
    RollupStat
  >
>;

export interface RollupThreadSummary {
  readonly tid: number;
  readonly generation: number;
  readonly name: string;
  readonly group: string;
  readonly first_ts: number;
  readonly last_ts: number;
  readonly valid_rows: number;
  readonly invalid_rows: number;
  readonly short_lived: boolean;
  readonly samples: number;
  readonly expected_samples: number;
  readonly timeslices_total: number;
  readonly voluntary_switches_total: number;
  readonly major_faults_total: number;
  readonly states: readonly { readonly name: string; readonly n: number }[];
  readonly metrics: RollupMetricsMap;
}

export interface RollupGroupSummary {
  readonly role?: string;
  readonly group: string;
  readonly family?: string;
  readonly thread_lifetimes: number;
  readonly valid_rows: number;
  readonly invalid_rows: number;
  readonly timeslices_total: number;
  readonly voluntary_switches_total: number;
  readonly major_faults_total: number;
  readonly metrics: RollupMetricsMap;
}

export interface RollupSeriesPoint {
  readonly ts: number;
  readonly elapsed_s: number;
  readonly bucket_s: number;
  readonly valid_timestamps: number;
  readonly valid_rows: number;
  readonly invalid_rows: number;
  readonly max_active_threads: number;
  readonly cpu_pct: number | null;
  readonly user_pct: number | null;
  readonly system_pct: number | null;
  readonly run_delay_pct: number | null;
  readonly read_bps: number | null;
  readonly write_bps: number | null;
  readonly timeslices_delta: number;
  readonly voluntary_switches_delta: number;
  readonly major_faults_delta: number;
}

export interface RollupSessionSummary {
  readonly session: string;
  readonly host: string;
  readonly target: string;
  readonly pid: number;
  readonly process_start: number;
  readonly first_ts: number | null;
  readonly last_ts: number | null;
  readonly window_s: number;
  readonly observed_timestamps: number;
  readonly observed_duration_s: number;
  readonly excluded_transition_timestamps: number;
  readonly valid_rows: number;
  readonly invalid_rows: number;
  readonly samples: number;
  readonly expected_samples: number;
  readonly missing_samples: number;
  readonly timeslices_total: number;
  readonly voluntary_switches_total: number;
  readonly major_faults_total: number;
  readonly thread_lifetimes_total: number;
  readonly thread_lifetimes_returned: number;
  readonly short_lived_threads: number;
  readonly threads_truncated: boolean;
  readonly discovery_capped: boolean;
  readonly totals: RollupMetricsMap;
  readonly groups: readonly RollupGroupSummary[];
  readonly series: readonly RollupSeriesPoint[];
  readonly threads: readonly RollupThreadSummary[];
}

export interface RollupSummaryResponse {
  readonly start: number;
  readonly end: number;
  readonly window_s: number;
  readonly bucket_s: number;
  readonly rows_read: number;
  readonly truncated: boolean;
  readonly read_error: boolean;
  readonly sessions: readonly RollupSessionSummary[];
}

export type GoalMetric =
  "latency" | "throughput" | "cpu_cost" | "memory" | "general";

export type TestMode = "fixed_duration" | "fixed_work";

export interface RunPhases {
  readonly startup_end?: number | null;
  readonly warmup_end?: number | null;
  readonly measured_start: number;
  readonly measured_end: number;
  readonly shutdown_start?: number | null;
}

export interface RunUserContext {
  readonly build_label?: string | null;
  readonly workload?: string | null;
  readonly goal: GoalMetric;
  readonly test_mode: TestMode | null;
  readonly concurrency?: number | null;
  readonly offered_load?: string | null;
  readonly work_completed?: number | null;
  readonly work_unit?: string | null;
  readonly errors?: number | null;
  readonly phases?: RunPhases | null;
}

export interface SavedBaselineIdentity {
  readonly host: string;
  readonly target: string;
  readonly session: string;
  readonly pid: number;
  readonly process_start: number | null;
  readonly started_at: number | null;
  readonly executable: string | null;
  readonly command: string | null;
  readonly cpus_allowed: string | null;
  readonly cgroup_quota_us: number | null;
  readonly cgroup_period_us: number | null;
  readonly cgroup_memory_max_bytes: number | null;
}

export interface SavedBaselineWindow {
  readonly start: number;
  readonly end: number;
  readonly observed_first: number | null;
  readonly observed_last: number | null;
  readonly duration_s: number;
  readonly observed_duration_s: number;
  readonly straddles_start: boolean;
  readonly straddles_end: boolean;
}

export interface SavedOverlayPoint {
  readonly elapsed_s: number;
  readonly cpu_pct?: number | null;
  readonly user_pct?: number | null;
  readonly system_pct?: number | null;
  readonly run_delay_pct?: number | null;
  readonly read_bps?: number | null;
  readonly write_bps?: number | null;
  readonly rss_bytes?: number | null;
  readonly cgroup_throttled_pct?: number | null;
  readonly host_cpu_pressure_pct?: number | null;
  readonly cgroup_cpu_pressure_pct?: number | null;
  readonly host_memory_pressure_pct?: number | null;
  readonly cgroup_memory_pressure_pct?: number | null;
  readonly pipeline_rate_hz?: number | null;
  readonly pipeline_p99_ns?: number | null;
}

export interface SavedPipelineStage {
  readonly id: number;
  readonly name: string;
  readonly enqueued: number;
  readonly exited: number;
  readonly dropped: number;
  readonly rate_hz: number;
  readonly sla_ns: number;
  readonly sla_breaches: number;
  readonly max_queue_depth: number;
  readonly wait: PipelineHistogram;
  readonly svc: PipelineHistogram;
}

export interface SavedPipelineSummary {
  readonly pipeline_name: string;
  readonly ring_drops: number;
  readonly truncated: boolean;
  readonly bucket_edges: readonly BucketEdge[];
  readonly stages: readonly SavedPipelineStage[];
}

export interface SavedGroupMetricRow {
  readonly role: string;
  readonly group: string;
  readonly family: string;
  readonly thread_lifetimes: number;
  readonly cpu_pct: number | null;
  readonly run_delay_pct: number | null;
  readonly timeslices_per_s: number | null;
  readonly voluntary_switches_per_s: number | null;
  readonly major_faults_per_s: number | null;
  readonly read_bps: number | null;
  readonly write_bps: number | null;
}

export interface SavedBaselineMetrics {
  readonly cpu_pct: number | null;
  readonly user_pct: number | null;
  readonly system_pct: number | null;
  readonly run_delay_pct: number | null;
  readonly timeslices_per_s: number | null;
  readonly voluntary_switches_per_s: number | null;
  readonly major_faults_per_s: number | null;
  readonly read_bps: number | null;
  readonly write_bps: number | null;
  readonly total_cpu_s: number | null;
  readonly total_switches: number | null;
  readonly total_voluntary_switches: number | null;
  readonly total_major_faults: number | null;
  readonly total_minor_faults: number | null;
  readonly total_read_bytes: number | null;
  readonly total_write_bytes: number | null;
  readonly process_minor_faults_per_s: number | null;
  readonly process_major_faults_per_s: number | null;
  readonly peak_rss_bytes: number | null;
  readonly mean_rss_bytes: number | null;
  readonly peak_swap_bytes: number | null;
  readonly cgroup_throttled_pct: number | null;
  readonly host_cpu_pressure_pct: number | null;
  readonly host_memory_pressure_pct: number | null;
  readonly host_io_pressure_pct: number | null;
  readonly cgroup_cpu_pressure_pct: number | null;
  readonly cgroup_memory_pressure_pct: number | null;
  readonly cgroup_io_pressure_pct: number | null;
  readonly tcp_rx_queue_peak: number | null;
  readonly tcp_tx_queue_peak: number | null;
  readonly storage_read_bps: number | null;
  readonly storage_write_bps: number | null;
  readonly active_threads_mean: number | null;
  readonly thread_lifetimes: number;
  readonly weighting: "rollup_time_weighted" | "snapshot_equal_weight";
  readonly switch_source:
    "schedstat" | "voluntary_fallback" | "mixed" | "unknown";
}

export interface SavedBaselineCoverage {
  readonly replay_snapshots: number;
  readonly largest_observation_gap_s: number | null;
  readonly rollup_valid_rows: number;
  readonly rollup_invalid_rows: number;
  readonly rollup_missing_samples: number;
  readonly rollup_truncated: boolean;
  readonly short_lived_threads: number;
  readonly resource_readings: number;
  readonly resource_truncated: boolean;
  readonly peak_packet_loss_pct: number | null;
  readonly pipeline_ring_drops: number;
  readonly unknowns: readonly string[];
}

export interface SavedBaselineSummary {
  readonly id: string;
  readonly schema_version: number;
  readonly created_at: number;
  readonly name: string;
  readonly target_key: string;
  readonly identity: SavedBaselineIdentity;
  readonly window: SavedBaselineWindow;
  readonly user_context: RunUserContext;
  readonly metrics: SavedBaselineMetrics;
  readonly coverage: SavedBaselineCoverage;
  readonly findings_summary?: readonly {
    readonly title: string;
    readonly level: string;
    readonly category?: string;
    readonly at?: number;
  }[];
}

export interface SavedBaseline extends SavedBaselineSummary {
  readonly groups: readonly SavedGroupMetricRow[];
  readonly series: readonly SavedOverlayPoint[];
  readonly pipeline: SavedPipelineSummary | null;
}

export interface BaselinesListResponse {
  readonly baselines: readonly SavedBaselineSummary[];
  readonly max_baselines: number;
  readonly max_bytes: number;
  readonly read_errors: number;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const numOrNull = (value: unknown): number | null =>
  finite(value) ? value : null;

const numOr = (value: unknown, fallback: number): number =>
  finite(value) ? value : fallback;

const strOr = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const strOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

function parseRollupStat(raw: unknown): RollupStat | undefined {
  if (
    !object(raw) ||
    !finite(raw.mean) ||
    !finite(raw.peak) ||
    !finite(raw.at) ||
    !finite(raw.n)
  )
    return undefined;
  return { mean: raw.mean, peak: raw.peak, at: raw.at, n: raw.n };
}

const ROLLUP_METRIC_KEYS = [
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

function parseMetricsMap(raw: unknown): RollupMetricsMap {
  if (!object(raw)) return {};
  const out: RollupMetricsMap = {};
  for (const key of ROLLUP_METRIC_KEYS) {
    const stat = parseRollupStat(raw[key]);
    if (stat) out[key] = stat;
  }
  return out;
}

export function parseSessions(raw: unknown): SessionsResponse | null {
  if (!object(raw) || !Array.isArray(raw.sessions)) return null;
  const sessions: SessionRecord[] = [];
  for (const item of raw.sessions) {
    if (!object(item) || typeof item.session !== "string" || !item.session)
      continue;
    const rawExit = item.exit;
    const exit: SessionExitSummary | null =
      object(rawExit) &&
      finite(rawExit.ended_at) &&
      typeof rawExit.reason === "string"
        ? {
            ended_at: rawExit.ended_at,
            name: strOr(rawExit.name),
            reason: rawExit.reason,
          }
        : null;
    sessions.push({
      session: item.session,
      host: strOr(item.host),
      target: strOr(item.target),
      target_key: strOr(item.target_key),
      pid: numOr(item.pid, 0),
      process_start: numOr(item.process_start, 0),
      first_seen: numOrNull(item.first_seen),
      first_ts: numOrNull(item.first_ts),
      last_ts: numOrNull(item.last_ts),
      detail_truncated: item.detail_truncated === true,
      rollup_rows: numOrNull(item.rollup_rows),
      valid_rollups: numOrNull(item.valid_rollups),
      invalid_rollups: numOrNull(item.invalid_rollups),
      samples: numOr(item.samples, 0),
      expected_samples: numOr(item.expected_samples, 0),
      thread_lifetimes: numOrNull(item.thread_lifetimes),
      resource_samples: numOr(item.resource_samples, 0),
      peak_rss_bytes: numOrNull(item.peak_rss_bytes),
      has_pipeline:
        typeof item.has_pipeline === "boolean" ? item.has_pipeline : null,
      exit,
    });
  }
  return {
    sessions,
    window_s: numOr(raw.window_s, 5),
    truncated: raw.truncated === true,
    read_error: raw.read_error === true,
  };
}

/**
 * Groups discovered sessions into distinct OS process lifetimes.
 * Sessions with the same (host, target, pid, process_start > 0) belong to
 * one process lifetime across a sampler reconnect; gaps between them are
 * marked explicitly.
 */
export function groupProcessLifetimes(
  sessions: readonly SessionRecord[],
): ProcessLifetime[] {
  const groups = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    const key =
      s.pid > 0 && s.process_start > 0
        ? JSON.stringify([s.host, s.target, s.pid, s.process_start])
        : JSON.stringify(["session", s.session]);
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }
  const lifetimes: ProcessLifetime[] = [];
  for (const [id, list] of groups) {
    const ordered = [...list].sort(
      (a, b) =>
        (a.first_ts ?? a.first_seen ?? 0) - (b.first_ts ?? b.first_seen ?? 0),
    );
    const first = ordered[0];
    if (!first) continue;
    let firstTs: number | null = null;
    let lastTs: number | null = null;
    let peakRss: number | null = null;
    let exit: SessionExitSummary | null = null;
    let rollupRows: number | null = null;
    let validRollups: number | null = null;
    let invalidRollups: number | null = null;
    let threadLifetimes: number | null = null;
    let resourceSamples = 0;
    let hasPipeline: boolean | null = false;
    let detailTruncated = false;
    const gaps: ReconnectGap[] = [];
    for (let i = 0; i < ordered.length; i++) {
      const cur = ordered[i];
      if (!cur) continue;
      const start = cur.first_ts ?? cur.first_seen;
      const end = cur.last_ts ?? cur.first_seen;
      if (start !== null)
        firstTs = firstTs === null ? start : Math.min(firstTs, start);
      if (end !== null) lastTs = lastTs === null ? end : Math.max(lastTs, end);
      if (cur.peak_rss_bytes !== null)
        peakRss =
          peakRss === null
            ? cur.peak_rss_bytes
            : Math.max(peakRss, cur.peak_rss_bytes);
      if (cur.exit) exit = cur.exit;
      if (cur.detail_truncated) detailTruncated = true;
      if (cur.rollup_rows !== null)
        rollupRows = (rollupRows ?? 0) + cur.rollup_rows;
      if (cur.valid_rollups !== null)
        validRollups = (validRollups ?? 0) + cur.valid_rollups;
      if (cur.invalid_rollups !== null)
        invalidRollups = (invalidRollups ?? 0) + cur.invalid_rollups;
      if (cur.thread_lifetimes !== null)
        threadLifetimes = (threadLifetimes ?? 0) + cur.thread_lifetimes;
      resourceSamples += cur.resource_samples;
      if (cur.has_pipeline === true) hasPipeline = true;
      else if (cur.has_pipeline === null && hasPipeline !== true)
        hasPipeline = null;
      if (i > 0) {
        const prev = ordered[i - 1];
        const prevEnd = prev?.last_ts ?? prev?.first_seen ?? null;
        const curStart = cur.first_ts ?? cur.first_seen ?? null;
        if (prev && prevEnd !== null && curStart !== null && curStart > prevEnd)
          gaps.push({
            from_session: prev.session,
            to_session: cur.session,
            start: prevEnd,
            end: curStart,
            gap_s: curStart - prevEnd,
          });
      }
    }
    lifetimes.push({
      id,
      host: first.host,
      target: first.target,
      target_key: first.target_key,
      pid: first.pid,
      process_start: first.process_start,
      sessions: ordered,
      first_ts: firstTs,
      last_ts: lastTs,
      detail_truncated: detailTruncated,
      rollup_rows: rollupRows,
      valid_rollups: validRollups,
      invalid_rollups: invalidRollups,
      thread_lifetimes: threadLifetimes,
      resource_samples: resourceSamples,
      peak_rss_bytes: peakRss,
      has_pipeline: hasPipeline,
      exit,
      reconnect_gaps: gaps,
      boundary_uncertain:
        ordered.length > 1 || first.process_start === 0 || firstTs === null,
    });
  }
  return lifetimes.sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
}

export function parseRollupSummary(raw: unknown): RollupSummaryResponse | null {
  if (!object(raw) || !Array.isArray(raw.sessions)) return null;
  const sessions: RollupSessionSummary[] = [];
  for (const item of raw.sessions) {
    if (!object(item) || typeof item.session !== "string") continue;
    const threads: RollupThreadSummary[] = [];
    if (Array.isArray(item.threads)) {
      for (const t of item.threads) {
        if (!object(t) || !finite(t.tid) || !finite(t.generation)) continue;
        const states = Array.isArray(t.states)
          ? t.states
              .filter(
                (s): s is { name: string; n: number } =>
                  object(s) && typeof s.name === "string" && finite(s.n),
              )
              .map((s) => ({ name: s.name, n: s.n }))
          : [];
        threads.push({
          tid: t.tid,
          generation: t.generation,
          name: strOr(t.name),
          group: strOr(t.group, "ungrouped"),
          first_ts: numOr(t.first_ts, 0),
          last_ts: numOr(t.last_ts, 0),
          valid_rows: numOr(t.valid_rows, 0),
          invalid_rows: numOr(t.invalid_rows, 0),
          short_lived: t.short_lived === true,
          samples: numOr(t.samples, 0),
          expected_samples: numOr(t.expected_samples, 0),
          timeslices_total: numOr(t.timeslices_total, 0),
          voluntary_switches_total: numOr(t.voluntary_switches_total, 0),
          major_faults_total: numOr(t.major_faults_total, 0),
          states,
          metrics: parseMetricsMap(t.metrics),
        });
      }
    }
    const groups: RollupGroupSummary[] = [];
    if (Array.isArray(item.groups)) {
      for (const g of item.groups) {
        if (!object(g) || typeof g.group !== "string") continue;
        groups.push({
          ...(typeof g.role === "string" ? { role: g.role } : {}),
          group: g.group,
          ...(typeof g.family === "string" ? { family: g.family } : {}),
          thread_lifetimes: numOr(g.thread_lifetimes, 0),
          valid_rows: numOr(g.valid_rows, 0),
          invalid_rows: numOr(g.invalid_rows, 0),
          timeslices_total: numOr(g.timeslices_total, 0),
          voluntary_switches_total: numOr(g.voluntary_switches_total, 0),
          major_faults_total: numOr(g.major_faults_total, 0),
          metrics: parseMetricsMap(g.metrics),
        });
      }
    }
    const series: RollupSeriesPoint[] = [];
    if (Array.isArray(item.series)) {
      for (const pt of item.series) {
        if (!object(pt) || !finite(pt.ts) || !finite(pt.elapsed_s)) continue;
        series.push({
          ts: pt.ts,
          elapsed_s: pt.elapsed_s,
          bucket_s: numOr(pt.bucket_s, 5),
          valid_timestamps: numOr(pt.valid_timestamps, 0),
          valid_rows: numOr(pt.valid_rows, 0),
          invalid_rows: numOr(pt.invalid_rows, 0),
          max_active_threads: numOr(pt.max_active_threads, 0),
          cpu_pct: numOrNull(pt.cpu_pct),
          user_pct: numOrNull(pt.user_pct),
          system_pct: numOrNull(pt.system_pct),
          run_delay_pct: numOrNull(pt.run_delay_pct),
          read_bps: numOrNull(pt.read_bps),
          write_bps: numOrNull(pt.write_bps),
          timeslices_delta: numOr(pt.timeslices_delta, 0),
          voluntary_switches_delta: numOr(pt.voluntary_switches_delta, 0),
          major_faults_delta: numOr(pt.major_faults_delta, 0),
        });
      }
    }
    sessions.push({
      session: item.session,
      host: strOr(item.host),
      target: strOr(item.target),
      pid: numOr(item.pid, 0),
      process_start: numOr(item.process_start, 0),
      first_ts: numOrNull(item.first_ts),
      last_ts: numOrNull(item.last_ts),
      window_s: numOr(item.window_s, 5),
      observed_timestamps: numOr(item.observed_timestamps, 0),
      observed_duration_s: numOr(item.observed_duration_s, 0),
      excluded_transition_timestamps: numOr(
        item.excluded_transition_timestamps,
        0,
      ),
      valid_rows: numOr(item.valid_rows, 0),
      invalid_rows: numOr(item.invalid_rows, 0),
      samples: numOr(item.samples, 0),
      expected_samples: numOr(item.expected_samples, 0),
      missing_samples: numOr(item.missing_samples, 0),
      timeslices_total: numOr(item.timeslices_total, 0),
      voluntary_switches_total: numOr(item.voluntary_switches_total, 0),
      major_faults_total: numOr(item.major_faults_total, 0),
      thread_lifetimes_total: numOr(item.thread_lifetimes_total, 0),
      thread_lifetimes_returned: numOr(item.thread_lifetimes_returned, 0),
      short_lived_threads: numOr(item.short_lived_threads, 0),
      threads_truncated: item.threads_truncated === true,
      discovery_capped: item.discovery_capped === true,
      totals: parseMetricsMap(item.totals),
      groups,
      series,
      threads,
    });
  }
  return {
    start: numOr(raw.start, 0),
    end: numOr(raw.end, 0),
    window_s: numOr(raw.window_s, 5),
    bucket_s: numOr(raw.bucket_s, 5),
    rows_read: numOr(raw.rows_read, 0),
    truncated: raw.truncated === true,
    read_error: raw.read_error === true,
    sessions,
  };
}

const GOALS: readonly GoalMetric[] = [
  "latency",
  "throughput",
  "cpu_cost",
  "memory",
  "general",
];

function parseGoal(raw: unknown): GoalMetric {
  return GOALS.find((g) => g === raw) ?? "general";
}

function parseUserContext(raw: unknown): RunUserContext {
  if (!object(raw)) return { goal: "general", test_mode: null };
  const rawPhases = raw.phases;
  const phases: RunPhases | null =
    object(rawPhases) &&
    finite(rawPhases.measured_start) &&
    finite(rawPhases.measured_end)
      ? {
          startup_end: numOrNull(rawPhases.startup_end),
          warmup_end: numOrNull(rawPhases.warmup_end),
          measured_start: rawPhases.measured_start,
          measured_end: rawPhases.measured_end,
          shutdown_start: numOrNull(rawPhases.shutdown_start),
        }
      : null;
  return {
    build_label: strOrNull(raw.build_label),
    workload: strOrNull(raw.workload),
    goal: parseGoal(raw.goal),
    test_mode:
      raw.test_mode === "fixed_work"
        ? "fixed_work"
        : raw.test_mode === "fixed_duration"
          ? "fixed_duration"
          : null,
    concurrency: numOrNull(raw.concurrency),
    offered_load: strOrNull(raw.offered_load),
    work_completed: numOrNull(raw.work_completed),
    work_unit: strOrNull(raw.work_unit),
    errors: numOrNull(raw.errors),
    phases,
  };
}

function parseBaselineSummaryItem(raw: unknown): SavedBaselineSummary | null {
  if (
    !object(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.target_key !== "string" ||
    !object(raw.identity) ||
    !object(raw.window) ||
    !finite(raw.window.start) ||
    !finite(raw.window.end)
  )
    return null;
  const m = object(raw.metrics) ? raw.metrics : {};
  const c = object(raw.coverage) ? raw.coverage : {};
  const switchSource =
    m.switch_source === "schedstat" ||
    m.switch_source === "voluntary_fallback" ||
    m.switch_source === "mixed"
      ? m.switch_source
      : "unknown";
  return {
    id: raw.id,
    schema_version: numOr(raw.schema_version, 1),
    created_at: numOr(raw.created_at, 0),
    name: raw.name,
    target_key: raw.target_key,
    identity: {
      host: strOr(raw.identity.host),
      target: strOr(raw.identity.target),
      session: strOr(raw.identity.session),
      pid: numOr(raw.identity.pid, 0),
      process_start: numOrNull(raw.identity.process_start),
      started_at: numOrNull(raw.identity.started_at),
      executable: strOrNull(raw.identity.executable),
      command: strOrNull(raw.identity.command),
      cpus_allowed: strOrNull(raw.identity.cpus_allowed),
      cgroup_quota_us: numOrNull(raw.identity.cgroup_quota_us),
      cgroup_period_us: numOrNull(raw.identity.cgroup_period_us),
      cgroup_memory_max_bytes: numOrNull(raw.identity.cgroup_memory_max_bytes),
    },
    window: {
      start: raw.window.start,
      end: raw.window.end,
      observed_first: numOrNull(raw.window.observed_first),
      observed_last: numOrNull(raw.window.observed_last),
      duration_s: numOr(
        raw.window.duration_s,
        raw.window.end - raw.window.start,
      ),
      observed_duration_s: numOr(
        raw.window.observed_duration_s,
        raw.window.end - raw.window.start,
      ),
      straddles_start: raw.window.straddles_start === true,
      straddles_end: raw.window.straddles_end === true,
    },
    user_context: parseUserContext(raw.user_context),
    metrics: {
      cpu_pct: numOrNull(m.cpu_pct),
      user_pct: numOrNull(m.user_pct),
      system_pct: numOrNull(m.system_pct),
      run_delay_pct: numOrNull(m.run_delay_pct),
      timeslices_per_s: numOrNull(m.timeslices_per_s),
      voluntary_switches_per_s: numOrNull(m.voluntary_switches_per_s),
      major_faults_per_s: numOrNull(m.major_faults_per_s),
      read_bps: numOrNull(m.read_bps),
      write_bps: numOrNull(m.write_bps),
      total_cpu_s: numOrNull(m.total_cpu_s),
      total_switches: numOrNull(m.total_switches),
      total_voluntary_switches: numOrNull(m.total_voluntary_switches),
      total_major_faults: numOrNull(m.total_major_faults),
      total_minor_faults: numOrNull(m.total_minor_faults),
      total_read_bytes: numOrNull(m.total_read_bytes),
      total_write_bytes: numOrNull(m.total_write_bytes),
      process_minor_faults_per_s: numOrNull(m.process_minor_faults_per_s),
      process_major_faults_per_s: numOrNull(m.process_major_faults_per_s),
      peak_rss_bytes: numOrNull(m.peak_rss_bytes),
      mean_rss_bytes: numOrNull(m.mean_rss_bytes),
      peak_swap_bytes: numOrNull(m.peak_swap_bytes),
      cgroup_throttled_pct: numOrNull(m.cgroup_throttled_pct),
      host_cpu_pressure_pct: numOrNull(m.host_cpu_pressure_pct),
      host_memory_pressure_pct: numOrNull(m.host_memory_pressure_pct),
      host_io_pressure_pct: numOrNull(m.host_io_pressure_pct),
      cgroup_cpu_pressure_pct: numOrNull(m.cgroup_cpu_pressure_pct),
      cgroup_memory_pressure_pct: numOrNull(m.cgroup_memory_pressure_pct),
      cgroup_io_pressure_pct: numOrNull(m.cgroup_io_pressure_pct),
      tcp_rx_queue_peak: numOrNull(m.tcp_rx_queue_peak),
      tcp_tx_queue_peak: numOrNull(m.tcp_tx_queue_peak),
      storage_read_bps: numOrNull(m.storage_read_bps),
      storage_write_bps: numOrNull(m.storage_write_bps),
      active_threads_mean: numOrNull(m.active_threads_mean),
      thread_lifetimes: numOr(m.thread_lifetimes, 0),
      weighting:
        m.weighting === "rollup_time_weighted"
          ? "rollup_time_weighted"
          : "snapshot_equal_weight",
      switch_source: switchSource,
    },
    coverage: {
      replay_snapshots: numOr(c.replay_snapshots, 0),
      largest_observation_gap_s: numOrNull(c.largest_observation_gap_s),
      rollup_valid_rows: numOr(c.rollup_valid_rows, 0),
      rollup_invalid_rows: numOr(c.rollup_invalid_rows, 0),
      rollup_missing_samples: numOr(c.rollup_missing_samples, 0),
      rollup_truncated: c.rollup_truncated === true,
      short_lived_threads: numOr(c.short_lived_threads, 0),
      resource_readings: numOr(c.resource_readings, 0),
      resource_truncated: c.resource_truncated === true,
      peak_packet_loss_pct: numOrNull(c.peak_packet_loss_pct),
      pipeline_ring_drops: numOr(c.pipeline_ring_drops, 0),
      unknowns: Array.isArray(c.unknowns)
        ? c.unknowns.filter((u): u is string => typeof u === "string")
        : [],
    },
    findings_summary: Array.isArray(raw.findings_summary)
      ? raw.findings_summary
          .filter(
            (f): f is Record<string, unknown> =>
              object(f) &&
              typeof f.title === "string" &&
              typeof f.level === "string",
          )
          .map((f) => ({
            title: String(f.title),
            level: String(f.level),
            ...(typeof f.category === "string" ? { category: f.category } : {}),
            ...(finite(f.at) ? { at: f.at } : {}),
          }))
      : [],
  };
}

export function parseBaselinesList(raw: unknown): BaselinesListResponse | null {
  if (!object(raw) || !Array.isArray(raw.baselines)) return null;
  const baselines: SavedBaselineSummary[] = [];
  for (const item of raw.baselines) {
    const parsed = parseBaselineSummaryItem(item);
    if (parsed) baselines.push(parsed);
  }
  return {
    baselines,
    max_baselines: numOr(raw.max_baselines, 100),
    max_bytes: numOr(raw.max_bytes, 256 * 1024),
    read_errors: numOr(raw.read_errors, 0),
  };
}

function parseSavedHistogram(raw: unknown): PipelineHistogram {
  if (!object(raw))
    return {
      count: 0,
      p50_ns: 0,
      p95_ns: 0,
      p99_ns: 0,
      p999_ns: 0,
      max_ns: 0,
      mean_ns: 0,
      buckets: [],
    };
  return {
    count: numOr(raw.count, 0),
    p50_ns: numOr(raw.p50_ns, 0),
    p95_ns: numOr(raw.p95_ns, 0),
    p99_ns: numOr(raw.p99_ns, 0),
    p999_ns: numOr(raw.p999_ns, 0),
    max_ns: numOr(raw.max_ns, 0),
    mean_ns: numOr(raw.mean_ns, 0),
    buckets: Array.isArray(raw.buckets)
      ? raw.buckets.map((b) => (finite(b) ? b : 0))
      : [],
  };
}

export function parseSavedBaseline(raw: unknown): SavedBaseline | null {
  const summary = parseBaselineSummaryItem(raw);
  if (!summary || !object(raw)) return null;
  const groups: SavedGroupMetricRow[] = [];
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups) {
      if (!object(g) || typeof g.role !== "string") continue;
      groups.push({
        role: g.role,
        group: strOr(g.group, "ungrouped"),
        family: strOr(g.family, g.role),
        thread_lifetimes: numOr(g.thread_lifetimes, 0),
        cpu_pct: numOrNull(g.cpu_pct),
        run_delay_pct: numOrNull(g.run_delay_pct),
        timeslices_per_s: numOrNull(g.timeslices_per_s),
        voluntary_switches_per_s: numOrNull(g.voluntary_switches_per_s),
        major_faults_per_s: numOrNull(g.major_faults_per_s),
        read_bps: numOrNull(g.read_bps),
        write_bps: numOrNull(g.write_bps),
      });
    }
  }
  const series: SavedOverlayPoint[] = [];
  if (Array.isArray(raw.series)) {
    for (const pt of raw.series) {
      if (!object(pt) || !finite(pt.elapsed_s)) continue;
      series.push({
        elapsed_s: pt.elapsed_s,
        cpu_pct: numOrNull(pt.cpu_pct),
        user_pct: numOrNull(pt.user_pct),
        system_pct: numOrNull(pt.system_pct),
        run_delay_pct: numOrNull(pt.run_delay_pct),
        read_bps: numOrNull(pt.read_bps),
        write_bps: numOrNull(pt.write_bps),
        rss_bytes: numOrNull(pt.rss_bytes),
        cgroup_throttled_pct: numOrNull(pt.cgroup_throttled_pct),
        host_cpu_pressure_pct: numOrNull(pt.host_cpu_pressure_pct),
        cgroup_cpu_pressure_pct: numOrNull(pt.cgroup_cpu_pressure_pct),
        host_memory_pressure_pct: numOrNull(pt.host_memory_pressure_pct),
        cgroup_memory_pressure_pct: numOrNull(pt.cgroup_memory_pressure_pct),
        pipeline_rate_hz: numOrNull(pt.pipeline_rate_hz),
        pipeline_p99_ns: numOrNull(pt.pipeline_p99_ns),
      });
    }
  }
  let pipeline: SavedPipelineSummary | null = null;
  if (object(raw.pipeline) && Array.isArray(raw.pipeline.stages)) {
    const edges: BucketEdge[] = Array.isArray(raw.pipeline.bucket_edges)
      ? raw.pipeline.bucket_edges
          .filter(
            (e): e is { lo_ns: number; hi_ns: number } =>
              object(e) && finite(e.lo_ns) && finite(e.hi_ns),
          )
          .map((e) => ({ lo_ns: e.lo_ns, hi_ns: e.hi_ns }))
      : [];
    const stages: SavedPipelineStage[] = raw.pipeline.stages
      .filter((s): s is Record<string, unknown> => object(s) && finite(s.id))
      .map((s) => ({
        id: numOr(s.id, 0),
        name: strOr(s.name),
        enqueued: numOr(s.enqueued, 0),
        exited: numOr(s.exited, 0),
        dropped: numOr(s.dropped, 0),
        rate_hz: numOr(s.rate_hz, 0),
        sla_ns: numOr(s.sla_ns, 0),
        sla_breaches: numOr(s.sla_breaches, 0),
        max_queue_depth: numOr(s.max_queue_depth, 0),
        wait: parseSavedHistogram(s.wait),
        svc: parseSavedHistogram(s.svc),
      }));
    pipeline = {
      pipeline_name: strOr(raw.pipeline.pipeline_name),
      ring_drops: numOr(raw.pipeline.ring_drops, 0),
      truncated: raw.pipeline.truncated === true,
      bucket_edges: edges,
      stages,
    };
  }
  return { ...summary, groups, series, pipeline };
}
