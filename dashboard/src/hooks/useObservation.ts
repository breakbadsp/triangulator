import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { getJson } from "../api/client";
import { resourceWindow } from "../api/resourceWindow";
import { rememberTarget, settleArrival } from "../api/viewStorage";
import {
  parseBounds,
  parseFrozen,
  parseReplay,
  parseView,
  type ReplayBounds,
} from "../api/replay";
import type { LiveResponse, MemoryLayout, WatchRule } from "../api/types";
import type { ResourcePoint } from "../lib/assess/memory";
import type { MemoryAction } from "../lib/memoryView";
import {
  displayed,
  initialObservations,
  observationReducer,
  type FrozenView,
  type Observation,
} from "../lib/observation";
import {
  emptySeries,
  ingest,
  restoreSeries,
  threadsEntry,
  type Series,
} from "../lib/series";
import { useScopedPoll } from "./useScopedPoll";

const storageKey = (name: string, target: string) =>
  target ? `${name}:${target}` : name;
function read(name: string, target: string): unknown {
  try {
    return JSON.parse(
      sessionStorage.getItem(storageKey(name, target)) ?? "null",
    );
  } catch {
    return null;
  }
}
function liveTickOf(view: LiveResponse): number {
  let tick = 0;
  for (const thread of view.threads)
    tick = Math.max(tick, thread.last_sample || 0);
  return tick;
}
function restored(
  target: string,
  session: string | null | undefined,
  liveView?: LiveResponse,
) {
  const series = restoreSeries(
    read("triangulator:buffer", target),
    read("triangulator:threads", target),
    session,
  );
  // Guard against stale tab caches left behind by browser Back/Forward or tab
  // sleep: splicing a stale pre-gap tail onto live ticks draws a broken gap.
  if (liveView && series.points.length > 0 && series.lastTick > 0) {
    const incoming = liveTickOf(liveView);
    const intervalS = Math.max(
      1,
      (liveView.health.sample_interval_ms ?? 1000) / 1000,
    );
    if (incoming > 0 && incoming - series.lastTick > 3.5 * intervalS)
      return emptySeries;
  }
  return series;
}
function save(target: string, observation: Observation | undefined) {
  if (observation) saveSeries(target, observation.series);
}
/**
 * Appends a live reply to the series that this tab saved for the target, for
 * the overview page: the target page then returns without a gap.
 */
export function appendToSavedSeries(target: string, view: LiveResponse) {
  saveSeries(target, ingest(restored(target, view.health.session), view));
}
function saveSeries(target: string, series: Series) {
  if (series.session == null) return;
  try {
    sessionStorage.setItem(
      storageKey("triangulator:buffer", target),
      JSON.stringify({
        session: series.session,
        points: series.points,
        ids: series.ids ? [...series.ids] : null,
        loadState: series.load,
      }),
    );
  } catch {
    /* Keep analysis in memory. */
  }
  try {
    sessionStorage.setItem(
      storageKey("triangulator:threads", target),
      JSON.stringify(threadsEntry(series)),
    );
  } catch {
    try {
      sessionStorage.removeItem(storageKey("triangulator:threads", target));
    } catch {
      /* Storage is blocked. */
    }
  }
}
const loadBounds = async (signal: AbortSignal) =>
  parseBounds(await getJson<unknown>("/api/replay", signal));
const DAY = 86400;
const NO_POINTS: readonly ResourcePoint[] = [];
export const LIVE_NOTE =
  "Live view. Drag the Timeline back to inspect a recording.";

