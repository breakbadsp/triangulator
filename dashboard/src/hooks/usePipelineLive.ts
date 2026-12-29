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

const LIVE_POLL_MS = 1000;

/**
 * Polls `/api/pipeline/live` at 1 Hz (pausing while the tab is hidden) and
 * merges each stage's 5 Hz `recent` ticks into a 60-second sparkline buffer.
 * When `frozen` is true, polling stops and the last snapshot stays visible.
 */
export function usePipelineLive(
  enabled: boolean,
  frozen = false,
): PipelineLiveState {
  const acc = useRef<{
    session: string;
    snapshot: PipelineLiveSnapshot | null;
  }>({ session: "", snapshot: null });
  const active = enabled && !frozen;

  const load = useCallback(
    async (signal: AbortSignal): Promise<PipelineLiveSnapshot | null> => {
      if (!enabled) {
        acc.current = { session: "", snapshot: null };
        return null;
      }
      if (frozen) return acc.current.snapshot;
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
    [enabled, frozen],
  );

  const { data, error, refresh } = usePoll(load, active ? LIVE_POLL_MS : null, {
    pauseWhenHidden: true,
  });

  useEffect(() => {
    if (!active) return;
    const onVisible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, refresh]);

  if (!enabled) return { kind: "off" };
  if (data) {
    return { kind: "ready", live: data.live, series: data.series };
  }
  if (error) return { kind: "error", message: error.message };
  return { kind: "loading" };
}
