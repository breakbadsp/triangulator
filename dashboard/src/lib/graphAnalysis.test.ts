import { expect, test } from "vitest";
import { asResourcePoints } from "./assess/memory";
import {
  GRAPH_THRESHOLDS,
  computeMultiSeriesStats,
  computeStats,
  evaluateSeverity,
  fdThresholds,
  formatAxisTime,
  latestSeverity,
  loadSeverity,
  memoryLimitThresholds,
  memoryZoomTrend,
  peakSeverity,
  pressureChartSeverity,
  replaySnapshotToPoint,
  resourceTileDescriptor,
  resourceTileMeta,
  sampleReplayTimes,
  summaryTileDescriptor,
  summaryTileMeta,
  threadStatesSeverity,
} from "./graphAnalysis";
import type { Point } from "./series";

const point = (t: number, extra: Partial<Point> = {}): Point => ({
  t,
  cpu: 20,
  rd: 0,
  sw: 100,
  rb: 0,
  wb: 0,
  mf: 0,
  n: 4,
  busy: 1,
  active: 2,
  s: { running: 1, futex: 3 },
  born: 0,
  died: 0,
  rss: null,
  vm: null,
  ...extra,
});

test("evaluateSeverity ranks above and below thresholds accurately", () => {
  expect(evaluateSeverity(5, GRAPH_THRESHOLDS.cpuPressureSome)).toBe("good");
  expect(evaluateSeverity(20, GRAPH_THRESHOLDS.cpuPressureSome)).toBe(
    "warning",
  );
  expect(evaluateSeverity(45, GRAPH_THRESHOLDS.cpuPressureSome)).toBe(
    "serious",
  );
  expect(evaluateSeverity(75, GRAPH_THRESHOLDS.cpuPressureSome)).toBe(
    "critical",
  );
  expect(evaluateSeverity(null, GRAPH_THRESHOLDS.cpuPressureSome)).toBe(
    "neutral",
  );
  expect(evaluateSeverity(10, undefined)).toBe("neutral");

  const below = {
    direction: "below" as const,
    warning: 20,
    serious: 10,
    critical: 5,
  };
  expect(evaluateSeverity(50, below)).toBe("good");
  expect(evaluateSeverity(15, below)).toBe("warning");
  expect(evaluateSeverity(8, below)).toBe("serious");
  expect(evaluateSeverity(3, below)).toBe("critical");
});

test("latestSeverity and peakSeverity ignore null gaps", () => {
  const t = GRAPH_THRESHOLDS.ioPressureSome;
  expect(latestSeverity([2, 30, null], t)).toBe("serious");
  expect(peakSeverity([2, 30, 1, null], t)).toBe("serious");
  expect(latestSeverity([null, null], t)).toBe("neutral");
});

test("fdThresholds and memoryLimitThresholds derive from limits", () => {
  expect(fdThresholds(1000)).toMatchObject({ warning: 750, critical: 900 });
  expect(fdThresholds(0)).toBeUndefined();
  expect(memoryLimitThresholds(1024 * 1024 * 100, "memory.max")).toMatchObject({
    warning: Math.round(1024 * 1024 * 75),
    serious: Math.round(1024 * 1024 * 90),
  });
});

test("computeStats returns min, mean, p95, max, peakAt and breach share", () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    t: 1000 + index * 5,
    v: index === 18 ? 45 : index === 19 ? 25 : 2,
  }));
  const stats = computeStats(
    samples,
    (item) => item.v,
    GRAPH_THRESHOLDS.cpuPressureSome,
  );
  expect(stats.count).toBe(20);
  expect(stats.min).toBe(2);
  expect(stats.max).toBe(45);
  expect(stats.peakAt).toBe(1000 + 18 * 5);
  expect(stats.latest).toBe(25);
  expect(stats.p95).toBe(25);
  expect(stats.breachCount).toBe(2);
  expect(stats.breachPct).toBe(10);
  expect(stats.worst).toBe("serious");
  expect(stats.latestLevel).toBe("warning");
});

test("loadSeverity and threadStatesSeverity reflect kernel wait and run delay", () => {
  expect(loadSeverity([point(1)])).toBe("good");
  expect(loadSeverity([point(1, { cpu: 100, rd: 30 })])).toBe("warning");
  expect(loadSeverity([point(1, { cpu: 100, rd: 60 })])).toBe("serious");
  expect(loadSeverity([point(1, { s: { kernel: 1 } })])).toBe("warning");
  expect(
    loadSeverity([
      point(1, { s: { kernel: 1 } }),
      point(2, { s: { kernel: 1 } }),
      point(3, { s: { kernel: 1 } }),
    ]),
  ).toBe("serious");
  expect(threadStatesSeverity([point(1, { s: { stopped: 2 } })])).toBe(
    "warning",
  );
});

test("pressureChartSeverity escalates on full stalls", () => {
  expect(
    pressureChartSeverity(
      {
        available: true,
        pressure: {
          cgroup: { io: { some: { pct: 4 }, full: { pct: 6 } } },
        },
      },
      "cgroup",
    ),
  ).toBe("serious");
});

