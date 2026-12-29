import { describe, expect, it } from "vitest";
import { formatRate, parsePipelineLive } from "../api/pipeline";
import {
  buildLivePipelineModel,
  dedupeSpans,
  mergeRecentSeries,
  SPAN_FLAG_DROPPED,
  visibleThreads,
} from "./pipelineLiveView";

function makeLive(overrides: Record<string, unknown> = {}) {
  return parsePipelineLive({
    available: true,
    pipeline_name: "oms",
    session: "91",
    pid: 4444,
    updated: 1_700_000_100,
    stale: false,
    ring_drops: 0,
    stages: [
      {
        id: 1,
        parent_id: 0,
        is_substage: false,
        name: "read_sock",
        sla_ns: 100_000,
        queue_capacity: 0,
        rate_hz: 1000,
        rate_1s_hz: 1000,
        drop_rate_1s_hz: 0,
        timed_1s: 100,
        done_1s: 100,
        util_rho: 0.2,
        threads: [{ tid: 101, spans: 10, drops: 0, age_s: 0.2 }],
        recent: {
          ts: [100, 100.2],
          rate_hz: [950, 1050],
          queue_depth: [0, 0],
          svc_p50_ns: [4000, 5000],
          svc_p99_ns: [12000, 15000],
        },
      },
      {
        id: 2,
        parent_id: 0,
        is_substage: false,
        name: "parse",
        sla_ns: 100_000,
        queue_capacity: 0,
        rate_hz: 1000,
        rate_1s_hz: 1000,
        drop_rate_1s_hz: 0,
        timed_1s: 100,
        done_1s: 100,
        util_rho: 0.25,
        threads: [{ tid: 101, spans: 10, drops: 0, age_s: 0.2 }],
        recent: {
          ts: [100, 100.2],
          rate_hz: [950, 1050],
          queue_depth: [0, 0],
          svc_p50_ns: [6000, 7000],
          svc_p99_ns: [18000, 20000],
        },
      },
      {
        id: 3,
        parent_id: 0,
        is_substage: false,
        name: "process",
        sla_ns: 200_000,
        queue_capacity: 512,
        queue_depth: 12,
        peak_3s_queue_depth: 30,
        rate_hz: 1000,
        rate_1s_hz: 1000,
        drop_rate_1s_hz: 0,
        timed_1s: 100,
        done_1s: 100,
        util_rho: 0.4,
        threads: [{ tid: 102, spans: 12, drops: 0, age_s: 0.1 }],
        recent: {},
      },
      {
        id: 4,
        parent_id: 3,
        is_substage: true,
        name: "rules",
        sla_ns: 100_000,
        queue_capacity: 0,
        rate_hz: 1000,
        rate_1s_hz: 1000,
        threads: [{ tid: 102, spans: 12, drops: 0, age_s: 0.1 }],
        recent: {},
      },
      {
        id: 5,
        parent_id: 0,
        is_substage: false,
        name: "sender",
        sla_ns: 200_000,
        queue_capacity: 256,
        queue_depth: 4,
        peak_3s_queue_depth: 16,
        dropped: 25,
        rate_1s_hz: 800,
        drop_rate_1s_hz: 50,
        timed_1s: 30,
        done_1s: 100,
        util_rho: 0.5,
        threads: [
          { tid: 201, spans: 8, drops: 2, age_s: 0.1 },
          { tid: 202, spans: 5, drops: 1, age_s: 0.2 },
          { tid: 101, spans: 1, drops: 0, age_s: 0.3 },
        ],
        recent: {},
      },
      {
        id: 6,
        parent_id: 0,
        is_substage: false,
        name: "wal_sync",
        sla_ns: 0,
        queue_capacity: 0,
        rate_1s_hz: 5,
        threads: [{ tid: 301, spans: 2, drops: 0, age_s: 1.0 }],
        recent: {},
      },
    ],
    tail_spans: [
      {
        ts: 100.2,
        stage_id: 5,
        stage_name: "sender",
        msg_id: "9007199254740995",
        wait_ns: 5000,
        svc_ns: 20000,
        drop_reason: 403,
        tid: 201,
        flags: SPAN_FLAG_DROPPED,
      },
      {
        ts: 100.2,
        stage_id: 5,
        stage_name: "sender",
        msg_id: "9007199254740995",
        wait_ns: 5000,
        svc_ns: 20000,
        drop_reason: 403,
        tid: 201,
        flags: SPAN_FLAG_DROPPED,
      },
    ],
    ...overrides,
  });
}

