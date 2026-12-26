import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { LiveResponse } from "../api/types";
import { markDeparture } from "../api/viewStorage";
import { useObservation } from "./useObservation";
function useSeries(target: string, view: LiveResponse) {
  return useObservation(target, { view, now: view.health.last_seen ?? 0 }, 900)
    .observation?.series;
}

afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const live = (t: number, state = "futex"): LiveResponse => ({
  health: {
    session: "s",
    pid: 1,
    last_seen: t,
    sampler_silent: false,
    target_absent: false,
  },
  threads: [
    {
      tid: 1,
      generation: 1,
      name: "w",
      last_sample: t,
      cpu_pct: 0,
      state,
      state_mix: { [state]: 20 },
      wchan: "futex_do_wait",
    },
  ],
});
const entry = (name: string) =>
  JSON.parse(sessionStorage.getItem(`${name}:h/w`) ?? "null") as {
    session: string;
    points?: { t: number }[];
    seen?: [number, { first: number }][];
  } | null;

test("the tab saves every 5th point and the latest series when the page hides", () => {
  const { result, rerender } = renderHook(
    ({ view }: { view: LiveResponse }) => useSeries("h/w", view),
    { initialProps: { view: live(1) } },
  );
  for (const t of [2, 3, 4, 5]) rerender({ view: live(t) });
  expect(entry("triangulator:buffer")?.points).toHaveLength(5);
  for (const t of [6, 7]) rerender({ view: live(t) });
  expect(entry("triangulator:buffer")?.points).toHaveLength(5);
  dispatchEvent(new Event("pagehide"));
  expect(entry("triangulator:buffer")?.points?.map((point) => point.t)).toEqual(
    [1, 2, 3, 4, 5, 6, 7],
  );
  expect(entry("triangulator:threads")?.seen?.[0]?.[1].first).toBe(1);
  expect(result.current?.points).toHaveLength(7);
});

test("a reload restores points and thread observations of the same session", () => {
  const first = renderHook(
    ({ view }: { view: LiveResponse }) => useSeries("h/w", view),
    { initialProps: { view: live(1) } },
  );
  first.rerender({ view: live(2) });
  dispatchEvent(new Event("pagehide"));
  first.unmount();
  // A poll result keeps its identity across renders.
  const third = live(3);
  const { result } = renderHook(() => useSeries("h/w", third));
  expect(result.current?.points.map((point) => point.t)).toEqual([1, 2, 3]);
  // The thread was first seen at the first tick, before the reload.
  expect(result.current?.seen.get(1)?.first).toBe(1);
  // The map's averages survive the reload; the live CPU chart starts again.
  expect(result.current?.avg.get(1)?.samples).toEqual([[1, 0]]);
  expect(result.current?.since).toBe(1);
  expect(result.current?.cpu.get(1)).toEqual([{ t: 3, v: 0 }]);
  // Another target's tab entries are not read.
  const other = renderHook(() => useSeries("h/other", third));
  expect(other.result.current?.points).toHaveLength(1);
});

test("leaving recorded analysis saves live history for the return to the dashboard", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) =>
      Promise.resolve(
        Response.json(
          typeof input === "string" && input.startsWith("/api/replay")
            ? {
                first: 100,
                last: 100,
                interval_s: 1,
                snapshot: { ...live(100), recorded_at: 100 },
              }
            : { rows: [] },
        ),
      ),
    ),
  );
  const { result, rerender, unmount } = renderHook(
    ({ view }: { view: LiveResponse }) =>
      useObservation("h/w", { view, now: view.health.last_seen ?? 0 }, 900),
    { initialProps: { view: live(1000) } },
  );
  await act(async () => {
    expect(await result.current.inspect(100)).toBe(true);
  });
  for (let t = 1001; t <= 1029; t++) rerender({ view: live(t) });
  expect(entry("triangulator:buffer")?.points).toHaveLength(30);
  rerender({ view: live(1030) });
  expect(result.current.observation?.now).toBe(100);
  dispatchEvent(new Event("pagehide"));
  expect(entry("triangulator:buffer")?.points?.map((point) => point.t)).toEqual(
    Array.from({ length: 31 }, (_, index) => 1000 + index),
  );
  unmount();
  const latest = live(1031);
  const returned = renderHook(() => useSeries("h/w", latest));
  expect(returned.result.current?.points.map((point) => point.t)).toEqual(
    Array.from({ length: 32 }, (_, index) => 1000 + index),
  );
});

