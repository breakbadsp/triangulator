import type { GoalMetric, SavedBaseline } from "../api/performance";
import type { Level } from "./findings";
import type { ProfileFinding, ProfileRun, ProfileWindow } from "./profile";

export type ProblemScope =
  "application" | "cgroup" | "host" | "mixed" | "monitor";

export type ProblemCategory =
  | "process_availability"
  | "pipeline_latency_or_drops"
  | "cpu_starvation_or_throttling"
  | "memory_pressure_and_faults"
  | "io_and_kernel_waits"
  | "lock_or_wakeup_contention"
  | "network_and_socket_backlogs"
  | "observability_gap";

export type Confidence = "high" | "medium" | "low";

export type DiagnosisStatus =
  "problems_found" | "quiet_complete" | "quiet_with_gaps" | "insufficient_data";

export interface StoredEpisodeHint {
  readonly id: string;
  readonly kind: string;
  readonly severity: string;
  readonly start: number;
  readonly end: number | null;
  readonly summary: string;
}

export interface MeasuredValue {
  readonly metric: string;
  readonly value: number;
  readonly unit: string;
  readonly baseline_value?: number | null;
  readonly delta?: number | null;
  readonly source: string;
}

export interface AffectedThread {
  readonly tid: number;
  readonly generation: number | null;
  readonly name: string;
  readonly group: string;
  readonly metric: string;
  readonly value: number;
  readonly peak: number;
}

export interface RankedProblem {
  readonly rank: number;
  readonly id: string;
  readonly category: ProblemCategory;
  readonly title: string;
  readonly scope: ProblemScope;
  readonly severity: Exclude<Level, "good">;
  readonly confidence: Confidence;
  readonly impact_score: number;
  readonly basis:
    "application_timing" | "resource_observations" | "monitor_state";
  readonly interval: {
    readonly start: number;
    readonly end: number;
    readonly duration_s: number;
    readonly peak_at: number;
  };
  readonly affected_threads: readonly AffectedThread[];
  readonly measured_values: readonly MeasuredValue[];
  readonly supporting_signals: readonly string[];
  readonly conflicting_signals: readonly string[];
  readonly plausible_explanations: readonly string[];
  readonly next_check: string;
  readonly inspect: {
    readonly at: number;
    readonly tid?: number;
    readonly section?: string;
    readonly incident_ids?: readonly string[];
  };
  readonly parallel_wait_note?: string;
}

export interface DiagnosisReport {
  readonly status: DiagnosisStatus;
  readonly goal: GoalMetric;
  readonly summary: string;
  readonly reference_label: string | null;
  readonly problems: readonly RankedProblem[];
  readonly coverage_notes: readonly string[];
}

export interface RankProblemsInput {
  readonly run: ProfileRun;
  readonly window?: ProfileWindow;
  readonly reference?: ProfileRun | SavedBaseline | null;
  readonly episodes?: readonly StoredEpisodeHint[];
  readonly goal?: GoalMetric;
}

interface Candidate {
  id: string;
  category: ProblemCategory;
  title: string;
  scope: ProblemScope;
  severity: Exclude<Level, "good">;
  confidence: Confidence;
  impact_score: number;
  basis: "application_timing" | "resource_observations" | "monitor_state";
  interval: {
    start: number;
    end: number;
    duration_s: number;
    peak_at: number;
  };
  affected_threads: AffectedThread[];
  measured_values: MeasuredValue[];
  supporting_signals: string[];
  conflicting_signals: string[];
  plausible_explanations: string[];
  next_check: string;
  inspect: {
    at: number;
    tid?: number;
    section?: string;
    incident_ids?: string[];
  };
  parallel_wait_note?: string;
}

function isSavedBaseline(
  ref: ProfileRun | SavedBaseline,
): ref is SavedBaseline {
  return "user_context" in ref && "metrics" in ref;
}

function refMetric(
  ref: ProfileRun | SavedBaseline | null | undefined,
  key:
    | "cpu_pct"
    | "run_delay_pct"
    | "major_faults_per_s"
    | "cgroup_throttled_pct"
    | "rss_bytes"
    | "host_cpu_pressure_pct"
    | "cgroup_memory_pressure_pct",
): number | null {
  if (!ref) return null;
  if (isSavedBaseline(ref)) {
    if (key === "rss_bytes") return ref.metrics.peak_rss_bytes;
    return ref.metrics[key];
  }
  if (
    key === "cpu_pct" ||
    key === "run_delay_pct" ||
    key === "major_faults_per_s"
  )
    return ref.observed_thread_sums[key]?.mean ?? null;
  if (key === "rss_bytes") return ref.context.rss_bytes?.peak ?? null;
  return ref.context[key]?.mean ?? null;
}

function refPipelineWorstP99(
  ref: ProfileRun | SavedBaseline | null | undefined,
): number | null {
  const pipe = ref?.pipeline;
  if (!pipe || pipe.stages.length === 0) return null;
  let worst = 0;
  for (const s of pipe.stages) {
    const p99 = s.wait.p99_ns + s.svc.p99_ns;
    if (s.wait.count > 0 || s.svc.count > 0) worst = Math.max(worst, p99);
  }
  return worst > 0 ? worst : null;
}

function runDuration(run: ProfileRun, window?: ProfileWindow): number {
  if (window && window.end > window.start) return window.end - window.start;
  return Math.max(1, run.last - run.first);
}

function confidenceFrom(input: {
  observations: number;
  corroborators: number;
  hasGaps: boolean;
  invalidRatio: number;
  singleSnapshot?: boolean;
}): Confidence {
  if (
    input.singleSnapshot ||
    input.invalidRatio > 0.35 ||
    (input.observations <= 1 && input.corroborators === 0)
  )
    return "low";
  if (input.hasGaps || input.invalidRatio > 0.1 || input.corroborators === 0)
    return "medium";
  return "high";
}

function findingsMatching(
  findings: readonly ProfileFinding[],
  predicate: (f: ProfileFinding) => boolean,
) {
  return findings.filter(predicate);
}

