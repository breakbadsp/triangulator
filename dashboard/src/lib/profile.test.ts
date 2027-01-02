import { expect, test } from "vitest";
import { profile, recordedProfile } from "./profile";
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
