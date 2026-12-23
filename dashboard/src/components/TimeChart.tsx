import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useCursor, type Graph } from "../hooks/graphTime";
import { GraphControls } from "./GraphControls";
import { Help, type Readout } from "../help/Help";
import type { HelpTopicId } from "../help/topics";
import { gapLimit, niceMax, segments } from "../lib/chart";
import { clock, isNum, num } from "../lib/format";
import {
  SEVERITY_LABELS,
  evaluateSeverity,
  formatAxisTime,
  type SeverityThresholds,
} from "../lib/graphAnalysis";

export interface ChartSeries<P> {
  label: string;
  color: string;
  get: (point: P) => number | null | undefined;
  format?: (value: unknown) => string;
  /** Optional per-series severity thresholds for multi-series hover readouts. */
  thresholds?: SeverityThresholds;
}
const NO_MARKERS: readonly number[] = [];
const PAD = { l: 52, r: 14, t: 10, b: 22 };

interface ThresholdEntry {
  readonly key: "warning" | "serious" | "critical";
  readonly short: string;
  readonly value: number;
  readonly color: string;
}

function orderedThresholds(thresholds: SeverityThresholds): ThresholdEntry[] {
  const items: ThresholdEntry[] = [];
  if (isNum(thresholds.warning))
    items.push({
      key: "warning",
      short: thresholds.signal ? "high" : "warn",
      value: thresholds.warning,
      color: "var(--warning)",
    });
  if (isNum(thresholds.serious))
    items.push({
      key: "serious",
      short: thresholds.signal ? "higher" : "serious",
      value: thresholds.serious,
      color: "var(--serious)",
    });
  if (isNum(thresholds.critical))
    items.push({
      key: "critical",
      short: thresholds.signal ? "peak" : "crit",
      value: thresholds.critical,
      color: "var(--critical)",
    });
  return items.sort((a, b) => a.value - b.value);
}

/**
 * A time-series chart drawn at the host's pixel width. Stacked charts fill
 * bands; others draw a 2px line over a 12% wash. Gaps over 3.5 sample steps
 * break the line. Hover snaps a crosshair to the nearest sample, and the help
 * card lists every series there.
 */