export function useObservation(
  target: string,
  latest: { view: LiveResponse; now: number } | undefined,
  range: number,
) {
  const [next, dispatch] = useReducer(
    observationReducer,
    target,
    initialObservations,
  );
  // Before any cache read: a switch from another target clears them here.
  // The live event below reads the caches in a later effect of this commit.
  useLayoutEffect(() => {
    settleArrival(target);
    rememberTarget(target);
  }, [target]);
  const restoredOnce = useRef(false);
  useLayoutEffect(() => {
    if (!latest) return;
    let frozen: FrozenView | undefined;
    if (!restoredOnce.current) {
      restoredOnce.current = true;
      const kept = parseFrozen(
        read("triangulator:frozen", target),
        latest.view.health.session,
      );
      if (kept)
        frozen = {
          ...kept,
          exit: kept.exit ?? null,
          series: restored(target, kept.live.health.session),
        };
      else
        try {
          sessionStorage.removeItem(storageKey("triangulator:frozen", target));
        } catch {
          /* Storage is blocked. */
        }
    }
    dispatch({
      type: "live",
      view: latest.view,
      now: latest.now,
      restored: restored(target, latest.view.health.session, latest.view),
      frozen,
    });
  }, [target, latest]);
  const current = useRef(next);
  useLayoutEffect(() => {
    current.current = next;
  }, [next]);
  const shown = displayed(next);
  const mode = shown?.mode.kind ?? "live";
  const scope = shown ? `${shown.key}|${String(next.generation)}` : null;
  const boundsPoll = useScopedPoll("bounds", loadBounds, 15000);
  const [selectedBounds, setSelectedBounds] = useState<ReplayBounds | null>(
    null,
  );
  const bounds = selectedBounds ?? boundsPoll?.data;
  const [note, setNote] = useState(LIVE_NOTE);
  const selection = useRef<AbortController | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  useEffect(
    () => () => {
      selection.current?.abort();
    },
    [],
  );
  const [seenBounds, setSeenBounds] = useState(boundsPoll?.data);
  if (boundsPoll?.data !== seenBounds) {
    setSeenBounds(boundsPoll?.data);
    if (boundsPoll?.data) setSelectedBounds(boundsPoll.data);
  }
  // Live receipt time changes every second, but the resource reader stays on
  // its five-second cadence. Historical requests end at the selected time.
  // Copy the scalar out of the observation alias for React Compiler. The
  // observation itself is replaced below when scoped reads arrive.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion
  const historicalEnd = mode === "live" ? null : Number(shown?.now ?? 0);
  const readDay = useMemo(() => resourceWindow(DAY), []);
  // The day is already here for the Memory use chips, so 24 h opens at once.
  // `inspect` reads through the same window, so the poll that follows a
  // selected recording does not load its samples again.
  const readRange = useMemo(
    () => (range === DAY ? readDay : resourceWindow(Math.max(range, 180))),
    [range, readDay],
  );
  const resourceLoader = useCallback(
    (signal: AbortSignal) =>
      readRange(signal, historicalEnd ?? Date.now() / 1000),
    [historicalEnd, readRange],
  );
  const resourceResult = useScopedPoll(
    scope ? `${scope}|resources|${String(range)}` : null,
    resourceLoader,
    mode === "live" ? 5000 : null,
  );
  // The Memory use chips need 24 h whatever the selected range. A 24 h
  // bucket is 87 s, so a faster poll would get no new bucket. The query runs
  // for every range, also 24 h, so a range change never empties the chips.
  const dayLoader = useCallback(
    (signal: AbortSignal) =>
      readDay(signal, historicalEnd ?? Date.now() / 1000),
    [historicalEnd, readDay],
  );
  const dayResult = useScopedPoll(
    scope ? `${scope}|resources|day` : null,
    dayLoader,
    mode === "live" ? 60000 : null,
  );
  const layoutId =
    mode === "live" &&
    shown?.view.memory?.available &&
    shown.view.memory.layout_id !== shown.memory.layout?.id
      ? shown.view.memory.layout_id
      : null;
  const loadLayout = useCallback(
    (signal: AbortSignal) => getJson<MemoryLayout>("/api/memory-map", signal),
    [],
  );
  const layoutResult = useScopedPoll(
    layoutId && scope ? `${scope}|layout|${layoutId}` : null,
    loadLayout,
    1000,
  );
  const resourceData = resourceResult?.data;
  const layoutData = layoutResult?.data;
  useLayoutEffect(() => {
    dispatch({
      type: "reads",
      reads: {
        resources: resourceData,
        layout: layoutData,
      },
    });
  }, [resourceData, layoutData]);
  const expected =
    next.latest?.view.health.target_absent === true
      ? next.latest.view.health.last_target?.session
      : undefined;
  const wantFinal =
    expected &&
    !next.final &&
    !next.recorded &&
    !next.checked.includes(expected)
      ? expected
      : null;
  const lastTarget = useCallback(async (signal: AbortSignal) => {
    const raw = await getJson<unknown>("/api/last-target", signal);
    try {
      return parseView(raw);
    } catch {
      return null;
    }
  }, []);
  const keptResult = useScopedPoll(
    wantFinal ? `${target}|last|${wantFinal}|${String(next.generation)}` : null,
    lastTarget,
    1000,
  );
  const kept = keptResult?.data;
  useLayoutEffect(() => {
    if (kept === undefined || !wantFinal) return;
    dispatch({
      type: "last-target",
      session: wantFinal,
      view: kept,
      restored: restored(target, wantFinal),
    });
  }, [target, kept, wantFinal]);
  const final = next.final;
  const hadFinal = useRef(false);
  useEffect(() => {
    if (!final) {
      if (hadFinal.current) {
        hadFinal.current = false;
        try {
          sessionStorage.removeItem(storageKey("triangulator:frozen", target));
        } catch {
          /* Storage is blocked. */
        }
      }
      return;
    }
    hadFinal.current = true;
    save(target, final);
    try {
      sessionStorage.setItem(
        storageKey("triangulator:frozen", target),
        JSON.stringify({
          at: final.now,
          live: final.view,
          layout: final.memory.layout,
          exit: final.view.exit,
        }),
      );
      // Storage success changes the reload warning.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUnsaved(false);
    } catch {
      try {
        sessionStorage.removeItem(storageKey("triangulator:frozen", target));
      } catch {
        /* Storage is blocked. */
      }
      setUnsaved(true);
    }
  }, [target, final]);
  // Count received ticks rather than points.length: once the 15-min buffer
  // saturates at 901 points, points.length % 5 stays 1 and would never save.
  const saveCounter = useRef({ target: "", lastTick: 0, count: 0 });
  useEffect(() => {
    if (next.final || !next.live?.series.points.length) return;
    const tick = next.live.series.lastTick;
    if (saveCounter.current.target !== target) {
      saveCounter.current = { target, lastTick: 0, count: 0 };
    }
    if (tick <= saveCounter.current.lastTick) return;
    saveCounter.current.lastTick = tick;
    saveCounter.current.count += 1;
    if (saveCounter.current.count % 5 === 0) save(target, next.live);
  }, [target, next.live, next.final]);
  useEffect(() => {
    const hide = () => {
      const held = current.current;
      save(target, held.final ?? held.live);
    };
    addEventListener("pagehide", hide);
    return () => {
      removeEventListener("pagehide", hide);
    };
  }, [target]);
  function invalidate() {
    selection.current?.abort();
    const controller = new AbortController();
    selection.current = controller;
    dispatch({ type: "invalidate" });
    return controller;
  }
  async function inspect(
    at: number,
    direction: "at" | "previous" | "next" | "latest" = "at",
  ) {
    if (!Number.isFinite(at) || at < 0) {
      setNote("Choose a valid time.");
      return false;
    }
    const controller = invalidate();
    setNote("Loading recorded process view…");
    try {
      const requestedAt =
        direction === "latest"
          ? (await loadBounds(controller.signal)).last
          : at;
      controller.signal.throwIfAborted();
      if (requestedAt === null) {
        setNote("No recordings available.");
        return false;
      }
      const reply = parseReplay(
        await getJson<unknown>(
          `/api/replay?${new URLSearchParams({ at: String(requestedAt), direction: direction === "latest" ? "at" : direction })}`,
          controller.signal,
        ),
      );
      if (controller.signal.aborted) return false;
      setSelectedBounds(reply);
      const snapshot = reply.snapshot;
      if (!snapshot) {
        setNote(
          direction === "at"
            ? "No recording at or before this time. Choose a later time on the Timeline."
            : "No more recorded snapshots in this direction.",
        );
        return false;
      }
      const points = snapshot.resources?.available
        ? await readRange(controller.signal, snapshot.recorded_at)
        : [];
      controller.signal.throwIfAborted();
      if (!current.current.recorded)
        save(target, current.current.final ?? current.current.live);
      dispatch({ type: "recording", view: snapshot, resources: points });
      const gap =
        requestedAt - snapshot.recorded_at >
        Math.max(2, (snapshot.recording_interval_s ?? reply.interval_s) * 2);
      setNote(
        `Recorded view · ${new Date(snapshot.recorded_at * 1000).toLocaleString()} · session ${String(snapshot.health.session)}.${direction === "at" && gap ? " There is a recording gap before the requested time." : ""} State is the latest sampled observation; rates cover the preceding ~10 seconds.`,
      );
      return true;
    } catch (cause) {
      if (!controller.signal.aborted)
        setNote(
          cause instanceof Error ? cause.message : "Unable to read recordings.",
        );
      return false;
    }
  }
  function live() {
    invalidate();
    dispatch({
      type: "return-to-live",
      restored: restored(target, current.current.latest?.view.health.session),
    });
    setNote(LIVE_NOTE);
  }
  function dismiss() {
    invalidate();
    dispatch({
      type: "dismiss-final",
      restored: restored(target, current.current.latest?.view.health.session),
    });
    setUnsaved(false);
    try {
      sessionStorage.removeItem(storageKey("triangulator:frozen", target));
    } catch {
      /* Storage is blocked. */
    }
  }
  function memory(action: MemoryAction) {
    dispatch({ type: "memory", action });
  }
  const rules = useCallback((value: readonly WatchRule[] | null) => {
    dispatch({ type: "watch-rules", rules: value });
  }, []);
  return {
    dayResources: dayResult?.data ?? NO_POINTS,
    observation: shown,
    state: next,
    mode,
    scope,
    bounds,
    note,
    unsaved,
    inspect,
    live,
    dismiss,
    memory,
    rules,
  };
}
