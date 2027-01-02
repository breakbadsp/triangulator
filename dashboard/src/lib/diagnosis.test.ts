import { expect, test } from "vitest";
import { rankProblems } from "./diagnosis";
import { fullRecordedProfile, profile } from "./profile";
import { memorySummary, resources, view } from "./test-fixtures";

function makeFrame(
  at: number,
  extra: {
    threads?: ReturnType<typeof view>["threads"];
    throttled?: number;
    hostCpuPsi?: number;
    cgroupCpuPsi?: number;
    hostMemPsi?: number;
    cgroupMemPsi?: number;
    startedAt?: number;
  } = {},
) {
  return {
    ...view(),
    recorded_at: at,
    health: { ...view().health, last_seen: at, session: "s1", pid: 42 },
    process: {
      session: "s1",
      command: "/usr/bin/orders",
      started_at: extra.startedAt ?? 900,
    },
    memory: memorySummary(
      { minor_faults: 100, major_faults: 0 },
      { pid: 42, updated: at },
    ),
    resources: resources({
      pid: 42,
      session: "s1",
      updated: at,
      cgroup_limits: {
        cpu: {
          quota_us: 100000,
          period_us: 100000,
          throttled_pct: extra.throttled ?? 0,
        },
      },
      pressure: {
        host: {
          cpu: { some: { pct: extra.hostCpuPsi ?? 0 } },
          memory: { some: { pct: extra.hostMemPsi ?? 0 } },
          io: { some: { pct: 0 } },
        },
        cgroup: {
          cpu: { some: { pct: extra.cgroupCpuPsi ?? 0 } },
          memory: { some: { pct: extra.cgroupMemPsi ?? 0 } },
          io: { some: { pct: 0 } },
        },
      },
    }),
    threads: extra.threads ?? [
      {
        tid: 10,
        generation: 1,
        name: "worker-1",
        cpu_pct: 40,
        user_pct: 35,
        system_pct: 5,
        run_delay_pct: 1,
        switches_per_s: 3000,
        major_faults_per_s: 0,
        state: "running",
        last_sample: at,
      },
    ],
  };
}

test("sustained runnable delay with quota throttling and worsening latency ranks above a brief startup fault burst", () => {
  const frames = Array.from({ length: 12 }, (_, i) => {
    const at = 1000 + i * 5;
    return makeFrame(at, {
      startedAt: 995,
      throttled: 45,
      cgroupCpuPsi: 30,
      hostCpuPsi: 1,
      threads: [
        {
          tid: 10,
          generation: 1,
          name: "order-worker",
          cpu_pct: 80,
          run_delay_pct: 35,
          switches_per_s: 400,
          major_faults_per_s: i === 0 ? 15 : 0,
          state: "running",
          last_sample: at,
        },
        {
          tid: 11,
          generation: 1,
          name: "order-worker-2",
          cpu_pct: 75,
          run_delay_pct: 28,
          switches_per_s: 350,
          major_faults_per_s: 0,
          state: "running",
          last_sample: at,
        },
      ],
    });
  });
  const baseRun = profile(frames, { start: 1000, end: 1060 }).runs[0];
  if (!baseRun) throw Error("Expected run");
  const run = {
    ...baseRun,
    pipeline: {
      pipeline_name: "orders",
      ring_drops: 0,
      truncated: false,
      bucket_edges: [],
      stages: [
        {
          id: 1,
          name: "match",
          enqueued: 5000,
          exited: 5000,
          dropped: 0,
          rate_hz: 83,
          sla_ns: 5_000_000,
          sla_breaches: 42,
          max_queue_depth: 120,
          wait: {
            count: 5000,
            p50_ns: 2e6,
            p95_ns: 9e6,
            p99_ns: 18e6,
            p999_ns: 25e6,
            max_ns: 30e6,
            mean_ns: 3e6,
            buckets: [],
          },
          svc: {
            count: 5000,
            p50_ns: 1e6,
            p95_ns: 2e6,
            p99_ns: 3e6,
            p999_ns: 4e6,
            max_ns: 5e6,
            mean_ns: 1e6,
            buckets: [],
          },
        },
      ],
    },
  };
  const report = rankProblems({
    run,
    window: { start: 1000, end: 1060 },
    goal: "latency",
  });
  expect(report.status).toBe("problems_found");
  expect(report.problems.length).toBeGreaterThanOrEqual(2);
  expect(report.problems[0]?.category).toBe("cpu_starvation_or_throttling");
  expect(report.problems[0]?.scope).toBe("cgroup");
  expect(report.problems[0]?.basis).toBe("application_timing");
  expect(report.problems[0]?.parallel_wait_note).toContain("do not sum");
  expect(report.problems[1]?.category).toBe("memory_pressure_and_faults");
  expect(report.problems[1]?.title).toContain("Brief startup");
});

