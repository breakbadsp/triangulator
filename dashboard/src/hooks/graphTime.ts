import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { getJson } from "../api/client";
import { fetchReplaySeries } from "../api/graphHistory";
import type { ResourceHistory } from "../api/types";
import { asResourcePoints, type ResourcePoint } from "../lib/assess/memory";
import type { Point } from "../lib/series";
import { medianStep } from "../lib/chart";

export interface Interval {
  start: number;
  end: number;
}
export function withinRange<T extends { t: number }>(
  points: readonly T[],
  { start, end }: Interval,
) {
  return points.filter((p) => p.t >= start && p.t <= end);
}

function sharedRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const listeners = new Set<() => void>();
  let controller: AbortController | undefined;
  let result: T | "error" | undefined;
  function publish(value: T | "error", signal: AbortSignal) {
    if (signal.aborted) return;
    result = value;
    listeners.forEach((listener) => {
      listener();
    });
  }
  return {
    snapshot: () => result,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      if (!controller && !result) {
        controller = new AbortController();
        const { signal } = controller;
        void read(signal).then(
          (value) => {
            publish(value, signal);
          },
          () => {
            publish("error", signal);
          },
        );
      }
      return () => {
        listeners.delete(notify);
        if (!listeners.size) {
          controller?.abort();
          controller = undefined;
        }
      };
    },
  };
}

