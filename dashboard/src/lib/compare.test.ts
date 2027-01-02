import { expect, test } from "vitest";
import {
  groupProcessLifetimes,
  type SavedBaseline,
  type SessionRecord,
} from "../api/performance";
import { combineHistograms, compareRuns, drilldownStatus } from "./compare";

type BaselineOverrides = Omit<
  Partial<SavedBaseline>,
  "identity" | "window" | "user_context" | "metrics" | "coverage"
> & {
  identity?: Partial<SavedBaseline["identity"]>;
  window?: Partial<SavedBaseline["window"]>;
  user_context?: Partial<SavedBaseline["user_context"]>;
  metrics?: Partial<SavedBaseline["metrics"]>;
  coverage?: Partial<SavedBaseline["coverage"]>;
};

function makeBaseline(overrides: BaselineOverrides = {}): SavedBaseline {
  const base: SavedBaseline = {
    id: "bl-1",
    schema_version: 1,
    created_at: 2000,
    name: "Before",
    target_key: "app1/orders",
    identity: {
      host: "app1",
      target: "orders",
      session: "101",
      pid: 42,
      process_start: 1000,
      started_at: 900,
      executable: "/usr/bin/orders",
      command: "/usr/bin/orders --serve",
      cpus_allowed: "0-3",
      cgroup_quota_us: 200000,
      cgroup_period_us: 100000,
      cgroup_memory_max_bytes: 1_000_000_000,
    },
    window: {
      start: 1000,
      end: 1100,
      observed_first: 1000,
      observed_last: 1100,
      duration_s: 100,
      observed_duration_s: 100,
      straddles_start: false,
      straddles_end: false,
    },
    user_context: {
      build_label: "v1.0",
      workload: "10k orders steady",
      goal: "cpu_cost",
      test_mode: "fixed_duration",
      concurrency: 4,
      offered_load: "100/s",
      work_completed: 10000,
      work_unit: "orders",
      errors: 0,
      phases: null,
    },
    metrics: {
      cpu_pct: 100,
      user_pct: 80,
      system_pct: 20,
      run_delay_pct: 5,
      timeslices_per_s: 1000,
      voluntary_switches_per_s: null,
      major_faults_per_s: 0,
      read_bps: 10_000,
      write_bps: 5_000,
      total_cpu_s: 100,
      total_switches: 100_000,
      total_voluntary_switches: null,
      total_major_faults: 0,
      total_minor_faults: 5000,
      total_read_bytes: 1_000_000,
      total_write_bytes: 500_000,
      process_minor_faults_per_s: 50,
      process_major_faults_per_s: 0,
      peak_rss_bytes: 100 * 2 ** 20,
      mean_rss_bytes: 95 * 2 ** 20,
      peak_swap_bytes: 0,
      cgroup_throttled_pct: 0,
      host_cpu_pressure_pct: 1,
      host_memory_pressure_pct: 0,
      host_io_pressure_pct: 0,
      cgroup_cpu_pressure_pct: 0,
      cgroup_memory_pressure_pct: 0,
      cgroup_io_pressure_pct: 0,
      tcp_rx_queue_peak: 0,
      tcp_tx_queue_peak: 0,
      storage_read_bps: 0,
      storage_write_bps: 0,
      active_threads_mean: 4,
      thread_lifetimes: 4,
      weighting: "rollup_time_weighted",
      switch_source: "schedstat",
    },
    coverage: {
      replay_snapshots: 20,
      largest_observation_gap_s: 5,
      rollup_valid_rows: 80,
      rollup_invalid_rows: 0,
      rollup_missing_samples: 0,
      rollup_truncated: false,
      short_lived_threads: 0,
      resource_readings: 50,
      resource_truncated: false,
      peak_packet_loss_pct: 0,
      pipeline_ring_drops: 0,
      unknowns: [],
    },
    groups: [
      {
        role: "workers:worker",
        group: "workers",
        family: "worker",
        thread_lifetimes: 4,
        cpu_pct: 100,
        run_delay_pct: 5,
        timeslices_per_s: 1000,
        voluntary_switches_per_s: null,
        major_faults_per_s: 0,
        read_bps: 10_000,
        write_bps: 5_000,
      },
    ],
    series: [
      { elapsed_s: 0, cpu_pct: 100, rss_bytes: 90 * 2 ** 20 },
      { elapsed_s: 50, cpu_pct: 100, rss_bytes: 100 * 2 ** 20 },
    ],
    pipeline: null,
  };
  return {
    ...base,
    ...overrides,
    identity: { ...base.identity, ...overrides.identity },
    window: { ...base.window, ...overrides.window },
    user_context: { ...base.user_context, ...overrides.user_context },
    metrics: { ...base.metrics, ...overrides.metrics },
    coverage: { ...base.coverage, ...overrides.coverage },
  };
}

