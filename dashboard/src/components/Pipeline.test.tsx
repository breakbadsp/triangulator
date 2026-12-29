import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "../api/types";
import { HelpGuideProvider } from "../help/HelpGuide";
import { GraphTime, useGraphTime } from "../hooks/graphTime";
import { usePipeline } from "../hooks/usePipeline";
import { usePipelineLive } from "../hooks/usePipelineLive";
import { Pipeline } from "./Pipeline";

const NOW = 1_700_000_300;
const times = (max_ns: number, count = 100) => ({
  count,
  p50_ns: 9_000,
  p99_ns: 30_000,
  max_ns,
  mean_ns: 12_000,
  buckets: [count - 1, 1],
});
const stage = (id: number, name: string, sla_ns: number, max: number) => ({
  id,
  parent_id: 0,
  is_substage: false,
  name,
  sla_ns,
  queue_capacity: sla_ns ? 64 : 0,
  exited: 9_600,
  max_queue_depth: 39,
  sla_breaches: 2,
  wait: times(sla_ns ? 90e6 : 0, sla_ns ? 100 : 0),
  svc: times(max),
});
const point = (stage_id: number, ts: number, svc: number) => ({
  ts,
  stage_id,
  rate_hz: 200,
  max_queue_depth: 39,
  wait_max_ns: svc === 126e6 ? 90e6 : 0,
  svc_max_ns: svc,
});
const HISTORY = {
  available: true,
  bucket_s: 1,
  ring_drops: 0,
  bucket_edges: [
    { lo_ns: 0, hi_ns: 1e4 },
    { lo_ns: 1e8, hi_ns: 2e8 },
  ],
  stages: [stage(3, "wal_log", 5e6, 126e6), stage(9, "disk_sync", 0, 389e6)],
  series: [
    point(3, NOW - 100, 126e6),
    point(9, NOW - 100, 389e6),
    point(3, NOW - 50, 9_000),
  ],
};
const SPANS = {
  base_ns: `${String(NOW - 100)}000000000`,
  truncated: false,
  spans: [
    { stage_id: 3, msg_id: "31178", start_ns: 5e8, wait_ns: 0, svc_ns: 126e6 },
    { stage_id: 9, msg_id: "5", start_ns: 4.99e8, wait_ns: 0, svc_ns: 389e6 },
  ],
};

/** `around` is the reply for one moment. Null makes that read fail. */
let replies: { history: unknown; spans: unknown; around?: unknown };
const asked: URL[] = [];

function Page({
  available = true,
  ended = false,
}: {
  readonly available?: boolean;
  readonly ended?: boolean;
}) {
  const time = useGraphTime({
    now: NOW,
    span: 300,
    buffer: [],
    replay: false,
    recorded: false,
    resume: () => undefined,
  });
  return (
    <HelpGuideProvider>
      <GraphTime value={time}>
        <Pipeline
          available={available}
          context="x"
          state={usePipeline(available, time, ended)}
        />
      </GraphTime>
    </HelpGuideProvider>
  );
}

