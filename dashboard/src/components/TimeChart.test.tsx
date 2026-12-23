import { GRAPH_THRESHOLDS } from "../lib/graphAnalysis";
import { HELP_DELAY } from "../help/createHelpTimer";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TimeChart } from "./TimeChart";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
const points = [
  { t: 0, a: 1, b: 2 },
  { t: 10, a: 3, b: null },
];
// jsdom has no layout: the chart is 600 px wide and its plot starts at 52 px,
// so sample t=0 is at x=52 and sample t=10 at x=586.
const element = (data: typeof points) => (
  <TimeChart
    id="chart-test"
    topic="load"
    points={data}
    series={[
      { label: "A", color: "red", get: (point) => point.a },
      { label: "B", color: "blue", get: (point) => point.b },
    ]}
  />
);
function chart() {
  const { container } = render(element(points));
  return container.querySelector("rect") as SVGRectElement;
}
const wait = () => {
  act(() => {
    vi.advanceTimersByTime(HELP_DELAY);
  });
};
const readings = () =>
  [...screen.getByRole("dialog").querySelectorAll(".help-reading")].map(
    (row) => row.textContent,
  );

test("a missing value still breaks other chart lines", () => {
  const { container } = render(
    <TimeChart
      id="gap-test"
      topic="load"
      points={[
        { t: 0, value: 1 },
        { t: 5, value: null },
        { t: 10, value: 2 },
      ]}
      series={[{ label: "Load", color: "red", get: (point) => point.value }]}
    />,
  );
  expect(container.querySelectorAll("polyline")).toHaveLength(0);
  expect(container.querySelectorAll("circle")).toHaveLength(2);
});

test("the chart readout follows the pointer to each sample", () => {
  const hit = chart();
  fireEvent.pointerMove(hit, { clientX: 60, clientY: 40 });
  expect(screen.queryByRole("dialog")).toBeNull();
  wait();
  expect(readings()).toEqual(["1.0A", "2.0B"]);
  expect(screen.getByRole("dialog").style.left).toBe("68px");
  expect(screen.getByRole("dialog").style.top).toBe("40px");
  // A move inside the same sample keeps the card open.
  fireEvent.pointerMove(hit, { clientX: 70, clientY: 50 });
  expect(readings()).toEqual(["1.0A", "2.0B"]);
  // The next sample is a new request with its own delay and place.
  fireEvent.pointerMove(hit, { clientX: 900, clientY: 30 });
  wait();
  expect(readings()).toEqual(["3.0A", "Not availableB"]);
  const left = Number.parseFloat(screen.getByRole("dialog").style.left);
  // 908 + 380 would overflow the 1024 px viewport, so the card is on the left.
  expect(left).toBe(900 - 380 - 8);
  expect(screen.getByRole("dialog").style.top).toBe("30px");
});

test("a drag moves the crosshair but opens no readout", () => {
  const hit = chart();
  fireEvent.pointerMove(hit, { clientX: 60, clientY: 40, buttons: 1 });
  wait();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    hit.ownerSVGElement?.querySelector("line[stroke='var(--muted)']"),
  ).not.toBeNull();
});

test("a live update under a still pointer keeps the sample and its delay", () => {
  const { container, rerender } = render(element(points));
  const hit = container.querySelector("rect") as SVGRectElement;
  // x=200 is nearest to t=0 now, but nearest to t=10 once t=20 stretches the axis.
  fireEvent.pointerMove(hit, { clientX: 200, clientY: 40 });
  act(() => {
    vi.advanceTimersByTime(HELP_DELAY / 2);
  });
  rerender(element([...points, { t: 20, a: 5, b: 6 }]));
  act(() => {
    vi.advanceTimersByTime(HELP_DELAY / 2);
  });
  expect(readings()).toEqual(["1.0A", "2.0B"]);
});

test("the pointer can move from the chart into its readout card", () => {
  const hit = chart();
  fireEvent.pointerMove(hit, { clientX: 60, clientY: 40 });
  wait();
  const card = screen.getByRole("dialog");
  fireEvent.pointerLeave(hit);
  // The pointer goes from the chart straight into the card, as in a browser.
  fireEvent.mouseOut(hit, { relatedTarget: card });
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(screen.getByRole("dialog")).toBe(card);
  expect(readings()).toEqual(["1.0A", "2.0B"]);
});

test("the readout card stays inside the viewport at its measured height", () => {
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains("help-card") ? 400 : 0;
      return {
        height,
        width: 380,
        top: 0,
        left: 0,
        right: 380,
        bottom: height,
      } as DOMRect;
    });
  try {
    const hit = chart();
    fireEvent.pointerMove(hit, { clientX: 60, clientY: 650 });
    wait();
    expect(screen.getByRole("dialog").style.top).toBe(
      `${String(innerHeight - 400 - 12)}px`,
    );
  } finally {
    measure.mockRestore();
  }
});

test("a hover moves the crosshair without drawing the chart again", () => {
  const many = Array.from({ length: 400 }, (_, index) => ({
    t: index,
    a: index,
    b: 1,
  }));
  const get = vi.fn((point: { a: number }) => point.a);
  const series = [{ label: "A", color: "red", get }];
  const { container } = render(
    <TimeChart id="scene" topic="load" points={many} series={series} />,
  );
  const hit = container.querySelector("rect") as SVGRectElement;
  const drawn = get.mock.calls.length;
  expect(drawn).toBeGreaterThanOrEqual(many.length);
  for (let move = 0; move < 10; move++)
    fireEvent.pointerMove(hit, { clientX: 60 + move * 50, clientY: 40 });
  // Each hover reads the hovered sample, not the whole series.
  expect(get.mock.calls.length - drawn).toBeLessThan(many.length);
});

