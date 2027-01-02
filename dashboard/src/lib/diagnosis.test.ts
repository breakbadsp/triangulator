import { expect, test } from "vitest";
import { rankProblems } from "./diagnosis";
import { profile } from "./profile";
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
