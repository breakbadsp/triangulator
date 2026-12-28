import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { formatNs, type PipelineStage } from "../api/pipeline";
import type { PipelineView } from "../hooks/usePipeline";
import type { Interval } from "../hooks/graphTime";
import { clock } from "../lib/format";
import { delayOf, type Moment } from "../lib/pipelineView";

const BAR = 14;
const GAP = 4;

const Stage = ({ stage }: { readonly stage: PipelineStage }) => (
  <code>{stage.name || `stage ${String(stage.id)}`}</code>
);

/** Facts only: work that overlaps is named, but never called the cause. */
function Story({
  view,
  moment,
  at,
}: {
  readonly view: PipelineView;
  readonly moment: Moment;
  readonly at: Interval;
}) {
  const { anchor, slow, overlaps } = moment;
  const own = view.rows.find((row) => row.stage.id === anchor.stage_id);
  if (!own) return null;
  const length = slow.end - slow.start;
  const inside = (ts: number) => ts >= at.start - 0.01 && ts < at.end;
  const queue = Math.max(
    0,
    ...own.points.filter((p) => inside(p.ts)).map((p) => p.max_queue_depth),
  );
  const longestWait = Math.max(
    0,
    ...own.points.filter((p) => inside(p.ts)).map((p) => p.wait_max_ns),
  );
  const part = moment.rows
    .filter((item) => item.row.stage.parent_id === own.stage.id)
    .filter((item) => item.row.kind === "part")
    .flatMap((item) => item.bars.map((bar) => ({ bar, row: item.row })))
    .find(
      ({ bar }) =>
        bar.msg_id === anchor.msg_id && bar.svc_ns > anchor.svc_ns / 2,
    );
  // The work that the message waited for, when it is stored too.
  const before = moment.rows
    .find(({ row }) => row === own)
    ?.bars.filter(
      (bar) =>
        bar !== anchor &&
        bar.svc_ns > length / 4 &&
        bar.end_ns > slow.start &&
        bar.end_ns <= slow.end,
    )
    .sort((a, b) => b.svc_ns - a.svc_ns)[0];
  const others = view.rows.flatMap((row) => {
    if (row.kind !== "main" || row === own) return [];
    const delay = Math.max(
      0,
      ...row.points.filter((p) => inside(p.ts)).map(delayOf),
    );
    return delay > length / 10 ? [{ stage: row.stage, delay }] : [];
  });
  return (
    <ul className="pl-story">
      <li>
        {slow.activity === "work" ? (
          <>
            <Stage stage={own.stage} /> worked on message{" "}
            <b>#{anchor.msg_id}</b> for <b>{formatNs(length)}</b>. Half of all
            messages take under {formatNs(own.stage.svc.p50_ns)} there.
            {part && (
              <>
                {" "}
                {formatNs(part.bar.svc_ns)} of it was in{" "}
                <Stage stage={part.row.stage} />.
              </>
            )}
          </>
        ) : (
          <>
            Message <b>#{anchor.msg_id}</b> waited <b>{formatNs(length)}</b> for{" "}
            <Stage stage={own.stage} />. Half of all messages wait under{" "}
            {formatNs(own.stage.wait.p50_ns)}.
            {before && (
              <>
                {" "}
                In that time the stage worked on message <b>
                  #{before.msg_id}
                </b>{" "}
                for <b>{formatNs(before.svc_ns)}</b>.
              </>
            )}
          </>
        )}
      </li>
      {queue > 1 && (
        <li>
          Up to <b>{queue}</b> messages were in its queue
          {longestWait > 0 && (
            <>
              . The longest wait was <b>{formatNs(longestWait)}</b>
            </>
          )}
          .
        </li>
      )}
      {others.length > 0 && (
        <li>
          Also slow at that time:{" "}
          {others.map(({ stage, delay }, index) => (
            <Fragment key={stage.id}>
              {index > 0 && ", "}
              <Stage stage={stage} /> ({formatNs(delay)})
            </Fragment>
          ))}
          .
        </li>
      )}
      {overlaps.slice(0, 2).map(({ stage, bar, share }) => (
        <li key={`${String(stage.id)}-${bar.msg_id}`} className="pl-overlap">
          <Stage stage={stage} /> ran during{" "}
          {share > 0.98 ? "all" : `${String(Math.round(share * 100))}%`} of it:{" "}
          <b>{formatNs(bar.svc_ns)}</b>, usually {formatNs(stage.svc.p50_ns)},
          begun{" "}
          {bar.start_ns <= slow.start
            ? `${formatNs(slow.start - bar.start_ns)} before`
            : `${formatNs(bar.start_ns - slow.start)} after the start`}
          . This shows the same time, not the cause.
        </li>
      ))}
      {overlaps.length === 0 &&
        view.rows.some((row) => row.kind === "background") && (
          <li>
            {moment.brief
              ? "Background work ran for under 10% of it."
              : moment.complete
                ? "No background work is stored for that time."
                : "That time has too many messages to list, so background work can be missing here."}
          </li>
        )}
    </ul>
  );
}