test("high switch rates on healthy workers alone do not imply a problem", () => {
  const frames = Array.from({ length: 10 }, (_, i) =>
    makeFrame(1000 + i * 5, {
      threads: [
        {
          tid: 1,
          generation: 1,
          name: "fast-worker",
          cpu_pct: 30,
          user_pct: 25,
          system_pct: 5,
          run_delay_pct: 0.2,
          switches_per_s: 25_000,
          major_faults_per_s: 0,
          state: "running",
          last_sample: 1000 + i * 5,
        },
      ],
    }),
  );
  const run = profile(frames, { start: 1000, end: 1050 }).runs[0];
  if (!run) throw Error("Expected run");
  const report = rankProblems({ run, window: { start: 1000, end: 1050 } });
  expect(report.status).toBe("quiet_complete");
  expect(report.problems).toEqual([]);
});

test("major faults coinciding with memory pressure warrant investigation without proving a cause", () => {
  const frames = Array.from({ length: 10 }, (_, i) =>
    makeFrame(2000 + i * 5, {
      startedAt: 100,
      hostMemPsi: 18,
      cgroupMemPsi: 22,
      threads: [
        {
          tid: 7,
          generation: 1,
          name: "cache-reader",
          cpu_pct: 30,
          run_delay_pct: 1,
          switches_per_s: 200,
          major_faults_per_s: 45,
          state: "running",
          last_sample: 2000 + i * 5,
        },
      ],
    }),
  );
  const run = profile(frames, { start: 2000, end: 2050 }).runs[0];
  if (!run) throw Error("Expected run");
  const report = rankProblems({ run, window: { start: 2000, end: 2050 } });
  expect(report.status).toBe("problems_found");
  const mem = report.problems.find(
    (p) => p.category === "memory_pressure_and_faults",
  );
  expect(mem).toBeDefined();
  expect(mem?.severity).toBe("serious");
  expect(mem?.supporting_signals.join(" ")).toContain("without proving");
  expect(mem?.plausible_explanations.join(" ")).toContain("does not prove");
});

test("quiet complete interval and a recording gap produce distinguishable diagnosis statuses", () => {
  const completeFrames = Array.from({ length: 12 }, (_, i) =>
    makeFrame(1000 + i * 5),
  );
  const completeRun = profile(completeFrames, { start: 1000, end: 1060 })
    .runs[0];
  const gapFrames = [makeFrame(1000), makeFrame(1590)];
  const gapRun = profile(gapFrames, { start: 1000, end: 1600 }).runs[0];
  if (!completeRun || !gapRun) throw Error("Expected runs");

  const completeReport = rankProblems({
    run: completeRun,
    window: { start: 1000, end: 1060 },
  });
  const gapReport = rankProblems({
    run: gapRun,
    window: { start: 1000, end: 1600 },
  });
  expect(completeReport.status).toBe("quiet_complete");
  expect(gapReport.status).toBe("quiet_with_gaps");
  expect(gapReport.coverage_notes.join(" ")).toContain("gap");
});

