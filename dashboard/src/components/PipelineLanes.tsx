import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { formatNs } from "../api/pipeline";
import { useCursor, type Interval } from "../hooks/graphTime";
import type { PipelineView } from "../hooks/usePipeline";
import { clock } from "../lib/format";
import { formatAxisTime } from "../lib/graphAnalysis";
import {
  delayedMessages,
  delayOf,
  delayScale,
  findGaps,
  isHeld,
  scaled,
  type Row,
} from "../lib/pipelineView";

const LANE = 38;
/** The row of stall marks above the lanes. */
const HEAD = 24;
const AXIS = 20;

function level(row: Row, delay: number, allowanceNs: number | null) {
  if (row.kind === "background") return "background";
  return allowanceNs !== null && delay > allowanceNs ? "stall" : "normal";
}

/** One lane for each stage on one time axis: the longest delay in each step. */
export function PipelineLanes({
  view,
  selected,
  onSelect,
  onZoom,
}: {
  readonly view: PipelineView;
  readonly selected: Interval | null;
  readonly onSelect: (at: Interval) => void;
  readonly onZoom: (start: number, end: number) => void;
}) {
  const { rows, range, history, allowanceNs, stalls } = view;
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  const cursor = useCursor(true);
  const [pointer, setPointer] = useState<{
    x: number;
    y: number;
    stage: number;
  } | null>(null);
  const [brush, setBrush] = useState<{ from: number; to: number } | null>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      setWidth(Math.max(120, element.clientWidth || 700));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const scale = delayScale(rows, allowanceNs);
  const span = Math.max(1, range.end - range.start);
  const x = (time: number) => ((time - range.start) / span) * width;
  const timeAt = (px: number) =>
    range.start + (Math.max(0, Math.min(width, px)) / width) * span;
  const bucket = history.bucket_s;
  const step = (bucket / span) * width;
  const barWidth = Math.max(2, step - (step > 5 ? 1.5 : 0));
  const height = HEAD + rows.length * LANE;
  const gaps = findGaps(rows, range, bucket);
  const stallLine =
    allowanceNs !== null && allowanceNs < scale.hi
      ? scaled(scale, allowanceNs) * (LANE - 7)
      : null;
  const at = cursor.at;
  const hovered = pointer ? rows[pointer.stage] : undefined;
  const hoveredTime = pointer ? timeAt(pointer.x) : null;
  const point =
    hoveredTime === null
      ? undefined
      : hovered?.points.find(
          (item) => hoveredTime >= item.ts && hoveredTime < item.ts + bucket,
        );

  function place(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      x: event.clientX - box.left,
      y: event.clientY - box.top,
    };
  }
  const atTime = selected?.start ?? range.end;
  const current = stalls.find((stall) => stall === selected);
  const nearby = Math.max(
    0,
    ...rows
      .filter(({ kind }) => kind !== "background")
      .flatMap(({ points }) =>
        points
          .filter((item) => Math.abs(item.ts - atTime) < bucket / 2)
          .map(delayOf),
      ),
  );
  function onKeyDown(event: KeyboardEvent) {
    const select = (start: number) => {
      const kept = Math.max(range.start, Math.min(range.end - bucket, start));
      onSelect({ start: kept, end: kept + bucket });
    };
    const next = {
      ArrowRight: () => {
        select(selected?.end ?? range.end);
      },
      ArrowLeft: () => {
        select(atTime - bucket);
      },
      PageDown: () => {
        const stall = stalls.find(({ start }) => start > atTime);
        if (stall) onSelect(stall);
      },
      PageUp: () => {
        const stall = stalls.findLast(({ start }) => start < atTime);
        if (stall) onSelect(stall);
      },
      Home: () => {
        select(range.start);
      },
      End: () => {
        select(range.end);
      },
    }[event.key];
    if (!next) return;
    event.preventDefault();
    next();
  }
  const ticks = width > 420 ? [0, 0.25, 0.5, 0.75, 1] : [0, 1];
  return (
    <div className="pl-lanes">
      <div className="pl-names">
        <div className="pl-colhead">
          <span>Stage</span>
          <span className="pl-usual" title="Half of the messages wait less.">
            Usual wait
          </span>
          <span
            className="pl-usual"
            title="Half of the messages take less work."
          >
            Usual work
          </span>
          <span title="The longest wait or work of one message.">Longest</span>
          {allowanceNs !== null && (
            <span
              className="pl-usual"
              title="Messages, at least. The count leaves out those that are too near to the line to tell."
            >
              Over {formatNs(allowanceNs)}
            </span>
          )}
        </div>
        <div className="pl-stall-head" style={{ height: HEAD }}>
          <span>Stalls</span>
          <b>{stalls.length}</b>
        </div>
        {rows.map((row, index) => {
          const { stage, kind } = row;
          const worst = Math.max(stage.wait.max_ns, stage.svc.max_ns);
          return (
            <div
              key={stage.id}
              className="pl-name"
              data-kind={kind}
              data-hover={pointer?.stage === index}
              style={{ height: LANE }}
            >
              <span className="pl-stage" title={stage.name}>
                {stage.name || `stage ${String(stage.id)}`}
              </span>
              <span className="pl-usual">
                {stage.wait.count > 0 && kind !== "background"
                  ? formatNs(stage.wait.p50_ns)
                  : "no queue"}
              </span>
              <span className="pl-usual">{formatNs(stage.svc.p50_ns)}</span>
              <span
                className="pl-worst"
                data-level={level(row, worst, allowanceNs)}
              >
                {formatNs(worst)}
              </span>
              {allowanceNs !== null && (
                <span className="pl-usual">
                  {kind === "background"
                    ? "background"
                    : delayedMessages(
                        stage,
                        allowanceNs,
                        history.bucket_edges,
                      ).toLocaleString()}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <div className="pl-plot">
        <div className="pl-colhead">
          <span>
            Longest delay of one message in each{" "}
            {bucket < 90
              ? bucket === 1
                ? "second"
                : `${String(bucket)} s`
              : `${String(Math.round(bucket / 60))} min`}
          </span>
          <span className="pl-scale">
            log scale, {formatNs(scale.lo)} to {formatNs(scale.hi)}
          </span>
        </div>
        <div
          ref={host}
          className="pl-canvas"
          tabIndex={0}
          role="slider"
          aria-label="Time to look at. Left and Right move it, Page Up and Page Down go to the stall before and after."
          aria-valuemin={range.start}
          aria-valuemax={range.end}
          aria-valuenow={atTime}
          aria-valuetext={
            current
              ? `${clock(current.peak.ts)}, stall of ${formatNs(current.peak.ns)} in ${current.peak.stage.name}`
              : `${clock(atTime)}, longest delay ${formatNs(nearby)}`
          }
          onKeyDown={onKeyDown}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            const p = place(event);
            if (typeof event.currentTarget.setPointerCapture === "function")
              event.currentTarget.setPointerCapture(event.pointerId);
            setBrush({ from: p.x, to: p.x });
          }}
          onPointerMove={(event) => {
            const p = place(event);
            if (brush) {
              setBrush({ from: brush.from, to: p.x });
              return;
            }
            const stage = Math.floor((p.y - HEAD) / LANE);
            setPointer(
              stage >= 0 && stage < rows.length ? { ...p, stage } : null,
            );
            cursor.move?.(timeAt(p.x));
          }}
          onPointerLeave={() => {
            setPointer(null);
            cursor.move?.(null);
          }}
          onPointerCancel={() => {
            setBrush(null);
            setPointer(null);
          }}
          onPointerUp={(event) => {
            const p = place(event);
            if (!brush) return;
            setBrush(null);
            const [from, to] = [
              timeAt(Math.min(brush.from, p.x)),
              timeAt(Math.max(brush.from, p.x)),
            ];
            if (Math.abs(p.x - brush.from) > 6) onZoom(from, to);
            else {
              const start = Math.floor(from / bucket) * bucket;
              onSelect({ start, end: start + bucket });
            }
          }}
        >
          <svg width={width} height={height + AXIS} aria-hidden="true">
            {selected && (
              <rect
                className="pl-selected"
                x={x(selected.start) - 2}
                y={0}
                width={Math.max(6, x(selected.end) - x(selected.start) + 4)}
                height={height}
              />
            )}
            {gaps.map(({ start, end }) => {
              const wide = x(end) - x(start);
              return (
                <g key={start}>
                  <rect
                    className="pl-gap"
                    x={x(start)}
                    y={HEAD}
                    width={wide}
                    height={height - HEAD}
                  />
                  {wide > 90 && (
                    <text
                      className="pl-tick"
                      x={x(start) + wide / 2}
                      y={HEAD + (height - HEAD) / 2 + 4}
                      textAnchor="middle"
                    >
                      no messages
                    </text>
                  )}
                </g>
              );
            })}
            {stalls.map((stall) => {
              const wide = Math.max(4, x(stall.end) - x(stall.start) - 1);
              return (
                <rect
                  key={stall.start}
                  className="pl-stall"
                  data-selected={stall === selected}
                  x={(x(stall.start) + x(stall.end) - wide) / 2}
                  y={6}
                  width={wide}
                  height={HEAD - 12}
                  rx={2}
                />
              );
            })}
            {rows.map((row, index) => {
              const floor = HEAD + (index + 1) * LANE - 1;
              return (
                <g key={row.stage.id}>
                  <line
                    className="pl-base"
                    x1={0}
                    x2={width}
                    y1={floor + 0.5}
                    y2={floor + 0.5}
                  />
                  {stallLine !== null && row.kind !== "background" && (
                    <line
                      className="pl-limit"
                      x1={0}
                      x2={width}
                      y1={floor - stallLine}
                      y2={floor - stallLine}
                    />
                  )}
                  {row.points.map((item) => {
                    const delay = delayOf(item);
                    if (row.kind === "main" && isHeld(item))
                      return (
                        <rect
                          key={item.ts}
                          className="pl-bar"
                          data-level="held"
                          x={x(item.ts)}
                          y={floor - LANE + 7}
                          width={Math.max(barWidth, step)}
                          height={LANE - 7}
                        />
                      );
                    if (delay <= 0) return null;
                    const h = Math.max(2, scaled(scale, delay) * (LANE - 7));
                    return (
                      <rect
                        key={item.ts}
                        className="pl-bar"
                        data-level={level(row, delay, allowanceNs)}
                        x={x(item.ts)}
                        y={floor - h}
                        width={barWidth}
                        height={h}
                        rx={Math.min(1.5, barWidth / 2)}
                      />
                    );
                  })}
                </g>
              );
            })}
            {ticks.map((share) => (
              <text
                key={share}
                className="pl-tick"
                x={share * width}
                y={height + 14}
                textAnchor={
                  share === 0 ? "start" : share === 1 ? "end" : "middle"
                }
              >
                {formatAxisTime(range.start + share * span, span)}
              </text>
            ))}
            {at !== null && at >= range.start && at <= range.end && !brush && (
              <line
                className="pl-cursor"
                x1={x(at)}
                x2={x(at)}
                y1={0}
                y2={height}
              />
            )}
            {brush && (
              <rect
                className="pl-brush"
                x={Math.min(brush.from, brush.to)}
                y={0}
                width={Math.abs(brush.to - brush.from)}
                height={height}
              />
            )}
          </svg>
          {pointer && hovered && !brush && hoveredTime !== null && (
            <div
              className="pl-tip"
              style={{
                top: HEAD + pointer.stage * LANE + LANE + 4,
                ...(pointer.x > width / 2
                  ? { right: width - pointer.x + 12 }
                  : { left: pointer.x + 12 }),
              }}
            >
              <strong>
                {hovered.stage.name} · {clock(point?.ts ?? hoveredTime)}
              </strong>
              {point && isHeld(point) ? (
                <span>
                  finished nothing, <b>{point.max_queue_depth}</b> in the queue
                </span>
              ) : point ? (
                <>
                  {hovered.kind !== "background" &&
                    hovered.stage.queue_capacity > 0 && (
                      <span>
                        longest wait <b>{formatNs(point.wait_max_ns)}</b>
                      </span>
                    )}
                  <span>
                    longest work <b>{formatNs(point.svc_max_ns)}</b> (half under{" "}
                    {formatNs(point.svc_p50_ns)})
                  </span>
                  {hovered.stage.queue_capacity > 0 && (
                    <span>
                      deepest queue <b>{point.max_queue_depth}</b>
                    </span>
                  )}
                  <span>{Math.round(point.rate_hz).toLocaleString()}/s</span>
                </>
              ) : (
                <span>no messages</span>
              )}
            </div>
          )}
        </div>
      </div>
      <p className="pl-note pl-legend">
        {allowanceNs !== null && (
          <>
            <i className="pl-key stall" /> stall: over {formatNs(allowanceNs)}{" "}
            in one stage, more than the limits of all stages together (dotted
            line){" "}
          </>
        )}
        <i className="pl-key normal" />{" "}
        {allowanceNs === null ? "delay" : "shorter"}
        {rows.some(
          ({ kind, points }) => kind === "main" && points.some(isHeld),
        ) && (
          <>
            {" "}
            <i className="pl-key held" /> messages in the queue, none finished
          </>
        )}
        {rows.some(({ kind }) => kind === "background") && (
          <>
            {" "}
            <i className="pl-key back" /> background work
          </>
        )}
      </p>
    </div>
  );
}
