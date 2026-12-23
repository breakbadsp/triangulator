import { useContext } from "react";
import {
  GraphTime,
  resolution,
  type Graph,
  type Interval,
} from "../hooks/graphTime";
import { clock, date, duration } from "../lib/format";
import "./graphControls.css";

function rangeText({ start, end }: Interval) {
  const same =
    new Date(start * 1000).toDateString() ===
    new Date(end * 1000).toDateString();
  return `${date(start)} – ${same ? clock(end) : date(end)}`;
}
function Navigate({ graph }: { graph?: Graph }) {
  const time = useContext(GraphTime);
  const range = graph?.range ?? time?.range;
  if (!time || !range) return null;
  const { start, end } = range;
  const span = end - start;
  const name = graph?.title ?? "linked graphs";
  function change(shift: number, factor = 1) {
    if (!time) return;
    const to = Math.min(time.now, end + span * shift);
    time.zoom(graph?.id ?? null, to - span * factor, to);
  }
  return (
    <div className="graph-nav">
      {(
        [
          ["Earlier", "‹", -0.5, 1],
          ["Zoom out", "−", 0, 2],
          ["Zoom in", "+", 0, 0.5],
          ["Later", "›", 0.5, 1],
        ] as const
      ).map(([label, icon, shift, factor]) => (
        <button
          type="button"
          key={label}
          aria-label={label + " for " + name}
          title={label}
          disabled={
            shift > 0
              ? end >= time.now
              : shift < 0
                ? start <= 0
                : factor < 1 && span <= 2
          }
          onClick={() => {
            change(shift, factor);
          }}
        >
          {icon}
        </button>
      ))}
    </div>
  );
}
export function GraphToolbar() {
  const time = useContext(GraphTime);
  if (!time) return null;
  const count = Object.keys(time.pins).length;
  const { range } = time;
  return (
    <div className="graph-toolbar" role="group" aria-label="Linked graphs">
      <div className="graph-caption">
        <strong>
          <svg
            aria-hidden="true"
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <path d="M10 13a5 5 0 007 0l4-4a5 5 0 00-7-7l-2 2M14 11a5 5 0 00-7 0l-4 4a5 5 0 007 7l2-2" />
          </svg>
          Linked graphs
        </strong>
        <span>
          {time.linked || time.recorded
            ? rangeText(range)
            : (time.warming ? "Since first sample · " : "Last ") +
              duration(range.end - range.start)}
          {count > 0 ? " · " + String(count) + " pinned" : ""}
        </span>
      </div>
      <div className="graph-actions">
        {time.recorded && !time.linked && (
          <button
            type="button"
            className="pin-graph"
            onClick={() => {
              time.zoom(null, range.start, range.end);
            }}
          >
            Load graph history
          </button>
        )}
        <Navigate />
        {count > 0 && (
          <button type="button" className="pin-graph" onClick={time.rejoinAll}>
            Rejoin all
          </button>
        )}
        <button
          type="button"
          className="graph-live"
          aria-label="Resume live graphs"
          aria-pressed={!time.linked && !time.recorded}
          onClick={time.live}
        >
          Live
        </button>
      </div>
      <span className="graph-hint">
        {time.recorded
          ? "Recorded snapshot · " + date(time.now)
          : time.linked
            ? "Health and thread table remain live"
            : "Drag to zoom together · Pin to explore separately"}
      </span>
    </div>
  );
}
export function GraphControls({
  graph,
  points,
  note,
}: {
  graph: Graph;
  points: readonly { t: number }[];
  note: string;
}) {
  const { clock: time, range, pinned, title, id } = graph;
  if (!time || !range) return null;
  const status =
    note +
    (note.includes("buckets") && points.length > 1
      ? ""
      : " · " + resolution(points));
  return (
    <div
      className="graph-controls"
      data-graph={id}
      data-start={range.start}
      data-end={range.end}
      data-pinned={pinned}
    >
      <span
        className="graph-source"
        title={
          points.length
            ? date(points[0]?.t ?? 0) + " – " + date(points.at(-1)?.t ?? 0)
            : "No coverage in this interval"
        }
      >
        {status}
      </span>
      <button
        type="button"
        className="pin-graph"
        aria-label={(pinned ? "Rejoin " : "Pin ") + title}
        onClick={() => {
          time.toggle(id);
        }}
      >
        <svg
          aria-hidden="true"
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill={pinned ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        >
          <path d="M7 3h10l-1 8 4 5H4l4-5zM12 16v6" />
        </svg>
        {pinned ? "Rejoin" : "Pin"}
      </button>
      {pinned && (
        <>
          <strong>Pinned · {rangeText(range)}</strong>
          <Navigate graph={graph} />
        </>
      )}
    </div>
  );
}
