import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HelpGuideProvider } from "../help/HelpGuide";
import { GraphTime, useGraphTime } from "../hooks/graphTime";
import { usePipeline } from "../hooks/usePipeline";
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
