import type {
  GoalMetric,
  RunUserContext,
  SavedBaseline,
  SavedGroupMetricRow,
  SavedOverlayPoint,
  SavedPipelineStage,
} from "../api/performance";
import type { BucketEdge, PipelineHistogram } from "../api/pipeline";
import { isNum } from "./format";
import type { ProfileRun, ProfileWindow } from "./profile";

export interface CombinedHistogram {
  readonly compatible: boolean;
  readonly reason?: string;
  readonly count: number;
  readonly p50_ns: number | null;
  readonly p95_ns: number | null;
  readonly p99_ns: number | null;
  readonly p999_ns: number | null;
  readonly max_ns: number | null;
  readonly mean_ns: number | null;
  readonly resolution_note: string;
}

const HISTOGRAM_RESOLUTION_NOTE =
  "96 logarithmic buckets (~12% max bin width above 512 ns, saturating ~3.76 s); percentiles use bucket midpoints.";

function percentileFromBuckets(
  buckets: readonly number[],
  edges: readonly BucketEdge[],
  maxNs: number,
  percentile: number,
): number | null {
  const total = buckets.reduce((sum, n) => sum + n, 0);
  if (total <= 0 || buckets.length === 0 || buckets.length !== edges.length)
    return null;
  const rank = Math.ceil((percentile / 100) * total);
  let cumulative = 0;
  for (let i = 0; i < buckets.length; i++) {
    cumulative += buckets[i] ?? 0;
    if (cumulative >= rank) {
      const edge = edges[i];
      if (!edge) return null;
      const mid = (edge.lo_ns + edge.hi_ns) / 2;
      return maxNs > 0 ? Math.min(mid, maxNs) : mid;
    }
  }
  return maxNs > 0 ? maxNs : null;
}

/**
 * Combines compatible logarithmic latency histograms bucket-by-bucket before
 * computing percentiles. Never averages per-second p99 values. Empty histograms
 * yield null percentiles rather than zero.
 */
export function combineHistograms(
  histograms: readonly PipelineHistogram[],
  edgesList: readonly (readonly BucketEdge[])[],
): CombinedHistogram {
  if (histograms.length === 0) {
    return {
      compatible: true,
      count: 0,
      p50_ns: null,
      p95_ns: null,
      p99_ns: null,
      p999_ns: null,
      max_ns: null,
      mean_ns: null,
      resolution_note: HISTOGRAM_RESOLUTION_NOTE,
    };
  }
  const refEdges = edgesList[0] ?? [];
  for (let i = 1; i < edgesList.length; i++) {
    const other = edgesList[i] ?? [];
    if (
      other.length !== refEdges.length ||
      other.some((e, idx) => {
        const refEdge = refEdges[idx];
        return (
          !refEdge || e.lo_ns !== refEdge.lo_ns || e.hi_ns !== refEdge.hi_ns
        );
      })
    ) {
      return {
        compatible: false,
        reason: "Histogram bucket edges differ between runs.",
        count: 0,
        p50_ns: null,
        p95_ns: null,
        p99_ns: null,
        p999_ns: null,
        max_ns: null,
        mean_ns: null,
        resolution_note: HISTOGRAM_RESOLUTION_NOTE,
      };
    }
  }
  const len = refEdges.length;
  const merged = new Array<number>(len).fill(0);
  let totalCount = 0;
  let weightedSum = 0;
  let maxNs = 0;
  for (const h of histograms) {
    if (h.buckets.length !== len) {
      if (h.count === 0 && h.buckets.length === 0) continue;
      return {
        compatible: false,
        reason: "Histogram bucket count does not match bucket edges.",
        count: 0,
        p50_ns: null,
        p95_ns: null,
        p99_ns: null,
        p999_ns: null,
        max_ns: null,
        mean_ns: null,
        resolution_note: HISTOGRAM_RESOLUTION_NOTE,
      };
    }
    for (let i = 0; i < len; i++)
      merged[i] = (merged[i] ?? 0) + (h.buckets[i] ?? 0);
    totalCount += h.count;
    weightedSum += h.mean_ns * h.count;
    maxNs = Math.max(maxNs, h.max_ns);
  }
  const bucketTotal = merged.reduce((sum, n) => sum + n, 0);
  const count = Math.max(totalCount, bucketTotal);
  if (count <= 0) {
    return {
      compatible: true,
      count: 0,
      p50_ns: null,
      p95_ns: null,
      p99_ns: null,
      p999_ns: null,
      max_ns: null,
      mean_ns: null,
      resolution_note: HISTOGRAM_RESOLUTION_NOTE,
    };
  }
  return {
    compatible: true,
    count,
    p50_ns: percentileFromBuckets(merged, refEdges, maxNs, 50),
    p95_ns: percentileFromBuckets(merged, refEdges, maxNs, 95),
    p99_ns: percentileFromBuckets(merged, refEdges, maxNs, 99),
    p999_ns: percentileFromBuckets(merged, refEdges, maxNs, 99.9),
    max_ns: maxNs > 0 ? maxNs : null,
    mean_ns: totalCount > 0 ? weightedSum / totalCount : null,
    resolution_note: HISTOGRAM_RESOLUTION_NOTE,
  };
}

export type DrilldownAvailability =
  "available" | "partial" | "expired" | "unknown";

export interface DrilldownStatus {
  readonly status: DrilldownAvailability;
  readonly detail: string;
}

/**
 * Checks whether the original replay recordings for a saved baseline are still
 * within retention, making any lost drill-down explicit while confirming the
 * saved summary remains usable.
 */
export function drilldownStatus(
  baseline: Pick<SavedBaseline, "window">,
  replayBounds:
    { first: number | null; last: number | null } | null | undefined,
): DrilldownStatus {
  if (
    !replayBounds ||
    replayBounds.first === null ||
    replayBounds.last === null
  ) {
    return {
      status: "expired",
      detail:
        "Original recordings are unavailable or expired from retention. Saved summary metrics, thread groups, histograms, and elapsed-time overlay remain usable.",
    };
  }
  if (baseline.window.end <= replayBounds.first) {
    return {
      status: "expired",
      detail:
        "Original day-file recordings for this window have expired. Saved summary, thread groups, histograms, and overlay remain usable; timeline drill-down is unavailable.",
    };
  }
  if (baseline.window.start < replayBounds.first) {
    return {
      status: "partial",
      detail:
        "Only part of this window remains in replay retention. Saved summary remains complete; timeline drill-down is available only for the retained suffix.",
    };
  }
  return {
    status: "available",
    detail:
      "Original recordings remain within replay retention for full drill-down.",
  };
}

export interface BuildBaselineInput {
  readonly name: string;
  readonly targetKey: string;
  readonly host?: string;
  readonly target?: string;
  readonly run: ProfileRun;
  readonly window: ProfileWindow;
  readonly userContext: RunUserContext;
}

export type BaselineSavePayload = Omit<
  SavedBaseline,
  "id" | "schema_version" | "created_at"
>;

/**
 * Builds a self-contained saved baseline payload (<= 256 KiB) from a recorded
 * ProfileRun and explicit user context.
 */
