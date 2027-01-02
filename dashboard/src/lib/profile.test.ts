import { expect, test } from "vitest";
import { fullRecordedProfile, profile, recordedProfile } from "./profile";
import { view, memorySummary, resources } from "./test-fixtures";

function frame(
  at: number,
  minor = 100,
  updated = at,
  session = "s",
  generation = 1,
) {
  return {
    ...view(),
    health: { ...view().health, last_seen: at, session },
    recorded_at: at,
    memory: memorySummary(
      { minor_faults: minor, major_faults: 2 },
      { updated },
    ),
    resources: resources({ pid: 1, session, updated }),
    threads: [
      {
        name: "worker",
        tid: 1,
        generation,
        cpu_pct: 40,
        user_pct: 30,
        system_pct: 10,
        run_delay_pct: 5,
        switches_per_s: 200,
        major_faults_per_s: 1,
        state: "sleeping",
        wchan: "futex_wait",
        read_bps: 30,
      },
    ],
  };
}
const window = { start: 86390, end: 86410 };
test("distinct observations across midnight preserve lifetimes and count memory updates once", () => {
  const a = frame(86399),
    b = frame(86400, 100, 86399),
    c = frame(86401, 120);
  const data = profile(
    [
      a,
      b,
      c,
      frame(86402, 125, 86402, "s", 2),
      frame(86405, 400, 86405, "new"),
    ],
    window,
  );
  expect(data.runs).toHaveLength(2);
  const run = data.runs[0];
  expect(run?.threads).toHaveLength(2);
  expect(run?.threads[0]).toMatchObject({
    observations: 3,
    metrics: { cpu_pct: { mean: 40 }, timeslices_per_s: { mean: 200, n: 3 } },
    waits: [{ name: "futex_wait", n: 3 }],
  });
  expect(run?.minor_faults).toMatchObject({ per_s: 25 / 3, n: 3 });
  expect(run?.major_faults?.per_s).toBe(0);
  expect(run?.context.host_cpu_pressure_pct).toMatchObject({ mean: 2, n: 3 });
  expect(data.runs[1]?.minor_faults?.per_s).toBeNull();
});
test("exclude earlier and stale readings, repeated updates, resets and unavailable switches", () => {
  const first = frame(86391, 1, 86389),
    second = frame(86392),
    third = frame(86393, 100, 86392);
  const data = profile([first, second, third], window);
  expect(data.runs[0]?.minor_faults).toMatchObject({ n: 1, per_s: null });
  const run = profile([second, frame(86394, 70), frame(86396, 130)], window)
    .runs[0];
  expect(run?.minor_faults).toMatchObject({ reset: true, per_s: null });
  const thread = { name: "worker", tid: 4, switches_per_s: 20 };
  const old = {
    ...second,
    threads: [
      thread,
      { ...thread, tid: 5, run_delay_pct: null },
      { ...thread, tid: 6, stale: true },
      { ...thread, tid: 7, last_sample: 1 },
    ],
  };
  const fallback = profile([old, { ...old, recorded_at: 86393 }], window)
    .runs[0];
  expect(fallback?.unknown_generation).toBe(4);
  expect(fallback?.skipped_thread_samples).toBe(4);
  expect(fallback?.unknown_switch_source).toBe(2);
  expect(fallback?.threads).toHaveLength(4);
  expect(fallback?.observed_thread_sums.run_delay_pct).toBeUndefined();
  expect(fallback?.observed_thread_sums.timeslices_per_s).toBeUndefined();
  expect(fallback?.observed_thread_sums.voluntary_switches_per_s?.mean).toBe(
    20,
  );
});
test("stratified replay reaches late workers beyond 64 recordings, excludes edges and deduplicates", async () => {
  const late = frame(999);
  const worker = late.threads[0];
  if (!worker) throw Error("Missing test worker");
  late.threads = Array.from({ length: 100 }, (_, i) => ({
    ...worker,
    tid: i + 1,
    switches_per_s: i * 10,
  }));
  const frames = [frame(9), frame(10), late, frame(1000)];
  let calls = 0;
  const result = await recordedProfile({ start: 10, end: 1000 }, (path) => {
    const params = new URL(path, "http://test").searchParams;
    expect(params.get("direction")).toBe("previous");
    calls++;
    return Promise.resolve({
      first: 9,
      last: 1000,
      interval_s: 1,
      snapshot: frames.findLast(
        (f) => f.recorded_at < Number(params.get("at")),
      ),
    });
  });
  expect(calls).toBe(64);
  expect(result.recordings).toBe(2);
  expect(result.runs[0]?.largest_observation_gap_s).toBe(989);
  expect(result.runs[0]?.peaks).toContainEqual(
    expect.objectContaining({
      tid: 100,
      value: 990,
      metric: "timeslices_per_s",
    }),
  );
});