test("20% less CPU time for 20% fewer completions has unchanged CPU cost per completion", () => {
  const baseline = makeBaseline();
  const candidate = makeBaseline({
    id: "bl-2",
    name: "After",
    user_context: { build_label: "v2.0", work_completed: 8000 },
    metrics: { cpu_pct: 80, total_cpu_s: 80 },
  });
  const result = compareRuns({ baseline, candidate });
  const perOp = result.metrics.find((m) => m.key === "cpu_ms_per_work");
  expect(perOp).toMatchObject({
    baseline_value: 10,
    candidate_value: 10,
    absolute_delta: 0,
    relative_pct: 0,
    verdict: "unchanged",
  });
  expect(result.improvements.some((m) => m.key === "cpu_ms_per_work")).toBe(
    false,
  );
});

test("faster run with higher peak RSS shows both improvement and regression", () => {
  const edges = [
    { lo_ns: 0, hi_ns: 1000 },
    { lo_ns: 1000, hi_ns: 2000 },
    { lo_ns: 2000, hi_ns: 4000 },
    { lo_ns: 4000, hi_ns: 8000 },
  ];
  const baseline = makeBaseline({
    metrics: { peak_rss_bytes: 100 * 2 ** 20, total_cpu_s: 100 },
    pipeline: {
      pipeline_name: "orders",
      ring_drops: 0,
      truncated: false,
      bucket_edges: edges,
      stages: [
        {
          id: 1,
          name: "match",
          enqueued: 10000,
          exited: 10000,
          dropped: 0,
          rate_hz: 100,
          sla_ns: 10000,
          sla_breaches: 0,
          max_queue_depth: 5,
          wait: {
            count: 100,
            p50_ns: 1500,
            p95_ns: 3000,
            p99_ns: 6000,
            p999_ns: 6000,
            max_ns: 7000,
            mean_ns: 2000,
            buckets: [10, 40, 40, 10],
          },
          svc: {
            count: 100,
            p50_ns: 3000,
            p95_ns: 6000,
            p99_ns: 6000,
            p999_ns: 6000,
            max_ns: 7500,
            mean_ns: 3500,
            buckets: [0, 10, 50, 40],
          },
        },
      ],
    },
  });
  const candidate = makeBaseline({
    id: "bl-2",
    name: "After (cached)",
    user_context: {
      build_label: "v2.0",
      goal: "latency",
      work_completed: 10000,
    },
    metrics: { peak_rss_bytes: 180 * 2 ** 20, total_cpu_s: 70 },
    pipeline: {
      pipeline_name: "orders",
      ring_drops: 0,
      truncated: false,
      bucket_edges: edges,
      stages: [
        {
          id: 1,
          name: "match",
          enqueued: 10000,
          exited: 10000,
          dropped: 0,
          rate_hz: 100,
          sla_ns: 10000,
          sla_breaches: 0,
          max_queue_depth: 2,
          wait: {
            count: 100,
            p50_ns: 500,
            p95_ns: 1500,
            p99_ns: 1500,
            p999_ns: 1500,
            max_ns: 1800,
            mean_ns: 800,
            buckets: [60, 40, 0, 0],
          },
          svc: {
            count: 100,
            p50_ns: 500,
            p95_ns: 1500,
            p99_ns: 1500,
            p999_ns: 1500,
            max_ns: 1800,
            mean_ns: 900,
            buckets: [50, 50, 0, 0],
          },
        },
      ],
    },
  });
  const result = compareRuns({ baseline, candidate, goal: "latency" });
  expect(
    result.improvements.some((m) => m.key === "pipeline:match:svc_p99_ns"),
  ).toBe(true);
  expect(result.regressions.some((m) => m.key === "peak_rss_bytes")).toBe(true);
});