test("a trend chart scales around its range and marks the newest value", () => {
  const data = [
    { t: 0, v: 100 },
    { t: 10, v: 104 },
  ];
  const { container } = render(
    <TimeChart
      topic="rss"
      points={data}
      series={[{ label: "V", color: "red", get: (point) => point.v }]}
      trend={{ min: 98, max: 106, base: 100 }}
      timeLabels={false}
      height={64}
    />,
  );
  const labels = [...container.querySelectorAll(".axis-label")].map(
    (label) => label.textContent,
  );
  // Value labels only, from the range minimum, and no time labels.
  expect(labels).toEqual(["98.0", "102.0", "106.0"]);
  // Plot: y = 10 (106) to y = 60 (98). The base 100 is at 47.5.
  expect(container.querySelector(".chart-base")?.getAttribute("y1")).toBe(
    "47.5",
  );
  const end = container.querySelector(".chart-end");
  expect([end?.getAttribute("cx"), end?.getAttribute("cy")]).toEqual([
    "586",
    "22.5",
  ]);
});

test("yUnit, severity bands, and gradient render without altering axis-label ticks", () => {
  const { container } = render(
    <TimeChart
      topic="pressure"
      points={[
        { t: 0, v: 10 },
        { t: 10, v: 45 },
      ]}
      series={[{ label: "CPU", color: "var(--series-1)", get: (p) => p.v }]}
      yUnit="%"
      thresholds={{ direction: "above", warning: 20, serious: 40 }}
      severityStroke
    />,
  );
  expect(container.querySelector(".axis-unit")?.textContent).toBe("%");
  expect(container.querySelector("linearGradient")).not.toBeNull();
  expect(container.querySelectorAll(".severity-band").length).toBeGreaterThan(
    0,
  );
  expect(container.querySelectorAll(".threshold-line").length).toBe(2);
  expect(
    [...container.querySelectorAll(".threshold-label")].map(
      (n) => n.textContent,
    ),
  ).toEqual(["warn 20.0", "serious 40.0"]);
});

test("dragging on the chart calls onZoomRange and clicking calls onSelectTime", () => {
  const onZoomRange = vi.fn();
  const onSelectTime = vi.fn();
  const { container } = render(
    <TimeChart
      topic="load"
      points={[
        { t: 100, v: 1 },
        { t: 200, v: 2 },
        { t: 300, v: 3 },
      ]}
      series={[{ label: "V", color: "red", get: (p) => p.v }]}
      onZoomRange={onZoomRange}
      onSelectTime={onSelectTime}
    />,
  );
  const hit = container.querySelector("rect.chart-hit") as SVGRectElement;
  // Drag across plot (plot starts at x=52, width=534).
  fireEvent.pointerDown(hit, { clientX: 100, button: 0 });
  fireEvent.pointerMove(hit, { clientX: 300, buttons: 1 });
  expect(container.querySelector(".chart-brush")).not.toBeNull();
  fireEvent.pointerUp(hit, { clientX: 300 });
  expect(onZoomRange).toHaveBeenCalledTimes(1);
  const [from, to] = onZoomRange.mock.calls[0] as [number, number];
  expect(from).toBeGreaterThan(100);
  expect(to).toBeGreaterThan(from);
  expect(to).toBeLessThan(300);

  // Short click without drag selects nearest sample timestamp.
  fireEvent.pointerDown(hit, { clientX: 319, button: 0 });
  fireEvent.pointerUp(hit, { clientX: 320 });
  expect(onSelectTime).toHaveBeenCalledWith(200);
});

test("per-series thresholds evaluate each series independently in hover readouts", () => {
  const { container } = render(
    <TimeChart
      topic="pressure"
      points={[
        { t: 0, cpu: 15, io: 60 },
        { t: 10, cpu: 15, io: 60 },
      ]}
      series={[
        {
          label: "CPU some",
          color: "blue",
          get: (p) => p.cpu,
          thresholds: {
            direction: "above",
            warning: 20,
            serious: 40,
            critical: 70,
          },
        },
        {
          label: "I/O some",
          color: "green",
          get: (p) => p.io,
          thresholds: {
            direction: "above",
            warning: 10,
            serious: 25,
            critical: 50,
          },
        },
      ]}
    />,
  );
  const hit = container.querySelector("rect.chart-hit") as SVGRectElement;
  fireEvent.pointerMove(hit, { clientX: 60, clientY: 40 });
  wait();
  const rows = readings();
  // 15% CPU is healthy (< 20%), while 60% I/O is Critical (>= 50%).
  expect(rows[0]).toBe("15.0CPU some");
  expect(rows[1]).toBe("60.0 (Critical)I/O some");
});

test("a busy thread displays utilization without diagnosing a critical failure", () => {
  const { container } = render(
    <TimeChart
      topic="cpu"
      points={[
        { t: 0, v: 98 },
        { t: 1, v: 99 },
      ]}
      series={[{ label: "CPU", color: "blue", get: (p) => p.v }]}
      thresholds={GRAPH_THRESHOLDS.threadCpu}
      severityStroke
    />,
  );
  const hit = container.querySelector("rect.chart-hit");
  if (!hit) throw new Error("No pointer target");
  fireEvent.pointerMove(hit, { clientX: 54, clientY: 35 });
  wait();
  expect(readings()).toEqual(["98.0 (High utilization)CPU"]);
  expect(container.querySelector(".threshold-label")?.textContent).toContain(
    "high 90",
  );
});
