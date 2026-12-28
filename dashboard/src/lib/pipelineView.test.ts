import { describe, expect, it } from "vitest";
import {
  formatNs,
  type PipelineHistogram,
  type PipelineHistory,
  type PipelineSeriesPoint,
  type PipelineSpan,
  type PipelineSpans,
  type PipelineStage,
} from "../api/pipeline";
import { pipelineView, type RangeEnd } from "../hooks/usePipeline";
import { pipelineFinding, pipelineHeadline } from "./pipelineText";
import {
  busyShare,
  byDecade,
  delayedMessages,
  delayScale,
  findGaps,
  findStuck,
  mergeSpans,
  pipelineRows,
  stageKind,
} from "./pipelineView";

const MS = 1e6;
const T0 = 1_700_000_000;
const RANGE = { start: T0, end: T0 + 300 };

const times = (
  max_ns: number,
  buckets: readonly number[] = [],
): PipelineHistogram => ({
  count: 100,
  p50_ns: 10_000,
  p95_ns: 20_000,
  p99_ns: 30_000,
  p999_ns: 40_000,
  max_ns,
  mean_ns: 12_000,
  buckets,
});
const stage = (
  id: number,
  name: string,
  sla_ns: number,
  more: Partial<PipelineStage> = {},
): PipelineStage => ({
  id,
  parent_id: 0,
  is_substage: false,
  name,
  sla_ns,
  queue_capacity: sla_ns ? 1024 : 0,
  enqueued: 100,
  dequeued: 100,
  exited: 100,
  dropped: 0,
  max_queue_depth: 1,
  rate_hz: 100,
  sla_breaches: 0,
  wait: times(50_000),
  svc: times(50_000),
  ...more,
});
const point = (
  stage_id: number,
  second: number,
  svc_max_ns: number,
  wait_max_ns = 0,
  more: Partial<PipelineSeriesPoint> = {},
): PipelineSeriesPoint => ({
  ts: T0 + second,
  stage_id,
  rate_hz: 100,
  max_queue_depth: 1,
  wait_p50_ns: 0,
  wait_p99_ns: 0,
  wait_max_ns,
  svc_p50_ns: 10_000,
  svc_p99_ns: 20_000,
  svc_max_ns,
  ...more,
});
const CORE = stage(2, "core", 1 * MS);
const LOG = stage(3, "log", 9 * MS);
const COMMIT = stage(4, "commit", 9 * MS, { is_substage: true, parent_id: 3 });
const SYNC = stage(9, "sync", 0);
const history = (
  series: readonly PipelineSeriesPoint[],
  stages: readonly PipelineStage[] = [CORE, LOG, COMMIT, SYNC],
): PipelineHistory => ({
  pipeline_name: "oms",
  bucket_s: 1,
  truncated: false,
  ring_drops: 0,
  bucket_edges: [],
  stages,
  series,
});
/** A message in a stage. `at` is in ms after T0 + 20 s. */
const span = (
  stage_id: number,
  msg_id: string,
  at: number,
  wait: number,
  work: number,
): PipelineSpan => ({
  stage_id,
  msg_id,
  start_ns: at * MS,
  wait_ns: wait * MS,
  svc_ns: work * MS,
  tid: 7,
  flags: 0,
});
const spans = (...list: PipelineSpan[]): PipelineSpans => ({
  base_ns: `${String(T0 + 20)}000000000`,
  truncated: false,
  spans: list,
});
const view = (
  series: readonly PipelineSeriesPoint[],
  stored = spans(),
  until: RangeEnd = "live",
  stages?: readonly PipelineStage[],
) => pipelineView(RANGE, history(series, stages), stored, until);

describe("stages", () => {
  it("tells steps, parts and background work apart", () => {
    const all = [CORE, LOG, COMMIT, SYNC];
    expect(all.map((item) => stageKind(item, all))).toEqual([
      "main",
      "main",
      "part",
      "background",
    ]);
  });
  it("takes all steps as main when the program sets no limits", () => {
    const all = [stage(1, "a", 0), stage(2, "b", 0)];
    expect(all.map((item) => stageKind(item, all))).toEqual(["main", "main"]);
  });
});

describe("stalls", () => {
  it("starts above all stage limits together, not above one limit", () => {
    // The limits are 1 ms + 9 ms. The part is inside its parent.
    expect(view([]).allowanceNs).toBe(10 * MS);
    expect(view([point(2, 5, 10 * MS)]).stalls).toEqual([]);
    expect(view([point(2, 5, 10 * MS + 1)]).stalls).toHaveLength(1);
  });
  it("counts the wait of a message like its work", () => {
    const [stall] = view([point(2, 5, 1000, 30 * MS)]).stalls;
    expect(stall?.peak).toMatchObject({ ns: 30 * MS, activity: "wait" });
  });
  it("never blames background work or a part", () => {
    expect(view([point(9, 5, 900 * MS), point(4, 5, 900 * MS)]).stalls).toEqual(
      [],
    );
  });
  it("joins neighbouring seconds and names the work that others waited for", () => {
    const { stalls } = view([
      point(3, 20, 100 * MS, 98 * MS),
      point(2, 21, 1000, 110 * MS),
      point(3, 40, 20 * MS),
    ]);
    expect(stalls).toMatchObject([
      { start: T0 + 20, end: T0 + 22, peak: { ns: 100 * MS, stage: LOG } },
      { start: T0 + 40, end: T0 + 41 },
    ]);
  });
  it("makes no judgement without limits", () => {
    const free = view([point(1, 5, 900 * MS)], spans(), "live", [
      stage(1, "a", 0),
    ]);
    expect(free.stalls).toEqual([]);
    expect(pipelineHeadline(free)).toMatchObject({ level: "info" });
    expect(pipelineFinding(free)).toBeNull();
  });
});

