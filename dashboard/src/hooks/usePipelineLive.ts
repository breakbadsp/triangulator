import { useCallback, useEffect, useRef } from "react";
import { getJson } from "../api/client";
import { parsePipelineLive, type PipelineLive } from "../api/pipeline";
import {
  mergeRecentSeries,
  type StageTickSample,
} from "../lib/pipelineLiveView";
import { usePoll } from "./usePoll";

export interface PipelineLiveSnapshot {
  readonly live: PipelineLive;
  readonly series: ReadonlyMap<number, readonly StageTickSample[]>;
}

export type PipelineLiveState =
  | { readonly kind: "off" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly live: PipelineLive;
      readonly series: ReadonlyMap<number, readonly StageTickSample[]>;
    };

export interface PipelineLiveOptions {
  /** Historical zoom/recording: never poll `/api/pipeline/live`. */
  readonly paused?: boolean;
  /** Target stopped/released/absent: freeze last snapshot (or fetch once if opening archived). */
  readonly stopped?: boolean;
}

const LIVE_POLL_MS = 1000;

/**
 * Polls `/api/pipeline/live` at 1 Hz (pausing while the tab is hidden) and
 * merges each stage's 5 Hz `recent` ticks into a 60-second sparkline buffer.
 * Resets the sparkline buffer on session change, never polls while `paused`,
 * and halts polling while `stopped` (fetching once if no snapshot exists yet).
 */
export function usePipelineLive(
  enabled: boolean,
  options: PipelineLiveOptions = {},
): PipelineLiveState {
  const paused = Boolean(options.paused);
  const stopped = Boolean(options.stopped);
  const acc = useRef<{
    session: string;
    snapshot: PipelineLiveSnapshot | null;
  }>({ session: "", snapshot: null });
  const polling = enabled && !paused && !stopped;

  const load = useCallback(
    async (signal: AbortSignal): Promise<PipelineLiveSnapshot | null> => {
      if (!enabled) {
        acc.current = { session: "", snapshot: null };
        return null;
      }
      if (paused) return acc.current.snapshot;
      if (stopped && acc.current.snapshot !== null) {
        return acc.current.snapshot;
      }
      const parsed = parsePipelineLive(
        await getJson<unknown>("/api/pipeline/live", signal),
      );
      if (!parsed) return acc.current.snapshot;
      const sameSession =
        acc.current.session !== "" && acc.current.session === parsed.session;
      const baseSeries =
        sameSession && acc.current.snapshot
          ? acc.current.snapshot.series
          : new Map<number, readonly StageTickSample[]>();
      const snapshot: PipelineLiveSnapshot = {
        live: parsed,
        series: mergeRecentSeries(baseSeries, parsed),
      };
      acc.current = { session: parsed.session, snapshot };
      return snapshot;
    },
    [enabled, paused, stopped],
  );

  const { data, error, refresh } = usePoll(
    load,
    polling ? LIVE_POLL_MS : null,
    {
      pauseWhenHidden: true,
    },
  );

  useEffect(() => {
    if (!polling) return;
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [polling, refresh]);

  if (!enabled) return { kind: "off" };
  if (data) {
    return { kind: "ready", live: data.live, series: data.series };
  }
  if (error) return { kind: "error", message: error.message };
  return { kind: "loading" };
}
