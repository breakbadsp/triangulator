import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { getJson } from "../api/client";
import {
  parsePipelineHistory,
  parsePipelineSpans,
  type PipelineHistory,
  type PipelineSpans,
} from "../api/pipeline";
import {
  allowance,
  buildMoment,
  commonOverlap,
  findStalls,
  findStuck,
  mergeSpans,
  pipelineRows,
  type Moment,
  type Row,
  type Stall,
} from "../lib/pipelineView";
import type { Interval, useGraphTime } from "./graphTime";
import { usePoll } from "./usePoll";

export interface PipelineView {
  readonly range: Interval;
  readonly history: PipelineHistory;
  /** Cut, when the range has more stored messages than one reply holds. */
  readonly spans: PipelineSpans;
  readonly rows: readonly Row[];
  readonly allowanceNs: number | null;
  readonly stalls: readonly Stall[];
  /** The stored messages of each stall, or null where none are stored. */
  readonly moments: readonly (Moment | null)[];
  readonly common: ReturnType<typeof commonOverlap>;
  readonly stuck: ReturnType<typeof findStuck>;
  /** When the data ended, if no more of it is expected. */
  readonly quietSince: number | null;
}

export type PipelineState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "empty"; readonly range: Interval }
  | { readonly kind: "ready"; readonly view: PipelineView };

const LEAST_SECS = 300;
/**
 * - `live`: the range ends now.
 * - `ended`: it ends with the process, or with what the sampler last sent.
 * - `past`: the reader selected it.
 */
export type RangeEnd = "live" | "ended" | "past";
/** Newer data than this is still on its way to the dashboard. */
const USUAL_LAG_SECS = 8;

/** The stored pipeline data of the time range that all graphs share. */
export function usePipeline(
  enabled: boolean,
  time: Pick<ReturnType<typeof useGraphTime>, "range" | "linked" | "recorded">,
  /** The process has exited, or the sampler sends nothing. */
  ended: boolean,
): PipelineState {
  const live = !time.linked && !time.recorded;
  // A new tab shares only the seconds since it opened. These values are stored,
  // and the reader opened the page because of something that already happened.
  const range = time.linked ?? {
    start: Math.min(time.range.start, time.range.end - LEAST_SECS),
    end: time.range.end,
  };
  // A live range moves with each sample. The reads follow it in steps, which
  // are longer for a long range: that one costs more and changes less.
  const step = Math.max(2, Math.ceil((range.end - range.start) / 120));
  const end = live ? Math.ceil(range.end / step) * step : range.end;
  const start = live ? Math.floor(range.start / step) * step : range.start;
  // The end above can be a step in the future. What the page says about "now"
  // goes by the time of the read.
  const newest = useRef(range.end);
  useLayoutEffect(() => {
    newest.current = range.end;
  }, [range.end]);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!enabled) return null;
      const query = `start=${String(start)}&end=${String(end)}`;
      const [history, spans] = await Promise.all([
        getJson<unknown>(`/api/pipeline/history?${query}`, signal),
        getJson<unknown>(`/api/pipeline/spans?${query}`, signal),
      ]);
      return {
        range: { start, end: Math.min(end, newest.current) },
        history: parsePipelineHistory(history),
        spans: parsePipelineSpans(spans),
      };
    },
    [enabled, start, end],
  );
  const { data, error } = usePoll(load, null);
  return useMemo(() => {
    if (!data)
      return error
        ? { kind: "error", message: error.message }
        : { kind: "loading" };
    if (!data.history) return { kind: "empty", range: data.range };
    const until = !live ? "past" : ended ? "ended" : "live";
    return {
      kind: "ready",
      view: pipelineView(data.range, data.history, data.spans, until),
    };
  }, [data, error, live, ended]);
}

export function pipelineView(
  range: Interval,
  history: PipelineHistory,
  spans: PipelineSpans,
  until: RangeEnd,
): PipelineView {
  const rows = pipelineRows(history);
  const allowanceNs = allowance(rows);
  const stalls = findStalls(rows, allowanceNs, history.bucket_s);
  const last = Math.max(...history.series.map(({ ts }) => ts));
  const quiet = range.end - last - history.bucket_s;
  const moments = stalls.map((stall) => buildMoment(rows, spans, stall));
  return {
    range,
    history,
    spans,
    rows,
    allowanceNs,
    stalls,
    moments,
    common: commonOverlap(moments),
    stuck: until !== "past" ? findStuck(rows, history.bucket_s) : null,
    quietSince:
      Number.isFinite(quiet) &&
      (until === "ended" || (until === "live" && quiet > USUAL_LAG_SECS))
        ? last + history.bucket_s
        : null,
  };
}

/**
 * All stored messages around one moment. It needs a read of its own only when
 * the reply for the range is cut: that one has just its longest messages.
 */
export function useMoment(
  view: PipelineView,
  at: (Interval & { readonly peak?: { readonly ns: number } }) | null,
): Moment | null {
  const { rows, spans } = view;
  const start = at?.start;
  const end = at?.end;
  // The slow part can begin long before the second in which it ended.
  const before = (at?.peak?.ns ?? 0) / 1e9;
  const read = spans.truncated && start !== undefined && end !== undefined;
  const load = useCallback(
    async (signal: AbortSignal) =>
      read
        ? {
            start,
            spans: parsePipelineSpans(
              await getJson<unknown>(
                `/api/pipeline/spans?start=${String(start - 2 - before)}&end=${String(end + 2)}`,
                signal,
              ),
            ),
          }
        : null,
    [read, start, end, before],
  );
  const { data } = usePoll(load, null);
  return useMemo(() => {
    if (start === undefined || end === undefined) return null;
    // Until that reply is here, or when it fails, the cut list has to do. The
    // moment then says that it is not complete.
    const all =
      read && data?.start === start ? mergeSpans(data.spans, spans) : spans;
    return buildMoment(rows, all, { start, end });
  }, [rows, spans, data, read, start, end]);
}