test("mid-sized recording gap and incomplete rollup coverage are flagged as quiet_with_gaps", () => {
  // 290 s outage inside a 600 s window (< 50% of window, but far above 5 s cadence).
  const before = Array.from({ length: 30 }, (_, i) => makeFrame(1000 + i * 5));
  const after = Array.from({ length: 30 }, (_, i) => makeFrame(1440 + i * 5));
  const midGapRun = profile([...before, ...after], {
    start: 1000,
    end: 1600,
  }).runs[0];
  if (!midGapRun) throw Error("Expected midGapRun");
  const midReport = rankProblems({
    run: midGapRun,
    window: { start: 1000, end: 1600 },
  });
  expect(midReport.status).toBe("quiet_with_gaps");
  expect(midReport.summary).not.toContain("no major gaps");
  expect(midReport.coverage_notes.join(" ")).toContain("295 s");

  // Rollup-only run with null snapshot gap but only 300 s observed out of 600 s.
  const rollupOnlyRun = {
    ...midGapRun,
    frames: 0,
    largest_observation_gap_s: null,
    coverage: {
      ...midGapRun.coverage,
      replay_snapshots: 0,
      largest_observation_gap_s: null,
      rollup_available: true,
      rollup_valid_rows: 60,
    },
    rollups: {
      ...midGapRun.rollups,
      available: true,
      window_s: 5,
      observed_timestamps: 60,
      observed_duration_s: 300,
    },
  };
  const rollupReport = rankProblems({
    run: rollupOnlyRun,
    window: { start: 1000, end: 1600 },
  });
  expect(rollupReport.status).toBe("quiet_with_gaps");
  expect(rollupReport.coverage_notes.join(" ")).toContain("300 s of 600 s");
});

test("reference deltas match process totals to process baselines instead of one thread to the whole process", () => {
  const frames = Array.from({ length: 10 }, (_, i) => {
    const at = 1000 + i * 5;
    return makeFrame(at, {
      throttled: 40,
      cgroupCpuPsi: 35,
      threads: Array.from({ length: 10 }, (_, t) => ({
        tid: 100 + t,
        generation: 1,
        name: `worker-${String(t)}`,
        group: "workers",
        cpu_pct: 40,
        run_delay_pct: 30,
        switches_per_s: 200,
        major_faults_per_s: 0,
        state: "running",
        last_sample: at,
      })),
    });
  });
  const run = profile(frames, { start: 1000, end: 1050 }).runs[0];
  if (!run) throw Error("Expected run");
  // Baseline: 10 workers at 10% run_delay (process 100%) and 20% cpu (process 200%).
  const reference = {
    id: "ref-1",
    schema_version: 1,
    created_at: 900,
    name: "Before",
    target_key: "app/orders",
    identity: {
      host: "app",
      target: "orders",
      session: "s0",
      pid: 1,
      process_start: 100,
      started_at: 100,
      executable: "/bin/app",
      command: "/bin/app",
      cpus_allowed: "0-3",
      cgroup_quota_us: 100000,
      cgroup_period_us: 100000,
      cgroup_memory_max_bytes: null,
    },
    window: {
      start: 500,
      end: 550,
      observed_first: 500,
      observed_last: 550,
      duration_s: 50,
      observed_duration_s: 50,
      straddles_start: false,
      straddles_end: false,
    },
    user_context: {
      build_label: "v1",
      workload: null,
      goal: "latency" as const,
      test_mode: null,
      concurrency: null,
      offered_load: null,
      work_completed: null,
      work_unit: null,
      errors: null,
      phases: null,
    },
    metrics: {
      cpu_pct: 200,
      user_pct: 160,
      system_pct: 40,
      run_delay_pct: 100,
      timeslices_per_s: 1000,
      voluntary_switches_per_s: null,
      major_faults_per_s: 0,
      read_bps: 0,
      write_bps: 0,
      total_cpu_s: 100,
      total_switches: 50000,
      total_voluntary_switches: null,
      total_major_faults: 0,
      total_minor_faults: 0,
      total_read_bytes: 0,
      total_write_bytes: 0,
      process_minor_faults_per_s: 0,
      process_major_faults_per_s: 0,
      peak_rss_bytes: 100,
      mean_rss_bytes: 100,
      peak_swap_bytes: 0,
      cgroup_throttled_pct: 5,
      host_cpu_pressure_pct: 0,
      host_memory_pressure_pct: 0,
      host_io_pressure_pct: 0,
      cgroup_cpu_pressure_pct: 5,
      cgroup_memory_pressure_pct: 0,
      cgroup_io_pressure_pct: 0,
      tcp_rx_queue_peak: 0,
      tcp_tx_queue_peak: 0,
      storage_read_bps: 0,
      storage_write_bps: 0,
      active_threads_mean: 10,
      thread_lifetimes: 10,
      weighting: "rollup_time_weighted" as const,
      switch_source: "schedstat" as const,
    },
    coverage: {
      replay_snapshots: 10,
      largest_observation_gap_s: 5,
      rollup_valid_rows: 10,
      rollup_invalid_rows: 0,
      rollup_missing_samples: 0,
      rollup_truncated: false,
      short_lived_threads: 0,
      resource_readings: 10,
      resource_truncated: false,
      peak_packet_loss_pct: 0,
      pipeline_ring_drops: 0,
      unknowns: [],
    },
    groups: [],
    series: [],
    pipeline: null,
  };
  const report = rankProblems({
    run,
    window: { start: 1000, end: 1050 },
    goal: "latency",
    reference,
  });
  const cpuProb = report.problems.find(
    (p) => p.category === "cpu_starvation_or_throttling",
  );
  expect(cpuProb).toBeDefined();
  const procDelay = cpuProb?.measured_values.find(
    (m) => m.metric === "process run_delay_pct",
  );
  expect(procDelay).toMatchObject({
    value: 300,
    baseline_value: 100,
    delta: 200,
  });
  const procCpu = cpuProb?.measured_values.find(
    (m) => m.metric === "process cpu_pct",
  );
  expect(procCpu).toMatchObject({
    value: 400,
    baseline_value: 200,
    delta: 200,
  });
  // Per-thread rows must not carry a mismatched whole-process baseline.
  const threadDelay = cpuProb?.measured_values.find(
    (m) => m.metric.startsWith("worker-") && m.metric.endsWith("run_delay_pct"),
  );
  expect(threadDelay?.value).toBe(30);
  expect(threadDelay?.baseline_value).toBeUndefined();
  const threadCpu = cpuProb?.measured_values.find(
    (m) => m.metric.startsWith("worker-") && m.metric.endsWith("cpu_pct"),
  );
  expect(threadCpu?.baseline_value).toBeUndefined();
});