function freeze(range: Interval, buffer: readonly Point[], replay: boolean) {
  const { start, end } = range;
  const recent = withinRange(buffer, range);
  return {
    ...range,
    recent,
    process:
      replay && start < (buffer[0]?.t ?? Infinity) - 2
        ? sharedRead(async (signal) => {
            const sampled = await fetchReplaySeries(start, end, signal);
            const merged = new Map(
              [...sampled, ...recent].map((p) => [p.t, p]),
            );
            return [...merged.values()].sort((a, b) => a.t - b.t);
          })
        : null,
    resources: sharedRead(async (signal) => {
      const response = await getJson<ResourceHistory>(
        `/api/resources?start=${String(start)}&end=${String(end)}`,
        signal,
      );
      return {
        points: withinRange(asResourcePoints(response.rows), range),
        step: response.bucket_s,
        partial: response.truncated || response.read_error,
      };
    }),
  };
}
type Frozen = ReturnType<typeof freeze>;
function makeCursor() {
  let at: number | null = null;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => at,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    move: (next: number | null) => {
      if (next === at) return;
      at = next;
      listeners.forEach((fn) => {
        fn();
      });
    },
  };
}
interface ClockProps {
  now: number;
  span: number;
  buffer: readonly Point[];
  replay: boolean;
  recorded: boolean;
  resume: () => void;
  inspect?: (at: number) => void;
  latestResource?: number;
}
export function useGraphTime({
  now,
  span,
  buffer,
  replay,
  recorded,
  resume,
  inspect,
  latestResource,
}: ClockProps) {
  const [cursor] = useState(makeCursor);
  const [autoFit, setAutoFit] = useState(true);
  const [longSpan, setLongSpan] = useState(0);
  const [fixed, setFixed] = useState<Frozen | null>(null);
  const [pins, setPins] = useState<Record<string, Frozen>>({});
  const [recording, setRecording] = useState<{
    at: number;
    range: Frozen | null;
    pins: Record<string, Frozen>;
  }>({ at: 0, range: null, pins: {} });
  const anchor = recorded ? now : 0;
  if (recording.at !== anchor)
    setRecording({ at: anchor, range: null, pins: {} });
  const linked = recorded ? recording.range : fixed;
  const activePins = recorded ? recording.pins : pins;
  const end = recorded
    ? now
    : Math.max(buffer.at(-1)?.t ?? 0, latestResource ?? 0) || now;
  const first = buffer[0]?.t;
  const warming =
    autoFit && buffer.length > 1 && first !== undefined && first > end - span;
  const range = linked ?? {
    start: recorded
      ? Math.max(0, now - span)
      : warming
        ? first
        : Math.max(0, end - (longSpan || span)),
    end,
  };
  const minute = Math.floor(end / 60) * 60;
  const history = useMemo(
    () =>
      !recorded && longSpan && replay
        ? freeze({ start: minute - longSpan, end: minute }, [], true).process
        : null,
    [recorded, longSpan, replay, minute],
  );

  function update(id: string | null, next: Frozen | null) {
    cursor.move(null);
    if (id === null) {
      if (recorded) setRecording({ ...recording, range: next });
      else setFixed(next);
    } else {
      const copy = { ...activePins };
      if (next) copy[id] = next;
      else Reflect.deleteProperty(copy, id);
      if (recorded) setRecording({ ...recording, pins: copy });
      else setPins(copy);
    }
  }
  function zoom(id: string | null, start: number, end: number) {
    const to = Math.min(now, Math.ceil(end));
    const from = Math.max(0, Math.floor(start));
    if (to <= from) return;
    const old = id ? (activePins[id] ?? linked) : linked;
    update(
      id,
      freeze(
        { start: from, end: to },
        recorded
          ? []
          : old?.recent.length && from >= old.start && to <= old.end
            ? old.recent
            : buffer,
        replay,
      ),
    );
  }
  function live() {
    setFixed(null);
    setAutoFit(true);
    setLongSpan(0);
    cursor.move(null);
    resume();
  }
  return {
    now,
    range,
    history,
    warming: !linked && warming,
    linked,
    pins: activePins,
    recorded,
    cursor,
    inspect: replay ? inspect : undefined,
    live,
    zoom,
    preset: (seconds = 0) => {
      if (recorded && seconds) {
        zoom(null, now - seconds, now);
        return;
      }
      setAutoFit(false);
      setLongSpan(seconds);
      update(null, null);
    },
    rejoinAll: () => {
      if (recorded) setRecording({ ...recording, pins: {} });
      else setPins({});
    },
    toggle: (id: string) => {
      update(
        id,
        activePins[id]
          ? null
          : (linked ??
              freeze(
                range,
                recorded ? [] : buffer,
                replay && (recorded || !!longSpan),
              )),
      );
    },
  };
}
export const GraphTime = createContext<ReturnType<typeof useGraphTime> | null>(
  null,
);
const noop = () => () => {};
const unavailable = () => undefined;
const emptyCursor = () => null;
export function useCursor(linked: boolean) {
  const clock = useContext(GraphTime);
  const cursor = linked ? clock?.cursor : null;
  const at = useSyncExternalStore(
    cursor?.subscribe ?? noop,
    cursor?.snapshot ?? emptyCursor,
  );
  return { at, move: cursor?.move };
}
export function useGraph(id: string, title: string) {
  const clock = useContext(GraphTime);
  const pin = clock?.pins[id];
  const fixed = pin ?? clock?.linked;
  const range = fixed ?? clock?.range;
  const pinned = !!pin;
  const zoom = (from: number, to: number) =>
    clock?.zoom(pinned ? id : null, from, to);
  return { id, title, clock, range, fixed, pinned, zoom };
}
export type Graph = ReturnType<typeof useGraph>;
export function useProcessGraph(
  id: string,
  title: string,
  points: readonly Point[],
  localOnly = false,
) {
  const graph = useGraph(id, title);
  const read = localOnly
    ? null
    : graph.fixed
      ? graph.fixed.process
      : graph.clock?.history;
  const data = useSyncExternalStore(
    read?.subscribe ?? noop,
    read?.snapshot ?? unavailable,
  );
  const recent =
    graph.fixed?.recent ??
    (graph.range
      ? withinRange(graph.clock?.recorded ? [] : points, graph.range)
      : points);
  const rows =
    data && data !== "error"
      ? graph.fixed
        ? data
        : [
            ...data.filter(
              (p) =>
                p.t >= (graph.range?.start ?? 0) &&
                p.t < (recent[0]?.t ?? Infinity),
            ),
            ...recent,
          ]
      : recent;
  const note = read
    ? data === "error"
      ? "Recording unavailable"
      : data
        ? "Sampled replay"
        : "Sampling…"
    : graph.clock?.recorded
      ? localOnly
        ? "Live samples only"
        : "Snapshot · Load graph history"
      : localOnly
        ? "Tab only · 15 min"
        : "Tab";
  return { ...graph, points: rows, note };
}
export function useResourceGraph(
  id: string,
  title: string,
  points: readonly ResourcePoint[],
) {
  const graph = useGraph(id, title);
  const read = graph.fixed?.resources;
  const data = useSyncExternalStore(
    read?.subscribe ?? noop,
    read?.snapshot ?? unavailable,
  );
  const rows =
    data && data !== "error"
      ? data.points
      : read
        ? []
        : graph.range
          ? withinRange(points, graph.range)
          : points;
  const note =
    data === "error"
      ? "History unavailable"
      : data
        ? `${String(data.step)}s buckets${data.partial ? " · partial" : ""}`
        : read
          ? "Loading…"
          : "Stored";
  return { ...graph, points: rows, note };
}
export function useLocalPoints<T extends { t: number }>(
  graph: Graph,
  points: readonly T[],
) {
  const [saved, setSaved] = useState<{
    id: string;
    range: Frozen;
    points: readonly T[];
  } | null>(null);
  if (!graph.fixed) {
    if (saved) setSaved(null);
    return graph.range ? withinRange(points, graph.range) : points;
  }
  if (saved?.range === graph.fixed && saved.id === graph.id)
    return saved.points;
  const available =
    saved &&
    saved.id === graph.id &&
    graph.fixed.start >= saved.range.start &&
    graph.fixed.end <= saved.range.end
      ? saved.points
      : points;
  const visible = withinRange(available, graph.fixed);
  setSaved({ id: graph.id, range: graph.fixed, points: visible });
  return visible;
}
export function resolution(points: readonly { t: number }[]) {
  return points.length > 1
    ? `~${String(+medianStep(points).toFixed(2))}s`
    : points.length
      ? "1 sample"
      : "No samples";
}