describe("a moment", () => {
  const stalled = view(
    [point(3, 20, 100 * MS, 95 * MS), point(9, 20, 400 * MS)],
    spans(
      span(3, "1", 300, 0, 100),
      span(4, "1", 300, 0, 99),
      span(3, "2", 305, 95, 0.01),
      span(9, "s", 299, 0, 400),
      span(9, "early", 100, 0, 150),
      span(2, "other", 900, 0, 60),
    ),
  );
  it("shows the longest message and what surrounds it", () => {
    const [moment] = stalled.moments;
    expect(moment?.anchor.msg_id).toBe("1");
    expect(moment?.slow).toEqual({
      start: 300 * MS,
      end: 400 * MS,
      activity: "work",
    });
    expect(
      moment?.rows.map(({ row, bars }) => [
        row.stage.name,
        bars.map((bar) => bar.msg_id),
      ]),
    ).toEqual([
      ["log", ["1", "2"]],
      ["commit", ["1"]],
      ["sync", ["s"]],
    ]);
  });
  it("measures how much of the delay the background work covers", () => {
    expect(stalled.moments[0]?.overlaps).toMatchObject([
      { stage: SYNC, share: 1, bar: { msg_id: "s" } },
    ]);
    const half = view(
      [point(3, 20, 100 * MS)],
      spans(span(3, "1", 300, 0, 100), span(9, "s", 350, 0, 400)),
    );
    expect(half.moments[0]?.overlaps[0]?.share).toBeCloseTo(0.5);
    expect(half.common).toBeNull();
  });
  it("tells brief background work from none, and a cut list from a full one", () => {
    const beside = (at: number, work: number, truncated = false) =>
      view([point(3, 20, 100 * MS)], {
        ...spans(span(3, "1", 300, 0, 100), span(9, "s", at, 0, work)),
        truncated,
      }).moments[0];
    expect(beside(350, 5)).toMatchObject({ overlaps: [], brief: true });
    expect(beside(600, 5)).toMatchObject({ brief: false, complete: true });
    expect(beside(600, 5, true)).toMatchObject({ complete: false });
  });
  it("joins two replies with different time bases", () => {
    const range = spans(
      span(3, "1", 300, 0, 100),
      span(9, "long", 200, 0, 5e3),
    );
    const around: PipelineSpans = {
      base_ns: `${String(T0 + 19)}000000000`,
      truncated: false,
      spans: [span(3, "1", 1300, 0, 100), span(9, "short", 1310, 0, 5)],
    };
    const { base_ns, truncated, spans: all } = mergeSpans(around, range);
    expect({ base_ns, truncated }).toEqual({
      base_ns: around.base_ns,
      truncated: false,
    });
    expect(all.map((item) => [item.msg_id, item.start_ns / MS])).toEqual([
      ["1", 1300],
      ["short", 1310],
      ["long", 1200],
    ]);
  });
  it("has none when no message of that time is stored", () => {
    expect(view([point(3, 20, 100 * MS)]).moments).toEqual([null]);
  });
});

