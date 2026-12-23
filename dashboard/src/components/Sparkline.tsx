import { memo, useId, useMemo, type ReactNode } from "react";
import { niceMax, segments } from "../lib/chart";
import { isNum } from "../lib/format";
import {
  GRAPH_THRESHOLDS,
  formatCompactTime,
  latestSeverity,
  severityColor,
  type GraphSeverity,
  type SeverityThresholds,
} from "../lib/graphAnalysis";
import type { CpuSample } from "../lib/series";

interface GradientStop {
  offset: string;
  color: string;
}

function severityStops(
  floor: number,
  top: number,
  baseColor: string,
  thresholds: SeverityThresholds,
): GradientStop[] {
  const span = top - floor;
  if (!(span > 0)) return [{ offset: "0%", color: baseColor }];
  const clampPct = (value: number) =>
    `${Math.max(0, Math.min(100, ((value - floor) / span) * 100)).toFixed(2)}%`;

  if (thresholds.direction === "above") {
    const entries: { value: number; color: string }[] = [];
    if (isNum(thresholds.warning))
      entries.push({ value: thresholds.warning, color: "var(--warning)" });
    if (isNum(thresholds.serious))
      entries.push({ value: thresholds.serious, color: "var(--serious)" });
    if (isNum(thresholds.critical))
      entries.push({ value: thresholds.critical, color: "var(--critical)" });
    entries.sort((a, b) => a.value - b.value);

    const stops: GradientStop[] = [];
    let current = baseColor;
    stops.push({ offset: "0%", color: current });
    for (const entry of entries) {
      if (entry.value <= floor) {
        current = entry.color;
        stops[0] = { offset: "0%", color: current };
        continue;
      }
      if (entry.value >= top) break;
      const pct = clampPct(entry.value);
      stops.push({ offset: pct, color: current });
      current = entry.color;
      stops.push({ offset: pct, color: current });
    }
    stops.push({ offset: "100%", color: current });
    return stops;
  }

  // direction === "below"
  const entries: { value: number; color: string }[] = [];
  if (isNum(thresholds.critical))
    entries.push({ value: thresholds.critical, color: "var(--critical)" });
  if (isNum(thresholds.serious))
    entries.push({ value: thresholds.serious, color: "var(--serious)" });
  if (isNum(thresholds.warning))
    entries.push({ value: thresholds.warning, color: "var(--warning)" });
  entries.sort((a, b) => a.value - b.value);

  const stops: GradientStop[] = [];
  let current =
    entries[0] && floor <= entries[0].value ? entries[0].color : baseColor;
  if (entries.length) {
    const lowest = entries.find((entry) => floor <= entry.value);
    current = lowest ? lowest.color : baseColor;
  }
  stops.push({ offset: "0%", color: current });
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry || entry.value <= floor) continue;
    if (entry.value >= top) break;
    const pct = clampPct(entry.value);
    const nextColor = entries[index + 1]?.color ?? baseColor;
    stops.push({ offset: pct, color: entry.color });
    stops.push({ offset: pct, color: nextColor });
    current = nextColor;
  }
  stops.push({ offset: "100%", color: current });
  return stops;
}

export interface SparklineProps {
  values: readonly (number | null)[];
  color: string;
  min?: number;
  width?: number;
  height?: number;
  className?: string;
  /** Timestamps aligned with `values`, enabling the X-axis. */
  times?: readonly number[];
  /** Explicit time window start/end (seconds) for X-axis labels. */
  from?: number;
  to?: number;
  /** Y-axis formatter with units; providing it enables full X/Y widget axes. */
  yFormat?: (value: unknown) => string;
  /** Optional nice-ceiling rounder (defaults to `niceMax`). */
  nice?: (value: number) => number;
  /** Explicit Y-axis unit tag when tick labels don't include a unit (e.g. "threads"). */
  unit?: string;
  /** Thresholds for severity gradient coloring and dashed reference lines. */
  thresholds?: SeverityThresholds;
  /** Optional severity override when derived externally (e.g. RSS growth). */
  severity?: GraphSeverity;
  cursor?: number | null;
  brush?: { start: number; end: number } | null;
  fixed?: boolean;
}