describe("pipelineLiveView", () => {
  it("parses malformed or unavailable payloads as null", () => {
    expect(parsePipelineLive(null)).toBeNull();
    expect(parsePipelineLive({})).toBeNull();
    expect(parsePipelineLive({ available: false })).toBeNull();
    expect(parsePipelineLive({ available: true, stages: "bad" })).toBeNull();
  });

  it("formats rates concisely", () => {
    expect(formatRate(0)).toBe("0/s");
    expect(formatRate(4.5)).toBe("4.5/s");
    expect(formatRate(420)).toBe("420/s");
    expect(formatRate(12_400)).toBe("12.4k/s");
    expect(formatRate(1_250_000)).toBe("1.25M/s");
  });

  it("groups consecutive single-thread stages, nests substages, and excludes parent/substage from shared threads", () => {
    const live = makeLive();
    if (!live) throw new Error("expected live");
    const model = buildLivePipelineModel(live);

    // read_sock + parse share tid 101 with no queue between them -> grouped into block 0
    expect(model.blocks).toHaveLength(3);
    expect(model.blocks[0]?.primaryTid).toBe(101);
    expect(model.blocks[0]?.nodes.map((n) => n.stage.name)).toEqual([
      "read_sock",
      "parse",
    ]);
    // process nests substage rules
    expect(model.blocks[1]?.nodes[0]?.stage.name).toBe("process");
    expect(model.blocks[1]?.nodes[0]?.parts.map((p) => p.name)).toEqual([
      "rules",
    ]);
    // background separated
    expect(model.background.map((b) => b.stage.name)).toEqual(["wal_sync"]);

    // Parent (process) and substage (rules) share tid 102 -> MUST NOT be marked shared
    expect(model.sharedThreadStages.get("3:102")).toBeUndefined();
    expect(model.sharedThreadStages.get("4:102")).toBeUndefined();
    // tid 101 appears in unrelated stages read_sock, parse, sender -> marked shared
    expect(model.sharedThreadStages.get("5:101")).toEqual([
      "read_sock",
      "parse",
    ]);

    // sender has timed_1s=30 / done_1s=100 -> 30% untimed warning + drop reason 403
    const sender = model.blocks[2]?.nodes[0];
    expect(sender?.untimedPct).toBe(30);
    expect(sender?.dropReasons).toEqual([{ reason: 403, count: 1 }]);
    // 64-bit msg_id preserved verbatim and deduplicated
    expect(model.spans).toHaveLength(1);
    expect(model.spans[0]?.msg_id).toBe("9007199254740995");
  });

  it("merges 5 Hz recent ticks and prunes older than 60s", () => {
    const first = makeLive();
    if (!first) throw new Error("expected live");
    const s1 = mergeRecentSeries(new Map(), first);
    expect(s1.get(1)).toHaveLength(2);

    const second = makeLive({
      stages: [
        {
          id: 1,
          name: "read_sock",
          recent: {
            ts: [100.2, 165.0],
            rate_hz: [1050, 1100],
            queue_depth: [0, 2],
            svc_p99_ns: [15000, 18000],
          },
        },
      ],
    });
    if (!second) throw new Error("expected live");
    const s2 = mergeRecentSeries(s1, second);
    // 100 and 100.2 are older than 165 - 60 = 105 -> pruned
    expect(s2.get(1)?.map((pt) => pt.ts)).toEqual([165]);
  });

  it("caps visible thread chips and deduplicates spans newest-first", () => {
    const threads = Array.from({ length: 11 }, (_, i) => ({
      tid: 500 + i,
      spans: 10 - i,
      drops: 0,
      age_s: 0.1,
    }));
    const capped = visibleThreads(threads, 8);
    expect(capped.shown).toHaveLength(8);
    expect(capped.extra).toBe(3);

    const spans = dedupeSpans([
      {
        ts: 1,
        stage_id: 1,
        stage_name: "a",
        msg_id: "1",
        wait_ns: 0,
        svc_ns: 10,
        drop_reason: 0,
        tid: 10,
        flags: 0,
      },
      {
        ts: 2,
        stage_id: 1,
        stage_name: "a",
        msg_id: "2",
        wait_ns: 0,
        svc_ns: 20,
        drop_reason: 0,
        tid: 10,
        flags: 0,
      },
    ]);
    expect(spans.map((s) => s.msg_id)).toEqual(["2", "1"]);

    // Distinct same-tick spans sharing (stage_id, msg_id, tid) with different
    // drop reasons or timings must both be preserved.
    const sameTick = dedupeSpans([
      {
        ts: 100.2,
        stage_id: 5,
        stage_name: "sender",
        msg_id: "0",
        wait_ns: 100,
        svc_ns: 200,
        drop_reason: 401,
        tid: 201,
        flags: SPAN_FLAG_DROPPED,
      },
      {
        ts: 100.2,
        stage_id: 5,
        stage_name: "sender",
        msg_id: "0",
        wait_ns: 100,
        svc_ns: 350,
        drop_reason: 403,
        tid: 201,
        flags: SPAN_FLAG_DROPPED,
      },
    ]);
    expect(sameTick).toHaveLength(2);
    expect(sameTick.map((s) => s.drop_reason).sort()).toEqual([401, 403]);
  });
});