test("a window boundary cannot turn one stopped thread into a stopped process", () => {
  const item = frame(86391);
  const run = profile(
    [
      {
        ...item,
        threads: [
          {
            name: "active",
            tid: 1,
            generation: 0,
            state: "running",
            last_sample: 86389,
          },
          {
            name: "paused",
            tid: 2,
            generation: 0,
            state: "stopped",
            last_sample: 86391,
          },
        ],
      },
    ],
    window,
  ).runs[0];
  expect(run?.threads.map((t) => t.tid)).toEqual([2]);
  expect(run?.findings).toContainEqual(
    expect.objectContaining({ title: "1 stopped thread", level: "warning" }),
  );
  expect(run?.findings.map((f) => f.title)).not.toContain("Process is stopped");
});

test("fullRecordedProfile merges rollup-discovered short-lived workers and resource history", async () => {
  const snap = frame(1000, 100, 1000, "101", 1);
  const result = await fullRecordedProfile(
    { start: 1000, end: 1100 },
    (path) => {
      if (path.startsWith("/api/replay?")) {
        return Promise.resolve({
          first: 1000,
          last: 1100,
          interval_s: 1,
          snapshot: snap,
        });
      }
      if (path.startsWith("/api/rollups/summary?")) {
        return Promise.resolve({
          start: 1000,
          end: 1100,
          window_s: 5,
          bucket_s: 5,
          rows_read: 40,
          truncated: false,
          read_error: false,
          sessions: [
            {
              session: "101",
              host: "h1",
              target: "app",
              pid: 1,
              process_start: 500,
              first_ts: 1000,
              last_ts: 1095,
              window_s: 5,
              observed_timestamps: 20,
              observed_duration_s: 100,
              excluded_transition_timestamps: 0,
              valid_rows: 20,
              invalid_rows: 1,
              samples: 202,
              expected_samples: 210,
              missing_samples: 8,
              timeslices_total: 4000,
              voluntary_switches_total: 0,
              major_faults_total: 0,
              thread_lifetimes_total: 2,
              thread_lifetimes_returned: 2,
              short_lived_threads: 1,
              threads_truncated: false,
              discovery_capped: false,
              totals: {
                cpu_pct: { mean: 55, peak: 80, at: 1050, n: 20 },
              },
              groups: [],
              series: [
                {
                  ts: 1000,
                  elapsed_s: 0,
                  bucket_s: 5,
                  valid_timestamps: 1,
                  valid_rows: 1,
                  invalid_rows: 0,
                  max_active_threads: 2,
                  cpu_pct: 55,
                  user_pct: 40,
                  system_pct: 15,
                  run_delay_pct: 2,
                  read_bps: 100,
                  write_bps: 50,
                  timeslices_delta: 200,
                  voluntary_switches_delta: 0,
                  major_faults_delta: 0,
                },
              ],
              threads: [
                {
                  tid: 1,
                  generation: 1,
                  name: "worker",
                  group: "workers",
                  first_ts: 1000,
                  last_ts: 1095,
                  valid_rows: 20,
                  invalid_rows: 0,
                  short_lived: false,
                  samples: 200,
                  expected_samples: 200,
                  timeslices_total: 4000,
                  voluntary_switches_total: 0,
                  major_faults_total: 0,
                  states: [{ name: "running", n: 100 }],
                  metrics: {
                    cpu_pct: { mean: 55, peak: 80, at: 1050, n: 20 },
                  },
                },
                {
                  tid: 99,
                  generation: 1,
                  name: "ephemeral-job",
                  group: "jobs",
                  first_ts: 1040,
                  last_ts: 1040,
                  valid_rows: 0,
                  invalid_rows: 1,
                  short_lived: true,
                  samples: 2,
                  expected_samples: 10,
                  timeslices_total: 0,
                  voluntary_switches_total: 0,
                  major_faults_total: 0,
                  states: [{ name: "running", n: 2 }],
                  metrics: {},
                },
              ],
            },
          ],
        });
      }
      if (path.startsWith("/api/resources?")) {
        return Promise.resolve({
          rows: [
            { ts: 1000, pid: 1, elapsed_s: 2, rss_bytes: 50 * 2 ** 20 },
            { ts: 1050, pid: 1, elapsed_s: 2, rss_bytes: 75 * 2 ** 20 },
          ],
          truncated: false,
          read_error: false,
        });
      }
      return Promise.reject(Error("404"));
    },
  );
  expect(result.runs).toHaveLength(1);
  const run = result.runs[0];
  expect(run?.threads.some((t) => t.tid === 99 && t.short_lived)).toBe(true);
  expect(run?.coverage.rollup_available).toBe(true);
  expect(run?.coverage.short_lived_threads).toBe(1);
  expect(run?.context.rss_bytes?.peak).toBe(75 * 2 ** 20);
  expect(run?.observed_thread_sums.cpu_pct?.mean).toBe(55);
});