export function buildBaselinePayload({
  name,
  targetKey,
  host,
  target,
  run,
  window,
  userContext,
}: BuildBaselineInput): BaselineSavePayload {
  const slash = targetKey.indexOf("/");
  const resolvedHost = host ?? (slash >= 0 ? targetKey.slice(0, slash) : "");
  const resolvedTarget =
    target ?? (slash >= 0 ? targetKey.slice(slash + 1) : targetKey);
  const durationS = Math.max(0, window.end - window.start);
  const observedDurationS =
    run.rollups.available && run.rollups.observed_duration_s > 0
      ? run.rollups.observed_duration_s
      : run.last > run.first
        ? run.last - run.first
        : durationS;
  const totals = run.observed_thread_sums;
  const cpuMean = totals.cpu_pct?.mean ?? null;
  const hasSched =
    totals.timeslices_per_s !== undefined || run.rollups.timeslices_total > 0;
  const hasVol =
    totals.voluntary_switches_per_s !== undefined ||
    run.rollups.voluntary_switches_total > 0;
  const switchSource =
    hasSched && hasVol
      ? "mixed"
      : hasSched
        ? "schedstat"
        : hasVol
          ? "voluntary_fallback"
          : "unknown";

  const totalCpuS =
    cpuMean !== null && observedDurationS > 0
      ? (cpuMean / 100) * observedDurationS
      : null;
  const totalSwitches =
    run.rollups.available && run.rollups.timeslices_total > 0
      ? run.rollups.timeslices_total
      : totals.timeslices_per_s && observedDurationS > 0
        ? totals.timeslices_per_s.mean * observedDurationS
        : null;
  const totalVoluntary =
    run.rollups.available && run.rollups.voluntary_switches_total > 0
      ? run.rollups.voluntary_switches_total
      : totals.voluntary_switches_per_s && observedDurationS > 0
        ? totals.voluntary_switches_per_s.mean * observedDurationS
        : null;
  const totalMajorFaults =
    run.major_faults && run.major_faults.delta !== null
      ? run.major_faults.delta
      : run.rollups.available && run.rollups.major_faults_total > 0
        ? run.rollups.major_faults_total
        : totals.major_faults_per_s && observedDurationS > 0
          ? totals.major_faults_per_s.mean * observedDurationS
          : null;
  const totalMinorFaults =
    run.minor_faults && run.minor_faults.delta !== null
      ? run.minor_faults.delta
      : null;
  const totalReadBytes =
    totals.read_bps && observedDurationS > 0
      ? totals.read_bps.mean * observedDurationS
      : null;
  const totalWriteBytes =
    totals.write_bps && observedDurationS > 0
      ? totals.write_bps.mean * observedDurationS
      : null;

  return {
    name: name.trim(),
    target_key: targetKey,
    identity: {
      host: resolvedHost,
      target: resolvedTarget,
      session: run.session,
      pid: run.pid,
      process_start: run.process_start,
      started_at: run.started_at,
      executable: run.executable,
      command: run.command,
      cpus_allowed: run.cpus_allowed,
      cgroup_quota_us: run.context.cgroup_quota_us?.mean ?? null,
      cgroup_period_us: run.context.cgroup_period_us?.mean ?? null,
      cgroup_memory_max_bytes:
        run.context.cgroup_memory_max_bytes?.mean ?? null,
    },
    window: {
      start: window.start,
      end: window.end,
      observed_first: run.first,
      observed_last: run.last,
      duration_s: durationS,
      observed_duration_s: observedDurationS,
      straddles_start: run.coverage.straddles_start,
      straddles_end: run.coverage.straddles_end,
    },
    user_context: userContext,
    metrics: {
      cpu_pct: cpuMean,
      user_pct: totals.user_pct?.mean ?? null,
      system_pct: totals.system_pct?.mean ?? null,
      run_delay_pct: totals.run_delay_pct?.mean ?? null,
      timeslices_per_s: totals.timeslices_per_s?.mean ?? null,
      voluntary_switches_per_s: totals.voluntary_switches_per_s?.mean ?? null,
      major_faults_per_s: totals.major_faults_per_s?.mean ?? null,
      read_bps: totals.read_bps?.mean ?? null,
      write_bps: totals.write_bps?.mean ?? null,
      total_cpu_s: totalCpuS,
      total_switches: totalSwitches,
      total_voluntary_switches: totalVoluntary,
      total_major_faults: totalMajorFaults,
      total_minor_faults: totalMinorFaults,
      total_read_bytes: totalReadBytes,
      total_write_bytes: totalWriteBytes,
      process_minor_faults_per_s: run.minor_faults?.per_s ?? null,
      process_major_faults_per_s: run.major_faults?.per_s ?? null,
      peak_rss_bytes: run.context.rss_bytes?.peak ?? null,
      mean_rss_bytes: run.context.rss_bytes?.mean ?? null,
      peak_swap_bytes: run.context.swap_bytes?.peak ?? null,
      cgroup_throttled_pct: run.context.cgroup_throttled_pct?.mean ?? null,
      host_cpu_pressure_pct: run.context.host_cpu_pressure_pct?.mean ?? null,
      host_memory_pressure_pct:
        run.context.host_memory_pressure_pct?.mean ?? null,
      host_io_pressure_pct: run.context.host_io_pressure_pct?.mean ?? null,
      cgroup_cpu_pressure_pct:
        run.context.cgroup_cpu_pressure_pct?.mean ?? null,
      cgroup_memory_pressure_pct:
        run.context.cgroup_memory_pressure_pct?.mean ?? null,
      cgroup_io_pressure_pct: run.context.cgroup_io_pressure_pct?.mean ?? null,
      tcp_rx_queue_peak: run.context.tcp_rx_queue?.peak ?? null,
      tcp_tx_queue_peak: run.context.tcp_tx_queue?.peak ?? null,
      storage_read_bps: run.context.storage_read_bps?.mean ?? null,
      storage_write_bps: run.context.storage_write_bps?.mean ?? null,
      active_threads_mean: run.active_threads_mean,
      thread_lifetimes: Math.max(
        run.threads.length,
        run.rollups.thread_lifetimes_total,
      ),
      weighting: run.rollups.available
        ? "rollup_time_weighted"
        : "snapshot_equal_weight",
      switch_source: switchSource,
    },
    coverage: {
      replay_snapshots: run.coverage.replay_snapshots,
      largest_observation_gap_s: run.coverage.largest_observation_gap_s,
      rollup_valid_rows: run.coverage.rollup_valid_rows,
      rollup_invalid_rows: run.coverage.rollup_invalid_rows,
      rollup_missing_samples: run.coverage.rollup_missing_samples,
      rollup_truncated: run.coverage.rollup_truncated,
      short_lived_threads: run.coverage.short_lived_threads,
      resource_readings: run.coverage.resource_readings,
      resource_truncated: run.coverage.resource_truncated,
      peak_packet_loss_pct: run.peak_packet_loss_pct,
      pipeline_ring_drops: run.coverage.pipeline_ring_drops,
      unknowns: run.coverage.unknowns,
    },
    findings_summary: run.findings.slice(0, 8).map((f) => ({
      title: f.title,
      level: f.level,
      at: f.at,
    })),
    groups: run.groups.slice(0, 64),
    series: run.series.slice(0, 120),
    pipeline: run.pipeline,
  };
}

export function profileRunToBaseline(
  input: BuildBaselineInput,
  id = "ephemeral",
): SavedBaseline {
  return {
    id,
    schema_version: 1,
    created_at: input.window.end,
    ...buildBaselinePayload(input),
  };
}

export type ComparabilitySeverity = "blocker" | "warning" | "info";

export interface ComparabilityWarning {
  readonly code: string;
  readonly severity: ComparabilitySeverity;
  readonly title: string;
  readonly detail: string;
}

