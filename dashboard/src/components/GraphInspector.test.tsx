import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HELP_DELAY } from "../help/createHelpTimer";
import {
  memoryZoomDescriptor,
  pressureChartDescriptor,
  processLoadDescriptor,
  queuesChartDescriptor,
  resourceTileDescriptor,
  summaryTileDescriptor,
} from "../lib/graphAnalysis";
import { emptySeries, type Point, type Series } from "../lib/series";
import { GraphInspector } from "./GraphInspector";

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
};

let requests: URL[] = [];
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  requests = [];
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      location.href,
    );
    requests.push(url);
    if (url.pathname === "/api/resources") {
      const start = Number(url.searchParams.get("start") ?? 0);
      const end = Number(url.searchParams.get("end") ?? 1000);
      return await Promise.resolve(
        Response.json({
          rows: [
            {
              ts: start + 10,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              cgroup_cpu_some_pct: 5,
              cgroup_cpu_full_pct: 0,
            },
            {
              ts: Math.round((start + end) / 2),
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              cgroup_cpu_some_pct: 48,
              cgroup_cpu_full_pct: 2,
            },
            {
              ts: end - 10,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              cgroup_cpu_some_pct: 22,
              cgroup_cpu_full_pct: 0,
            },
          ],
          bucket_s: 5,
          truncated: false,
          read_error: false,
        }),
      );
    }
    if (url.pathname === "/api/replay") {
      const at = Number(url.searchParams.get("at") ?? 1000);
      return await Promise.resolve(
        Response.json({
          first: 1000,
          last: 10000,
          interval_s: 10,
          snapshot: {
            recorded_at: at,
            health: {
              session: "s1",
              pid: 7,
              last_seen: at,
              sampler_silent: false,
              target_absent: false,
            },
            threads: [
              {
                tid: 7,
                name: "worker",
                state: "running",
                cpu_pct: 80,
                run_delay_pct: 10,
                last_sample: at,
              },
            ],
          },
        }),
      );
    }
    return await Promise.resolve(Response.json({}));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("resource GraphInspector loads history, computes stats, changes ranges, and jumps to Timeline", async () => {
  const onInspectTimeline = vi.fn();
  const onClose = vi.fn();
  const descriptor = resourceTileDescriptor(
    "CPU pressure",
    {
      available: true,
      pid: 7,
      pressure: { cgroup: { cpu: { some: { pct: 22 } } } },
    },
    "cgroup",
  );
  render(
    <GraphInspector
      descriptor={descriptor}
      now={5000}
      recorded={false}
      series={emptySeries}
      bounds={{ first: 1000, last: 5000, interval_s: 5 }}
      onInspectTimeline={onInspectTimeline}
      onClose={onClose}
    />,
  );
  await flush();
  expect(requests.some((u) => u.pathname === "/api/resources")).toBe(true);
  // Peak 48% crosses the serious threshold (40%).
  const dialog = screen.getByRole("dialog", {
    name: "Analyze CPU pressure (PSI)",
  });
  expect(dialog.textContent).toContain("Serious");
  expect(dialog.textContent).toContain("48.0%");
  expect(dialog.textContent).toContain("66.7%"); // 2 of 3 samples >= 20%

  // Switch to 24 h preset triggers a new /api/resources query.
  const before = requests.length;
  fireEvent.click(screen.getByRole("button", { name: "24 h" }));
  await flush();
  expect(requests.length).toBeGreaterThan(before);

  // Jump to peak on Timeline closes inspector and calls onInspectTimeline.
  fireEvent.click(
    screen.getByRole("button", { name: /Inspect peak on Timeline/ }),
  );
  expect(onInspectTimeline).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("process GraphInspector uses live buffer for 15 min and queries replay for 1 h", async () => {
  const pts: Point[] = [
    {
      t: 9800,
      cpu: 100,
      rd: 0,
      sw: 10,
      rb: 0,
      wb: 0,
      mf: 0,
      n: 2,
      busy: 1,
      active: 1,
      s: { running: 1, futex: 1 },
      born: 0,
      died: 0,
      rss: null,
      vm: null,
      l1: 1,
    },
    {
      t: 9900,
      cpu: 150,
      rd: 20,
      sw: 15,
      rb: 0,
      wb: 0,
      mf: 0,
      n: 2,
      busy: 1,
      active: 2,
      s: { running: 2 },
      born: 0,
      died: 0,
      rss: null,
      vm: null,
      l1: 1.5,
    },
  ];
  const series: Series = {
    ...emptySeries,
    session: "s1",
    points: pts,
    lastTick: 9900,
  };
  const onClose = vi.fn();
  render(
    <GraphInspector
      descriptor={processLoadDescriptor()}
      now={9900}
      recorded={false}
      series={series}
      bounds={{ first: 1000, last: 9900, interval_s: 10 }}
      onClose={onClose}
    />,
  );
  await flush();
  // Default 15 min starts at 9000 < bufferStart (9800) with recordings available -> fetches replay
  // Click 1 min to use purely live buffer without extra replay requests.
  const afterInitial = requests.length;
  fireEvent.click(screen.getByRole("button", { name: "1 min" }));
  await flush();
  expect(requests.length).toBe(afterInitial);

  // Switch to 1 h triggers /api/replay sampling.
  fireEvent.click(screen.getByRole("button", { name: "1 h" }));
  await flush();
  expect(requests.some((u) => u.pathname === "/api/replay")).toBe(true);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("recorded mode caps historical resource queries at observation now", async () => {
  const descriptor = resourceTileDescriptor(
    "Open files",
    { available: true, pid: 7, fds: { open: 50, soft_limit: 1000 } },
    "cgroup",
  );
  render(
    <GraphInspector
      descriptor={descriptor}
      now={3000}
      recorded={true}
      series={emptySeries}
      onClose={() => undefined}
    />,
  );
  await flush();
  const req = requests.find((u) => u.pathname === "/api/resources");
  expect(Number(req?.searchParams.get("end"))).toBe(3000);
});

test("negative memory-zoom offsets (Main stack start) render inside the SVG plot with signed ticks", () => {
  const descriptor = memoryZoomDescriptor(
    "Main stack start ↓",
    "var(--k-stack)",
    true,
    [
      { t: 100, value: 0 },
      { t: 110, value: -65536 },
      { t: 120, value: -131072 },
    ],
  );
  const { container } = render(
    <GraphInspector
      descriptor={descriptor}
      now={120}
      recorded={false}
      series={emptySeries}
      onClose={() => undefined}
    />,
  );
  const yLabels = [
    ...container.querySelectorAll("#inspector-chart .axis-label"),
  ]
    .slice(0, 3)
    .map((node) => node.textContent);
  expect(yLabels[0]).toContain("−");
  const polyPoints = container
    .querySelector("#inspector-chart polyline")
    ?.getAttribute("points")
    ?.split(" ");
  expect(polyPoints?.length).toBe(3);
  for (const pair of polyPoints ?? []) {
    const py = Number(pair.split(",")[1]);
    expect(py).toBeGreaterThanOrEqual(10);
    expect(py).toBeLessThanOrEqual(258);
  }
});

test("combined PSI inspector uses per-resource thresholds without misclassifying CPU or missing I/O", async () => {
  fetchMock.mockImplementationOnce(
    async () =>
      await Promise.resolve(
        Response.json({
          rows: [
            {
              ts: 4000,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              cgroup_cpu_some_pct: 15,
              cgroup_memory_some_pct: 0,
              cgroup_io_some_pct: 0,
            },
            {
              ts: 4500,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              cgroup_cpu_some_pct: 0,
              cgroup_memory_some_pct: 0,
              cgroup_io_some_pct: 60,
            },
          ],
          bucket_s: 5,
          truncated: false,
          read_error: false,
        }),
      ),
  );
  const onInspectTimeline = vi.fn();
  const descriptor = pressureChartDescriptor(
    {
      available: true,
      pid: 7,
      pressure: { cgroup: { cpu: { some: { pct: 15 } } } },
    },
    "cgroup",
  );
  render(
    <GraphInspector
      descriptor={descriptor}
      now={5000}
      recorded={false}
      series={emptySeries}
      bounds={{ first: 1000, last: 5000, interval_s: 5 }}
      onInspectTimeline={onInspectTimeline}
      onClose={() => undefined}
    />,
  );
  await flush();
  const dialog = screen.getByRole("dialog", {
    name: "Analyze Pressure stalls (PSI)",
  });
  expect(dialog.textContent).toContain("Critical");
  // Only the 60% I/O sample breached (50.0% of 2 samples); 15% CPU did not.
  expect(dialog.textContent).toContain("50.0%");
  fireEvent.click(
    screen.getByRole("button", { name: /Inspect peak on Timeline/ }),
  );
  expect(onInspectTimeline).toHaveBeenCalledWith(4500);
});

test("thread churn inspector aggregates born + died and never fabricates zero replay data", async () => {
  const pts: Point[] = [
    {
      t: 9800,
      cpu: 10,
      rd: 0,
      sw: 0,
      rb: 0,
      wb: 0,
      mf: 0,
      n: 30,
      busy: 0,
      active: 1,
      s: { running: 1 },
      born: 0,
      died: 0,
      rss: null,
      vm: null,
    },
    {
      t: 9850,
      cpu: 10,
      rd: 0,
      sw: 0,
      rb: 0,
      wb: 0,
      mf: 0,
      n: 5,
      busy: 0,
      active: 1,
      s: { running: 1 },
      born: 0,
      died: 25,
      rss: null,
      vm: null,
    },
  ];
  render(
    <GraphInspector
      descriptor={summaryTileDescriptor("churn")}
      now={9900}
      recorded={false}
      series={{ ...emptySeries, session: "s1", points: pts, lastTick: 9850 }}
      bounds={{ first: 1000, last: 9900, interval_s: 10 }}
      onClose={() => undefined}
    />,
  );
  await flush();
  expect(requests.some((u) => u.pathname === "/api/replay")).toBe(false);
  expect(screen.queryByRole("button", { name: "1 h" })).toBeNull();
  const dialog = screen.getByRole("dialog", { name: "Analyze Thread churn" });
  expect(dialog.textContent).toContain("Serious");
  expect(dialog.textContent).toContain("25");
  // Hovering the exit-only churn sample flags Exited as (Serious).
  vi.useFakeTimers();
  try {
    const hit = dialog.querySelector(
      "#inspector-chart rect.chart-hit",
    ) as SVGRectElement;
    fireEvent.pointerMove(hit, { clientX: 580, clientY: 80 });
    act(() => {
      vi.advanceTimersByTime(HELP_DELAY);
    });
    const readings = [...document.querySelectorAll(".help-reading")].map(
      (node) => node.textContent,
    );
    expect(readings).toContain("25 (Serious)Exited");
  } finally {
    vi.useRealTimers();
  }
});

test("socket queues inspector evaluates send queue backpressure for peak, severity, and Timeline jump", async () => {
  fetchMock.mockImplementationOnce(
    async () =>
      await Promise.resolve(
        Response.json({
          rows: [
            {
              ts: 4100,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              rx_queue_bytes: 0,
              tx_queue_bytes: 0,
            },
            {
              ts: 4600,
              pid: 7,
              elapsed_s: 5,
              rss_bytes: 100,
              rx_queue_bytes: 0,
              tx_queue_bytes: 20 * 1024 * 1024,
            },
          ],
          bucket_s: 5,
          truncated: false,
          read_error: false,
        }),
      ),
  );
  const onInspectTimeline = vi.fn();
  render(
    <GraphInspector
      descriptor={queuesChartDescriptor({ available: true, pid: 7 })}
      now={5000}
      recorded={false}
      series={emptySeries}
      bounds={{ first: 1000, last: 5000, interval_s: 5 }}
      onInspectTimeline={onInspectTimeline}
      onClose={() => undefined}
    />,
  );
  await flush();
  const dialog = screen.getByRole("dialog", {
    name: "Analyze Bytes waiting in sockets",
  });
  expect(dialog.textContent).toContain("Critical");
  expect(dialog.textContent).toContain("20.0 MB");
  expect(dialog.textContent).toContain("50.0%");
  fireEvent.click(
    screen.getByRole("button", { name: /Inspect peak on Timeline/ }),
  );
  expect(onInspectTimeline).toHaveBeenCalledWith(4600);
});