test("missing work counts, changed quota, zero baseline, and empty histograms never yield misleading wins", () => {
  const edges = [
    { lo_ns: 0, hi_ns: 1000 },
    { lo_ns: 1000, hi_ns: 2000 },
  ];
  const emptyHist = {
    count: 0,
    p50_ns: 0,
    p95_ns: 0,
    p99_ns: 0,
    p999_ns: 0,
    max_ns: 0,
    mean_ns: 0,
    buckets: [0, 0],
  };
  const combinedEmpty = combineHistograms([emptyHist], [edges]);
  expect(combinedEmpty.p99_ns).toBeNull();
  expect(combinedEmpty.p50_ns).toBeNull();

  const baseline = makeBaseline({
    user_context: { work_completed: null },
    identity: { cgroup_quota_us: 100000 },
    metrics: { major_faults_per_s: 0 },
  });
  const candidate = makeBaseline({
    id: "bl-2",
    name: "After",
    user_context: { work_completed: null },
    identity: { cgroup_quota_us: 200000 },
    metrics: {
      major_faults_per_s: 12,
      cpu_pct: 60,
      user_pct: 48,
      system_pct: 12,
    },
  });
  const result = compareRuns({ baseline, candidate });
  expect(result.comparability_warnings.map((w) => w.code)).toEqual(
    expect.arrayContaining(["missing_work_counts", "cgroup_quota_changed"]),
  );
  expect(result.unsupported_claims.length).toBeGreaterThan(0);
  expect(
    result.metrics.find((m) => m.key === "cpu_ms_per_work"),
  ).toBeUndefined();
  expect(
    result.improvements.some(
      (m) =>
        m.key === "cpu_pct" ||
        m.key === "total_cpu_s" ||
        m.key === "system_pct",
    ),
  ).toBe(false);
  expect(result.improvements).toEqual([]);
  expect(result.metrics.find((m) => m.key === "cpu_pct")?.verdict).toBe(
    "unchanged",
  );
  expect(result.metrics.find((m) => m.key === "system_pct")?.verdict).toBe(
    "unchanged",
  );
  const mf = result.metrics.find((m) => m.key === "major_faults_per_s");
  expect(mf).toMatchObject({
    baseline_value: 0,
    candidate_value: 12,
    absolute_delta: 12,
    relative_pct: null,
    zero_baseline: true,
    verdict: "regressed",
  });
});

test("swapping runs updates reference, direction, and added/removed thread groups", () => {
  const a = makeBaseline({
    id: "a",
    name: "Run A",
    metrics: { peak_rss_bytes: 100 },
    groups: [
      {
        role: "workers:worker",
        group: "workers",
        family: "worker",
        thread_lifetimes: 2,
        cpu_pct: 80,
        run_delay_pct: 2,
        timeslices_per_s: 100,
        voluntary_switches_per_s: null,
        major_faults_per_s: 0,
        read_bps: 0,
        write_bps: 0,
      },
    ],
  });
  const b = makeBaseline({
    id: "b",
    name: "Run B",
    metrics: { peak_rss_bytes: 200 },
    groups: [
      {
        role: "workers:worker",
        group: "workers",
        family: "worker",
        thread_lifetimes: 2,
        cpu_pct: 40,
        run_delay_pct: 1,
        timeslices_per_s: 50,
        voluntary_switches_per_s: null,
        major_faults_per_s: 0,
        read_bps: 0,
        write_bps: 0,
      },
      {
        role: "io:flusher",
        group: "io",
        family: "flusher",
        thread_lifetimes: 1,
        cpu_pct: 10,
        run_delay_pct: 0,
        timeslices_per_s: 20,
        voluntary_switches_per_s: null,
        major_faults_per_s: 0,
        read_bps: 0,
        write_bps: 0,
      },
    ],
  });
  const ab = compareRuns({ baseline: a, candidate: b });
  const ba = compareRuns({ baseline: b, candidate: a });
  expect(ab.metrics.find((m) => m.key === "peak_rss_bytes")).toMatchObject({
    relative_pct: 100,
    verdict: "regressed",
  });
  expect(ba.metrics.find((m) => m.key === "peak_rss_bytes")).toMatchObject({
    relative_pct: -50,
    verdict: "improved",
  });
  expect(ab.thread_groups.find((g) => g.role === "io:flusher")?.status).toBe(
    "added",
  );
  expect(ba.thread_groups.find((g) => g.role === "io:flusher")?.status).toBe(
    "removed",
  );
});