export type MetricCategory =
  | "efficiency"
  | "latency"
  | "throughput"
  | "cpu"
  | "memory"
  | "io"
  | "scheduling"
  | "context";

export type MetricSource =
  "recorded" | "user_input" | "derived_from_user_work" | "pipeline_histogram";

export type BetterDirection = "lower" | "higher" | "neutral";
export type ChangeVerdict = "improved" | "regressed" | "unchanged" | "unknown";

export interface TrialSpread {
  readonly trials: number;
  readonly min: number;
  readonly median: number;
  readonly max: number;
}

export interface ComparisonMetricRow {
  readonly key: string;
  readonly label: string;
  readonly category: MetricCategory;
  readonly unit: string;
  readonly source: MetricSource;
  readonly baseline_value: number | null;
  readonly candidate_value: number | null;
  readonly absolute_delta: number | null;
  readonly relative_pct: number | null;
  readonly zero_baseline: boolean;
  readonly better_direction: BetterDirection;
  readonly verdict: ChangeVerdict;
  readonly is_estimate: boolean;
  readonly within_noise: boolean;
  readonly baseline_spread?: TrialSpread;
  readonly candidate_spread?: TrialSpread;
  readonly note?: string;
}

export interface GroupComparisonRow {
  readonly role: string;
  readonly group: string;
  readonly family: string;
  readonly status: "matched" | "added" | "removed" | "ambiguous";
  readonly baseline_threads: number | null;
  readonly candidate_threads: number | null;
  readonly baseline_cpu_pct: number | null;
  readonly candidate_cpu_pct: number | null;
  readonly cpu_delta: number | null;
  readonly cpu_relative_pct: number | null;
  readonly baseline_run_delay_pct: number | null;
  readonly candidate_run_delay_pct: number | null;
  readonly run_delay_delta: number | null;
  readonly baseline_switches_per_s: number | null;
  readonly candidate_switches_per_s: number | null;
  readonly baseline_major_faults_per_s: number | null;
  readonly candidate_major_faults_per_s: number | null;
}

export interface RunComparison {
  readonly goal: GoalMetric;
  readonly repeatability: "single_pair" | "repeated_trials";
  readonly baseline: {
    readonly id: string;
    readonly name: string;
    readonly build_label: string | null;
    readonly target_key: string;
    readonly session: string;
    readonly pid: number;
    readonly window: SavedBaseline["window"];
    readonly user_context: RunUserContext;
    readonly trials: number;
  };
  readonly candidate: {
    readonly id: string;
    readonly name: string;
    readonly build_label: string | null;
    readonly target_key: string;
    readonly session: string;
    readonly pid: number;
    readonly window: SavedBaseline["window"];
    readonly user_context: RunUserContext;
    readonly trials: number;
  };
  readonly comparability_warnings: readonly ComparabilityWarning[];
  readonly unsupported_claims: readonly string[];
  readonly work_basis: {
    readonly available: boolean;
    readonly source: "user_work_completed" | "pipeline_exited" | "none";
    readonly unit: string;
    readonly baseline_count: number | null;
    readonly candidate_count: number | null;
  };
  readonly improvements: readonly ComparisonMetricRow[];
  readonly regressions: readonly ComparisonMetricRow[];
  readonly metrics: readonly ComparisonMetricRow[];
  readonly thread_groups: readonly GroupComparisonRow[];
  readonly overlay: {
    readonly max_elapsed_s: number;
    readonly baseline_series: readonly SavedOverlayPoint[];
    readonly candidate_series: readonly SavedOverlayPoint[];
  };
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function spreadOf(values: readonly number[]): TrialSpread | undefined {
  if (values.length < 2) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    trials: sorted.length,
    min: sorted[0] ?? 0,
    median: medianOf(sorted),
    max: sorted.at(-1) ?? 0,
  };
}

function reliableWorkCount(run: SavedBaseline): {
  count: number | null;
  source: "user_work_completed" | "pipeline_exited" | "none";
  unit: string;
} {
  if (
    isNum(run.user_context.work_completed) &&
    run.user_context.work_completed > 0
  ) {
    return {
      count: run.user_context.work_completed,
      source: "user_work_completed",
      unit: run.user_context.work_unit || "work unit",
    };
  }
  const pipe = run.pipeline;
  if (pipe && pipe.stages.length > 0 && pipe.ring_drops === 0) {
    // Use the terminal / highest exited stage as completed work when no drops.
    const exited = Math.max(...pipe.stages.map((s) => s.exited));
    if (exited > 0) {
      return {
        count: exited,
        source: "pipeline_exited",
        unit: "message",
      };
    }
  }
  return { count: null, source: "none", unit: "op" };
}