test("sampleReplayTimes produces bounded evenly spaced timestamps", () => {
  const times = sampleReplayTimes(1000, 4600, 10);
  expect(times).toHaveLength(10);
  expect(times[0]).toBe(1000);
  expect(times.at(-1)).toBe(4600);
  expect(sampleReplayTimes(100, 100, 10)).toEqual([]);
});

test("replaySnapshotToPoint turns a snapshot into a Point at recorded_at", () => {
  const converted = replaySnapshotToPoint({
    recorded_at: 1234,
    health: {
      session: "s1",
      pid: 7,
      last_seen: 1230,
      sampler_silent: false,
      target_absent: false,
    },
    threads: [
      {
        tid: 7,
        name: "app",
        state: "running",
        cpu_pct: 80,
        run_delay_pct: 10,
        switches_per_s: 50,
        last_sample: 1230,
      },
    ],
  });
  expect(converted).not.toBeNull();
  expect(converted?.t).toBe(1234);
  expect(converted?.l1).toBeNull();
  expect(converted?.cpu).toBe(80);
  expect(converted?.sw).toBe(50);
});

test("formatAxisTime adapts for multi-day spans", () => {
  expect(formatAxisTime(1700000000, 300)).toMatch(/:/);
  expect(formatAxisTime(1700000000, 48 * 3600)).toMatch(/[A-Za-z]/);
});

test("descriptors and tile metadata cover all summary and resource tiles", () => {
  const r = {
    available: true,
    pid: 7,
    fds: { open: 950, soft_limit: 1000 },
    pressure: { cgroup: { cpu: { some: { pct: 25 } } } },
    sockets: { tcp_states: { close_wait: 15 } },
  };
  expect(resourceTileMeta("Open files", r, [950], "cgroup").severity).toBe(
    "critical",
  );
  expect(resourceTileMeta("CPU pressure", r, [25], "cgroup").severity).toBe(
    "warning",
  );
  expect(resourceTileMeta("CLOSE-WAIT", r, [15], "cgroup").severity).toBe(
    "warning",
  );
  const desc = resourceTileDescriptor("Open files", r, "cgroup");
  expect(desc.kind).toBe("resource");
  expect(desc.yUnit).toBe("FDs");

  const pts = [point(1, { mf: 15 }), point(2, { mf: 15 })];
  expect(summaryTileMeta("faults", pts).severity).toBe("serious");
  expect(summaryTileDescriptor("sysio").yUnit).toBe("B/s");

  const rp = asResourcePoints([
    {
      ts: 10,
      pid: 7,
      elapsed_s: 5,
      rss_bytes: 100,
      listen_drops_delta: 10,
    },
  ]);
  const dropDesc = resourceTileDescriptor("Network drops", r, "cgroup");
  if (dropDesc.kind === "resource" && rp[0])
    expect(dropDesc.series[0]?.get(rp[0])).toBe(2);
});

test("memoryZoomTrend covers negative downward offsets with base 0", () => {
  const range = memoryZoomTrend(
    [{ v: 0 }, { v: -65536 }, { v: -131072 }],
    true,
  );
  expect(range).not.toBeNull();
  expect(range?.min).toBeLessThan(-131072);
  expect(range?.max).toBeGreaterThan(0);
  expect(range?.base).toBe(0);
});

test("computeMultiSeriesStats evaluates each PSI series against its own threshold", () => {
  const pts = [
    { t: 10, cpu: 15, mem: 0, io: 0 },
    { t: 20, cpu: 0, mem: 25, io: 0 },
  ];
  const series = [
    {
      get: (p: (typeof pts)[number]) => p.cpu,
      thresholds: GRAPH_THRESHOLDS.cpuPressureSome,
    },
    {
      get: (p: (typeof pts)[number]) => p.mem,
      thresholds: GRAPH_THRESHOLDS.memoryPressureSome,
    },
    {
      get: (p: (typeof pts)[number]) => p.io,
      thresholds: GRAPH_THRESHOLDS.ioPressureSome,
    },
  ];
  // First point (15% CPU) is healthy; second point (25% mem) is serious.
  const onlyCpu = computeMultiSeriesStats(pts.slice(0, 1), series);
  expect(onlyCpu.worst).toBe("good");
  expect(onlyCpu.breachCount).toBe(0);

  const both = computeMultiSeriesStats(pts, series);
  expect(both.worst).toBe("serious");
  expect(both.breachCount).toBe(1);
  expect(both.peakAt).toBe(20);
  expect(both.worstAt).toBe(20);

  // Higher-value healthy CPU (18% at t=100) vs lower-value warning Memory (6% at t=200):
  // max and peakAt must stay paired on t=100 while worstAt points to t=200.
  const mixed = computeMultiSeriesStats(
    [
      { t: 100, cpu: 18, mem: 0, io: 0 },
      { t: 200, cpu: 0, mem: 6, io: 0 },
    ],
    series,
  );
  expect(mixed.max).toBe(18);
  expect(mixed.peakAt).toBe(100);
  expect(mixed.worst).toBe("warning");
  expect(mixed.worstAt).toBe(200);
});