describe("the headline", () => {
  const two = [point(3, 20, 100 * MS), point(3, 40, 50 * MS)];
  it("is calm for a pipeline with no stall", () => {
    const calm = view([point(3, 20, 1 * MS)]);
    expect(pipelineHeadline(calm)).toMatchObject({
      level: "good",
      title: "No stalls. The longest delay was 50 µs in core",
    });
    expect(pipelineFinding(calm)).toBeNull();
  });
  it("names the worst stall and what all stalls have in common", () => {
    const { title, pattern } = pipelineHeadline(
      view(
        two,
        spans(
          span(3, "1", 300, 0, 100),
          span(9, "s", 299, 0, 400),
          span(3, "2", 20_300, 0, 50),
          span(9, "t", 20_299, 0, 60),
        ),
      ),
    );
    expect(title).toMatch(
      /^2 stalls\. The worst: a message took 100 ms in log at /,
    );
    expect(pattern).toBe(
      "sync ran during the longest delay of both, and under 1% of the time overall.",
    );
  });
  it("says when a stall has no stored messages", () => {
    const { pattern } = pipelineHeadline(
      view(
        [...two, point(3, 60, 30 * MS)],
        spans(
          span(3, "1", 300, 0, 100),
          span(9, "s", 299, 0, 400),
          span(3, "2", 20_300, 0, 50),
          span(9, "t", 20_299, 0, 60),
        ),
      ),
    );
    expect(pattern).toBe(
      "sync ran during the longest delay of both that have details, and under 1% of the time overall.",
    );
  });
  it("puts a stage that is stuck now before old stalls", () => {
    const held = (second: number) =>
      point(3, second, 0, 0, { rate_hz: 0, max_queue_depth: 55 });
    const series = [...two, held(297), held(298), held(299)];
    expect(pipelineHeadline(view(series))).toMatchObject({
      level: "critical",
      title:
        "Stuck now: log has finished nothing for 3 s, with 55 messages in its queue",
    });
    // The process ended while it was stuck: that is not "now".
    const ended = [held(97), held(98), held(99)];
    expect(pipelineHeadline(view(ended))).toMatchObject({
      level: "warning",
      title: expect.stringMatching(
        /^log was stuck when the data ended at .*: it had finished nothing for 3 s/,
      ) as string,
      volume: expect.stringMatching(/ No messages since /) as string,
    });
    // The clock of the page stops with the process, so no gap shows it.
    expect(pipelineHeadline(view(series, spans(), "ended"))).toMatchObject({
      level: "warning",
      title: expect.stringMatching(
        /^log was stuck when the data ended/,
      ) as string,
    });
    // A past range has no "now".
    expect(pipelineHeadline(view(series, spans(), "past")).level).toBe(
      "warning",
    );
  });
  it("says when the messages of a live range ended", () => {
    const old = [point(3, 20, 1 * MS)];
    expect(pipelineHeadline(view(old)).volume).toMatch(/ No messages since /);
    expect(pipelineHeadline(view(old, spans(), "past")).volume).not.toMatch(
      /since/,
    );
    const fresh = [point(3, 294, 1 * MS)];
    expect(pipelineHeadline(view(fresh)).volume).not.toMatch(/since/);
  });
  it("does not call a stage stuck that others have passed", () => {
    const held = [1, 2, 3].map((s) => point(3, s, 0, 0, { rate_hz: 0 }));
    const rows = pipelineRows(history([...held, point(2, 9, 1000)]));
    expect(findStuck(rows, 1)).toBeNull();
  });
});

it("counts the messages that are certainly over the limit", () => {
  const edges = [0, 8 * MS, 12 * MS].map((lo_ns) => ({ lo_ns }));
  const counted = (wait: number[], svc: number[], max = 50 * MS) =>
    delayedMessages(
      { ...LOG, wait: times(max, wait), svc: times(max, svc) },
      10 * MS,
      edges,
    );
  // The bucket from 8 to 12 ms holds the limit.
  expect(counted([9, 5, 4], [9, 5, 2])).toBe(4);
  expect(counted([9, 5, 0], [9, 5, 0])).toBe(1);
  expect(counted([9, 0, 0], [9, 0, 0], 5 * MS)).toBe(0);
});

it("says which share of the recorded time a stage worked", () => {
  const sync = stage(9, "sync", 0, {
    svc: { ...times(0), count: 50, mean_ns: 20 * MS },
  });
  // 1 s of work in 4 recorded seconds.
  const rows = pipelineRows(
    history(
      [1, 2, 3, 40].map((second) => point(9, second, 1)),
      [CORE, sync],
    ),
  );
  expect(busyShare(rows, 9, 1)).toBeCloseTo(0.25);
});

it("finds the stretches without data", () => {
  const rows = pipelineRows(
    history([point(2, 0, 1), point(3, 1, 1), point(2, 100, 1)]),
  );
  expect(findGaps(rows, { start: T0, end: T0 + 102 }, 1)).toEqual([
    { start: T0 + 2, end: T0 + 100 },
  ]);
});

it("names where the stalls are when they are in several stages", () => {
  const { pattern } = pipelineHeadline(
    view([
      point(3, 20, 100 * MS),
      point(3, 40, 50 * MS),
      point(2, 60, 20 * MS),
    ]),
  );
  expect(pattern).toBe("Slow stages: log in 2, core in 1.");
});

it("keeps one height scale, and adds decades for a long stall", () => {
  const scale = (ns: number) => {
    const { rows, allowanceNs } = view([point(3, 5, ns)]);
    return delayScale(rows, allowanceNs);
  };
  // The allowance is 10 ms.
  expect(scale(20_000)).toEqual({ lo: 1e4, hi: 1e7 });
  expect(scale(9 * MS)).toEqual({ lo: 1e4, hi: 1e7 });
  expect(scale(267 * MS)).toEqual({ lo: 1e4, hi: 1e9 });
});

it("counts messages in each decade of time", () => {
  const edges = [0, 9_000, 10_000, 5 * MS, 200 * MS].map((lo_ns) => ({
    lo_ns,
  }));
  expect(byDecade([1, 2, 3, 4, 5], edges)).toEqual([3, 3, 0, 4, 0, 5]);
});

it("writes a time with three digits", () => {
  expect(
    [0, 950, 6_656, 999_700, 36_481_234, 112_050_000, 1.5e9].map(formatNs),
  ).toEqual(["0", "950 ns", "6.66 µs", "1 ms", "36.5 ms", "112 ms", "1.5 s"]);
});