test("healthy 1-hour window via 64-slot fullRecordedProfile and 30s live profile with in-progress bucket stay quiet_complete (R2-1)", async () => {
  const start = 100_000;
  const end = start + 3600;
  const loaded = await fullRecordedProfile(
    { start, end },
    (path) => {
      if (path.startsWith("/api/replay?")) {
        const at = Number(new URL(path, "http://test").searchParams.get("at"));
        const snapped = Math.max(start, Math.min(end - 1, Math.floor(at - 1)));
        return Promise.resolve({
          first: start,
          last: end,
          interval_s: 1,
          snapshot: {
            ...makeFrame(snapped),
            recording_interval_s: 1,
          },
        });
      }
      return Promise.reject(Error("404"));
    },
    { includeRollups: false, includeResources: false, includePipeline: false },
  );
  expect(loaded.runs).toHaveLength(1);
  const longRun = loaded.runs[0];
  if (!longRun) throw Error("Expected longRun");
  // 64 stratified snapshots across 3600 s are ~56 s apart — normal, not a gap!
  expect(longRun.largest_observation_gap_s).toBeGreaterThan(40);
  const longReport = rankProblems({
    run: longRun,
    window: { start, end },
  });
  expect(longReport.status).toBe("quiet_complete");
  expect(longReport.coverage_notes.join(" ")).not.toContain("gap");

  // 30 s live profile stopped after 25 s of closed 5 s rollups (one bucket open).
  const liveFrames = Array.from({ length: 6 }, (_, i) =>
    makeFrame(1000 + i * 5),
  );
  const baseLive = profile(liveFrames, { start: 1000, end: 1030 }).runs[0];
  if (!baseLive) throw Error("Expected baseLive");
  const liveWithRollups = {
    ...baseLive,
    rollups: {
      ...baseLive.rollups,
      available: true,
      window_s: 5,
      observed_timestamps: 5,
      observed_duration_s: 25,
    },
  };
  const liveReport = rankProblems({
    run: liveWithRollups,
    window: { start: 1000, end: 1030 },
  });
  expect(liveReport.status).toBe("quiet_complete");
});
