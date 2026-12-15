import { render } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { pct } from "../lib/format";
import { GRAPH_THRESHOLDS } from "../lib/graphAnalysis";
import { CpuSparkline, Sparkline } from "./Sparkline";

test("a thread's line is built again only when its samples change", () => {
  const samples = [
    { t: 1, v: 10 },
    { t: 2, v: 20 },
  ];
  const read = vi.spyOn(samples, "map");
  const { rerender, container } = render(<CpuSparkline samples={samples} />);
  expect(container.querySelector("polyline")).not.toBeNull();
  rerender(<CpuSparkline samples={samples} className="again" />);
  expect(read).toHaveBeenCalledTimes(1);
  rerender(<CpuSparkline samples={[...samples, { t: 3, v: 30 }]} />);
  expect(container.querySelector("polyline")?.getAttribute("points")).toContain(
    "100.0",
  );
});

test("axis-mode Sparkline renders Y ticks with units, X time labels, and severity gradient", () => {
  const { container } = render(
    <Sparkline
      values={[5, 25, 45]}
      times={[1700000000, 1700000300, 1700000600]}
      color="var(--series-1)"
      yFormat={pct}
      unit="%"
      thresholds={GRAPH_THRESHOLDS.cpuPressureSome}
    />,
  );
  const yTicks = [...container.querySelectorAll(".spark-y .spark-tick")].map(
    (node) => node.textContent,
  );
  expect(yTicks).toEqual(["50.0%", "0.0%"]);
  const xTicks = [...container.querySelectorAll(".spark-x span")].map(
    (node) => node.textContent,
  );
  expect(xTicks).toHaveLength(2);
  expect(xTicks[0]).toMatch(/:/);
  // Threshold gradient and dashed warning/serious lines are rendered.
  expect(container.querySelector("linearGradient")).not.toBeNull();
  expect(
    container.querySelectorAll('line[stroke-dasharray="3 2"]').length,
  ).toBeGreaterThanOrEqual(2);
});

test("axis-mode Sparkline appends explicit unit for unitless counts", () => {
  const { container } = render(
    <Sparkline
      values={[10, 40]}
      times={[1000, 1100]}
      color="var(--series-1)"
      yFormat={(v) => String(v)}
      unit="FDs"
    />,
  );
  const yTicks = [...container.querySelectorAll(".spark-y .spark-tick")].map(
    (node) => node.textContent,
  );
  expect(yTicks).toEqual(["50 FDs", "0"]);
});