function compareValueRow(input: {
  key: string;
  label: string;
  category: MetricCategory;
  unit: string;
  source: MetricSource;
  baseline: number | null;
  candidate: number | null;
  better: BetterDirection;
  isEstimate?: boolean;
  baselineValues?: readonly number[];
  candidateValues?: readonly number[];
  note?: string;
}): ComparisonMetricRow {
  const bVals = (input.baselineValues ?? []).filter(isNum);
  const cVals = (input.candidateValues ?? []).filter(isNum);
  const bSpread = spreadOf(bVals);
  const cSpread = spreadOf(cVals);
  const base = bSpread ? bSpread.median : input.baseline;
  const cand = cSpread ? cSpread.median : input.candidate;
  const zeroBaseline = base === 0;
  const absDelta = base !== null && cand !== null ? cand - base : null;
  const relPct =
    base !== null && cand !== null && base !== 0
      ? ((cand - base) / Math.abs(base)) * 100
      : null;

  let withinNoise = false;
  if (bSpread && cand !== null) {
    if (cand >= bSpread.min && cand <= bSpread.max) withinNoise = true;
    if (
      cSpread &&
      Math.max(bSpread.min, cSpread.min) <= Math.min(bSpread.max, cSpread.max)
    ) {
      // Check if medians are within the combined trial range width
      const bHalf = (bSpread.max - bSpread.min) / 2;
      const cHalf = (cSpread.max - cSpread.min) / 2;
      if (Math.abs(cSpread.median - bSpread.median) <= Math.max(bHalf, cHalf))
        withinNoise = true;
    }
  }

  let verdict: ChangeVerdict = "unknown";
  if (base !== null && cand !== null && absDelta !== null) {
    const tiny =
      (relPct !== null && Math.abs(relPct) < 1.0) ||
      (zeroBaseline && Math.abs(absDelta) < 1e-6);
    if (withinNoise || tiny || input.better === "neutral") {
      verdict = "unchanged";
    } else if (input.better === "lower") {
      verdict = absDelta < 0 ? "improved" : "regressed";
    } else {
      verdict = absDelta > 0 ? "improved" : "regressed";
    }
  }

  return {
    key: input.key,
    label: input.label,
    category: input.category,
    unit: input.unit,
    source: input.source,
    baseline_value: base,
    candidate_value: cand,
    absolute_delta: absDelta,
    relative_pct: relPct,
    zero_baseline: zeroBaseline,
    better_direction: input.better,
    verdict,
    is_estimate: input.isEstimate ?? false,
    within_noise: withinNoise,
    ...(bSpread ? { baseline_spread: bSpread } : {}),
    ...(cSpread ? { candidate_spread: cSpread } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
}

function matchThreadGroups(
  baselineGroups: readonly SavedGroupMetricRow[],
  candidateGroups: readonly SavedGroupMetricRow[],
): GroupComparisonRow[] {
  const bMap = new Map(baselineGroups.map((g) => [g.role, g]));
  const cMap = new Map(candidateGroups.map((g) => [g.role, g]));
  const allRoles = new Set([...bMap.keys(), ...cMap.keys()]);
  const rows: GroupComparisonRow[] = [];
  const bUngrouped = baselineGroups.filter(
    (g) => g.group === "ungrouped",
  ).length;
  const cUngrouped = candidateGroups.filter(
    (g) => g.group === "ungrouped",
  ).length;

  for (const role of allRoles) {
    const b = bMap.get(role);
    const c = cMap.get(role);
    const status: GroupComparisonRow["status"] =
      b && c
        ? "matched"
        : !b && c
          ? bUngrouped > 0 && c.group === "ungrouped" && bMap.size !== cMap.size
            ? "ambiguous"
            : "added"
          : cUngrouped > 0 &&
              b?.group === "ungrouped" &&
              bMap.size !== cMap.size
            ? "ambiguous"
            : "removed";
    const bCpu = b?.cpu_pct ?? null;
    const cCpu = c?.cpu_pct ?? null;
    const cpuDelta = bCpu !== null && cCpu !== null ? cCpu - bCpu : null;
    const cpuRel =
      bCpu !== null && cCpu !== null && bCpu !== 0
        ? ((cCpu - bCpu) / Math.abs(bCpu)) * 100
        : null;
    const bDelay = b?.run_delay_pct ?? null;
    const cDelay = c?.run_delay_pct ?? null;
    const bSw = b?.timeslices_per_s ?? b?.voluntary_switches_per_s ?? null;
    const cSw = c?.timeslices_per_s ?? c?.voluntary_switches_per_s ?? null;
    rows.push({
      role,
      group: c?.group ?? b?.group ?? "ungrouped",
      family: c?.family ?? b?.family ?? role,
      status,
      baseline_threads: b?.thread_lifetimes ?? null,
      candidate_threads: c?.thread_lifetimes ?? null,
      baseline_cpu_pct: bCpu,
      candidate_cpu_pct: cCpu,
      cpu_delta: cpuDelta,
      cpu_relative_pct: cpuRel,
      baseline_run_delay_pct: bDelay,
      candidate_run_delay_pct: cDelay,
      run_delay_delta:
        bDelay !== null && cDelay !== null ? cDelay - bDelay : null,
      baseline_switches_per_s: bSw,
      candidate_switches_per_s: cSw,
      baseline_major_faults_per_s: b?.major_faults_per_s ?? null,
      candidate_major_faults_per_s: c?.major_faults_per_s ?? null,
    });
  }
  return rows.sort(
    (a, b) =>
      Math.max(b.baseline_cpu_pct ?? 0, b.candidate_cpu_pct ?? 0) -
      Math.max(a.baseline_cpu_pct ?? 0, a.candidate_cpu_pct ?? 0),
  );
}

export interface CompareRunsInput {
  readonly baseline: SavedBaseline;
  readonly candidate: SavedBaseline;
  readonly goal?: GoalMetric;
  readonly baselineTrials?: readonly SavedBaseline[];
  readonly candidateTrials?: readonly SavedBaseline[];
}

/**
 * Compares two runs (or repeated trial sets) with explicit comparability
 * checks, separated rate/total/per-operation costs, compatible histogram
 * merging, zero-baseline protection, and thread-group matching.
 */
export function compareRuns({
  baseline,
  candidate,
  goal,
  baselineTrials,
  candidateTrials,
}: CompareRunsInput): RunComparison {
  const bTrials =
    baselineTrials && baselineTrials.length > 0 ? baselineTrials : [baseline];
  const cTrials =
    candidateTrials && candidateTrials.length > 0
      ? candidateTrials
      : [candidate];
  const effectiveGoal = goal ?? candidate.user_context.goal;
  const repeatability =
    bTrials.length > 1 || cTrials.length > 1
      ? "repeated_trials"
      : "single_pair";

  const warnings: ComparabilityWarning[] = [];
  const unsupportedClaims: string[] = [];

  // 1. Work counts & efficiency basis
  const bWork = reliableWorkCount(baseline);
  const cWork = reliableWorkCount(candidate);
  const hasBothWork =
    bWork.count !== null &&
    cWork.count !== null &&
    bWork.source === cWork.source;
  const workBasis = hasBothWork
    ? {
        available: true,
        source: bWork.source,
        unit: cWork.unit || bWork.unit,
        baseline_count: bWork.count,
        candidate_count: cWork.count,
      }
    : {
        available: false,
        source: "none" as const,
        unit: "op",
        baseline_count: bWork.count,
        candidate_count: cWork.count,
      };
  if (!hasBothWork) {
    warnings.push({
      code: "missing_work_counts",
      severity: "warning",
      title: "Missing completed work counts",
      detail:
        "Completed work counts are not available for both runs. Raw resource rates and totals are shown, but per-operation efficiency gains or regressions cannot be established.",
    });
    unsupportedClaims.push(
      "Per-operation CPU, switch, fault, and I/O efficiency cannot be established without reliable work completion counts for both runs.",
    );
  }

  // 2. Workload, offered load, test mode, and errors
  if (
    baseline.user_context.workload &&
    candidate.user_context.workload &&
    baseline.user_context.workload !== candidate.user_context.workload
  ) {
    warnings.push({
      code: "workload_mismatch",
      severity: "blocker",
      title: "Workload descriptions differ",
      detail: `Baseline "${baseline.user_context.workload}" vs candidate "${candidate.user_context.workload}".`,
    });
  }
  if (
    baseline.user_context.offered_load &&
    candidate.user_context.offered_load &&
    baseline.user_context.offered_load !== candidate.user_context.offered_load
  ) {
    warnings.push({
      code: "offered_load_mismatch",
      severity: "warning",
      title: "Offered load differs",
      detail: `Baseline "${baseline.user_context.offered_load}" vs candidate "${candidate.user_context.offered_load}".`,
    });
  }
  if (
    baseline.user_context.test_mode !== null &&
    candidate.user_context.test_mode !== null &&
    baseline.user_context.test_mode !== candidate.user_context.test_mode
  ) {
    warnings.push({
      code: "test_mode_mismatch",
      severity: "warning",
      title: "Test modes differ",
      detail: `Baseline used ${baseline.user_context.test_mode} while candidate used ${candidate.user_context.test_mode}.`,
    });
  }
  if (
    (baseline.user_context.errors ?? 0) > 0 ||
    (candidate.user_context.errors ?? 0) > 0
  ) {
    warnings.push({
      code: "errors_present",
      severity: "warning",
      title: "Errors reported in run",
      detail: `User-reported errors: baseline ${String(baseline.user_context.errors ?? 0)}, candidate ${String(candidate.user_context.errors ?? 0)}. Failed work can make resource use look artificially low.`,
    });
  }

  // 3. Concurrency
  if (
    isNum(baseline.user_context.concurrency) &&
    isNum(candidate.user_context.concurrency) &&
    baseline.user_context.concurrency !== candidate.user_context.concurrency
  ) {
    warnings.push({
      code: "concurrency_mismatch",
      severity: "warning",
      title: "Concurrency differs",
      detail: `User-entered concurrency: baseline ${String(baseline.user_context.concurrency)} vs candidate ${String(candidate.user_context.concurrency)}.`,
    });
  } else if (
    isNum(baseline.metrics.active_threads_mean) &&
    isNum(candidate.metrics.active_threads_mean) &&
    baseline.metrics.active_threads_mean > 0 &&
    Math.abs(
      candidate.metrics.active_threads_mean -
        baseline.metrics.active_threads_mean,
    ) /
      baseline.metrics.active_threads_mean >
      0.25
  ) {
    warnings.push({
      code: "active_threads_mismatch",
      severity: "info",
      title: "Observed active thread count changed",
      detail: `Mean active threads: baseline ${baseline.metrics.active_threads_mean.toFixed(1)} vs candidate ${candidate.metrics.active_threads_mean.toFixed(1)}.`,
    });
  }

  // 4. Duration mismatch
  const bDur = baseline.window.duration_s;
  const cDur = candidate.window.duration_s;
  if (
    bDur > 0 &&
    cDur > 0 &&
    Math.abs(cDur - bDur) / Math.max(bDur, cDur) > 0.15
  ) {
    warnings.push({
      code: "duration_mismatch",
      severity:
        baseline.user_context.test_mode === "fixed_duration"
          ? "warning"
          : "info",
      title: "Measured durations differ",
      detail: `Baseline ${bDur.toFixed(1)} s vs candidate ${cDur.toFixed(1)} s. Compare rates or per-operation costs rather than raw totals.`,
    });
  }

  // 5. CPU affinity, cgroup quota, and memory limits
  if (
    baseline.identity.cpus_allowed &&
    candidate.identity.cpus_allowed &&
    baseline.identity.cpus_allowed !== candidate.identity.cpus_allowed
  ) {
    warnings.push({
      code: "cpu_affinity_changed",
      severity: "blocker",
      title: "CPU affinity changed between runs",
      detail: `Allowed CPUs: baseline "${baseline.identity.cpus_allowed}" vs candidate "${candidate.identity.cpus_allowed}".`,
    });
  }
  const bQuota = baseline.identity.cgroup_quota_us;
  const cQuota = candidate.identity.cgroup_quota_us;
  const bPeriod = baseline.identity.cgroup_period_us;
  const cPeriod = candidate.identity.cgroup_period_us;
  if (
    (bQuota !== null && cQuota !== null && bQuota !== cQuota) ||
    (bPeriod !== null && cPeriod !== null && bPeriod !== cPeriod)
  ) {
    warnings.push({
      code: "cgroup_quota_changed",
      severity: "blocker",
      title: "Cgroup CPU quota changed between runs",
      detail: `Baseline quota ${String(bQuota ?? "?")}/${String(bPeriod ?? "?")} us vs candidate ${String(cQuota ?? "?")}/${String(cPeriod ?? "?")} us. Latency and CPU changes may reflect quota changes rather than code.`,
    });
  }
  if (
    baseline.identity.cgroup_memory_max_bytes !== null &&
    candidate.identity.cgroup_memory_max_bytes !== null &&
    baseline.identity.cgroup_memory_max_bytes !==
      candidate.identity.cgroup_memory_max_bytes
  ) {
    warnings.push({
      code: "cgroup_memory_limit_changed",
      severity: "warning",
      title: "Cgroup memory limit changed between runs",
      detail: `Baseline ${String(baseline.identity.cgroup_memory_max_bytes)} B vs candidate ${String(candidate.identity.cgroup_memory_max_bytes)} B.`,
    });
  }

  // 6. Competing host load (PSI)
  const psiChecks: readonly [string, number | null, number | null][] = [
    [
      "host CPU PSI",
      baseline.metrics.host_cpu_pressure_pct,
      candidate.metrics.host_cpu_pressure_pct,
    ],
    [
      "host memory PSI",
      baseline.metrics.host_memory_pressure_pct,
      candidate.metrics.host_memory_pressure_pct,
    ],
    [
      "host I/O PSI",
      baseline.metrics.host_io_pressure_pct,
      candidate.metrics.host_io_pressure_pct,
    ],
  ];
  for (const [label, bPsi, cPsi] of psiChecks) {
    if (bPsi !== null && cPsi !== null && Math.abs(cPsi - bPsi) >= 5) {
      warnings.push({
        code: "host_load_changed",
        severity: "warning",
        title: `Competing ${label} differed`,
        detail: `Baseline ${bPsi.toFixed(1)}% vs candidate ${cPsi.toFixed(1)}%. Host-level contention may affect this comparison.`,
      });
    }
  }

  // 7. Boundary straddling & coverage
  if (
    baseline.window.straddles_start ||
    baseline.window.straddles_end ||
    candidate.window.straddles_start ||
    candidate.window.straddles_end
  ) {
    warnings.push({
      code: "boundary_straddle",
      severity: "info",
      title: "Edge samples may straddle interval boundaries",
      detail:
        "Rolling snapshot rates or 5 s rollup buckets near start/end can include activity just outside the selected interval.",
    });
  }
  if (baseline.metrics.switch_source !== candidate.metrics.switch_source) {
    warnings.push({
      code: "switch_source_mismatch",
      severity: "warning",
      title: "Switch counter source changed",
      detail: `Baseline used ${baseline.metrics.switch_source} while candidate used ${candidate.metrics.switch_source}. Schedstat timeslices and fallback voluntary switches are not directly comparable.`,
    });
  }
  if (
    baseline.coverage.pipeline_ring_drops > 0 ||
    candidate.coverage.pipeline_ring_drops > 0
  ) {
    warnings.push({
      code: "pipeline_ring_drops",
      severity: "warning",
      title: "Pipeline ring drops occurred",
      detail: `Baseline drops: ${String(baseline.coverage.pipeline_ring_drops)}, candidate drops: ${String(candidate.coverage.pipeline_ring_drops)}. Histograms omit dropped trace events.`,
    });
  }
  const allRuns: readonly SavedBaseline[] = [
    baseline,
    candidate,
    ...bTrials,
    ...cTrials,
  ];
  const anyRollupTruncated = allRuns.some((r) => r.coverage.rollup_truncated);
  const anyResourceTruncated = allRuns.some(
    (r) => r.coverage.resource_truncated,
  );
  if (anyRollupTruncated || anyResourceTruncated) {
    warnings.push({
      code: "history_truncated",
      severity: "warning",
      title: "Stored history hit collector row limits",
      detail: `Rollup truncated: baseline ${String(bTrials.some((r) => r.coverage.rollup_truncated))}, candidate ${String(cTrials.some((r) => r.coverage.rollup_truncated))}. Resource truncated: baseline ${String(bTrials.some((r) => r.coverage.resource_truncated))}, candidate ${String(cTrials.some((r) => r.coverage.resource_truncated))}. Narrow the window before trusting totals or per-operation costs.`,
    });
  }

  // Active run span inside the selected window: using observed_first..observed_last
  // (plus at least observed_duration_s for the final rollup bucket) still spans
  // mid-run outages while not penalizing a fast run that finished early inside
  // a wider manual or Scout window.
  const runSpan = (r: SavedBaseline): number => {
    if (
      r.window.observed_first !== null &&
      r.window.observed_last !== null &&
      r.window.observed_last >= r.window.observed_first
    ) {
      const span = r.window.observed_last - r.window.observed_first;
      const withSlack = Math.max(span, r.window.observed_duration_s);
      return r.window.duration_s > 0
        ? Math.min(r.window.duration_s, Math.max(withSlack, 1))
        : Math.max(withSlack, 1);
    }
    return r.window.duration_s;
  };
  const coverageRatio = (r: SavedBaseline) => {
    const span = runSpan(r);
    return span > 0 ? Math.min(1, r.window.observed_duration_s / span) : 1;
  };
  const bCovRatio = Math.min(...bTrials.map(coverageRatio));
  const cCovRatio = Math.min(...cTrials.map(coverageRatio));
  const hasGap = (r: SavedBaseline) => {
    const span = runSpan(r);
    return (
      r.coverage.largest_observation_gap_s !== null &&
      r.coverage.largest_observation_gap_s > Math.max(15, span * 0.15)
    );
  };
  const partialCoverage =
    bCovRatio < 0.85 || cCovRatio < 0.85 || allRuns.some(hasGap);
  if (partialCoverage) {
    warnings.push({
      code: "partial_observation_coverage",
      severity: "warning",
      title: "Partial observation coverage or recording gaps",
      detail: `Minimum observed coverage: baseline ${(bCovRatio * 100).toFixed(0)}% (max gap ${String(Math.round(Math.max(...bTrials.map((r) => r.coverage.largest_observation_gap_s ?? 0))))} s), candidate ${(cCovRatio * 100).toFixed(0)}% (max gap ${String(Math.round(Math.max(...cTrials.map((r) => r.coverage.largest_observation_gap_s ?? 0))))} s).`,
    });
  }

  if (
    baseline.coverage.rollup_invalid_rows > 0 ||
    candidate.coverage.rollup_invalid_rows > 0 ||
    (baseline.coverage.peak_packet_loss_pct ?? 0) > 1 ||
    (candidate.coverage.peak_packet_loss_pct ?? 0) > 1
  ) {
    warnings.push({
      code: "coverage_degraded",
      severity: "info",
      title: "Incomplete sampling or invalid rollups in one or both runs",
      detail: `Invalid rollups: baseline ${String(baseline.coverage.rollup_invalid_rows)}, candidate ${String(candidate.coverage.rollup_invalid_rows)}. Peak packet loss: baseline ${String(baseline.coverage.peak_packet_loss_pct ?? 0)}%, candidate ${String(candidate.coverage.peak_packet_loss_pct ?? 0)}%.`,
    });
  }
  if (
    !baseline.user_context.build_label ||
    !candidate.user_context.build_label
  ) {
    warnings.push({
      code: "missing_build_label",
      severity: "info",
      title: "Build label missing",
      detail:
        "A reused executable path or PID cannot prove which binary version ran; record a build label to make runs unambiguous.",
    });
  }
  if (repeatability === "single_pair") {
    warnings.push({
      code: "single_pair",
      severity: "info",
      title: "Single pair comparison",
      detail:
        "This compares one baseline run against one candidate run. It describes the observed difference and cannot establish run-to-run repeatability.",
    });
  }

  const metricRows: ComparisonMetricRow[] = [];
  const isEst =
    baseline.metrics.weighting !== "rollup_time_weighted" ||
    candidate.metrics.weighting !== "rollup_time_weighted";

  // Helper to collect per-trial metric values
  const vals = (
    list: readonly SavedBaseline[],
    pick: (r: SavedBaseline) => number | null,
  ) => list.map(pick).filter(isNum);

  // A. Per-operation cost metrics (ONLY when reliable work counts exist for both
  // runs AND monitoring coverage is complete enough to avoid dividing partial
  // observed resources by whole-run work!). Applies across all trials and also
  // blocks pipeline-work per-op costs when rollups were truncated (since rollup
  // truncation caps CPU at 200k rows while pipeline history can stay complete).
  const perOpCoverageBlocked =
    anyRollupTruncated ||
    (workBasis.source === "user_work_completed" &&
      (bCovRatio < 0.85 || cCovRatio < 0.85));
  if (perOpCoverageBlocked && workBasis.available) {
    unsupportedClaims.push(
      anyRollupTruncated
        ? "Per-operation resource costs were suppressed because rollup history hit the collector row limit in at least one run/trial; dividing truncated resource totals by complete work counts would understate cost."
        : "Per-operation resource costs were suppressed because observed monitoring covered less than 85% of the active run span in at least one run/trial; dividing partial resources by whole-run work would understate cost.",
    );
  }
  if (
    workBasis.available &&
    workBasis.baseline_count &&
    workBasis.candidate_count
  ) {
    const src: MetricSource =
      workBasis.source === "user_work_completed"
        ? "derived_from_user_work"
        : "pipeline_histogram";
    const unitSuffix = `/${workBasis.unit}`;
    // Throughput for whole-run user work uses the process's active span inside
    // the window (spanning mid-run outages without penalizing a faster run that
    // finished early inside a wider selected window).
    const throughputDur = (r: SavedBaseline) =>
      workBasis.source === "user_work_completed"
        ? runSpan(r)
        : r.window.observed_duration_s;
    const bRate =
      throughputDur(baseline) > 0
        ? workBasis.baseline_count / throughputDur(baseline)
        : null;
    const cRate =
      throughputDur(candidate) > 0
        ? workBasis.candidate_count / throughputDur(candidate)
        : null;
    metricRows.push(
      compareValueRow({
        key: "work_throughput",
        label: `Completed ${workBasis.unit}/s`,
        category: "throughput",
        unit: `${workBasis.unit}/s`,
        source: src,
        baseline: bRate,
        candidate: cRate,
        better: "higher",
      }),
    );

    if (!perOpCoverageBlocked) {
      // If a minor gap exists (85%..98% observed), scale rollup-derived totals
      // to the full active run span and mark as estimate. Never scale process
      // counter deltas (minor faults, and process-counter major faults) because
      // first-to-last counter deltas already span mid-run recording gaps.
      const scaledRollupTotal = (
        r: SavedBaseline,
        totalVal: number | null,
      ): number | null => {
        if (totalVal === null) return null;
        const span = runSpan(r);
        if (
          workBasis.source === "user_work_completed" &&
          r.window.observed_duration_s > 0 &&
          span > r.window.observed_duration_s
        ) {
          return (totalVal / r.window.observed_duration_s) * span;
        }
        return totalVal;
      };
      const perOpEstimate = isEst || bCovRatio < 0.98 || cCovRatio < 0.98;
      const perOp = (
        r: SavedBaseline,
        totalPick: (x: SavedBaseline) => number | null,
        scale = 1,
        rollupDerived = true,
      ): number | null => {
        const w = reliableWorkCount(r).count;
        const rawTotal = totalPick(r);
        const t = rollupDerived ? scaledRollupTotal(r, rawTotal) : rawTotal;
        return w && w > 0 && t !== null ? (t * scale) / w : null;
      };

      metricRows.push(
        compareValueRow({
          key: "cpu_ms_per_work",
          label: `CPU cost per ${workBasis.unit}`,
          category: "efficiency",
          unit: `ms${unitSuffix}`,
          source: src,
          baseline: perOp(baseline, (r) => r.metrics.total_cpu_s, 1000),
          candidate: perOp(candidate, (r) => r.metrics.total_cpu_s, 1000),
          baselineValues: vals(bTrials, (r) =>
            perOp(r, (x) => x.metrics.total_cpu_s, 1000),
          ),
          candidateValues: vals(cTrials, (r) =>
            perOp(r, (x) => x.metrics.total_cpu_s, 1000),
          ),
          better: "lower",
          isEstimate: perOpEstimate,
        }),
      );
      if (
        baseline.metrics.total_switches !== null &&
        candidate.metrics.total_switches !== null
      ) {
        metricRows.push(
          compareValueRow({
            key: "switches_per_work",
            label: `Scheduler timeslices per ${workBasis.unit}`,
            category: "efficiency",
            unit: `timeslices${unitSuffix}`,
            source: src,
            baseline: perOp(baseline, (r) => r.metrics.total_switches),
            candidate: perOp(candidate, (r) => r.metrics.total_switches),
            baselineValues: vals(bTrials, (r) =>
              perOp(r, (x) => x.metrics.total_switches),
            ),
            candidateValues: vals(cTrials, (r) =>
              perOp(r, (x) => x.metrics.total_switches),
            ),
            better: "lower",
            isEstimate: perOpEstimate,
          }),
        );
      }
      if (
        baseline.metrics.total_voluntary_switches !== null &&
        candidate.metrics.total_voluntary_switches !== null
      ) {
        metricRows.push(
          compareValueRow({
            key: "voluntary_switches_per_work",
            label: `Voluntary switches per ${workBasis.unit}`,
            category: "efficiency",
            unit: `switches${unitSuffix}`,
            source: src,
            baseline: perOp(
              baseline,
              (r) => r.metrics.total_voluntary_switches,
            ),
            candidate: perOp(
              candidate,
              (r) => r.metrics.total_voluntary_switches,
            ),
            better: "lower",
            isEstimate: perOpEstimate,
          }),
        );
      }
      if (
        baseline.metrics.total_major_faults !== null ||
        candidate.metrics.total_major_faults !== null
      ) {
        // Only scale total_major_faults when it came from thread rollups rather
        // than a first-to-last process counter delta (process_major_faults_per_s).
        const isCounterDelta = (r: SavedBaseline) =>
          r.metrics.process_major_faults_per_s !== null;
        metricRows.push(
          compareValueRow({
            key: "major_faults_per_work",
            label: `Major faults per ${workBasis.unit}`,
            category: "efficiency",
            unit: `faults${unitSuffix}`,
            source: src,
            baseline: perOp(
              baseline,
              (r) => r.metrics.total_major_faults,
              1,
              !isCounterDelta(baseline),
            ),
            candidate: perOp(
              candidate,
              (r) => r.metrics.total_major_faults,
              1,
              !isCounterDelta(candidate),
            ),
            better: "lower",
            isEstimate:
              perOpEstimate &&
              (!isCounterDelta(baseline) || !isCounterDelta(candidate)),
          }),
        );
      }
      if (
        baseline.metrics.total_minor_faults !== null &&
        candidate.metrics.total_minor_faults !== null
      ) {
        // total_minor_faults is always a first-to-last process counter delta
        // and already spans mid-run recording gaps, so never extrapolate it.
        metricRows.push(
          compareValueRow({
            key: "minor_faults_per_work",
            label: `Process minor faults per ${workBasis.unit}`,
            category: "efficiency",
            unit: `faults${unitSuffix}`,
            source: src,
            baseline: perOp(
              baseline,
              (r) => r.metrics.total_minor_faults,
              1,
              false,
            ),
            candidate: perOp(
              candidate,
              (r) => r.metrics.total_minor_faults,
              1,
              false,
            ),
            better: "lower",
            isEstimate: false,
          }),
        );
      }
      if (
        baseline.metrics.total_read_bytes !== null &&
        candidate.metrics.total_read_bytes !== null
      ) {
        metricRows.push(
          compareValueRow({
            key: "read_bytes_per_work",
            label: `Syscall read bytes per ${workBasis.unit}`,
            category: "efficiency",
            unit: `B${unitSuffix}`,
            source: src,
            baseline: perOp(baseline, (r) => r.metrics.total_read_bytes),
            candidate: perOp(candidate, (r) => r.metrics.total_read_bytes),
            better: "lower",
            isEstimate: perOpEstimate,
          }),
        );
      }
      if (
        baseline.metrics.total_write_bytes !== null &&
        candidate.metrics.total_write_bytes !== null
      ) {
        metricRows.push(
          compareValueRow({
            key: "write_bytes_per_work",
            label: `Syscall write bytes per ${workBasis.unit}`,
            category: "efficiency",
            unit: `B${unitSuffix}`,
            source: src,
            baseline: perOp(baseline, (r) => r.metrics.total_write_bytes),
            candidate: perOp(candidate, (r) => r.metrics.total_write_bytes),
            better: "lower",
            isEstimate: perOpEstimate,
          }),
        );
      }
    }
  }

  // B. Pipeline histograms (compatible bucket merging!)
  if (baseline.pipeline && candidate.pipeline) {
    const bByStage = new Map<string, SavedPipelineStage[]>();
    const cByStage = new Map<string, SavedPipelineStage[]>();
    for (const t of bTrials) {
      for (const s of t.pipeline?.stages ?? []) {
        const arr = bByStage.get(s.name) ?? [];
        arr.push(s);
        bByStage.set(s.name, arr);
      }
    }
    for (const t of cTrials) {
      for (const s of t.pipeline?.stages ?? []) {
        const arr = cByStage.get(s.name) ?? [];
        arr.push(s);
        cByStage.set(s.name, arr);
      }
    }
    const bEdges = bTrials
      .map((t) => t.pipeline?.bucket_edges ?? [])
      .filter((e) => e.length > 0);
    const cEdges = cTrials
      .map((t) => t.pipeline?.bucket_edges ?? [])
      .filter((e) => e.length > 0);
    for (const [stageName, bStages] of bByStage) {
      const cStages = cByStage.get(stageName);
      if (!cStages) continue;
      const bSvc = combineHistograms(
        bStages.map((s) => s.svc),
        bStages.map((_, i) => bEdges[i] ?? bEdges[0] ?? []),
      );
      const cSvc = combineHistograms(
        cStages.map((s) => s.svc),
        cStages.map((_, i) => cEdges[i] ?? cEdges[0] ?? []),
      );
      const bWait = combineHistograms(
        bStages.map((s) => s.wait),
        bStages.map((_, i) => bEdges[i] ?? bEdges[0] ?? []),
      );
      const cWait = combineHistograms(
        cStages.map((s) => s.wait),
        cStages.map((_, i) => cEdges[i] ?? cEdges[0] ?? []),
      );
      const note =
        !bSvc.compatible || !cSvc.compatible
          ? (bSvc.reason ?? cSvc.reason)
          : `${HISTOGRAM_RESOLUTION_NOTE} Samples: baseline ${String(bSvc.count)}, candidate ${String(cSvc.count)}.`;
      metricRows.push(
        compareValueRow({
          key: `pipeline:${stageName}:svc_p50_ns`,
          label: `${stageName} service p50`,
          category: "latency",
          unit: "ns",
          source: "pipeline_histogram",
          baseline: bSvc.compatible ? bSvc.p50_ns : null,
          candidate: cSvc.compatible ? cSvc.p50_ns : null,
          better: "lower",
          note,
        }),
        compareValueRow({
          key: `pipeline:${stageName}:svc_p99_ns`,
          label: `${stageName} service p99`,
          category: "latency",
          unit: "ns",
          source: "pipeline_histogram",
          baseline: bSvc.compatible ? bSvc.p99_ns : null,
          candidate: cSvc.compatible ? cSvc.p99_ns : null,
          better: "lower",
          note,
        }),
        compareValueRow({
          key: `pipeline:${stageName}:wait_p99_ns`,
          label: `${stageName} queue wait p99`,
          category: "latency",
          unit: "ns",
          source: "pipeline_histogram",
          baseline: bWait.compatible ? bWait.p99_ns : null,
          candidate: cWait.compatible ? cWait.p99_ns : null,
          better: "lower",
          note:
            !bWait.compatible || !cWait.compatible
              ? (bWait.reason ?? cWait.reason)
              : `${HISTOGRAM_RESOLUTION_NOTE} Samples: baseline ${String(bWait.count)}, candidate ${String(cWait.count)}.`,
        }),
        compareValueRow({
          key: `pipeline:${stageName}:rate_hz`,
          label: `${stageName} rate`,
          category: "throughput",
          unit: "msg/s",
          source: "pipeline_histogram",
          baseline: bStages[0]?.rate_hz ?? null,
          candidate: cStages[0]?.rate_hz ?? null,
          better: "higher",
        }),
      );
    }
  }

  // C. Process Rates, Totals, Memory, Scheduling, I/O, and Context
  // Without completed work counts, raw CPU rate and total stay strictly
  // neutral even when goal === "cpu_cost" so doing less work is NEVER called
  // an improvement. When work counts exist, cpu_ms_per_work is the efficiency
  // verdict and raw CPU rate/total remain neutral context.
  const coreSpecs: readonly {
    key: keyof SavedBaseline["metrics"];
    label: string;
    category: MetricCategory;
    unit: string;
    better: BetterDirection;
    estimate?: boolean;
  }[] = [
    {
      key: "cpu_pct",
      label: "Mean CPU rate",
      category: "cpu",
      unit: "% of 1 core",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "total_cpu_s",
      label: "Total CPU time",
      category: "cpu",
      unit: "CPU-s",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "user_pct",
      label: "Mean user CPU",
      category: "cpu",
      unit: "% of 1 core",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "system_pct",
      label: "Mean system CPU",
      category: "cpu",
      unit: "% of 1 core",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "run_delay_pct",
      label: "Mean runnable delay",
      category: "scheduling",
      unit: "%",
      better: "lower",
      estimate: isEst,
    },
    {
      key: "timeslices_per_s",
      label: "Scheduler timeslices/s",
      category: "scheduling",
      unit: "/s",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "voluntary_switches_per_s",
      label: "Voluntary switches/s",
      category: "scheduling",
      unit: "/s",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "major_faults_per_s",
      label: "Thread major faults/s",
      category: "memory",
      unit: "/s",
      better: "lower",
      estimate: isEst,
    },
    {
      key: "process_minor_faults_per_s",
      label: "Process minor faults/s",
      category: "memory",
      unit: "/s",
      better: "lower",
    },
    {
      key: "process_major_faults_per_s",
      label: "Process major faults/s",
      category: "memory",
      unit: "/s",
      better: "lower",
    },
    {
      key: "peak_rss_bytes",
      label: "Peak RSS",
      category: "memory",
      unit: "bytes",
      better: "lower",
    },
    {
      key: "mean_rss_bytes",
      label: "Mean RSS",
      category: "memory",
      unit: "bytes",
      better: "lower",
    },
    {
      key: "peak_swap_bytes",
      label: "Peak swap",
      category: "memory",
      unit: "bytes",
      better: "lower",
    },
    {
      key: "read_bps",
      label: "Syscall read rate",
      category: "io",
      unit: "B/s",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "write_bps",
      label: "Syscall write rate",
      category: "io",
      unit: "B/s",
      better: "neutral",
      estimate: isEst,
    },
    {
      key: "cgroup_throttled_pct",
      label: "Cgroup CPU throttling",
      category: "context",
      unit: "%",
      better: "lower",
    },
    {
      key: "host_cpu_pressure_pct",
      label: "Host CPU pressure (PSI)",
      category: "context",
      unit: "%",
      better: "neutral",
    },
    {
      key: "cgroup_cpu_pressure_pct",
      label: "Cgroup CPU pressure (PSI)",
      category: "context",
      unit: "%",
      better: "lower",
    },
    {
      key: "host_memory_pressure_pct",
      label: "Host memory pressure (PSI)",
      category: "context",
      unit: "%",
      better: "neutral",
    },
    {
      key: "cgroup_memory_pressure_pct",
      label: "Cgroup memory pressure (PSI)",
      category: "context",
      unit: "%",
      better: "lower",
    },
    {
      key: "tcp_rx_queue_peak",
      label: "Peak TCP Rx queue",
      category: "context",
      unit: "bytes",
      better: "lower",
    },
    {
      key: "tcp_tx_queue_peak",
      label: "Peak TCP Tx queue",
      category: "context",
      unit: "bytes",
      better: "lower",
    },
  ];

  for (const spec of coreSpecs) {
    const pick = (r: SavedBaseline): number | null => {
      const value = r.metrics[spec.key];
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    };
    const bVal = pick(baseline);
    const cVal = pick(candidate);
    if (bVal === null && cVal === null) continue;
    metricRows.push(
      compareValueRow({
        key: spec.key,
        label: spec.label,
        category: spec.category,
        unit: spec.unit,
        source: "recorded",
        baseline: bVal,
        candidate: cVal,
        baselineValues: vals(bTrials, pick),
        candidateValues: vals(cTrials, pick),
        better: spec.better,
        isEstimate: spec.estimate,
      }),
    );
  }

  const priority = (row: ComparisonMetricRow): number => {
    let w = Math.abs(row.relative_pct ?? 10);
    if (row.category === "efficiency") w += 50;
    if (effectiveGoal === "latency" && row.category === "latency") w += 60;
    if (effectiveGoal === "throughput" && row.category === "throughput")
      w += 60;
    if (effectiveGoal === "memory" && row.category === "memory") w += 55;
    if (
      effectiveGoal === "cpu_cost" &&
      (row.category === "efficiency" || row.category === "cpu")
    )
      w += 55;
    return w;
  };
  const improvements = metricRows
    .filter((r) => r.verdict === "improved")
    .sort((a, b) => priority(b) - priority(a));
  const regressions = metricRows
    .filter((r) => r.verdict === "regressed")
    .sort((a, b) => priority(b) - priority(a));

  const maxElapsed = Math.max(
    baseline.window.duration_s,
    candidate.window.duration_s,
    ...baseline.series.map((p) => p.elapsed_s),
    ...candidate.series.map((p) => p.elapsed_s),
    1,
  );

  return {
    goal: effectiveGoal,
    repeatability,
    baseline: {
      id: baseline.id,
      name: baseline.name,
      build_label: baseline.user_context.build_label ?? null,
      target_key: baseline.target_key,
      session: baseline.identity.session,
      pid: baseline.identity.pid,
      window: baseline.window,
      user_context: baseline.user_context,
      trials: bTrials.length,
    },
    candidate: {
      id: candidate.id,
      name: candidate.name,
      build_label: candidate.user_context.build_label ?? null,
      target_key: candidate.target_key,
      session: candidate.identity.session,
      pid: candidate.identity.pid,
      window: candidate.window,
      user_context: candidate.user_context,
      trials: cTrials.length,
    },
    comparability_warnings: warnings,
    unsupported_claims: unsupportedClaims,
    work_basis: workBasis,
    improvements,
    regressions,
    metrics: metricRows,
    thread_groups: matchThreadGroups(baseline.groups, candidate.groups),
    overlay: {
      max_elapsed_s: maxElapsed,
      baseline_series: baseline.series,
      candidate_series: candidate.series,
    },
  };
}