function spanOf(
  items: readonly ProfileFinding[],
  fallbackStart: number,
  fallbackEnd: number,
  fallbackPeak: number,
) {
  if (items.length === 0) {
    return {
      start: fallbackStart,
      end: fallbackEnd,
      duration_s: Math.max(0, fallbackEnd - fallbackStart),
      peak_at: fallbackPeak,
    };
  }
  const start = Math.min(...items.map((f) => f.first_at));
  const end = Math.max(...items.map((f) => f.last_at));
  const worst = items[0];
  return {
    start,
    end,
    duration_s: Math.max(0, end - start),
    peak_at: worst ? worst.at : fallbackPeak,
  };
}

function goalWeight(category: ProblemCategory, goal: GoalMetric): number {
  if (category === "process_availability") return 1.5;
  if (goal === "latency") {
    if (category === "pipeline_latency_or_drops") return 1.4;
    if (category === "cpu_starvation_or_throttling") return 1.3;
    if (category === "lock_or_wakeup_contention") return 1.25;
  }
  if (goal === "throughput") {
    if (category === "pipeline_latency_or_drops") return 1.35;
    if (category === "cpu_starvation_or_throttling") return 1.3;
    if (category === "io_and_kernel_waits") return 1.2;
  }
  if (goal === "cpu_cost" && category === "cpu_starvation_or_throttling")
    return 1.35;
  if (goal === "memory" && category === "memory_pressure_and_faults")
    return 1.35;
  return 1.0;
}

const SEVERITY_BASE: Record<Exclude<Level, "good">, number> = {
  critical: 100,
  serious: 70,
  warning: 40,
  info: 15,
};

/**
 * Deterministically groups related symptoms and ranks performance problems by
 * goal impact, sustained duration, recurrence, and corroboration. Keeps
 * confidence separate from severity and never sums parallel thread waits to
 * claim elapsed time saved.
 */