test("sequential recycled thread lifetimes and missing generations do not sum group CPU across time", () => {
  // 60 sequential non-overlapping lifetimes, one worker active per frame at 50% CPU.
  const recycledFrames = Array.from({ length: 60 }, (_, i) => {
    const at = 1000 + i;
    return {
      ...frame(at, 100 + i, at, "s1", 1),
      threads: [
        {
          name: `worker-${String(i)}`,
          group: "workers",
          tid: 200 + i,
          generation: 1,
          cpu_pct: 50,
          user_pct: 40,
          system_pct: 10,
          run_delay_pct: 2,
          switches_per_s: 100,
          major_faults_per_s: 0,
          state: "running",
          last_sample: at,
        },
      ],
    };
  });
  const recycledRun = profile(recycledFrames, {
    start: 1000,
    end: 1060,
  }).runs[0];
  expect(recycledRun?.groups).toHaveLength(1);
  expect(recycledRun?.groups[0]).toMatchObject({
    role: "workers:worker",
    thread_lifetimes: 60,
  });
  expect(recycledRun?.groups[0]?.cpu_pct).toBeCloseTo(50, 4);

  // Observations without a generation ID also must not sum across frames.
  const noGenFrames = Array.from({ length: 60 }, (_, i) => {
    const at = 2000 + i;
    return {
      ...frame(at, 100 + i, at, "s2", 1),
      threads: [
        {
          name: "worker-1",
          group: "workers",
          tid: 1,
          cpu_pct: 50,
          run_delay_pct: 2,
          switches_per_s: 100,
          major_faults_per_s: 0,
          state: "running",
          last_sample: at,
        },
      ],
    };
  });
  const noGenRun = profile(noGenFrames, { start: 2000, end: 2060 }).runs[0];
  expect(noGenRun?.groups[0]?.cpu_pct).toBeCloseTo(50, 4);
});

test("session filter in a two-session window never mixes unfiltered pipeline history across restarts", async () => {
  const s1Frame = frame(1010, 100, 1010, "101", 1);
  const s2Frame = frame(1050, 200, 1050, "202", 1);
  const makePipePayload = (session: string | null) => ({
    available: true,
    pipeline_name: "orders",
    ...(session !== null ? { session } : {}),
    bucket_s: 5,
    truncated: false,
    ring_drops: 0,
    bucket_edges: [{ lo_ns: 0, hi_ns: 1000 }],
    stages: [
      {
        id: 1,
        name: "match",
        enqueued: 5000,
        exited: 5000,
        dropped: 0,
        rate_hz: 50,
        sla_ns: 10000,
        sla_breaches: 0,
        max_queue_depth: 2,
        wait: {
          count: 10,
          p50_ns: 100,
          p95_ns: 200,
          p99_ns: 300,
          p999_ns: 400,
          max_ns: 500,
          mean_ns: 150,
          buckets: [10],
        },
        svc: {
          count: 10,
          p50_ns: 100,
          p95_ns: 200,
          p99_ns: 300,
          p999_ns: 400,
          max_ns: 500,
          mean_ns: 150,
          buckets: [10],
        },
      },
    ],
  });

  // Case A: older collector ignores ?session= and returns unfiltered pipeline (no session field).
  let seenPipePath = "";
  const unfiltered = await fullRecordedProfile(
    { start: 1000, end: 1100 },
    (path) => {
      if (path.startsWith("/api/replay?")) {
        const at = Number(new URL(path, "http://test").searchParams.get("at"));
        return Promise.resolve({
          first: 1000,
          last: 1100,
          interval_s: 1,
          snapshot: at > 1050 ? s2Frame : s1Frame,
        });
      }
      if (path.startsWith("/api/pipeline/history?")) {
        seenPipePath = path;
        return Promise.resolve(makePipePayload(null));
      }
      return Promise.reject(Error("404"));
    },
    { session: "101", includeRollups: false, includeResources: false },
  );
  expect(seenPipePath).toContain("session=101");
  expect(unfiltered.runs).toHaveLength(1);
  expect(unfiltered.runs[0]?.session).toBe("101");
  expect(unfiltered.runs[0]?.pipeline).toBeNull();

  // Case B: updated collector echoes session="101" -> pipeline is attached safely.
  const filtered = await fullRecordedProfile(
    { start: 1000, end: 1100 },
    (path) => {
      if (path.startsWith("/api/replay?")) {
        const at = Number(new URL(path, "http://test").searchParams.get("at"));
        return Promise.resolve({
          first: 1000,
          last: 1100,
          interval_s: 1,
          snapshot: at > 1050 ? s2Frame : s1Frame,
        });
      }
      if (path.startsWith("/api/pipeline/history?")) {
        return Promise.resolve(makePipePayload("101"));
      }
      return Promise.reject(Error("404"));
    },
    { session: "101", includeRollups: false, includeResources: false },
  );
  expect(filtered.runs).toHaveLength(1);
  expect(filtered.runs[0]?.pipeline?.stages[0]?.exited).toBe(5000);
});
