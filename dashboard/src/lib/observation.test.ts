import { describe, expect, it } from "vitest";
import type { LiveResponse } from "../api/types";
import { parseFrozen, parseReplay, timelineAtLive } from "../api/replay";
import {
  displayed,
  initialObservations,
  receiveLive,
  selectRecording,
  returnToLive,
  dismissFinal,
  observationReducer,
} from "./observation";
import { emptySeries } from "./series";
import { segments } from "./chart";
export function frame(
  at: number,
  session = "old",
  pid = 9,
): LiveResponse & { recorded_at: number } {
  return {
    recorded_at: at,
    health: {
      session,
      pid,
      last_seen: at,
      target_absent: false,
      sampler_silent: false,
      sample_interval_ms: 1000,
    },
    threads: [
      {
        tid: pid,
        name: "worker",
        generation: 1,
        last_sample: at,
        state: "running",
        cpu_pct: 25,
        run_delay_pct: 0,
      },
    ],
  };
}
describe("displayed observations", () => {
  it.each([
    ["a planned stop", { reason: "exited", exit_code: 0 }, "live"],
    ["a failed exit", { reason: "exited", exit_code: 3 }, "final"],
    ["a kill", { reason: "killed", signal: 9 }, "final"],
    ["an unknown exit", { reason: "not_reported", exit_code: null }, "final"],
  ])(
    "after %s, a new process shows the right view (case %#)",
    (_name, end, mode) => {
      const exit = {
        pid: 9,
        session: "old",
        name: "app",
        ended_at: 2001,
        next_session: "down",
        ...end,
      };
      const down = {
        ...frame(2001, "down", 0),
        threads: [],
        exit,
      };
      down.health.target_absent = true;
      let state = receiveLive(initialObservations("x"), frame(2000), 2000);
      state = receiveLive(state, down, 2001);
      expect(displayed(state)?.mode.kind).toBe("final");
      // The new session starts before its first thread sample.
      const starting = { ...frame(2002, "new", 10), threads: [], exit };
      state = receiveLive(state, starting, 2002);
      expect(displayed(state)?.mode.kind).toBe("final");
      state = receiveLive(state, { ...frame(2003, "new", 10), exit }, 2003);
      expect(displayed(state)?.mode.kind).toBe(mode);
      expect(displayed(state)?.view.health.pid).toBe(mode === "live" ? 10 : 9);
    },
  );
  it("keeps recorded analysis isolated while retaining every live graph point", () => {
    let state = receiveLive(
      initialObservations("host/app"),
      frame(2000, "live"),
      2000,
    );
    for (let at = 2001; at <= 2010; at++)
      state = receiveLive(state, frame(at, "live"), at);
    state = selectRecording(state, frame(1000), []);
    const recorded = displayed(state);
    for (let at = 2011; at <= 2040; at++)
      state = receiveLive(state, frame(at, "live"), at);
    expect(displayed(state)?.now).toBe(1000);
    expect(displayed(state)).toBe(recorded);
    expect(displayed(state)?.series.points).toHaveLength(1);
    expect(displayed(state)?.memory.history).toEqual([]);
    state = returnToLive(state);
    const expectedTimes = Array.from(
      { length: 41 },
      (_, index) => 2000 + index,
    );
    const points = displayed(state)?.series.points ?? [];
    expect(points.map((point) => point.t)).toEqual(expectedTimes);
    expect(state.live?.series.cpu.get(9)?.map((point) => point.t)).toEqual(
      expectedTimes,
    );
    expect(segments(points, (point) => point.cpu === null)).toHaveLength(1);
    expect(displayed(state)?.view.health.session).toBe("live");
  });
  it("discards old analysis when returning to a new populated session", () => {
    let state = receiveLive(
      initialObservations("x"),
      frame(2000, "live"),
      2000,
    );
    state = selectRecording(state, frame(1000), []);
    state = receiveLive(state, frame(2001, "new", 10), 2001);
    state = returnToLive(state);
    expect(state.live?.series.points).toHaveLength(1);
    expect(state.live?.series.cpu.has(9)).toBe(false);
  });
  it("settles empty sessions for ten seconds and freezes on confirmed absence", () => {
    let state = receiveLive(initialObservations("x"), frame(2000), 2000);
    const empty = { ...frame(2001, "new"), threads: [] };
    state = receiveLive(state, empty, 2001);
    state = receiveLive(state, empty, 2010);
    expect(displayed(state)?.now).toBe(2000);
    state = receiveLive(
      state,
      { ...empty, health: { ...empty.health, target_absent: true } },
      2010,
    );
    expect(displayed(state)?.mode.kind).toBe("final");
    state = receiveLive(state, frame(2011, "restart", 10), 2011);
    expect(displayed(state)?.view.health.session).toBe("old");
    expect(displayed(dismissFinal(state))?.view.health.session).toBe("restart");
  });
  it("expires settling and retains the matching late exit through replay and unrelated exits", () => {
    let state = receiveLive(initialObservations("x"), frame(2000), 2000);
    const empty = { ...frame(2001, "new"), threads: [] };
    let expired = receiveLive(state, empty, 2001);
    expired = receiveLive(expired, empty, 2011);
    expect(displayed(expired)?.view.threads).toEqual([]);
    state = selectRecording(state, frame(1000, "recorded"), []);
    state = receiveLive(
      state,
      { ...empty, health: { ...empty.health, target_absent: true } },
      2001,
    );
    expect(state.final?.now).toBe(2000);
    const exit = {
      pid: 9,
      session: "old",
      name: "worker",
      ended_at: 2001,
      reason: "exit",
      next_session: "new",
    };
    state = receiveLive(state, { ...empty, exit: { ...exit, pid: 10 } }, 2002);
    expect(state.final?.view.exit).toBeNull();
    state = receiveLive(state, { ...empty, exit }, 2003);
    state = receiveLive(
      state,
      { ...empty, exit: { ...exit, session: "unrelated" } },
      2004,
    );
    expect(state.final?.view.exit).toEqual(exit);
    expect(displayed(returnToLive(state))?.mode.kind).toBe("final");
    expect(displayed(dismissFinal(state))?.mode.kind).toBe("recorded");
  });
});
describe("replay boundaries", () => {
  it("accepts the collector clock ahead and missing snapshots but rejects malformed identities and time", () => {
    const snapshot = frame(4000000000);
    expect(
      parseReplay({ first: 1, last: snapshot.recorded_at, snapshot }).snapshot,
    ).toEqual(snapshot);
    expect(
      parseReplay({ first: null, last: null, snapshot: null }).snapshot,
    ).toBeNull();
    for (const bad of [
      {},
      { ...snapshot, recorded_at: -1 },
      { ...snapshot, health: null },
      { ...snapshot, threads: [{}] },
    ])
      expect(() =>
        parseReplay({ first: 1, last: 100, snapshot: bad }),
      ).toThrow();
  });
  it("validates frozen storage and discards the current session", () => {
    expect(
      parseFrozen({ at: 1000, live: frame(1000) }, "new")?.live.health.session,
    ).toBe("old");
    expect(parseFrozen({ at: 1000, live: frame(1000) }, "old")).toBeNull();
    expect(parseFrozen({ at: "bad", live: frame(1000) }, "new")).toBeNull();
    expect(parseFrozen({ at: 1000, live: { health: {} } }, "new")).toBeNull();
  });
  it("treats only the last selectable step as Live with fractional endpoints", () => {
    expect(timelineAtLive(999, 1000.5, 1)).toBe(false);
    expect(timelineAtLive(1000, 1000.5, 1)).toBe(true);
  });
});
describe("observation events", () => {
  it("ignores a repeated live event, as StrictMode replays effects", () => {
    const view = frame(2000, "live");
    const once = observationReducer(initialObservations("host/app"), {
      type: "live",
      view,
      now: 2000,
      restored: emptySeries,
    });
    const twice = observationReducer(once, {
      type: "live",
      view,
      now: 2000,
      restored: emptySeries,
    });
    expect(twice).toBe(once);
    expect(twice.live?.series.points).toHaveLength(1);
  });
  it("restores a kept last target once for its session", () => {
    const view = frame(1500, "gone");
    const event = {
      type: "last-target",
      session: "gone",
      view,
      restored: emptySeries,
    } as const;
    const restored = observationReducer(initialObservations("host/app"), event);
    expect(restored.final?.view.health.session).toBe("gone");
    expect(observationReducer(restored, event)).toBe(restored);
  });
  it("keeps a live layout out of a recorded view", () => {
    let state = observationReducer(initialObservations("host/app"), {
      type: "live",
      view: frame(2000, "live"),
      now: 2000,
      restored: emptySeries,
    });
    state = observationReducer(state, {
      type: "recording",
      view: frame(1000),
      resources: [],
    });
    const recorded = state.recorded;
    state = observationReducer(state, {
      type: "reads",
      reads: { layout: { available: false } },
    });
    expect(state.recorded).toBe(recorded);
  });
});