/**
 * A small line over a 12% wash. When `yFormat` is provided, renders a full
 * axis-labeled widget graph with Y-axis units, X-axis timestamps, and
 * threshold-driven severity coloring. Without `yFormat`, stays a compact
 * inline sparkline (for table cells).
 */
export const Sparkline = memo(function Sparkline({
  values,
  color,
  min = 0,
  width = 100,
  height = 30,
  className,
  times,
  from,
  to,
  yFormat,
  nice = niceMax,
  unit,
  thresholds,
  severity,
  cursor,
  brush,
  fixed,
}: SparklineProps) {
  const gradientId = useId();
  const numbers = values.filter(isNum);
  const withAxes = yFormat !== undefined;
  const plotH = withAxes ? 42 : height;
  const rawMax = numbers.length ? Math.max(min, ...numbers) : min || 1;
  const top = withAxes ? nice(rawMax) : rawMax || 1;
  const floor = 0;

  // Base stroke color: keep healthy/normal calm, escalate when severity override is active without thresholds.
  const baseColor =
    !thresholds && severity && severity !== "neutral" && severity !== "good"
      ? severityColor(severity, color)
      : color;

  const stops = useMemo(
    () =>
      thresholds ? severityStops(floor, top, baseColor, thresholds) : null,
    [floor, top, baseColor, thresholds],
  );
  const strokeRef = stops ? `url(#${gradientId})` : baseColor;

  const t0 = from ?? times?.[0];
  const t1 = to ?? times?.at(-1);
  const hasTime = isNum(t0) && isNum(t1) && t1 >= t0;
  const useTimeX =
    withAxes &&
    hasTime &&
    t1 > t0 &&
    times !== undefined &&
    times.length === values.length;

  let marks: ReactNode = null;
  if (numbers.length >= 2) {
    const step = width / (values.length - 1);
    const yAt = (value: number) =>
      plotH - 2 - ((value - floor) / (top - floor || 1)) * (plotH - 4);
    const xAt = (index: number) => {
      if (useTimeX) {
        const ts = times[index];
        if (isNum(ts))
          return Math.max(0, Math.min(width, ((ts - t0) / (t1 - t0)) * width));
      }
      return index * step;
    };
    const samples = values.map((v, i) => ({
      t: useTimeX ? (times[i] ?? i) : i,
      v,
      i,
    }));
    marks = segments(samples, (p) => !isNum(p.v)).map((run) => {
      const first = run[0],
        last = run.at(-1);
      if (!first || !last) return null;
      if (first === last)
        return (
          <circle
            key={first.i}
            cx={xAt(first.i)}
            cy={yAt(first.v ?? 0)}
            r={2}
            fill={strokeRef}
          />
        );
      const points = run
        .map((p) => xAt(p.i).toFixed(1) + "," + yAt(p.v ?? 0).toFixed(1))
        .join(" ");
      return (
        <g key={first.i}>
          <polygon
            points={
              xAt(first.i).toFixed(1) +
              "," +
              String(plotH) +
              " " +
              points +
              " " +
              xAt(last.i).toFixed(1) +
              "," +
              String(plotH)
            }
            fill={strokeRef}
            fillOpacity={0.14}
          />
          <polyline
            points={points}
            fill="none"
            stroke={strokeRef}
            strokeWidth={1.7}
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
          />
        </g>
      );
    });
  }
  const px = (t: number) =>
    hasTime && t1 > t0 ? (width * (t - t0)) / (t1 - t0) : 0;
  const thresholdLines: ReactNode[] = [];
  if (withAxes && thresholds) {
    const yAt = (value: number) =>
      plotH - 2 - ((value - floor) / (top - floor || 1)) * (plotH - 4);
    for (const [key, value, stroke] of [
      ["warn", thresholds.warning, "var(--warning)"],
      ["serious", thresholds.serious, "var(--serious)"],
      ["crit", thresholds.critical, "var(--critical)"],
    ] as const) {
      if (isNum(value) && value > floor && value <= top) {
        const py = yAt(value);
        thresholdLines.push(
          <line
            key={key}
            x1={0}
            x2={width}
            y1={py}
            y2={py}
            stroke={stroke}
            strokeWidth={1}
            strokeDasharray="3 2"
            strokeOpacity={0.75}
            vectorEffect="non-scaling-stroke"
          />,
        );
      }
    }
  }

  const svg = (
    <svg
      viewBox={`0 0 ${String(width)} ${String(plotH)}`}
      preserveAspectRatio="none"
      className={withAxes ? "spark-svg" : className}
      aria-hidden={withAxes ? true : undefined}
    >
      {stops && (
        <defs>
          <linearGradient
            id={gradientId}
            x1="0"
            y1={plotH}
            x2="0"
            y2="0"
            gradientUnits="userSpaceOnUse"
          >
            {stops.map((stop, index) => (
              <stop
                key={`${String(index)}-${stop.offset}`}
                offset={stop.offset}
                stopColor={stop.color}
              />
            ))}
          </linearGradient>
        </defs>
      )}
      {withAxes && (
        <>
          <line
            x1={0}
            x2={width}
            y1={2}
            y2={2}
            stroke="var(--grid)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1={0}
            x2={width}
            y1={plotH / 2}
            y2={plotH / 2}
            stroke="var(--grid)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1={0}
            x2={width}
            y1={plotH - 1}
            y2={plotH - 1}
            stroke="var(--axis)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        </>
      )}
      {thresholdLines}
      {marks}
      {brush ? (
        <rect
          x={px(Math.min(brush.start, brush.end))}
          width={Math.abs(px(brush.start) - px(brush.end))}
          height={plotH}
          fill="var(--accent)"
          opacity={0.28}
        />
      ) : (
        isNum(cursor) && (
          <line
            x1={px(cursor)}
            x2={px(cursor)}
            y1={0}
            y2={plotH}
            stroke="var(--ink)"
            vectorEffect="non-scaling-stroke"
          />
        )
      )}
    </svg>
  );

  if (!withAxes) return svg;

  const span = hasTime ? t1 - t0 : 0;
  const topLabel = yFormat(top);
  const bottomLabel = yFormat(floor);
  const needsUnit =
    unit &&
    !topLabel.includes(unit) &&
    unit !== "bytes" &&
    unit !== "%" &&
    unit !== "B/s" &&
    unit !== "/s";

  return (
    <div
      className={`spark-widget${className ? ` ${className}` : ""}`}
      aria-label={`Range ${bottomLabel} to ${topLabel}${needsUnit ? ` ${unit}` : ""}${hasTime ? `, ${formatCompactTime(t0, span)} to ${formatCompactTime(t1, span)}` : ""}`}
    >
      <div className="spark-body">
        <div className="spark-y" aria-hidden="true">
          <span className="spark-tick">
            {topLabel}
            {needsUnit ? ` ${unit}` : ""}
          </span>
          <span className="spark-tick">{bottomLabel}</span>
        </div>
        <div className="spark-plot">
          {svg}
          {numbers.length < 2 && (
            <span className="spark-collecting">
              {fixed ? "Insufficient samples" : "Collecting…"}
            </span>
          )}
        </div>
      </div>
      {hasTime && (
        <div className="spark-x" aria-hidden="true">
          <span>{formatCompactTime(t0, span)}</span>
          <span>{formatCompactTime(t1, span)}</span>
        </div>
      )}
    </div>
  );
});

/**
 * A thread's CPU line. The samples array changes only when the thread gets a
 * new sample, so a redraw for another reason (hover, sort, selection) keeps
 * the same values and skips the SVG.
 */
export function CpuSparkline({
  samples,
  className,
}: {
  samples: readonly CpuSample[];
  className?: string;
}) {
  const values = useMemo(() => samples.map((sample) => sample.v), [samples]);
  const level = latestSeverity(values, GRAPH_THRESHOLDS.threadCpu);
  const color =
    level === "warning" || level === "serious" || level === "critical"
      ? severityColor(level)
      : "var(--series-1)";
  return (
    <Sparkline
      className={className}
      values={values}
      color={color}
      min={5}
      thresholds={GRAPH_THRESHOLDS.threadCpu}
    />
  );
}