function Bars({ moment }: { readonly moment: Moment }) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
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
  const { from, to, slow, rows, anchor } = moment;
  const x = (ns: number) =>
    ((Math.max(from, Math.min(to, ns)) - from) / (to - from)) * width;
  const length = slow.end - slow.start;
  const step = [1, 2, 5, 10]
    .map((n) => n * 10 ** Math.floor(Math.log10(length / 4)))
    .find((n) => length / n <= (width > 420 ? 6 : 3));
  const ticks: number[] = [];
  if (step) for (let t = 0; slow.start + t < to; t += step) ticks.push(t);
  return (
    <div className="pl-gantt">
      <div className="pl-gantt-names">
        {rows.map(({ row, bars }) => (
          <div
            key={row.stage.id}
            className="pl-stage"
            data-kind={row.kind}
            style={{ height: bars.length * (BAR + GAP) + 8 }}
          >
            {row.stage.name}
          </div>
        ))}
      </div>
      <div ref={host} className="pl-gantt-plot">
        <div
          className="pl-gantt-slow"
          style={{ left: x(slow.start), width: x(slow.end) - x(slow.start) }}
        />
        {rows.map(({ row, bars }) => (
          <div
            key={row.stage.id}
            className="pl-gantt-row"
            style={{ height: bars.length * (BAR + GAP) + 8 }}
          >
            {bars.map((bar, index) => {
              const work = bar.start_ns + bar.wait_ns;
              const right = x(bar.end_ns);
              const total = bar.wait_ns + bar.svc_ns;
              const text = formatNs(total);
              const room = width - right > 70;
              const title = `Message ${bar.msg_id}: waited ${formatNs(bar.wait_ns)}, worked ${formatNs(bar.svc_ns)}, thread ${String(bar.tid)}`;
              return (
                <div
                  key={`${bar.msg_id}-${String(index)}`}
                  className="pl-gantt-bar"
                  style={{ top: 4 + index * (BAR + GAP), height: BAR }}
                  title={title}
                >
                  {bar.wait_ns > 0 && (
                    <i
                      className="wait"
                      style={{
                        left: x(bar.start_ns),
                        width: Math.max(1, x(work) - x(bar.start_ns)),
                      }}
                    />
                  )}
                  <i
                    className={row.kind === "background" ? "back" : "work"}
                    data-anchor={bar === anchor}
                    style={{
                      left: x(work),
                      width: Math.max(2, right - x(work)),
                    }}
                  />
                  <span
                    data-inside={!room}
                    data-over={bar.wait_ns > bar.svc_ns ? "wait" : "work"}
                    style={
                      room ? { left: right + 6 } : { right: width - right + 6 }
                    }
                  >
                    {text}
                    {bar.end_ns > to && " →"}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
        <div className="pl-gantt-axis">
          {ticks.map((t) => (
            <span key={t} style={{ left: x(slow.start + t) }}>
              {t === 0 ? "0" : formatNs(t)}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function PipelineMoment({
  view,
  at,
  time,
  moment,
}: {
  readonly view: PipelineView;
  readonly at: Interval;
  /** The second to name: that of the longest delay. */
  readonly time: number;
  readonly moment: Moment | "loading" | "error" | null;
}) {
  return (
    <section className="pl-moment" aria-label={`Moment at ${clock(time)}`}>
      <h3>What happened at {clock(time)}</h3>
      {moment === "loading" ? (
        <p className="pl-note">Loading the messages of this moment…</p>
      ) : moment === "error" ? (
        <p className="pl-note">Cannot read the messages of this moment.</p>
      ) : moment === null ? (
        <p className="pl-note">
          No single messages are stored for this moment. Only the longest of
          each second are.
        </p>
      ) : (
        <>
          <Story view={view} moment={moment} at={at} />
          <Bars moment={moment} />
          <p className="pl-note pl-legend">
            <i className="pl-key wait" /> waiting in the queue{" "}
            <i className="pl-key work" /> being worked on{" "}
            <i className="pl-key back" /> background work. Each bar is one
            message. Only the longest of each stage are stored, so more may have
            waited.
          </p>
        </>
      )}
    </section>
  );
}