test("repeated trials compute spread and flag changes within normal variation", () => {
  const b1 = makeBaseline({ metrics: { total_cpu_s: 95, cpu_pct: 95 } });
  const b2 = makeBaseline({ metrics: { total_cpu_s: 100, cpu_pct: 100 } });
  const b3 = makeBaseline({ metrics: { total_cpu_s: 108, cpu_pct: 108 } });
  const c1 = makeBaseline({
    id: "c1",
    metrics: { total_cpu_s: 97, cpu_pct: 97 },
  });
  const c2 = makeBaseline({
    id: "c2",
    metrics: { total_cpu_s: 102, cpu_pct: 102 },
  });
  const result = compareRuns({
    baseline: b2,
    candidate: c2,
    baselineTrials: [b1, b2, b3],
    candidateTrials: [c1, c2],
  });
  expect(result.repeatability).toBe("repeated_trials");
  const row = result.metrics.find((m) => m.key === "cpu_ms_per_work");
  expect(row?.within_noise).toBe(true);
  expect(row?.verdict).toBe("unchanged");
  expect(row?.baseline_spread).toMatchObject({
    trials: 3,
    min: 9.5,
    median: 10,
    max: 10.8,
  });
});

test("process lifetime grouping separates restarts with reused PIDs and links reconnect sessions", () => {
  const sessions: SessionRecord[] = [
    {
      session: "101",
      host: "h1",
      target: "app",
      target_key: "h1/app",
      pid: 500,
      process_start: 1111,
      first_seen: 100,
      first_ts: 100,
      last_ts: 200,
      rollup_rows: 20,
      valid_rollups: 20,
      invalid_rollups: 0,
      samples: 200,
      expected_samples: 200,
      thread_lifetimes: 2,
      resource_samples: 50,
      peak_rss_bytes: 1000,
      has_pipeline: false,
      exit: null,
    },
    {
      session: "102",
      host: "h1",
      target: "app",
      target_key: "h1/app",
      pid: 500,
      process_start: 1111,
      first_seen: 220,
      first_ts: 220,
      last_ts: 300,
      rollup_rows: 16,
      valid_rollups: 16,
      invalid_rollups: 0,
      samples: 160,
      expected_samples: 160,
      thread_lifetimes: 2,
      resource_samples: 40,
      peak_rss_bytes: 1200,
      has_pipeline: false,
      exit: null,
    },
    {
      session: "201",
      host: "h1",
      target: "app",
      target_key: "h1/app",
      pid: 500,
      process_start: 2222,
      first_seen: 400,
      first_ts: 400,
      last_ts: 500,
      rollup_rows: 20,
      valid_rollups: 20,
      invalid_rollups: 0,
      samples: 200,
      expected_samples: 200,
      thread_lifetimes: 2,
      resource_samples: 50,
      peak_rss_bytes: 900,
      has_pipeline: false,
      exit: null,
    },
  ];
  const lifetimes = groupProcessLifetimes(sessions);
  expect(lifetimes).toHaveLength(2);
  const first = lifetimes.find((l) => l.process_start === 1111);
  expect(first?.sessions.map((s) => s.session)).toEqual(["101", "102"]);
  expect(first?.reconnect_gaps).toHaveLength(1);
  expect(first?.reconnect_gaps[0]?.gap_s).toBe(20);
  expect(first?.boundary_uncertain).toBe(true);
});

test("drilldownStatus marks expired day-file retention explicitly", () => {
  const b = makeBaseline({
    window: {
      start: 1000,
      end: 1100,
      observed_first: 1000,
      observed_last: 1100,
      duration_s: 100,
      observed_duration_s: 100,
      straddles_start: false,
      straddles_end: false,
    },
  });
  expect(drilldownStatus(b, { first: 2000, last: 3000 }).status).toBe(
    "expired",
  );
  expect(drilldownStatus(b, { first: 1050, last: 3000 }).status).toBe(
    "partial",
  );
  expect(drilldownStatus(b, { first: 900, last: 3000 }).status).toBe(
    "available",
  );
});