interface TimeChartProps<P extends { t: number }> {
  graph?: Graph & { note: string };
  id?: string;
  topic: HelpTopicId;
  points: readonly P[];
  series: readonly ChartSeries<P>[];
  connectNulls?: boolean;
  stacked?: boolean;
  overlay?: ChartSeries<P> | null;
  /** Times drawn as dashed vertical lines, such as process restarts. */
  markers?: readonly number[];
  format?: (value: unknown) => string;
  /** Unit displayed next to the Y-axis top tick (e.g. "cores", "threads", "%"). */
  yUnit?: string;
  /** Severity thresholds drawn as subtle bands/lines and optional gradient stroke. */
  thresholds?: SeverityThresholds;
  /** Color a single-series line dynamically by severity thresholds. */
  severityStroke?: boolean;
  /** Dragging across the plot selects [from, to] to zoom in. */
  onZoomRange?: (from: number, to: number) => void;
  /** Clicking a sample on the plot selects its timestamp (e.g. jump to Timeline). */
  onSelectTime?: (timestamp: number) => void;
  height?: number;
  minMax?: number;
  nice?: (value: number) => number;
  from?: number | undefined;
  to?: number | undefined;
  /**
   * A y-axis range that need not start at 0, for a chart of change. The
   * chart then marks the newest value with a dot and draws `base`, such as
   * the window-start value, as a dashed level line.
   */
  trend?: { min: number; max: number; base?: number | null } | null;
  /** False hides the time labels, for a chart above another on one axis. */
  timeLabels?: boolean;
  empty?: string;
}
export function TimeChart<P extends { t: number }>({
  id,
  graph,
  topic,
  points,
  series,
  connectNulls = false,
  stacked = false,
  overlay = null,
  markers = NO_MARKERS,
  format = num,
  yUnit,
  thresholds,
  severityStroke = false,
  onZoomRange = graph?.clock ? graph.zoom : undefined,
  onSelectTime,
  height = 160,
  minMax = 0,
  nice = niceMax,
  from = graph?.range?.start,
  to = graph?.range?.end,
  trend = null,
  timeLabels = true,
  empty = "Collecting data…",
}: TimeChartProps<P>) {
  const cursor = useCursor(!!graph && !graph.pinned);
  let crosshair =
    thresholds?.signal && thresholds.basis ? thresholds.basis : "";
  const [selected, setSelected] = useState<number | null>(null);
  const inspect = graph?.clock?.inspect;
  const select = onSelectTime ?? (inspect ? setSelected : undefined);
  const host = useRef<HTMLDivElement>(null);
  const gradientId = useId();
  const [width, setWidth] = useState(600);
  // The hovered sample's time, not the pointer's x: a live update moves the
  // axis, and the readout must stay on the sample the reader chose.
  const [localHover, setHover] = useState<{
    at: number;
    point: { x: number; y: number } | null;
  } | null>(null);
  const hover =
    localHover ?? (cursor.at !== null ? { at: cursor.at, point: null } : null);
  const [brush, setBrush] = useState<{
    startX: number;
    currentX: number;
  } | null>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      setWidth(Math.max(240, element.clientWidth || 600));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const scene = useMemo(
    () =>
      points.length < 2
        ? null
        : buildScene({
            points,
            series,
            connectNulls,
            stacked,
            overlay,
            markers,
            format,
            yUnit,
            thresholds,
            severityStroke,
            gradientId,
            width,
            height,
            minMax,
            nice,
            from,
            to,
            trend,
            timeLabels,
          }),
    [
      points,
      series,
      connectNulls,
      stacked,
      overlay,
      markers,
      format,
      yUnit,
      thresholds,
      severityStroke,
      gradientId,
      width,
      height,
      minMax,
      nice,
      from,
      to,
      trend,
      timeLabels,
    ],
  );
  let body: ReactNode, readout: Readout | undefined;
  if (!scene) {
    body = (
      <div className="chart-empty" style={{ height }}>
        {graph?.fixed
          ? points.length
            ? "Only one sample in this interval"
            : "No samples in this interval"
          : empty}
      </div>
    );
  } else {
    const { marks, plotW, plotH, t0, t1, x, y, nearest } = scene;
    const clampPlotX = (px: number) =>
      Math.max(PAD.l, Math.min(PAD.l + plotW, px));
    const timeAtX = (px: number) =>
      t0 + ((clampPlotX(px) - PAD.l) / plotW) * (t1 - t0);

    // Hover layer: a crosshair at the nearest sample, a dot for each series.
    let hoverMarks: ReactNode = null;
    if (hover && !brush && hover.at >= t0 && hover.at <= t1) {
      const point = nearest(hover.at),
        cx = x(hover.at);
      const nearby = Math.abs(point.t - hover.at) <= gapLimit(points) / 2;
      const dots: ReactNode[] = [];
      let sum = 0;
      const rows = series.map((item, index) => {
        const value = item.get(point);
        let cy: number | null = null;
        if (stacked) {
          sum += value || 0;
          cy = y(sum);
        } else if (isNum(value)) cy = y(value);
        const seriesThresholds =
          item.thresholds ?? (thresholds && index === 0 ? thresholds : null);
        const level = seriesThresholds
          ? evaluateSeverity(value, seriesThresholds)
          : null;
        const dotColor =
          (severityStroke || !!item.thresholds) &&
          level &&
          level !== "neutral" &&
          level !== "good"
            ? `var(--${level})`
            : item.color;
        if (cy !== null && (!stacked || value))
          dots.push(
            <circle
              key={String(index)}
              cx={cx}
              cy={cy}
              r={4}
              fill={dotColor}
              stroke="var(--surface)"
              strokeWidth={2}
            />,
          );
        const formatted = (item.format ?? format)(value);
        const sevSuffix =
          level &&
          (level === "warning" || level === "serious" || level === "critical")
            ? ` (${seriesThresholds?.signal ?? SEVERITY_LABELS[level]})`
            : "";
        return {
          color: dotColor,
          value: formatted + sevSuffix,
          label: item.label,
        };
      });
      const shown = stacked
        ? rows.reverse().filter((_, index) => {
            const value = series.at(-1 - index)?.get(point);
            return !isNum(value) || value !== 0;
          })
        : rows;
      const value = overlay?.get(point);
      if (overlay && isNum(value)) {
        dots.push(
          <circle
            key="overlay"
            cx={cx}
            cy={y(value)}
            r={4}
            fill={overlay.color}
            stroke="var(--surface)"
            strokeWidth={2}
          />,
        );
        shown.unshift({
          color: overlay.color,
          value: format(value),
          label: overlay.label,
        });
      }
      crosshair = nearby
        ? [
            clock(point.t),
            ...shown.map((row) => row.label + " " + row.value),
          ].join(" · ")
        : "No sample near " + clock(hover.at);
      hoverMarks = (
        <>
          <line
            x1={cx}
            x2={cx}
            y1={PAD.t}
            y2={PAD.t + plotH}
            stroke="var(--muted)"
            strokeWidth={1}
          />
          <g>{nearby && dots}</g>
        </>
      );
      if (hover.point && nearby)
        readout = {
          key: `${id ?? topic}|${String(point.t)}`,
          title:
            t1 - t0 >= 18 * 3600
              ? formatAxisTime(point.t, t1 - t0)
              : clock(point.t),
          rows: shown,
          stamp: point.t,
          point: hover.point,
        };
    }

    let brushMarks: ReactNode = null;
    if (brush) {
      const bx0 = Math.min(brush.startX, brush.currentX);
      const bx1 = Math.max(brush.startX, brush.currentX);
      const bw = Math.max(1, bx1 - bx0);
      brushMarks = (
        <g className="chart-brush">
          <rect
            x={bx0}
            y={PAD.t}
            width={bw}
            height={plotH}
            fill="var(--accent)"
            fillOpacity={0.16}
            stroke="var(--accent)"
            strokeWidth={1}
          />
        </g>
      );
    }

    const interactive = !!(onZoomRange || select);
    body = (
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${String(width)} ${String(height)}`}
      >
        {marks}
        {hoverMarks}
        {brushMarks}
        <rect
          className="chart-hit"
          x={PAD.l}
          y={0}
          width={plotW}
          height={height}
          fill="transparent"
          style={
            interactive
              ? { cursor: onZoomRange ? "crosshair" : "pointer" }
              : undefined
          }
          onPointerDown={(event) => {
            if (!interactive || event.button !== 0) return;
            const box =
              event.currentTarget.ownerSVGElement?.getBoundingClientRect();
            const px = clampPlotX(event.clientX - (box?.left ?? 0));
            setBrush({ startX: px, currentX: px });
            cursor.move?.(null);
            setHover(null);
            if (typeof event.currentTarget.setPointerCapture === "function") {
              try {
                event.currentTarget.setPointerCapture(event.pointerId);
              } catch {
                /* jsdom does not track pointer capture */
              }
            }
          }}
          onPointerMove={(event) => {
            const box =
              event.currentTarget.ownerSVGElement?.getBoundingClientRect();
            const px = event.clientX - (box?.left ?? 0);
            if (brush) {
              setBrush({
                startX: brush.startX,
                currentX: clampPlotX(px),
              });
              return;
            }
            // Touch and drags move the crosshair but open no card.
            const time = timeAtX(px);
            const sample = nearest(time);
            const at =
              Math.abs(sample.t - time) <= gapLimit(points) / 2
                ? sample.t
                : time;
            cursor.move?.(at);
            setHover({
              at: graph ? at : nearest(at).t,
              point:
                event.buttons || event.pointerType === "touch"
                  ? null
                  : { x: event.clientX, y: event.clientY },
            });
          }}
          onPointerUp={(event) => {
            if (!brush) return;
            const box =
              event.currentTarget.ownerSVGElement?.getBoundingClientRect();
            const endX = clampPlotX(event.clientX - (box?.left ?? 0));
            const dx = Math.abs(endX - brush.startX);
            const startX = brush.startX;
            setBrush(null);
            if (dx >= 8 && onZoomRange) {
              const a = timeAtX(Math.min(startX, endX));
              const b = timeAtX(Math.max(startX, endX));
              if (b > a) onZoomRange(a, b);
            } else if (dx < 8 && select) {
              const t = timeAtX(endX);
              const sample = nearest(t);
              if (Math.abs(sample.t - t) <= gapLimit(points) / 2)
                select(sample.t);
            }
          }}
          onPointerCancel={() => {
            setBrush(null);
          }}
          onPointerLeave={() => {
            cursor.move?.(null);
            setHover(null);
            if (!brush) setBrush(null);
          }}
        />
      </svg>
    );
  }
  return (
    <>
      <Help topic={topic} as="div" readout={readout}>
        <div ref={host} id={id} className="chart">
          {body}
        </div>
      </Help>
      {graph && graph.clock && (
        <>
          <div className="graph-readout">{crosshair}</div>
          {selected !== null &&
            inspect &&
            points.some((p) => p.t === selected) && (
              <div className="graph-moment">
                {clock(selected)}
                <button
                  type="button"
                  onClick={() => {
                    inspect(selected);
                    setSelected(null);
                  }}
                >
                  Inspect this moment
                </button>
                <button
                  type="button"
                  aria-label="Clear selected sample"
                  onClick={() => {
                    setSelected(null);
                  }}
                >
                  ×
                </button>
              </div>
            )}
          <GraphControls graph={graph} note={graph.note} points={points} />
        </>
      )}
    </>
  );
}

interface Scene<P extends { t: number }> {
  marks: ReactNode[];
  plotW: number;
  plotH: number;
  t0: number;
  t1: number;
  x: (t: number) => number;
  y: (value: number) => number;
  nearest: (t: number) => P;
}
/**
 * The static scene: axes, bands, lines. It depends on the data and the size
 * only, so a hover that moves the crosshair does not draw it again.
 */
function buildScene<P extends { t: number }>({
  points,
  series,
  connectNulls,
  stacked,
  overlay,
  markers,
  format,
  yUnit,
  thresholds,
  severityStroke,
  gradientId,
  width,
  height,
  minMax,
  nice,
  from,
  to,
  trend,
  timeLabels,
}: {
  points: readonly P[];
  series: readonly ChartSeries<P>[];
  connectNulls: boolean;
  stacked: boolean;
  overlay: ChartSeries<P> | null;
  markers: readonly number[];
  format: (value: unknown) => string;
  yUnit: string | undefined;
  thresholds: SeverityThresholds | undefined;
  severityStroke: boolean;
  gradientId: string;
  width: number;
  height: number;
  minMax: number;
  nice: (value: number) => number;
  from: number | undefined;
  to: number | undefined;
  trend: TimeChartProps<P>["trend"];
  timeLabels: boolean;
}): Scene<P> {
  const plotW = width - PAD.l - PAD.r,
    plotH = height - PAD.t - (timeLabels ? PAD.b : 4);
  const t0 = from ?? points[0]?.t ?? 0,
    t1 = to ?? points.at(-1)?.t ?? 0;
  const span = Math.max(0, t1 - t0);
  const x = (t: number) =>
    PAD.l + (t1 > t0 ? (t - t0) / (t1 - t0) : 0.5) * plotW;
  let max = minMax;
  for (const point of points) {
    if (stacked) {
      let sum = 0;
      for (const item of series) sum += item.get(point) || 0;
      max = Math.max(max, sum);
    } else
      for (const item of series) {
        const value = item.get(point);
        if (isNum(value)) max = Math.max(max, value);
      }
    const value = overlay?.get(point);
    if (isNum(value)) max = Math.max(max, value);
  }
  const nearest = (t: number) => {
    let best = 0;
    points.forEach((point, index) => {
      if (Math.abs(point.t - t) < Math.abs((points[best]?.t ?? 0) - t))
        best = index;
    });
    return points[best] as P;
  };
  const floor = trend?.min ?? 0,
    top = trend ? trend.max : nice(max),
    y = (value: number) =>
      PAD.t + (1 - (value - floor) / (top - floor || 1)) * plotH;
  const marks: ReactNode[] = [];

  // Optional vertical gradient for threshold-driven single-series severity coloring.
  const useGradient =
    !stacked && severityStroke && !!thresholds && series.length === 1;
  if (useGradient && series[0]) {
    const baseColor = series[0].color;
    const entries = orderedThresholds(thresholds);
    const spanY = top - floor || 1;
    const pctAt = (value: number) =>
      `${Math.max(0, Math.min(100, ((value - floor) / spanY) * 100)).toFixed(2)}%`;
    const stops: { offset: string; color: string }[] = [];
    if (thresholds.direction === "above") {
      let current = baseColor;
      stops.push({ offset: "0%", color: current });
      for (const entry of entries) {
        if (entry.value <= floor) {
          current = entry.color;
          stops[0] = { offset: "0%", color: current };
          continue;
        }
        if (entry.value >= top) break;
        const p = pctAt(entry.value);
        stops.push({ offset: p, color: current });
        current = entry.color;
        stops.push({ offset: p, color: current });
      }
      stops.push({ offset: "100%", color: current });
    } else {
      const lowest = entries.find((entry) => floor <= entry.value);
      let current = lowest ? lowest.color : baseColor;
      stops.push({ offset: "0%", color: current });
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry || entry.value <= floor) continue;
        if (entry.value >= top) break;
        const p = pctAt(entry.value);
        const nextColor = entries[index + 1]?.color ?? baseColor;
        stops.push({ offset: p, color: entry.color });
        stops.push({ offset: p, color: nextColor });
        current = nextColor;
      }
      stops.push({ offset: "100%", color: current });
    }
    marks.push(
      <defs key="severity-defs">
        <linearGradient
          id={gradientId}
          x1="0"
          y1={PAD.t + plotH}
          x2="0"
          y2={PAD.t}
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
      </defs>,
    );
  }

  // Subtle translucent severity bands & dashed threshold lines.
  if (thresholds && thresholds.direction === "above") {
    const entries = orderedThresholds(thresholds);
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (!entry || entry.value >= top) continue;
      const bandLo = Math.max(floor, entry.value);
      const bandHi = Math.min(top, entries[index + 1]?.value ?? top);
      if (bandHi > bandLo) {
        const yTop = y(bandHi);
        const yBot = y(bandLo);
        marks.push(
          <rect
            key={`sev-band-${entry.key}`}
            className="severity-band"
            x={PAD.l}
            y={yTop}
            width={plotW}
            height={Math.max(0, yBot - yTop)}
            fill={entry.color}
            fillOpacity={0.07}
          />,
        );
      }
      if (entry.value > floor && entry.value <= top) {
        const py = y(entry.value);
        marks.push(
          <line
            key={`sev-line-${entry.key}`}
            className="threshold-line"
            x1={PAD.l}
            x2={width - PAD.r}
            y1={py}
            y2={py}
            stroke={entry.color}
            strokeWidth={1}
            strokeDasharray="4 3"
            strokeOpacity={0.75}
          />,
          <text
            key={`sev-lbl-${entry.key}`}
            x={width - PAD.r - 4}
            y={Math.max(PAD.t + 10, py - 3)}
            textAnchor="end"
            className="threshold-label"
            fill={entry.color}
          >
            {`${entry.short} ${format(entry.value)}`}
          </text>,
        );
      }
    }
  }

  for (const fraction of [0, 0.5, 1]) {
    const level = floor + (top - floor) * fraction,
      py = y(level);
    marks.push(
      <line
        key={`grid${String(fraction)}`}
        x1={PAD.l}
        x2={width - PAD.r}
        y1={py}
        y2={py}
        stroke={fraction ? "var(--grid)" : "var(--axis)"}
        strokeWidth={1}
      />,
      <text
        key={`value${String(fraction)}`}
        x={PAD.l - 8}
        y={py + 4}
        textAnchor="end"
        className="axis-label"
      >
        {format(level)}
      </text>,
    );
  }
  if (yUnit) {
    marks.push(
      <text key="y-unit" x={PAD.l + 4} y={PAD.t + 10} className="axis-unit">
        {yUnit}
      </text>,
    );
  }
  if (timeLabels)
    for (const [t, anchor] of [
      [t0, "start"],
      [(t0 + t1) / 2, "middle"],
      [t1, "end"],
    ] as const)
      marks.push(
        <text
          key={`time${anchor}`}
          x={x(t)}
          y={height - 5}
          textAnchor={anchor}
          className="axis-label"
        >
          {formatAxisTime(t, span)}
        </text>,
      );
  if (isNum(trend?.base))
    marks.push(
      <line
        key="base"
        className="chart-base"
        x1={PAD.l}
        x2={width - PAD.r}
        y1={y(trend.base)}
        y2={y(trend.base)}
        stroke="var(--muted)"
        strokeWidth={1}
        strokeDasharray="4 3"
      />,
    );
  for (const t of markers)
    if (t >= t0 && t <= t1)
      marks.push(
        <line
          key={`marker${String(t)}`}
          className="chart-marker"
          x1={x(t)}
          x2={x(t)}
          y1={PAD.t}
          y2={PAD.t + plotH}
          stroke="var(--muted)"
          strokeWidth={1}
          strokeDasharray="4 3"
        />,
      );
  const unknown = (point: P) =>
    stacked && series.every((item) => !isNum(item.get(point)));
  const runs = segments(points, unknown);
  const maxGap = connectNulls ? gapLimit(points) : 0;
  const line = (run: readonly P[], get: (point: P) => number) =>
    run.map((point) => `${String(x(point.t))},${String(y(get(point)))}`);
  if (stacked) {
    runs.forEach((segment, index) => {
      if (segment.length < 2) return;
      const base = segment.map(() => 0);
      series.forEach((item, band) => {
        const upper = segment.map(
          (point, i) => (base[i] ?? 0) + (item.get(point) || 0),
        );
        if (upper.some((value, i) => value > (base[i] ?? 0)))
          marks.push(
            <polygon
              key={`band${String(index)}-${String(band)}`}
              points={segment
                .map(
                  (point, i) =>
                    `${String(x(point.t))},${String(y(upper[i] ?? 0))}`,
                )
                .concat(
                  segment
                    .map(
                      (point, i) =>
                        `${String(x(point.t))},${String(y(base[i] ?? 0))}`,
                    )
                    .reverse(),
                )
                .join(" ")}
              fill={item.color}
              stroke="var(--surface)"
              strokeWidth={1}
              strokeLinejoin="round"
            />,
          );
        upper.forEach((value, i) => (base[i] = value));
      });
    });
    if (overlay)
      runs.forEach((segment, index) => {
        const run = segment.filter((point) => isNum(overlay.get(point)));
        if (run.length > 1)
          marks.push(
            <polyline
              key={`overlay${String(index)}`}
              points={line(run, (point) => overlay.get(point) ?? 0).join(" ")}
              fill="none"
              stroke={overlay.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />,
          );
      });
  } else {
    series.forEach((item, band) => {
      const stroke =
        useGradient && band === 0 ? `url(#${gradientId})` : item.color;
      runs.forEach((segment, index) => {
        let run: P[] = [],
          part = 0;
        const flush = () => {
          const key = `${String(band)}-${String(index)}-${String(part++)}`;
          const first = run[0],
            last = run.at(-1);
          if (run.length > 1 && first && last) {
            const points = line(run, (point) => item.get(point) ?? 0).join(" ");
            if (series.length === 1)
              marks.push(
                <polygon
                  key={`wash${key}`}
                  points={`${String(x(first.t))},${String(y(floor))} ${points} ${String(x(last.t))},${String(y(floor))}`}
                  fill={stroke}
                  fillOpacity={0.12}
                />,
              );
            marks.push(
              <polyline
                key={`line${key}`}
                points={points}
                fill="none"
                stroke={stroke}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />,
            );
          } else if (first)
            marks.push(
              <circle
                key={`dot${key}`}
                cx={x(first.t)}
                cy={y(item.get(first) ?? 0)}
                r={2.5}
                fill={stroke}
              />,
            );
          run = [];
        };
        for (const point of segment) {
          if (isNum(item.get(point))) {
            const previous = run.at(-1);
            if (previous && connectNulls && point.t - previous.t > maxGap)
              flush();
            run.push(point);
          } else if (!connectNulls) flush();
        }
        flush();
      });
    });
    const item = series[0],
      end = item && points.findLast((point) => isNum(item.get(point)));
    if (trend && item && end)
      marks.push(
        <circle
          key="end"
          className="chart-end"
          cx={x(end.t)}
          cy={y(item.get(end) ?? floor)}
          r={3.5}
          fill={item.color}
          stroke="var(--surface)"
          strokeWidth={2}
        />,
      );
  }

  return { marks, plotW, plotH, t0, t1, x, y, nearest };
}