export function rankProblems({
  run,
  window,
  reference,
  episodes = [],
  goal = "general",
}: RankProblemsInput): DiagnosisReport {
  const winDur = runDuration(run, window);
  const coverageNotes: string[] = [];
  const totalRollups =
    run.coverage.rollup_valid_rows + run.coverage.rollup_invalid_rows;
  const invalidRatio =
    totalRollups > 0 ? run.coverage.rollup_invalid_rows / totalRollups : 0;
  const expectedStep = Math.max(
    run.recording_interval_s ?? 5,
    run.rollups.window_s ?? 5,
    5,
  );
  // recordedProfile fetches at most 64 stratified snapshots across the window,
  // so healthy long windows (e.g. 1 h) naturally space snapshots by ~winDur/64.
  const replayStride = run.frames >= 2 && winDur > 0 ? winDur / 64 : 0;
  const snapshotGapThreshold = Math.max(
    expectedStep * 3,
    replayStride * 2.5,
    Math.min(30, winDur * 0.15),
  );
  const snapshotGap =
    run.coverage.largest_observation_gap_s !== null &&
    run.coverage.largest_observation_gap_s > snapshotGapThreshold;
  const rollupWindow = run.rollups.window_s ?? 5;
  // Allow one rollup window of slack for an in-progress boundary bucket
  // (e.g. a 30 s live profile stopped after 25 s of closed 5 s rollups).
  const rollupIncomplete =
    run.rollups.available &&
    winDur > rollupWindow * 2 &&
    run.rollups.observed_duration_s + rollupWindow < winDur * 0.85;
  const majorGap = snapshotGap || rollupIncomplete;
  const singleSnapshot =
    run.frames <= 1 && !run.coverage.rollup_available && run.threads.length > 0;
  const noObservations =
    run.frames === 0 &&
    !run.coverage.rollup_available &&
    run.threads.length === 0;

  if (snapshotGap)
    coverageNotes.push(
      `Largest observation gap was ${String(Math.round(run.coverage.largest_observation_gap_s ?? 0))} s out of ${String(Math.round(winDur))} s.`,
    );
  if (rollupIncomplete)
    coverageNotes.push(
      `Observed rollup time covered ${String(Math.round(run.rollups.observed_duration_s))} s of ${String(Math.round(winDur))} s window.`,
    );
  if (run.coverage.rollup_invalid_rows > 0)
    coverageNotes.push(
      `${String(run.coverage.rollup_invalid_rows)} invalid rollup rows excluded from means.`,
    );
  if (run.coverage.short_lived_threads > 0)
    coverageNotes.push(
      `${String(run.coverage.short_lived_threads)} short-lived thread lifetimes had too few ticks for valid rollup rates.`,
    );
  for (const note of run.coverage.affected_metrics)
    coverageNotes.push(`${note.metric}: ${note.reason}`);

  const candidates: Candidate[] = [];
  const episodeIdsFor = (kinds: readonly string[]) =>
    episodes.filter((e) => kinds.includes(e.kind)).map((e) => e.id);

  // 1. Process availability / monitor failure / frozen process
  const availFindings = findingsMatching(
    run.findings,
    (f) =>
      f.type === "monitor" ||
      f.title.includes("stopped") ||
      f.title.includes("Target process ended") ||
      f.title.includes("absent") ||
      f.title.includes("Sampler is silent"),
  );
  const unusableVisibility = findingsMatching(run.findings, (f) =>
    f.title.includes("unreadable"),
  );
  if (availFindings.length > 0) {
    const worst = availFindings[0];
    if (worst) {
      const span = spanOf(availFindings, run.first, run.last, worst.at);
      const isCrit = worst.level === "critical";
      const ids = episodeIdsFor(["monitor"]);
      candidates.push({
        id: "process-availability",
        category: "process_availability",
        title: worst.title,
        scope: worst.type === "monitor" ? "monitor" : "application",
        severity: worst.level === "good" ? "warning" : worst.level,
        confidence: "high",
        impact_score:
          SEVERITY_BASE[isCrit ? "critical" : "warning"] *
            goalWeight("process_availability", goal) +
          ids.length * 8,
        basis: "monitor_state",
        interval: span,
        affected_threads: [],
        measured_values: [
          ...(run.peak_packet_loss_pct !== null && run.peak_packet_loss_pct > 1
            ? [
                {
                  metric: "peak_packet_loss_pct",
                  value: run.peak_packet_loss_pct,
                  unit: "%",
                  source: "collector health",
                },
              ]
            : []),
        ],
        supporting_signals: availFindings.map((f) => `${f.title}: ${f.detail}`),
        conflicting_signals: [],
        plausible_explanations: [
          worst.type === "monitor"
            ? "Monitoring continuity was interrupted or packets were dropped between sampler and collector."
            : "The process was frozen by a signal or exited during the interval.",
        ],
        next_check:
          "Inspect Last process exit and Monitor health at the peak timestamp to confirm whether the target or sampler stopped.",
        inspect: {
          at: worst.at,
          section: "monitor",
          ...(ids.length ? { incident_ids: ids } : {}),
        },
      });
    }
  }

  // 2. Pipeline latency / drops / SLA breaches (application timing)
  const pipeline = run.pipeline;
  const worstPipeStage =
    pipeline?.stages.reduce<(typeof pipeline.stages)[number] | null>(
      (best, stage) => {
        const score =
          stage.dropped * 1000 +
          stage.sla_breaches * 100 +
          (stage.wait.p99_ns + stage.svc.p99_ns) / 1e6;
        const bestScore = best
          ? best.dropped * 1000 +
            best.sla_breaches * 100 +
            (best.wait.p99_ns + best.svc.p99_ns) / 1e6
          : -1;
        return score > bestScore ? stage : best;
      },
      null,
    ) ?? null;
  const currentPipeP99 = worstPipeStage
    ? worstPipeStage.wait.p99_ns + worstPipeStage.svc.p99_ns
    : null;
  const basePipeP99 = refPipelineWorstP99(reference);
  const pipeRegressed =
    currentPipeP99 !== null &&
    basePipeP99 !== null &&
    currentPipeP99 > basePipeP99 * 1.2;
  const hasPipeIssue =
    worstPipeStage !== null &&
    (worstPipeStage.dropped > 0 ||
      worstPipeStage.sla_breaches > 0 ||
      pipeRegressed);

  // 3. CPU starvation, cgroup quota throttling, and core saturation (GROUPED!)
  const isCpuFinding = (f: ProfileFinding) =>
    f.title.includes("saturating a core") ||
    f.title.includes("waiting for CPU") ||
    f.title.includes("waits for CPU") ||
    f.title.includes("wait for CPU") ||
    f.title.includes("throttl") ||
    f.title.includes("CPU quota") ||
    f.title.includes("CPU pressure");
  const isIoFinding = (f: ProfileFinding) =>
    f.title.includes("uninterruptible kernel wait") ||
    f.title.includes("wait for I/O") ||
    f.title.includes("I/O is stalling") ||
    f.title.includes("I/O pressure");
  const isMemoryFinding = (f: ProfileFinding) =>
    f.type === "memory" ||
    f.title.includes("major page fault") ||
    f.title.includes("Memory is thrashing") ||
    f.title.includes("wait for memory") ||
    f.title.includes("swap") ||
    f.title.includes("OOM") ||
    (f.title.toLowerCase().includes("memory") && !f.title.includes("TCP"));

  const cpuFindings = findingsMatching(run.findings, isCpuFinding);
  const throttleMean = run.context.cgroup_throttled_pct?.mean ?? null;
  const throttlePeak = run.context.cgroup_throttled_pct?.peak ?? null;
  const hostCpuPsi = run.context.host_cpu_pressure_pct?.mean ?? null;
  const cgroupCpuPsi = run.context.cgroup_cpu_pressure_pct?.mean ?? null;
  const runDelayMean = run.observed_thread_sums.run_delay_pct?.mean ?? null;
  const cpuMean = run.observed_thread_sums.cpu_pct?.mean ?? null;
  const delayedThreads = run.threads
    .filter(
      (t) =>
        (t.metrics.run_delay_pct?.mean ?? 0) >= 10 ||
        (t.metrics.run_delay_pct?.peak ?? 0) >= 20,
    )
    .sort(
      (a, b) =>
        (b.metrics.run_delay_pct?.mean ?? 0) -
        (a.metrics.run_delay_pct?.mean ?? 0),
    );
  const saturatedThreads = run.threads
    .filter(
      (t) =>
        (t.metrics.cpu_pct?.mean ?? 0) >= 85 ||
        (t.metrics.cpu_pct?.peak ?? 0) >= 92,
    )
    .sort(
      (a, b) => (b.metrics.cpu_pct?.mean ?? 0) - (a.metrics.cpu_pct?.mean ?? 0),
    );

  const hasCpuProblem =
    cpuFindings.length > 0 ||
    (throttleMean ?? 0) >= 5 ||
    (delayedThreads.length > 0 && (runDelayMean ?? 0) >= 10) ||
    saturatedThreads.length > 0 ||
    (hostCpuPsi ?? 0) >= 10 ||
    (cgroupCpuPsi ?? 0) >= 10;

  if (hasCpuProblem) {
    const isCgroup =
      (throttleMean ?? 0) >= 5 ||
      ((cgroupCpuPsi ?? 0) >= 10 &&
        (cgroupCpuPsi ?? 0) > (hostCpuPsi ?? 0) + 5);
    const isHost = !isCgroup && (hostCpuPsi ?? 0) >= 10;
    const scope: ProblemScope = isCgroup
      ? "cgroup"
      : isHost
        ? "host"
        : saturatedThreads.length > 0
          ? "application"
          : "mixed";
    const worstDelayed = delayedThreads[0];
    const worstSat = saturatedThreads[0];
    const peakAt =
      worstDelayed?.metrics.run_delay_pct?.at ??
      run.context.cgroup_throttled_pct?.at ??
      worstSat?.metrics.cpu_pct?.at ??
      cpuFindings[0]?.at ??
      run.last;
    const obsCount = Math.max(
      worstDelayed?.metrics.run_delay_pct?.n ?? 0,
      run.context.cgroup_throttled_pct?.n ?? 0,
      worstSat?.metrics.cpu_pct?.n ?? 0,
      ...cpuFindings.map((f) => f.observations),
    );
    const span =
      cpuFindings.length > 0
        ? spanOf(cpuFindings, run.first, run.last, peakAt)
        : {
            start: worstDelayed?.first ?? worstSat?.first ?? run.first,
            end: worstDelayed?.last ?? worstSat?.last ?? run.last,
            duration_s: Math.max(
              0,
              (worstDelayed?.last ?? worstSat?.last ?? run.last) -
                (worstDelayed?.first ?? worstSat?.first ?? run.first),
            ),
            peak_at: peakAt,
          };
    const sustainedFraction = Math.min(
      1,
      Math.max(
        span.duration_s / Math.max(1, winDur),
        run.frames > 0 ? obsCount / run.frames : 0,
      ),
    );
    const severity: Exclude<Level, "good"> =
      (isCgroup &&
        (throttleMean ?? 0) >= 20 &&
        (worstDelayed?.metrics.run_delay_pct?.mean ?? 0) >= 15) ||
      (worstSat &&
        (worstSat.metrics.cpu_pct?.mean ?? 0) >= 92 &&
        sustainedFraction >= 0.4) ||
      cpuFindings.some((f) => f.level === "serious" || f.level === "critical")
        ? "serious"
        : "warning";

    const measured: MeasuredValue[] = [];
    // Keep process-level baselines strictly matched against process-level sums
    // so a single thread is never subtracted from a whole-process baseline.
    if (runDelayMean !== null && runDelayMean > 0) {
      const refVal = refMetric(reference, "run_delay_pct");
      measured.push({
        metric: "process run_delay_pct",
        value: runDelayMean,
        unit: "%",
        baseline_value: refVal,
        delta: refVal !== null ? runDelayMean - refVal : null,
        source: "schedstat",
      });
    }
    if (worstDelayed?.metrics.run_delay_pct) {
      measured.push({
        metric: `${worstDelayed.name} run_delay_pct`,
        value: worstDelayed.metrics.run_delay_pct.mean,
        unit: "%",
        source: "schedstat",
      });
    }
    if (throttleMean !== null && throttleMean > 0) {
      const refVal = refMetric(reference, "cgroup_throttled_pct");
      measured.push({
        metric: "cgroup_throttled_pct",
        value: throttleMean,
        unit: "%",
        baseline_value: refVal,
        delta: refVal !== null ? throttleMean - refVal : null,
        source: "cgroup cpu.stat",
      });
    }
    if (cpuMean !== null && cpuMean > 0 && reference) {
      const refVal = refMetric(reference, "cpu_pct");
      measured.push({
        metric: "process cpu_pct",
        value: cpuMean,
        unit: "% of 1 core",
        baseline_value: refVal,
        delta: refVal !== null ? cpuMean - refVal : null,
        source: "task stat",
      });
    }
    if (worstSat?.metrics.cpu_pct) {
      measured.push({
        metric: `${worstSat.name} cpu_pct`,
        value: worstSat.metrics.cpu_pct.mean,
        unit: "% of 1 core",
        source: "task stat",
      });
    }
    if (hostCpuPsi !== null && hostCpuPsi >= 5) {
      measured.push({
        metric: "host_cpu_pressure_pct",
        value: hostCpuPsi,
        unit: "%",
        source: "/proc/pressure/cpu",
      });
    }
    if (hasPipeIssue && currentPipeP99 !== null) {
      measured.push({
        metric: `${worstPipeStage.name} latency p99`,
        value: currentPipeP99 / 1e6,
        unit: "ms",
        baseline_value: basePipeP99 !== null ? basePipeP99 / 1e6 : null,
        delta:
          basePipeP99 !== null ? (currentPipeP99 - basePipeP99) / 1e6 : null,
        source: "pipeline histogram",
      });
    }

    const supporting: string[] = [];
    const conflicting: string[] = [];
    if (isCgroup)
      supporting.push(
        `Cgroup CPU throttling averaged ${(throttleMean ?? 0).toFixed(1)}% (peak ${(throttlePeak ?? 0).toFixed(1)}%).`,
      );
    if (worstDelayed?.metrics.run_delay_pct)
      supporting.push(
        `${worstDelayed.name} (TID ${String(worstDelayed.tid)}) spent ${worstDelayed.metrics.run_delay_pct.mean.toFixed(1)}% of time runnable waiting for CPU.`,
      );
    if (worstSat?.metrics.cpu_pct)
      supporting.push(
        `${worstSat.name} (TID ${String(worstSat.tid)}) averaged ${worstSat.metrics.cpu_pct.mean.toFixed(1)}% of one core.`,
      );
    if (hasPipeIssue)
      supporting.push(
        `Coincides with pipeline stage ${worstPipeStage.name} degradation (${String(worstPipeStage.sla_breaches)} SLA breaches, ${String(worstPipeStage.dropped)} drops${pipeRegressed ? ", p99 worsened vs reference" : ""}).`,
      );
    if (isCgroup && (hostCpuPsi ?? 0) < 5)
      conflicting.push(
        `Host-wide CPU pressure stayed low (${(hostCpuPsi ?? 0).toFixed(1)}%), pointing to the cgroup quota rather than host saturation.`,
      );
    if (!pipeline)
      conflicting.push(
        "No application pipeline timing is present to directly measure end-to-end request latency impact.",
      );
    if (sustainedFraction < 0.25)
      conflicting.push(
        `Short duration (${String(Math.round(span.duration_s))} s of ${String(Math.round(winDur))} s window).`,
      );

    const affectedThreads: AffectedThread[] = [
      ...delayedThreads.slice(0, 3).map((t) => ({
        tid: t.tid,
        generation: t.generation,
        name: t.name,
        group: t.group,
        metric: "run_delay_pct",
        value: t.metrics.run_delay_pct?.mean ?? 0,
        peak: t.metrics.run_delay_pct?.peak ?? 0,
      })),
      ...saturatedThreads
        .filter((t) => !delayedThreads.slice(0, 3).some((d) => d.tid === t.tid))
        .slice(0, 2)
        .map((t) => ({
          tid: t.tid,
          generation: t.generation,
          name: t.name,
          group: t.group,
          metric: "cpu_pct",
          value: t.metrics.cpu_pct?.mean ?? 0,
          peak: t.metrics.cpu_pct?.peak ?? 0,
        })),
    ];

    const ids = episodeIdsFor(["threads", "resources"]);
    const corroborators =
      Number(isCgroup) +
      Number(isHost) +
      Number(delayedThreads.length > 0) +
      Number(hasPipeIssue) +
      Number(saturatedThreads.length > 0);
    const title = isCgroup
      ? `CPU quota throttling and runnable delay${worstDelayed ? ` on ${worstDelayed.name}` : ""}`
      : isHost
        ? `Host CPU contention delaying ${worstDelayed?.name ?? "process threads"}`
        : worstSat
          ? `${worstSat.name} saturating a CPU core`
          : "Threads waiting for CPU";

    const impactScore =
      (SEVERITY_BASE[severity] +
        sustainedFraction * 35 +
        (hasPipeIssue ? 30 : 0) +
        (isCgroup ? 12 : 0) +
        Math.min(15, ids.length * 5) +
        Math.min(10, affectedThreads.length * 2)) *
      goalWeight("cpu_starvation_or_throttling", goal);

    candidates.push({
      id: "cpu-starvation-throttling",
      category: "cpu_starvation_or_throttling",
      title,
      scope,
      severity,
      confidence: confidenceFrom({
        observations: obsCount,
        corroborators,
        hasGaps: majorGap,
        invalidRatio,
        singleSnapshot,
      }),
      impact_score: Math.round(impactScore * 10) / 10,
      basis: hasPipeIssue ? "application_timing" : "resource_observations",
      interval: span,
      affected_threads: affectedThreads,
      measured_values: measured,
      supporting_signals: supporting,
      conflicting_signals: conflicting,
      plausible_explanations: isCgroup
        ? [
            "Cgroup CPU quota (cpu.max) is constraining runnable threads during burst or steady demand.",
            "Too many runnable threads compete for the cgroup's periodic CPU allowance.",
          ]
        : isHost
          ? [
              "Other workloads on the same host or CPU affinity set are competing for cores.",
            ]
          : [
              "A hot worker thread is CPU-bound on one core, or thread count exceeds allowed CPUs.",
            ],
      next_check: isCgroup
        ? `Compare cgroup cpu.max quota (${run.context.cgroup_quota_us ? `${String(Math.round(run.context.cgroup_quota_us.mean))} us` : "check cgroup"}) against active CPU cores (${cpuMean ? (cpuMean / 100).toFixed(2) : "?"}) and inspect the peak recording.`
        : `Inspect ${worstDelayed?.name ?? worstSat?.name ?? "the busiest thread"} at the peak recording to check user/system CPU split and allowed CPUs (${run.cpus_allowed ?? "unknown"}).`,
      inspect: {
        at: peakAt,
        tid: worstDelayed?.tid ?? worstSat?.tid,
        section: "threads-section",
        ...(ids.length ? { incident_ids: ids } : {}),
      },
      ...(affectedThreads.length > 1
        ? {
            parallel_wait_note:
              "Multiple threads waited in parallel; do not sum their runnable delays to estimate wall-clock time saved.",
          }
        : {}),
    });
  } else if (hasPipeIssue && currentPipeP99 !== null) {
    // Standalone pipeline latency/drop problem when CPU is not saturated/throttled
    const ids = episodeIdsFor(["pipeline"]);
    const severity: Exclude<Level, "good"> =
      worstPipeStage.dropped > 0 || worstPipeStage.sla_breaches > 0
        ? "serious"
        : "warning";
    candidates.push({
      id: "pipeline-latency-drops",
      category: "pipeline_latency_or_drops",
      title: `Pipeline stage ${worstPipeStage.name} ${worstPipeStage.dropped > 0 ? "dropping messages" : "latency regression / SLA breaches"}`,
      scope: "application",
      severity,
      confidence: confidenceFrom({
        observations: Math.max(1, worstPipeStage.svc.count),
        corroborators:
          Number(worstPipeStage.sla_breaches > 0) + Number(pipeRegressed),
        hasGaps: majorGap || (pipeline?.ring_drops ?? 0) > 0,
        invalidRatio,
      }),
      impact_score:
        Math.round(
          (SEVERITY_BASE[severity] +
            (worstPipeStage.dropped > 0 ? 25 : 0) +
            (pipeRegressed ? 20 : 0)) *
            goalWeight("pipeline_latency_or_drops", goal) *
            10,
        ) / 10,
      basis: "application_timing",
      interval: {
        start: run.first,
        end: run.last,
        duration_s: Math.max(0, run.last - run.first),
        peak_at: run.last,
      },
      affected_threads: [],
      measured_values: [
        {
          metric: `${worstPipeStage.name} p99 (wait+svc)`,
          value: currentPipeP99 / 1e6,
          unit: "ms",
          baseline_value: basePipeP99 !== null ? basePipeP99 / 1e6 : null,
          delta:
            basePipeP99 !== null ? (currentPipeP99 - basePipeP99) / 1e6 : null,
          source: "pipeline histogram",
        },
        ...(worstPipeStage.dropped > 0
          ? [
              {
                metric: `${worstPipeStage.name} dropped`,
                value: worstPipeStage.dropped,
                unit: "messages",
                source: "pipeline stage counters",
              },
            ]
          : []),
      ],
      supporting_signals: [
        `${String(worstPipeStage.sla_breaches)} SLA breaches and max queue depth ${String(worstPipeStage.max_queue_depth)}.`,
      ],
      conflicting_signals:
        (pipeline?.ring_drops ?? 0) > 0
          ? [
              `${String(pipeline?.ring_drops ?? 0)} producer SHM ring drops occurred; tail histograms omit dropped events.`,
            ]
          : [],
      plausible_explanations: [
        "Stage service time or downstream backpressure grew without saturating host CPU.",
      ],
      next_check:
        "Inspect the Pipeline section tail spans for this stage to separate queue wait from service time.",
      inspect: {
        at: run.last,
        section: "pipeline",
        ...(ids.length ? { incident_ids: ids } : {}),
      },
    });
  }

  // 4. Memory pressure, major page faults, and RSS growth
  const memFindings = findingsMatching(run.findings, isMemoryFinding);
  const threadMajPeak = run.peaks.find(
    (p) => p.metric === "major_faults_per_s",
  );
  const procMajRate = run.major_faults?.per_s ?? null;
  const hostMemPsi = run.context.host_memory_pressure_pct?.mean ?? null;
  const cgroupMemPsi = run.context.cgroup_memory_pressure_pct?.mean ?? null;
  const swapPeak = run.context.swap_bytes?.peak ?? null;
  const hasMajorFaults =
    (threadMajPeak?.value ?? 0) > 0 || (procMajRate ?? 0) > 0;
  const hasMemPressure =
    (hostMemPsi ?? 0) >= 5 || (cgroupMemPsi ?? 0) >= 5 || (swapPeak ?? 0) > 0;

  if (memFindings.length > 0 || hasMajorFaults || hasMemPressure) {
    const faultThreads = run.threads
      .filter((t) => (t.metrics.major_faults_per_s?.peak ?? 0) > 0)
      .sort(
        (a, b) =>
          (b.metrics.major_faults_per_s?.mean ?? 0) -
          (a.metrics.major_faults_per_s?.mean ?? 0),
      );
    const topFault = faultThreads[0];
    const peakAt =
      topFault?.metrics.major_faults_per_s?.at ??
      memFindings[0]?.at ??
      run.context.cgroup_memory_pressure_pct?.at ??
      run.context.host_memory_pressure_pct?.at ??
      run.last;
    const span =
      memFindings.length > 0
        ? spanOf(memFindings, run.first, run.last, peakAt)
        : {
            start: topFault?.first ?? run.first,
            end: topFault?.last ?? run.last,
            duration_s: Math.max(
              0,
              (topFault?.last ?? run.last) - (topFault?.first ?? run.first),
            ),
            peak_at: peakAt,
          };
    const faultObs = topFault?.metrics.major_faults_per_s?.n ?? 0;
    const nearStart =
      run.started_at !== null && Math.abs(peakAt - run.started_at) <= 30;
    const briefStartupBurst =
      hasMajorFaults &&
      !hasMemPressure &&
      (nearStart ||
        (faultObs <= 2 &&
          span.duration_s <= Math.max(10, winDur * 0.15) &&
          peakAt - run.first <= Math.max(15, winDur * 0.2)));
    const scope: ProblemScope =
      (cgroupMemPsi ?? 0) >= 5 && (cgroupMemPsi ?? 0) > (hostMemPsi ?? 0) + 2
        ? "cgroup"
        : (hostMemPsi ?? 0) >= 5
          ? "host"
          : "application";
    const severity: Exclude<Level, "good"> = memFindings.some(
      (f) => f.level === "critical",
    )
      ? "critical"
      : memFindings.some((f) => f.level === "serious") ||
          (hasMajorFaults && hasMemPressure)
        ? "serious"
        : briefStartupBurst
          ? "info"
          : "warning";

    const sustainedFraction = briefStartupBurst
      ? 0.05
      : Math.min(1, Math.max(0.15, span.duration_s / Math.max(1, winDur)));
    const corroborators =
      Number(hasMajorFaults) +
      Number(hasMemPressure) +
      Number(memFindings.length > 0);
    const measured: MeasuredValue[] = [];
    if (topFault?.metrics.major_faults_per_s) {
      measured.push({
        metric: `${topFault.name} major_faults_per_s`,
        value: topFault.metrics.major_faults_per_s.mean,
        unit: "faults/s",
        source: "task stat majflt",
      });
    } else if (procMajRate !== null && procMajRate > 0) {
      measured.push({
        metric: "process major_faults_per_s",
        value: procMajRate,
        unit: "faults/s",
        source: "distinct /proc/PID/stat memory updates",
      });
    }
    if ((cgroupMemPsi ?? 0) > 0)
      measured.push({
        metric: "cgroup_memory_pressure_pct",
        value: cgroupMemPsi ?? 0,
        unit: "%",
        source: "cgroup memory.pressure",
      });
    if ((hostMemPsi ?? 0) > 0)
      measured.push({
        metric: "host_memory_pressure_pct",
        value: hostMemPsi ?? 0,
        unit: "%",
        source: "/proc/pressure/memory",
      });
    if (run.context.rss_bytes) {
      const refRss = refMetric(reference, "rss_bytes");
      measured.push({
        metric: "peak_rss_bytes",
        value: run.context.rss_bytes.peak,
        unit: "bytes",
        baseline_value: refRss,
        delta: refRss !== null ? run.context.rss_bytes.peak - refRss : null,
        source: "/proc/PID/status VmRSS",
      });
    }

    const supporting: string[] = [];
    const conflicting: string[] = [];
    if (hasMajorFaults && hasMemPressure)
      supporting.push(
        "Major page faults coincided with elevated memory pressure (PSI or swap), warranting investigation without proving a single cause.",
      );
    else if (hasMajorFaults)
      supporting.push(
        `Major page faults observed (${topFault ? `${topFault.name} peak ${topFault.metrics.major_faults_per_s?.peak.toFixed(1) ?? "0"}/s` : `process rate ${(procMajRate ?? 0).toFixed(1)}/s`}).`,
      );
    for (const f of memFindings.slice(0, 3))
      supporting.push(`${f.title}: ${f.detail}`);
    if (briefStartupBurst)
      conflicting.push(
        "Brief burst near interval/process start with no sustained memory pressure; may reflect normal cold page-in of binaries or mmap files.",
      );
    if (!hasMemPressure && hasMajorFaults)
      conflicting.push(
        "No host or cgroup memory PSI pressure was observed alongside the major faults.",
      );

    const ids = episodeIdsFor(["memory"]);
    const impactScore =
      (SEVERITY_BASE[severity] +
        sustainedFraction * 28 +
        (hasMajorFaults && hasMemPressure ? 20 : 0) +
        Math.min(12, ids.length * 4)) *
      goalWeight("memory_pressure_and_faults", goal);

    candidates.push({
      id: "memory-pressure-faults",
      category: "memory_pressure_and_faults",
      title: briefStartupBurst
        ? "Brief startup major page fault burst"
        : hasMajorFaults && hasMemPressure
          ? "Major page faults coinciding with memory pressure"
          : (memFindings[0]?.title ?? "Memory pressure / page faults"),
      scope,
      severity,
      confidence: confidenceFrom({
        observations: Math.max(faultObs, run.resource_readings),
        corroborators,
        hasGaps: majorGap,
        invalidRatio,
        singleSnapshot,
      }),
      impact_score: Math.round(impactScore * 10) / 10,
      basis: "resource_observations",
      interval: span,
      affected_threads: faultThreads.slice(0, 5).map((t) => ({
        tid: t.tid,
        generation: t.generation,
        name: t.name,
        group: t.group,
        metric: "major_faults_per_s",
        value: t.metrics.major_faults_per_s?.mean ?? 0,
        peak: t.metrics.major_faults_per_s?.peak ?? 0,
      })),
      measured_values: measured,
      supporting_signals: supporting,
      conflicting_signals: conflicting,
      plausible_explanations: briefStartupBurst
        ? [
            "Initial demand paging of executables, shared libraries, or mapped data files during startup.",
          ]
        : [
            "Working set may exceed available RAM or cgroup memory.max, forcing reclaim or swap-in (correlation does not prove the target caused host-wide reclaim).",
            "Memory-mapped file reads or cold page-cache eviction.",
          ],
      next_check:
        "Inspect Memory map growth, cgroup memory.current vs memory.max, and whether host or cgroup memory PSI moved first.",
      inspect: {
        at: peakAt,
        tid: topFault?.tid,
        section: "memory-map",
        ...(ids.length ? { incident_ids: ids } : {}),
      },
    });
  }

  // 5. I/O stalls & uninterruptible kernel waits (D state)
  const ioFindings = findingsMatching(run.findings, isIoFinding);
  const hostIoPsi = run.context.host_io_pressure_pct?.mean ?? null;
  const cgroupIoPsi = run.context.cgroup_io_pressure_pct?.mean ?? null;
  const dThreads = run.threads.filter((t) =>
    t.states.some((s) => s.name === "kernel" && s.n > 0),
  );
  if (
    ioFindings.length > 0 ||
    (hostIoPsi ?? 0) >= 10 ||
    (cgroupIoPsi ?? 0) >= 10
  ) {
    const worst = ioFindings[0];
    const peakAt =
      worst?.at ??
      run.context.cgroup_io_pressure_pct?.at ??
      run.context.host_io_pressure_pct?.at ??
      run.last;
    const span = spanOf(ioFindings, run.first, run.last, peakAt);
    const scope: ProblemScope =
      (cgroupIoPsi ?? 0) >= 10 && (cgroupIoPsi ?? 0) > (hostIoPsi ?? 0) + 5
        ? "cgroup"
        : (hostIoPsi ?? 0) >= 10
          ? "host"
          : "application";
    const severity: Exclude<Level, "good"> =
      worst?.level === "serious" || worst?.level === "critical"
        ? worst.level
        : "warning";
    const sustainedFraction = Math.min(
      1,
      Math.max(0.15, span.duration_s / Math.max(1, winDur)),
    );
    const ids = episodeIdsFor(["threads", "resources"]);
    candidates.push({
      id: "io-kernel-waits",
      category: "io_and_kernel_waits",
      title: worst?.title ?? "I/O stalls and kernel waits",
      scope,
      severity,
      confidence: confidenceFrom({
        observations: Math.max(
          worst?.observations ?? 0,
          run.context.host_io_pressure_pct?.n ?? 0,
        ),
        corroborators:
          Number(dThreads.length > 0) +
          Number((hostIoPsi ?? 0) >= 10 || (cgroupIoPsi ?? 0) >= 10),
        hasGaps: majorGap,
        invalidRatio,
        singleSnapshot,
      }),
      impact_score:
        Math.round(
          (SEVERITY_BASE[severity] + sustainedFraction * 25) *
            goalWeight("io_and_kernel_waits", goal) *
            10,
        ) / 10,
      basis: "resource_observations",
      interval: span,
      affected_threads: dThreads.slice(0, 5).map((t) => ({
        tid: t.tid,
        generation: t.generation,
        name: t.name,
        group: t.group,
        metric: "kernel_wait_observations",
        value: t.states.find((s) => s.name === "kernel")?.n ?? 0,
        peak: t.states.find((s) => s.name === "kernel")?.n ?? 0,
      })),
      measured_values: [
        ...(hostIoPsi !== null
          ? [
              {
                metric: "host_io_pressure_pct",
                value: hostIoPsi,
                unit: "%",
                source: "/proc/pressure/io",
              },
            ]
          : []),
        ...(cgroupIoPsi !== null
          ? [
              {
                metric: "cgroup_io_pressure_pct",
                value: cgroupIoPsi,
                unit: "%",
                source: "cgroup io.pressure",
              },
            ]
          : []),
      ],
      supporting_signals: ioFindings.map((f) => `${f.title}: ${f.detail}`),
      conflicting_signals:
        dThreads.length === 0
          ? [
              "No individual thread was sampled in D state during the captured frames.",
            ]
          : [],
      plausible_explanations: [
        "Synchronous disk, journal/fsync, or network filesystem I/O blocking threads in kernel wait.",
        "Shared block device saturation from this or another process on the host.",
      ],
      next_check:
        "Inspect thread wait channels (wchan) and storage read/write rates at the peak timestamp.",
      inspect: {
        at: peakAt,
        tid: dThreads[0]?.tid,
        section: "resources",
        ...(ids.length ? { incident_ids: ids } : {}),
      },
    });
  }

  // 6. Lock / wake-up contention (watched-thread stalls, thread growth, futex convoy).
  // Deliberately does NOT trigger on high switch rates of healthy workers alone!
  const lockFindings = findingsMatching(
    run.findings,
    (f) =>
      f.type === "watched" ||
      f.title.includes("futex") ||
      f.title.includes("Thread count keeps growing"),
  );
  if (lockFindings.length > 0) {
    const worst = lockFindings[0];
    if (worst) {
      const span = spanOf(lockFindings, run.first, run.last, worst.at);
      const severity = worst.level === "good" ? "warning" : worst.level;
      const sustainedFraction = Math.min(
        1,
        Math.max(0.15, span.duration_s / Math.max(1, winDur)),
      );
      const ids = episodeIdsFor(["watched", "threads"]);
      candidates.push({
        id: "lock-wakeup-contention",
        category: "lock_or_wakeup_contention",
        title: worst.title,
        scope: "application",
        severity,
        confidence: confidenceFrom({
          observations: worst.observations,
          corroborators: lockFindings.length > 1 ? 2 : 1,
          hasGaps: majorGap,
          invalidRatio,
          singleSnapshot,
        }),
        impact_score:
          Math.round(
            (SEVERITY_BASE[severity] + sustainedFraction * 25) *
              goalWeight("lock_or_wakeup_contention", goal) *
              10,
          ) / 10,
        basis: "resource_observations",
        interval: span,
        affected_threads:
          worst.tid !== undefined
            ? run.threads
                .filter((t) => t.tid === worst.tid)
                .slice(0, 1)
                .map((t) => ({
                  tid: t.tid,
                  generation: t.generation,
                  name: t.name,
                  group: t.group,
                  metric: "cpu_pct",
                  value: t.metrics.cpu_pct?.mean ?? 0,
                  peak: t.metrics.cpu_pct?.peak ?? 0,
                }))
            : [],
        measured_values: [],
        supporting_signals: lockFindings.map((f) => `${f.title}: ${f.detail}`),
        conflicting_signals: [
          "Wait channels and futex waits cannot prove deadlock or name the lock owner.",
        ],
        plausible_explanations: [
          "A watched worker missed its expected wake-up interval or workers queued on a contended lock.",
        ],
        next_check:
          "Inspect the affected thread's wait channel and state mix at the peak timestamp; take a stack dump if lock ownership must be confirmed.",
        inspect: {
          at: worst.at,
          tid: worst.tid,
          section: "threads-section",
          ...(ids.length ? { incident_ids: ids } : {}),
        },
      });
    }
  }

  // 7. Network / socket backlogs / FD exhaustion
  const netFindings = findingsMatching(
    run.findings,
    (f) =>
      f.type === "resources" &&
      !isCpuFinding(f) &&
      !isIoFinding(f) &&
      !isMemoryFinding(f) &&
      !f.title.includes("Resource samples are stale"),
  );
  if (netFindings.length > 0) {
    const worst = netFindings[0];
    if (worst) {
      const span = spanOf(netFindings, run.first, run.last, worst.at);
      const severity = worst.level === "good" ? "warning" : worst.level;
      const ids = episodeIdsFor(["resources"]);
      candidates.push({
        id: "network-socket-backlogs",
        category: "network_and_socket_backlogs",
        title: worst.title,
        scope: "mixed",
        severity,
        confidence: confidenceFrom({
          observations: worst.observations,
          corroborators: netFindings.length,
          hasGaps: majorGap,
          invalidRatio,
          singleSnapshot,
        }),
        impact_score:
          Math.round(
            (SEVERITY_BASE[severity] +
              Math.min(20, (span.duration_s / Math.max(1, winDur)) * 20)) *
              goalWeight("network_and_socket_backlogs", goal) *
              10,
          ) / 10,
        basis: "resource_observations",
        interval: span,
        affected_threads: [],
        measured_values: [
          ...(run.context.tcp_rx_queue
            ? [
                {
                  metric: "tcp_rx_queue_peak",
                  value: run.context.tcp_rx_queue.peak,
                  unit: "bytes",
                  source: "sock_diag",
                },
              ]
            : []),
          ...(run.context.tcp_tx_queue
            ? [
                {
                  metric: "tcp_tx_queue_peak",
                  value: run.context.tcp_tx_queue.peak,
                  unit: "bytes",
                  source: "sock_diag",
                },
              ]
            : []),
        ],
        supporting_signals: netFindings.map((f) => `${f.title}: ${f.detail}`),
        conflicting_signals: [
          "Network namespace drop counters can include other processes in the same namespace.",
        ],
        plausible_explanations: [
          "Peer backpressure, slow socket drain, accept queue saturation, or file descriptor exhaustion.",
        ],
        next_check:
          "Inspect Resources -> Fullest sockets and Network stack drops at the peak timestamp.",
        inspect: {
          at: worst.at,
          section: "resources",
          ...(ids.length ? { incident_ids: ids } : {}),
        },
      });
    }
  }

  // 8. Observability gap (unreadable threads)
  if (unusableVisibility.length > 0) {
    const worst = unusableVisibility[0];
    if (worst) {
      candidates.push({
        id: "observability-gap",
        category: "observability_gap",
        title: worst.title,
        scope: "monitor",
        severity: "warning",
        confidence: "high",
        impact_score: 30,
        basis: "monitor_state",
        interval: spanOf(unusableVisibility, run.first, run.last, worst.at),
        affected_threads: [],
        measured_values: [],
        supporting_signals: [worst.detail],
        conflicting_signals: [],
        plausible_explanations: [
          "The sampler runs as a different user from the target process, hiding thread wait channels and /proc/PID/io.",
        ],
        next_check:
          "Run the sampler as the target process user to restore full /proc visibility.",
        inspect: { at: worst.at, section: "monitor" },
      });
    }
  }

  candidates.sort(
    (a, b) => b.impact_score - a.impact_score || a.id.localeCompare(b.id),
  );
  const ranked: RankedProblem[] = candidates.map((c, index) => ({
    ...c,
    rank: index + 1,
  }));

  const referenceLabel = reference
    ? isSavedBaseline(reference)
      ? reference.name
      : `PID ${String(reference.pid)} (${reference.session})`
    : null;

  let status: DiagnosisStatus;
  let summary: string;
  if (
    noObservations ||
    (unusableVisibility.length > 0 && ranked.length === 1)
  ) {
    status = "insufficient_data";
    summary =
      "Insufficient usable observations to diagnose performance. Check recording availability, gaps, or sampler permissions.";
  } else if (ranked.length > 0) {
    status = "problems_found";
    const top = ranked[0];
    summary = `Ranked ${String(ranked.length)} ${ranked.length === 1 ? "problem" : "problems"}. Investigate first: ${top?.title ?? ""} (${top?.scope ?? ""}, ${top?.severity ?? ""} severity, ${top?.confidence ?? ""} confidence).`;
  } else if (majorGap || invalidRatio > 0.25 || run.coverage.rollup_truncated) {
    status = "quiet_with_gaps";
    summary =
      "No performance problems detected in observed samples, but recording gaps or incomplete coverage limit certainty.";
  } else {
    status = "quiet_complete";
    summary =
      "No performance problems detected across the observed interval; coverage was steady with no major gaps.";
  }

  return {
    status,
    goal,
    summary,
    reference_label: referenceLabel,
    problems: ranked,
    coverage_notes: coverageNotes,
  };
}
