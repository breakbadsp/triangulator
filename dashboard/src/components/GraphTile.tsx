import { useState, useRef, type PointerEvent } from "react";
import {
  useCursor,
  useProcessGraph,
  useResourceGraph,
} from "../hooks/graphTime";
import type { ResourcePoint } from "../lib/assess/memory";
import { gapLimit } from "../lib/chart";
import { clock, isNum } from "../lib/format";
import {
  evaluateSeverity,
  SEVERITY_LABELS,
  type GraphDescriptor,
  type summaryTileMeta,
} from "../lib/graphAnalysis";
import type { Point } from "../lib/series";
import type { Tile } from "../lib/summary";
import { GraphControls } from "./GraphControls";
import { Sparkline } from "./Sparkline";

interface Props {
  tile: Pick<Tile, "label" | "value" | "sub">;
  meta: ReturnType<typeof summaryTileMeta>;
  descriptor: GraphDescriptor;
  onInspect?: (descriptor: GraphDescriptor) => void;
}
export function SummaryGraphTile(
  props: Props & { points: readonly Point[]; tile: Tile },
) {
  const { tile, descriptor, points } = props;
  const graph = useProcessGraph(
    descriptor.id,
    tile.label,
    points,
    tile.topic === "churn",
  );
  const values = graph.points.map((p) => {
    switch (tile.topic) {
      case "active":
        return p.active;
      case "switches":
        return p.sw;
      case "faults":
        return p.mf;
      case "churn":
        return p.born + p.died;
      case "sysio":
        return p.rb === null ? null : p.rb + (p.wb ?? 0);
    }
  });
  return <GraphTile {...props} graph={graph} values={values} />;
}
export function ResourceGraphTile(
  props: Props & {
    points: readonly ResourcePoint[];
    tile: Props["tile"] & { values: readonly (number | null | undefined)[] };
  },
) {
  const { tile, descriptor, points } = props;
  const graph = useResourceGraph(descriptor.id, tile.label, points);
  const values = graph.points.map((p) => {
    if (descriptor.kind !== "resource") return null;
    if (descriptor.id === "res-disk-io")
      return isNum(p.read_bps) ? p.read_bps + (p.write_bps ?? 0) : null;
    return (descriptor.statsGet ?? descriptor.series[0]?.get)?.(p) ?? null;
  });
  return <GraphTile {...props} graph={graph} values={values} />;
}
function GraphTile({
  tile,
  descriptor,
  onInspect,
  meta,
  graph,
  values,
}: Props & {
  graph:
    ReturnType<typeof useProcessGraph> | ReturnType<typeof useResourceGraph>;
  values: readonly (number | null)[];
}) {
  const { label, value, sub } = tile;
  const { range, pinned, points } = graph;
  const cursor = useCursor(!pinned);
  const [hover, setHover] = useState<number | null>(null);
  const [brush, setBrush] = useState<{ start: number; end: number } | null>(
    null,
  );
  const dragged = useRef(false);
  const at = hover ?? cursor.at;
  const times = points.map((p) => p.t);
  const index =
    at === null
      ? -1
      : times.reduce(
          (best, t, i) =>
            Math.abs(t - at) < Math.abs((times[best] ?? Infinity) - at)
              ? i
              : best,
          -1,
        );
  const stamp = times[index];
  const v = values[index];
  const level = evaluateSeverity(v, meta.thresholds);
  const readout =
    at !== null &&
    stamp !== undefined &&
    Math.abs(at - stamp) <= gapLimit(points) / 2 &&
    isNum(v)
      ? clock(stamp) +
        " · " +
        meta.format(v) +
        (level === "neutral" || level === "good"
          ? ""
          : " · " + (meta.thresholds?.signal ?? SEVERITY_LABELS[level]))
      : "No nearby sample";
  function position(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget
      .querySelector(".spark-plot")
      ?.getBoundingClientRect();
    if (!range || !box?.width) return null;
    return (
      range.start +
      Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) *
        (range.end - range.start)
    );
  }
  function clear() {
    cursor.move?.(null);
    setHover(null);
    setBrush(null);
  }
  function open() {
    onInspect?.(descriptor);
  }
  return (
    <div className="card graph-tile" data-severity={meta.severity}>
      <div
        className="tile tile-action"
        role={onInspect ? "button" : undefined}
        tabIndex={onInspect ? 0 : undefined}
        data-severity={meta.severity}
        aria-label={
          onInspect
            ? `${label}: ${value}. Open historical graph analyzer.`
            : undefined
        }
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            open();
          }
        }}
        onPointerDown={(e) => {
          dragged.current = false;
          if (
            e.button !== 0 ||
            !(e.target instanceof Element) ||
            !e.target.closest(".spark-plot")
          )
            return;
          const t = position(e);
          if (t === null) return;
          if (typeof e.currentTarget.setPointerCapture === "function")
            e.currentTarget.setPointerCapture(e.pointerId);
          setBrush({ start: t, end: t });
        }}
        onPointerMove={(e) => {
          if (
            !brush &&
            (!(e.target instanceof Element) || !e.target.closest(".spark-plot"))
          ) {
            clear();
            return;
          }
          const t = position(e);
          if (t === null) return;
          if (brush) {
            setBrush({ ...brush, end: t });
            return;
          }
          setHover(t);
          cursor.move?.(t);
        }}
        onPointerLeave={clear}
        onPointerCancel={clear}
        onPointerUp={(e) => {
          const end = position(e);
          if (
            brush &&
            range &&
            end !== null &&
            Math.abs(end - brush.start) > (range.end - range.start) * 0.03
          ) {
            dragged.current = true;
            graph.zoom(Math.min(end, brush.start), Math.max(end, brush.start));
          }
          clear();
        }}
        onClick={() => {
          if (!dragged.current) open();
        }}
      >
        <div className="label">{label}</div>
        <div className="value">{value}</div>
        <div className="sub">{sub}</div>
        <Sparkline
          values={values}
          times={times}
          from={range?.start}
          to={range?.end}
          yFormat={meta.format}
          nice={meta.nice}
          min={meta.minMax}
          unit={meta.unit}
          thresholds={meta.thresholds}
          severity={meta.severity}
          color="var(--series-1)"
          cursor={at}
          brush={brush}
          fixed={!!graph.fixed}
        />
        <div className="tile-foot">
          {at !== null ? (
            <span className="graph-readout">{readout}</span>
          ) : (
            <>
              {meta.severity !== "neutral" && (
                <span className="tile-sev-dot" data-severity={meta.severity}>
                  {graph.fixed
                    ? graph.clock?.recorded
                      ? "Snapshot · "
                      : "Live · "
                    : ""}
                  {meta.severity === "good"
                    ? SEVERITY_LABELS.good
                    : (meta.thresholds?.signal ??
                      SEVERITY_LABELS[meta.severity])}
                </span>
              )}
              {onInspect && <span className="tile-foot-action">Analyze ↗</span>}
            </>
          )}
        </div>
      </div>
      <GraphControls graph={graph} note={graph.note} points={points} />
    </div>
  );
}