test("partial observation coverage and rollup truncation do not understate per-op cost or inflate throughput", () => {
  const baseline = makeBaseline({
    window: {
      start: 1000,
      end: 1600,
      observed_first: 1000,
      observed_last: 1600,
      duration_s: 600,
      observed_duration_s: 600,
    },
    user_context: { work_completed: 10_000, work_unit: "orders" },
    metrics: { cpu_pct: 100, total_cpu_s: 600 },
    coverage: { largest_observation_gap_s: 5, rollup_truncated: false },
  });
  const outageCandidate = makeBaseline({
    id: "bl-outage",
    name: "Candidate with 5-min outage",
    window: {
      start: 2000,
      end: 2600,
      observed_first: 2000,
      observed_last: 2600,
      duration_s: 600,
      observed_duration_s: 300,
    },
    user_context: { work_completed: 10_000, work_unit: "orders" },
    metrics: { cpu_pct: 100, total_cpu_s: 300 },
    coverage: { largest_observation_gap_s: 300, rollup_truncated: false },
  });
  const outageCmp = compareRuns({ baseline, candidate: outageCandidate });
  expect(outageCmp.comparability_warnings.map((w) => w.code)).toContain(
    "partial_observation_coverage",
  );
  // Throughput divides whole-run work by full window duration (600 s), not 300 s.
  const tput = outageCmp.metrics.find((m) => m.key === "work_throughput");
  expect(tput?.baseline_value).toBeCloseTo(10_000 / 600, 4);
  expect(tput?.candidate_value).toBeCloseTo(10_000 / 600, 4);
  expect(tput?.verdict).toBe("unchanged");
  // Per-op cost is suppressed rather than reporting a fake 50% improvement.
  expect(
    outageCmp.metrics.find((m) => m.key === "cpu_ms_per_work"),
  ).toBeUndefined();
  expect(outageCmp.improvements).toEqual([]);
  expect(outageCmp.unsupported_claims.join(" ")).toContain("85%");

  // Truncated rollups also emit history_truncated and suppress per-op cost.
  const truncCandidate = makeBaseline({
    id: "bl-trunc",
    name: "Truncated candidate",
    window: {
      start: 2000,
      end: 2600,
      observed_first: 2000,
      observed_last: 2600,
      duration_s: 600,
      observed_duration_s: 600,
    },
    user_context: { work_completed: 10_000, work_unit: "orders" },
    metrics: { cpu_pct: 100, total_cpu_s: 400 },
    coverage: { largest_observation_gap_s: 5, rollup_truncated: true },
  });
  const truncCmp = compareRuns({ baseline, candidate: truncCandidate });
  expect(truncCmp.comparability_warnings.map((w) => w.code)).toContain(
    "history_truncated",
  );
  expect(
    truncCmp.metrics.find((m) => m.key === "cpu_ms_per_work"),
  ).toBeUndefined();

  // Minor 60 s mid-run outage (90% observed over 600 s active span): rollup
  // totals scale to 600 s (marked estimate), while first-to-last process
  // counter deltas (minor & process major faults) are NOT inflated (R2-3).
  const minorGapCandidate = makeBaseline({
    id: "bl-minor",
    name: "Candidate with 90% coverage",
    window: {
      start: 2000,
      end: 2600,
      observed_first: 2000,
      observed_last: 2600,
      duration_s: 600,
      observed_duration_s: 540,
    },
    user_context: { work_completed: 10_000, work_unit: "orders" },
    metrics: {
      cpu_pct: 100,
      total_cpu_s: 540,
      total_minor_faults: 5000,
      total_major_faults: 0,
      process_major_faults_per_s: 0,
    },
    coverage: { largest_observation_gap_s: 60, rollup_truncated: false },
  });
  const minorCmp = compareRuns({ baseline, candidate: minorGapCandidate });
  const scaled = minorCmp.metrics.find((m) => m.key === "cpu_ms_per_work");
  expect(scaled?.candidate_value).toBeCloseTo(60, 4);
  expect(scaled?.verdict).toBe("unchanged");
  expect(scaled?.is_estimate).toBe(true);
  const minorFaults = minorCmp.metrics.find(
    (m) => m.key === "minor_faults_per_work",
  );
  expect(minorFaults?.baseline_value).toBeCloseTo(0.5, 4);
  expect(minorFaults?.candidate_value).toBeCloseTo(0.5, 4);
  expect(minorFaults?.verdict).toBe("unchanged");
  expect(minorFaults?.is_estimate).toBe(false);

  // Fast fixed-work run finishing in 300 s inside a 900 s selected window uses
  // active run span (300 s) so throughput doubles instead of regressing (R2-5).
  const fastCandidate = makeBaseline({
    id: "bl-fast",
    name: "Fast candidate in wide window",
    window: {
      start: 2000,
      end: 2900,
      observed_first: 2000,
      observed_last: 2300,
      duration_s: 900,
      observed_duration_s: 300,
    },
    user_context: {
      test_mode: "fixed_work",
      work_completed: 10_000,
      work_unit: "orders",
    },
    metrics: { cpu_pct: 100, total_cpu_s: 300 },
    coverage: { largest_observation_gap_s: 5, rollup_truncated: false },
  });
  const fastCmp = compareRuns({
    baseline: makeBaseline({
      ...baseline,
      user_context: { ...baseline.user_context, test_mode: "fixed_work" },
    }),
    candidate: fastCandidate,
  });
  expect(fastCmp.comparability_warnings.map((w) => w.code)).not.toContain(
    "partial_observation_coverage",
  );
  const fastTput = fastCmp.metrics.find((m) => m.key === "work_throughput");
  expect(fastTput?.candidate_value).toBeCloseTo(10_000 / 300, 4);
  expect(fastTput?.verdict).toBe("improved");
  const fastCpu = fastCmp.metrics.find((m) => m.key === "cpu_ms_per_work");
  expect(fastCpu?.candidate_value).toBeCloseTo(30, 4);
  expect(fastCpu?.verdict).toBe("improved");

  // Pipeline-work run with truncated rollups also suppresses per-op cost (R2-4).
  const pipeStage = {
    id: 1,
    name: "match",
    enqueued: 10_000,
    exited: 10_000,
    dropped: 0,
    rate_hz: 16.7,
    sla_ns: 10_000,
    sla_breaches: 0,
    max_queue_depth: 4,
    wait: {
      count: 100,
      p50_ns: 100,
      p95_ns: 200,
      p99_ns: 300,
      p999_ns: 400,
      max_ns: 500,
      mean_ns: 150,
      buckets: [100],
    },
    svc: {
      count: 100,
      p50_ns: 100,
      p95_ns: 200,
      p99_ns: 300,
      p999_ns: 400,
      max_ns: 500,
      mean_ns: 150,
      buckets: [100],
    },
  };
  const pipeBase = makeBaseline({
    user_context: { work_completed: null },
    metrics: { cpu_pct: 100, total_cpu_s: 600 },
    pipeline: {
      pipeline_name: "orders",
      ring_drops: 0,
      truncated: false,
      bucket_edges: [{ lo_ns: 0, hi_ns: 1000 }],
      stages: [pipeStage],
    },
  });
  const pipeTruncCand = makeBaseline({
    id: "bl-pipe-trunc",
    user_context: { work_completed: null },
    metrics: { cpu_pct: 100, total_cpu_s: 300 },
    coverage: { rollup_truncated: true },
    pipeline: {
      pipeline_name: "orders",
      ring_drops: 0,
      truncated: false,
      bucket_edges: [{ lo_ns: 0, hi_ns: 1000 }],
      stages: [pipeStage],
    },
  });
  const pipeTruncCmp = compareRuns({
    baseline: pipeBase,
    candidate: pipeTruncCand,
  });
  expect(
    pipeTruncCmp.metrics.find((m) => m.key === "cpu_ms_per_work"),
  ).toBeUndefined();
  expect(pipeTruncCmp.improvements).toEqual([]);

  // Secondary trial with 40% coverage suppresses per-op cost across trials (R2-4).
  const badTrial = makeBaseline({
    id: "bl-trial-bad",
    window: {
      start: 3000,
      end: 3600,
      observed_first: 3000,
      observed_last: 3600,
      duration_s: 600,
      observed_duration_s: 240,
    },
    user_context: { work_completed: 10_000, work_unit: "orders" },
    metrics: { cpu_pct: 100, total_cpu_s: 240 },
    coverage: { largest_observation_gap_s: 360 },
  });
  const trialCmp = compareRuns({
    baseline,
    candidate: baseline,
    baselineTrials: [baseline],
    candidateTrials: [baseline, badTrial],
  });
  expect(trialCmp.comparability_warnings.map((w) => w.code)).toContain(
    "partial_observation_coverage",
  );
  expect(
    trialCmp.metrics.find((m) => m.key === "cpu_ms_per_work"),
  ).toBeUndefined();
});