// StrictMode runs a state initializer twice. The departure intent is consumed
// by the first run, so the second run must reach the same result.
test.each([
  ["a reload", null, [1, 2, 3]],
  ["a switch from another target", ["h/other", "h/w"], [3]],
] as const)(
  "%s gives the same restore in StrictMode and outside it",
  (_name, departure, expected) => {
    const saved = renderHook(
      ({ view }: { view: LiveResponse }) => useSeries("h/w", view),
      { initialProps: { view: live(1) } },
    );
    saved.rerender({ view: live(2) });
    dispatchEvent(new Event("pagehide"));
    saved.unmount();
    const snapshot = Array.from(
      { length: sessionStorage.length },
      (_, index) => {
        const key = sessionStorage.key(index) ?? "";
        return [key, sessionStorage.getItem(key) ?? ""] as const;
      },
    );
    const third = live(3);
    const points = (strict: boolean) => {
      sessionStorage.clear();
      for (const [key, value] of snapshot) sessionStorage.setItem(key, value);
      if (departure) markDeparture(departure[0], departure[1]);
      const { result, unmount } = renderHook(() => useSeries("h/w", third), {
        ...(strict && { wrapper: StrictMode }),
      });
      const seen = result.current?.points.map((point) => point.t);
      unmount();
      return seen;
    };
    expect(points(false)).toEqual(expected);
    expect(points(true)).toEqual(expected);
  },
);

test("a selected recording loads its resource samples once", async () => {
  const spans: number[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(typeof input === "string" ? input : "", "http://t");
      if (url.pathname === "/api/replay")
        return Promise.resolve(
          Response.json({
            first: 9000,
            last: 9000,
            interval_s: 1,
            snapshot: {
              ...live(9000),
              recorded_at: 9000,
              resources: { available: true },
            },
          }),
        );
      const start = Number(url.searchParams.get("start")),
        end = Number(url.searchParams.get("end"));
      if (url.pathname === "/api/resources" && end === 9000)
        spans.push(end - start);
      return Promise.resolve(
        Response.json({
          rows: end === 9000 ? [{ ts: Math.max(start, 8999), samples: 1 }] : [],
          bucket_s: 1,
          truncated: false,
          read_error: false,
        }),
      );
    }),
  );
  const view = live(10_000);
  const { result } = renderHook(() =>
    useObservation("h/w", { view, now: 10_000 }, 900),
  );
  await act(async () => {
    expect(await result.current.inspect(9000)).toBe(true);
  });
  // The window once, its newest samples for the poll, and the day.
  expect(spans.sort((a, b) => a - b)).toEqual([91, 900, 86400]);
  expect(result.current.observation?.resources).toHaveLength(1);
});

test("saturated 901-point buffer keeps saving every 5th tick and stale restore drops gap", () => {
  const start = 2000;
  const seededPoints = Array.from({ length: 901 }, (_, index) => ({
    t: start + index,
    cpu: 10,
    rd: 0,
    sw: 1,
    rb: 0,
    wb: 0,
    mf: 0,
    n: 1,
    busy: 1,
    active: 1,
    s: { futex: 1 },
    born: 0,
    died: 0,
    rss: null,
    vm: null,
    l1: 0.1,
  }));
  sessionStorage.setItem(
    "triangulator:buffer:h/w",
    JSON.stringify({
      session: "s",
      points: seededPoints,
      ids: ["1:1"],
      loadState: { t: start + 900, averages: [0.1, 0.1, 0.1] },
    }),
  );
  const { rerender, unmount } = renderHook(
    ({ view }: { view: LiveResponse }) => useSeries("h/w", view),
    { initialProps: { view: live(start + 901) } },
  );
  for (let i = 2; i <= 5; i++) rerender({ view: live(start + 900 + i) });
  // Periodic save fired on the 5th live tick despite points.length remaining 901.
  expect(entry("triangulator:buffer")?.points?.at(-1)?.t).toBe(start + 905);
  unmount();

  // Returning after a >3.5s gap discards stale cached points instead of drawing a gap.
  const lateView = live(start + 920);
  const returned = renderHook(() => useSeries("h/w", lateView));
  expect(returned.result.current?.points.map((p) => p.t)).toEqual([
    start + 920,
  ]);
});
