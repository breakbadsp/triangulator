import { useContext, useState } from "react";
import { formatNs } from "../api/pipeline";
import type { Thread } from "../api/types";
import { Help } from "../help/Help";
import { GraphTime, type Interval } from "../hooks/graphTime";
import {
  useMoment,
  type PipelineState,
  type PipelineView,
} from "../hooks/usePipeline";
import type { PipelineLiveState } from "../hooks/usePipelineLive";
import { clock, duration } from "../lib/format";
import { LEVEL_ICONS } from "../lib/findings";
import { count, pipelineHeadline, worstStall } from "../lib/pipelineText";
import { readPage } from "../page";
import { PipelineLanes } from "./PipelineLanes";
import { PipelineLivePanel } from "./PipelineLive";
import { PipelineMoment } from "./PipelineMoment";
import { PipelineNumbers } from "./PipelineNumbers";
import "./pipeline.css";

/** The CSS hides those after the third on a narrow page. */
const SHOWN = 6;
const SHOWN_NARROW = 3;

const covers = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;

function Ready({
  view,
  zoom,
}: {
  readonly view: PipelineView;
  readonly zoom: (start: number, end: number) => void;
}) {
  const [chosen, setChosen] = useState<Interval | null>(null);
  const [all, setAll] = useState(false);
  const { stalls, history, rows } = view;
  const headline = pipelineHeadline(view);
  const worst = worstStall(stalls);
  // A click on any second selects it. One inside a stall selects the stall.
  const inRange = chosen && covers(chosen, view.range) ? chosen : null;
  const picked = inRange
    ? (stalls.find((stall) => covers(stall, inRange)) ?? inRange)
    : view.stuck
      ? null
      : worst;
  const moment = useMoment(view, picked);
  const listed = [...stalls].sort((a, b) => b.peak.ns - a.peak.ns);
  const page = readPage();
  const trace = new URLSearchParams({
    ...(page.kind === "target" && page.key ? { target: page.key } : {}),
    start: String(picked ? picked.start - 2 : view.range.start),
    end: String(picked ? picked.end + 2 : view.range.end),
  });
  return (
    <div className="card pl-card">
      <div className="pl-headline" data-level={headline.level}>
        <span aria-hidden="true">{LEVEL_ICONS[headline.level]}</span>
        <div>
          <h3>{headline.title}</h3>
          {headline.pattern && <p>{headline.pattern}</p>}
          <p className="pl-volume">{headline.volume}</p>
        </div>
      </div>
      {history.ring_drops > 0 && (
        <p className="pl-note">
          {count(history.ring_drops, "event")} were lost, so some times are
          missing. The message counts are exact.
        </p>
      )}
      {history.truncated && (
        <p className="pl-note">
          This range has too much data, so only its first part is shown. Select
          a shorter one.
        </p>
      )}
      <p className="pl-sr" role="status">
        {headline.level === "critical"
          ? headline.title
          : count(stalls.length, "stall")}
      </p>
      {listed.length > 1 && (
        <div
          className="pl-stalls"
          role="group"
          aria-label="Stalls, longest first"
          data-all={all}
        >
          {listed.slice(0, all ? undefined : SHOWN).map((stall) => (
            <button
              key={stall.start}
              type="button"
              aria-pressed={stall === picked}
              onClick={() => {
                setChosen(stall);
              }}
            >
              <b>{formatNs(stall.peak.ns)}</b> {stall.peak.stage.name}
              <span>{clock(stall.peak.ts)}</span>
            </button>
          ))}
          {listed.length > SHOWN_NARROW && (
            <button
              type="button"
              className="pl-more"
              data-wide={listed.length > SHOWN}
              onClick={() => {
                setAll(!all);
              }}
            >
              {all ? "Show fewer" : `Show all ${String(listed.length)}`}
            </button>
          )}
        </div>
      )}
      <PipelineLanes
        view={view}
        selected={picked}
        onSelect={setChosen}
        onZoom={zoom}
      />
      {picked && (
        <PipelineMoment
          view={view}
          at={picked}
          time={"peak" in picked ? picked.peak.ts : picked.start}
          moment={moment}
        />
      )}
      <PipelineNumbers
        key={rows.length}
        view={view}
        traceHref={`/api/pipeline/trace?${trace.toString()}`}
      />
    </div>
  );
}

export function Pipeline({
  available,
  context,
  state,
  live,
  osThreads = [],
  onOpenThread,
  samplerSilent = false,
  ended = false,
  now = 0,
}: {
  readonly available: boolean;
  readonly context: string | null;
  readonly state: PipelineState;
  readonly live?: PipelineLiveState;
  readonly osThreads?: readonly Thread[];
  readonly onOpenThread?: (thread: Thread) => void;
  readonly samplerSilent?: boolean;
  readonly ended?: boolean;
  readonly now?: number;
}) {
  const time = useContext(GraphTime);
  if (!available) return null;
  const pausedRange =
    time && (time.linked || time.recorded) ? (time.linked ?? time.range) : null;
  return (
    <section id="pipeline" className="block">
      <div className="section-head">
        <Help key={context ?? ""} topic="pipeline" as="div">
          <h2>Pipeline</h2>
        </Help>
      </div>
      {live && (
        <PipelineLivePanel
          state={live}
          pausedRange={pausedRange}
          onResumeLive={
            time
              ? () => {
                  time.live();
                }
              : undefined
          }
          osThreads={osThreads}
          onOpenThread={onOpenThread}
          samplerSilent={samplerSilent}
          ended={ended}
          now={now}
        />
      )}
      {state.kind === "ready" && time ? (
        <Ready
          view={state.view}
          zoom={(start, end) => {
            time.zoom(null, start, end);
          }}
        />
      ) : (
        <div className="card">
          <p className="pl-note">
            {state.kind === "error"
              ? `Cannot read the pipeline data: ${state.message}`
              : state.kind === "empty"
                ? `No messages in the ${duration(state.range.end - state.range.start)} before ${clock(state.range.end)}.`
                : "Loading…"}
          </p>
          {state.kind === "empty" && time && (
            <div className="pl-stalls">
              {(
                [
                  [3600, "Look at 1 hour"],
                  [86400, "Look at 24 hours"],
                ] as const
              ).map(([seconds, label]) => (
                <button
                  key={seconds}
                  type="button"
                  onClick={() => {
                    const { end } = time.range;
                    time.zoom(null, end - seconds, end);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