describe("Pipeline", () => {
  beforeEach(() => {
    replies = { history: HISTORY, spans: SPANS };
    asked.length = 0;
    vi.stubGlobal("fetch", (path: string) => {
      const url = new URL(path, "http://test");
      asked.push(url);
      const ask = url.searchParams;
      const one = Number(ask.get("end")) - Number(ask.get("start")) < 60;
      if (one && replies.around === null)
        return Promise.reject(new Error("offline"));
      const body = url.pathname.endsWith("/history")
        ? replies.history
        : one && replies.around
          ? replies.around
          : replies.spans;
      return Promise.resolve(new Response(JSON.stringify(body)));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is absent and reads nothing without pipeline data", () => {
    const { container } = render(<Page available={false} />);
    expect(container.querySelector("#pipeline")).toBeNull();
    expect(asked).toEqual([]);
  });

  it("opens on the worst stall, with what else ran", async () => {
    render(<Page />);
    expect(
      await screen.findByRole("heading", {
        name: /^1 stall: a message took 126 ms in wal_log at /,
      }),
    ).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("1 stall");
    expect(screen.getByText(/^At least 1 of 9,600 messages/)).toBeDefined();
    const moment = screen.getByRole("region", { name: /^Moment at/ });
    expect(moment.textContent).toContain(
      "wal_log worked on message #31178 for",
    );
    expect(moment.textContent).toContain("Up to 39 messages were in its queue");
    expect(moment.textContent).toContain(
      "disk_sync ran during all of it: 389 ms, usually 9 µs, begun 1 ms before. This shows the same time, not the cause.",
    );
    expect(within(moment).getByTitle(/^Message 31178: waited 0/)).toBeDefined();
  });

  it("marks only the delays over the allowance", async () => {
    const { container } = render(<Page />);
    await screen.findByRole("status");
    const levels = [...container.querySelectorAll(".pl-bar")].map((bar) =>
      bar.getAttribute("data-level"),
    );
    expect(levels).toEqual(["stall", "normal", "background"]);
  });

  it("shows the second that the reader clicks", async () => {
    const { container } = render(<Page />);
    await screen.findByRole("slider");
    const plot = container.querySelector(".pl-canvas");
    if (!plot) throw new Error("no lanes");
    fireEvent.pointerDown(plot, { button: 0, clientX: 0 });
    fireEvent.pointerUp(plot, { button: 0, clientX: 0 });
    expect(screen.getByText(/No single messages are stored/)).toBeDefined();
    // The whole range is here already.
    expect(asked).toHaveLength(2);
  });

  it("names the work that a message waited for", async () => {
    replies.history = {
      ...HISTORY,
      series: [{ ...point(3, NOW - 100, 30e6), wait_max_ns: 44e6 }],
    };
    replies.spans = {
      ...SPANS,
      spans: [
        { stage_id: 3, msg_id: "7", start_ns: 5e8, wait_ns: 14e6, svc_ns: 3e7 },
        { stage_id: 3, msg_id: "8", start_ns: 5e8, wait_ns: 44e6, svc_ns: 1e3 },
      ],
    };
    render(<Page />);
    expect(
      (await screen.findByRole("region", { name: /^Moment/ })).textContent,
    ).toMatch(
      /Message #8 waited 44 ms for wal_log\..* worked on message #7 for 30 ms\./,
    );
  });

  it("shows a stage that is stuck, not an old stall", async () => {
    const held = (ts: number) => ({ ...point(3, ts, 0), rate_hz: 0 });
    replies.history = {
      ...HISTORY,
      series: [
        point(3, NOW - 100, 126e6),
        ...[NOW - 3, NOW - 2, NOW - 1].map(held),
      ],
    };
    const { container } = render(<Page />);
    expect(
      await screen.findByRole("heading", { name: /^Stuck now: wal_log/ }),
    ).toBeDefined();
    expect(container.querySelectorAll('[data-level="held"]')).toHaveLength(3);
    expect(screen.queryByRole("region", { name: /^Moment/ })).toBeNull();
  });

  it("does not say that a dead process is stuck now", async () => {
    const held = (ts: number) => ({ ...point(3, ts, 0), rate_hz: 0 });
    replies.history = {
      ...HISTORY,
      series: [NOW - 3, NOW - 2, NOW - 1].map(held),
    };
    render(<Page ended />);
    expect(
      await screen.findByRole("heading", {
        name: /^wal_log was stuck when the data ended at/,
      }),
    ).toBeDefined();
    expect(screen.queryByText(/Stuck now/)).toBeNull();
  });

  it("keeps long work that ended after the second list", async () => {
    // The disk sync is in the reply for the range, not in the one around it.
    replies.spans = { ...SPANS, truncated: true };
    replies.around = { ...SPANS, spans: [SPANS.spans[0]] };
    render(<Page />);
    await screen.findByRole("slider");
    await vi.waitFor(() => {
      expect(asked).toHaveLength(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      screen.getByText(/ran during all of it/, { selector: "li" }),
    ).toBeDefined();
    expect(screen.queryByText(/No background work|can be missing/)).toBeNull();
  });

  it("moves through time with the keyboard", async () => {
    render(<Page />);
    const slider = await screen.findByRole("slider");
    const text = () => slider.getAttribute("aria-valuetext");
    expect(text()).toMatch(/stall of 126 ms in wal_log$/);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(text()).toMatch(/longest delay 0$/);
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(text()).toMatch(/stall of 126 ms in wal_log$/);
  });

  it("reads the stall again when the range has too many messages", async () => {
    // The reply for the range leaves out the short work beside the stall.
    const [stalled] = SPANS.spans;
    replies.spans = { ...SPANS, truncated: true, spans: [stalled] };
    replies.around = SPANS;
    render(<Page />);
    expect(
      await screen.findByText(/ran during all of it/, { selector: "li" }),
    ).toBeDefined();
    const { searchParams } = asked.at(-1) ?? new URL("http://test");
    // From 2 s and the length of the stall before it, to 2 s after it.
    expect(Number(searchParams.get("start"))).toBeCloseTo(NOW - 102.126);
    expect(Number(searchParams.get("end"))).toBe(NOW - 97);
  });

  it("claims nothing about background work when the second list is cut too", async () => {
    replies.spans = { ...SPANS, truncated: true, spans: [SPANS.spans[0]] };
    replies.around = replies.spans;
    render(<Page />);
    expect(await screen.findByText(/can be missing here/)).toBeDefined();
    expect(screen.queryByText(/No background work/)).toBeNull();
  });

  it("keeps the messages it has when the second read fails", async () => {
    replies.spans = { ...SPANS, truncated: true };
    replies.around = null;
    render(<Page />);
    await screen.findByRole("slider");
    await vi.waitFor(() => {
      expect(asked).toHaveLength(3);
    });
    await Promise.resolve();
    expect(screen.getByTitle(/^Message 31178/)).toBeDefined();
    expect(screen.queryByText(/No single messages/)).toBeNull();
  });

  it("lists the longest stalls first and the others on request", async () => {
    const series = [1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
      point(3, NOW - 200 + n * 10, (20 + n) * 1e6),
    );
    replies.history = { ...HISTORY, series };
    render(<Page />);
    const list = await screen.findByRole("group", { name: /^Stalls/ });
    const names = () =>
      within(list)
        .getAllByRole("button")
        .map((button) => /^\d+ ms|^Show.*/.exec(button.textContent)?.[0]);
    expect(names()).toEqual([
      ...["28 ms", "27 ms", "26 ms", "25 ms", "24 ms", "23 ms"],
      "Show all 8",
    ]);
    fireEvent.click(within(list).getByRole("button", { name: "Show all 8" }));
    expect(names()).toHaveLength(9);
  });

  it("offers a longer range when this one is empty", async () => {
    replies.history = { available: false };
    render(<Page />);
    expect(await screen.findByText(/^No messages in the 5 min/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Look at 1 hour" }));
    await vi.waitFor(() => {
      const last = asked.at(-1)?.searchParams;
      expect(Number(last?.get("end")) - Number(last?.get("start"))).toBe(3600);
    });
  });

  it("says that lost events make the times incomplete", async () => {
    replies.history = { ...HISTORY, ring_drops: 12 };
    render(<Page />);
    expect(await screen.findByText(/^12 events were lost/)).toBeDefined();
  });
});

const LIVE_PAYLOAD = {
  available: true,
  pipeline_name: "oms_live",
  session: "77",
  pid: 4444,
  updated: NOW - 1,
  stale: false,
  ring_drops: 0,
  stages: [
    {
      id: 1,
      parent_id: 0,
      is_substage: false,
      name: "receiver",
      sla_ns: 100_000,
      queue_capacity: 0,
      rate_hz: 1200,
      rate_1s_hz: 1200,
      drop_rate_1s_hz: 0,
      timed_1s: 120,
      done_1s: 120,
      in_service: 1,
      util_rho: 0.2,
      peak_3s_svc_p999_ns: 30_000,
      threads: [{ tid: 501, spans: 10, drops: 0, age_s: 0.1 }],
      recent: {
        ts: [NOW - 0.4, NOW - 0.2],
        rate_hz: [1100, 1200],
        queue_depth: [0, 0],
        svc_p50_ns: [8_000, 9_000],
        svc_p99_ns: [22_000, 24_000],
      },
    },
    {
      id: 2,
      parent_id: 0,
      is_substage: false,
      name: "sender",
      sla_ns: 200_000,
      queue_capacity: 256,
      queue_depth: 12,
      peak_3s_queue_depth: 48,
      dropped: 14,
      rate_hz: 1100,
      rate_1s_hz: 1100,
      drop_rate_1s_hz: 25,
      timed_1s: 40,
      done_1s: 100,
      in_service: 2,
      util_rho: 0.65,
      peak_3s_sla_breach: true,
      peak_3s_wait_p999_ns: 80_000,
      peak_3s_svc_p999_ns: 310_000,
      threads: [
        { tid: 601, spans: 9, drops: 3, age_s: 0.2 },
        { tid: 602, spans: 4, drops: 0, age_s: 0.3 },
      ],
      recent: {
        ts: [NOW - 0.4, NOW - 0.2],
        rate_hz: [1000, 1100],
        queue_depth: [10, 12],
        svc_p50_ns: [15_000, 16_000],
        svc_p99_ns: [250_000, 280_000],
      },
    },
  ],
  tail_spans: [
    {
      ts: NOW - 0.2,
      stage_id: 2,
      stage_name: "sender",
      msg_id: "9007199254740999",
      wait_ns: 40_000,
      svc_ns: 310_000,
      drop_reason: 403,
      tid: 601,
      flags: 129,
    },
  ],
};

function LivePage({
  available = true,
  ended = false,
  samplerSilent = false,
  recorded = false,
  osThreads = [],
  onOpenThread,
}: {
  readonly available?: boolean;
  readonly ended?: boolean;
  readonly samplerSilent?: boolean;
  readonly recorded?: boolean;
  readonly osThreads?: readonly Thread[];
  readonly onOpenThread?: (thread: Thread) => void;
}) {
  const time = useGraphTime({
    now: NOW,
    span: 300,
    buffer: [],
    replay: false,
    recorded,
    resume: () => undefined,
  });
  const live = usePipelineLive(available, {
    paused: Boolean(time.linked || time.recorded),
    stopped: ended,
  });
  return (
    <HelpGuideProvider>
      <GraphTime value={time}>
        <Pipeline
          available={available}
          context="x"
          state={usePipeline(available, time, ended)}
          live={live}
          osThreads={osThreads}
          onOpenThread={onOpenThread}
          samplerSilent={samplerSilent}
          ended={ended}
          now={NOW}
        />
      </GraphTime>
    </HelpGuideProvider>
  );
}

describe("PipelineLivePanel", () => {
  let liveBody: unknown;
  const liveAsked: string[] = [];

  beforeEach(() => {
    liveBody = LIVE_PAYLOAD;
    liveAsked.length = 0;
    vi.stubGlobal("fetch", (path: string) => {
      const url = new URL(path, "http://test");
      liveAsked.push(url.pathname);
      const body = url.pathname.endsWith("/live")
        ? liveBody
        : url.pathname.endsWith("/history")
          ? HISTORY
          : SPANS;
      return Promise.resolve(new Response(JSON.stringify(body)));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows live stages, fan-out untimed warning, drop reasons, and opens ThreadDrawer on chip click", async () => {
    const opened: Thread[] = [];
    const senderThread: Thread = {
      tid: 601,
      name: "sender-0",
      cpu_pct: 42,
      state: "Running",
    };
    render(
      <LivePage
        osThreads={[senderThread]}
        onOpenThread={(thread) => {
          opened.push(thread);
        }}
      />,
    );
    const liveCard = await screen.findByLabelText("Live pipeline");
    expect(within(liveCard).getByText("oms_live")).toBeDefined();
    expect(
      within(liveCard).getByText(/Only 40% of completions timed/),
    ).toBeDefined();
    expect(within(liveCard).getByText(/r403×1/)).toBeDefined();

    // Clicking the matched sender thread chip opens ThreadDrawer
    const chip = within(liveCard).getByRole("button", {
      name: /sender-0 \(601\)/,
    });
    fireEvent.click(chip);
    expect(opened).toEqual([senderThread]);

    // Unmatched thread renders as non-interactive text, not a button
    expect(within(liveCard).getByText("tid 602")).toBeDefined();

    // Clicking a span's msg_id filters the live span stream
    fireEvent.click(
      within(liveCard).getByRole("button", { name: "#9007199254740999" }),
    );
    expect(
      within(liveCard).getByRole("button", {
        name: /Message #9007199254740999 · Clear filter/,
      }),
    ).toBeDefined();
  });

  it("shows Live paused bar in recorded/historical mode without polling /api/pipeline/live", async () => {
    render(<LivePage recorded />);
    await screen.findByRole("heading", { name: /^1 stall:/ });
    expect(screen.getByText(/Live paused — viewing/)).toBeDefined();
    expect(liveAsked.filter((p) => p.endsWith("/live"))).toEqual([]);
  });

  it("freezes and labels stale live snapshots", async () => {
    liveBody = { ...LIVE_PAYLOAD, stale: true, updated: NOW - 12 };
    render(<LivePage />);
    const liveCard = await screen.findByLabelText("Live pipeline");
    expect(liveCard.getAttribute("data-frozen")).toBe("true");
    expect(within(liveCard).getAllByText(/No data for 12s since/)).toBeTruthy();
  });

  it("resets sparklines and span filter on session change, pauses spans on hover, and halts polling when stopped", async () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<LivePage />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const liveCard = screen.getByLabelText("Live pipeline");
      // Initial session "77" has 2 recent ticks -> sparklines rendered.
      expect(
        within(liveCard).getByLabelText("Live 60s trends for receiver"),
      ).toBeDefined();

      // Hovering pauses the live span list across incoming polls.
      const spanHeading = within(liveCard).getByText("Recent slow spans");
      const spanSection = spanHeading.closest(".pl-live-spans");
      if (!spanSection) throw new Error("expected span section");
      fireEvent.mouseEnter(spanSection);
      expect(within(liveCard).getByText("(paused)")).toBeDefined();

      // Next poll adds a new span in the same session: hidden while hovered.
      liveBody = {
        ...LIVE_PAYLOAD,
        updated: NOW,
        tail_spans: [
          ...LIVE_PAYLOAD.tail_spans,
          {
            ts: NOW,
            stage_id: 2,
            stage_name: "sender",
            msg_id: "9007199254741000",
            wait_ns: 10_000,
            svc_ns: 50_000,
            drop_reason: 0,
            tid: 602,
            flags: 0,
          },
        ],
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      expect(
        within(liveCard).queryByRole("button", { name: "#9007199254741000" }),
      ).toBeNull();
      fireEvent.mouseLeave(spanSection);
      expect(
        within(liveCard).getByRole("button", { name: "#9007199254741000" }),
      ).toBeDefined();

      // Apply a msg_id filter, then switch to a new session "78" with only 1 tick.
      fireEvent.click(
        within(liveCard).getByRole("button", { name: "#9007199254741000" }),
      );
      expect(
        within(liveCard).getByRole("button", {
          name: /Message #9007199254741000 · Clear filter/,
        }),
      ).toBeDefined();

      liveBody = {
        ...LIVE_PAYLOAD,
        session: "78",
        updated: NOW + 1,
        stages: LIVE_PAYLOAD.stages.map((s) => ({
          ...s,
          recent: {
            ts: [NOW + 1],
            rate_hz: [500],
            queue_depth: [0],
            svc_p50_ns: [5000],
            svc_p99_ns: [10000],
          },
        })),
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      // Sparkline buffer reset (< 2 ticks in new session) and span filter cleared.
      expect(
        within(liveCard).queryByLabelText("Live 60s trends for receiver"),
      ).toBeNull();
      expect(
        within(liveCard).queryByRole("button", { name: /Clear filter/ }),
      ).toBeNull();

      // Transitioning to stopped freezes the last view and halts /live polling.
      rerender(<LivePage ended />);
      await act(async () => {
        await Promise.resolve();
      });
      const livePollsBefore = liveAsked.filter((p) =>
        p.endsWith("/live"),
      ).length;
      expect(liveCard.getAttribute("data-frozen")).toBe("true");
      expect(within(liveCard).getAllByText(/Stopped at /)).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3500);
      });
      const livePollsAfter = liveAsked.filter((p) =>
        p.endsWith("/live"),
      ).length;
      expect(livePollsAfter).toBe(livePollsBefore);
    } finally {
      vi.useRealTimers();
    }
  });
});
