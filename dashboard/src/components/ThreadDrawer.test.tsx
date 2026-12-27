import { HELP_DELAY } from "../help/createHelpTimer";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { LiveResponse, Thread } from "../api/types";
import { emptySeries, ingest } from "../lib/series";
import type { SelectedThread } from "../lib/threadView";
import { view as liveView } from "../lib/test-fixtures";
import { ThreadDrawer } from "./ThreadDrawer";
import { HelpGuideProvider } from "../help/HelpGuide";

const one: Thread = {
  tid: 7,
  name: "worker-7",
  generation: 1,
  state: "sleep",
  cpu_pct: 0,
  last_sample: 1000,
};
const two: Thread = { ...one, tid: 8, name: "worker-8" };
const selected = (thread: Thread): SelectedThread => ({
  session: "s",
  tid: thread.tid,
  generation: thread.generation,
  name: thread.name,
});
const live = liveView({ threads: [one, two] });
const close = vi.fn();
function Drawer({
  thread,
  view = live,
  recorded = false,
}: {
  thread: SelectedThread | null;
  view?: LiveResponse;
  recorded?: boolean;
}) {
  return (
    <ThreadDrawer
      view={view}
      recorded={recorded}
      series={emptySeries}
      selected={thread}
      now={1000}
      onClose={close}
    />
  );
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  close.mockClear();
});
const emptyHistory = () => Response.json({ rows: [], truncated: false });

// Old tests 356 and 378: ranges persist across close and another thread.
test("the custom history interval and open table survive closing and changing threads", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(emptyHistory()));
  vi.stubGlobal("fetch", fetcher);
  const { rerender } = render(<Drawer thread={selected(one)} />);
  await screen.findByText(/0 summaries/);
  expect(
    document.querySelector('[data-range="3600"]')?.getAttribute("aria-pressed"),
  ).toBe("true");
  const from = screen.getByLabelText<HTMLInputElement>("From"),
    to = screen.getByLabelText<HTMLInputElement>("To");
  const range = ["2026-10-23T10:00", "2026-10-23T10:15"];
  fireEvent.change(from, { target: { value: range[0] } });
  fireEvent.change(to, { target: { value: range[1] } });
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await screen.findByText(/2026-10-23 10:00/);
  const table = document.querySelector<HTMLDetailsElement>("#history details");
  if (!table) throw new Error("Missing history table");
  table.open = true;
  rerender(<Drawer thread={null} />);
  rerender(<Drawer thread={selected(two)} />);
  const lastQuery = () => {
    const input = fetcher.mock.calls.at(-1)?.[0];
    if (typeof input !== "string") throw new Error("Missing history URL");
    return new URL(input, "http://test").searchParams;
  };
  await waitFor(() => {
    expect(lastQuery().get("tid")).toBe("8");
  });
  expect([from.value, to.value]).toEqual(range);
  expect(table.open).toBe(true);
  const query = lastQuery();
  expect(query.get("start")).toBe(
    String(new Date(range[0] ?? "").getTime() / 1000),
  );
  expect(query.get("end")).toBe(
    String(new Date(range[1] ?? "").getTime() / 1000),
  );
  expect(
    [...document.querySelectorAll("[data-range]")].every(
      (button) => button.getAttribute("aria-pressed") === "false",
    ),
  ).toBe(true);
});

test("a 15 min preset replaces a custom history range and survives another thread", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(emptyHistory()));
  vi.stubGlobal("fetch", fetcher);
  const { rerender } = render(<Drawer thread={selected(one)} />);
  await screen.findByText(/0 summaries/);
  fireEvent.change(screen.getByLabelText("From"), {
    target: { value: "2026-10-23T10:00" },
  });
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2026-10-23T11:00" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await screen.findByText(/2026-10-23 10:00/);
  fireEvent.click(screen.getByRole("button", { name: "15 min" }));
  rerender(<Drawer thread={null} />);
  rerender(<Drawer thread={selected(two)} />);
  await waitFor(() => {
    const urls = fetcher.mock.calls
      .map(([input]) => (typeof input === "string" ? input : ""))
      .filter((url) => url.startsWith("/api/history?"));
    const query = new URL(urls.at(-1) ?? "", "http://test").searchParams;
    expect(query.get("tid")).toBe("8");
    expect(Number(query.get("end")) - Number(query.get("start"))).toBe(900);
  });
  expect(
    document.querySelector('[data-range="900"]')?.getAttribute("aria-pressed"),
  ).toBe("true");
});

test("returning from a recording restores the live custom history interval", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(emptyHistory())),
  );
  const { rerender } = render(<Drawer thread={selected(one)} />);
  await screen.findByText(/0 summaries/);
  const from = screen.getByLabelText<HTMLInputElement>("From");
  const to = screen.getByLabelText<HTMLInputElement>("To");
  fireEvent.change(from, { target: { value: "2026-10-23T10:00" } });
  fireEvent.change(to, { target: { value: "2026-10-23T11:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  rerender(<Drawer thread={null} recorded />);
  rerender(<Drawer thread={selected(one)} recorded />);
  fireEvent.click(screen.getByRole("button", { name: "15 min" }));
  rerender(<Drawer thread={null} />);
  rerender(<Drawer thread={selected(one)} />);
  expect([from.value, to.value]).toEqual([
    "2026-10-23T10:00",
    "2026-10-23T11:00",
  ]);
  expect(
    screen.getByRole("button", { name: "15 min" }).getAttribute("aria-pressed"),
  ).toBe("false");
  await screen.findByText(/2026-10-23 10:00/);
});

test("Escape closes drawer help before it closes the drawer", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(emptyHistory())),
  );
  render(
    <HelpGuideProvider>
      <Drawer thread={selected(one)} />
    </HelpGuideProvider>,
  );
  await screen.findByText(/0 summaries/);
  const historyHelp = document.querySelector<HTMLElement>(
    "#drawer [data-help='thread']",
  );
  if (!historyHelp) throw new Error("Missing history help");
  fireEvent.click(
    within(historyHelp).getByRole("button", { name: /^Explain / }),
  );
  expect(document.getElementById("help-guide")).not.toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.getElementById("help-guide")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

test("a late response for another thread cannot replace the current history", async () => {
  const pending: {
    resolve: (value: Response) => void;
    signal: AbortSignal | null | undefined;
  }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(
      (_, options) =>
        new Promise((resolve) => {
          pending.push({ resolve, signal: options?.signal });
        }),
    ),
  );
  const { rerender } = render(<Drawer thread={selected(one)} />);
  rerender(<Drawer thread={selected(two)} />);
  expect(pending[0]?.signal?.aborted).toBe(true);
  await act(async () => {
    pending[1]?.resolve(emptyHistory());
    await Promise.resolve();
  });
  expect(screen.getByText(/0 summaries/)).toBeDefined();
  await act(async () => {
    pending[0]?.resolve(Response.json({ rows: [], truncated: true }));
    await Promise.resolve();
  });
  expect(screen.queryByText(/First 2,000/)).toBeNull();
  expect(screen.getByText(/0 summaries/)).toBeDefined();
});

// Old test 2515: the watch line uses the latest sample, including stale data.
test("the drawer explains watched thread activity and rejects reused thread identity", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(emptyHistory())),
  );
  const watched = { ...one, wake_ms: 500, last_ran: 990 };
  const { rerender } = render(
    <Drawer thread={selected(one)} view={liveView({ threads: [watched] })} />,
  );
  expect(
    screen.getByText(/Watched: wakes at least every 500 ms/).textContent,
  ).toContain("overdue");
  rerender(
    <Drawer
      thread={selected(one)}
      view={liveView({ threads: [{ ...watched, stale: true }] })}
    />,
  );
  expect(screen.getByText(/Watched:/).textContent).not.toContain("overdue");
  rerender(
    <Drawer
      thread={selected(one)}
      view={liveView({ threads: [{ ...watched, generation: 2 }] })}
    />,
  );
  expect(screen.getByText(/This thread is no longer reported/)).toBeDefined();
  expect(screen.queryByText(/Watched:/)).toBeNull();
  const helpClose = document.querySelector<HTMLButtonElement>(
    ".help-card .help-close",
  );
  if (helpClose) fireEvent.click(helpClose);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  await screen.findByText(/0 summaries/);
});

test("stored history cells keep their metric help and distinguish read from write", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          rows: [
            {
              ts: 990,
              cpu_pct: 10,
              run_delay_pct: 0,
              read_bps: 1024,
              write_bps: 2048,
              samples: 20,
              expected_samples: 20,
              valid: true,
              sample_counts: { futex: 10, running: 10 },
            },
            {
              ts: 1000,
              cpu_pct: 20,
              run_delay_pct: 0,
              read_bps: 2048,
              write_bps: 4096,
              samples: 20,
              expected_samples: 20,
              valid: true,
              sample_counts: { running: 20 },
            },
          ],
          truncated: false,
        }),
      ),
    ),
  );
  render(<Drawer thread={selected(one)} />);
  await screen.findByText(/2 summaries/);
  expect(document.querySelector("#history-cpu svg polygon")).not.toBeNull();
  expect(document.querySelector("#history-states svg polygon")).not.toBeNull();
  expect(document.querySelector("#legend")?.textContent).toContain(
    "Futex wait",
  );
  const table = document.querySelector<HTMLDetailsElement>("#history details");
  if (!table) throw new Error("Missing table");
  table.open = true;
  const cells = table.querySelectorAll("tbody td");
  vi.useFakeTimers();
  try {
    const read = cells[10],
      write = cells[11];
    if (!read || !write) throw new Error("Missing I/O cells");
    fireEvent.mouseMove(read, { clientX: 10, clientY: 10 });
    act(() => {
      vi.advanceTimersByTime(HELP_DELAY);
    });
    expect(
      screen.getByRole("dialog", { name: "Disk & syscall I/O" }).textContent,
    ).toContain("2.0 KB");
    fireEvent.mouseMove(write, { clientX: 20, clientY: 10 });
    act(() => {
      vi.advanceTimersByTime(HELP_DELAY);
    });
    const card = screen.getByRole("dialog", { name: "Disk & syscall I/O" });
    expect(card.textContent).toContain("4.0 KB");
    expect(card.textContent).toContain("Write/s");
    expect(card.textContent).not.toContain("2.0 KB");
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ["replacement", 1],
  ["s", 2],
] as const)(
  "drawer CPU cannot use a reused TID from session %s generation %s",
  async (session, generation) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(emptyHistory())),
    );
    const current = liveView({
      health: { ...live.health, session },
      threads: [{ ...one, generation, last_sample: 2000, cpu_pct: 90 }],
    });
    const next = {
      ...current,
      threads: [
        {
          ...current.threads[0],
          tid: one.tid,
          name: one.name,
          last_sample: 2001,
        },
      ],
    };
    const series = ingest(ingest(emptySeries, current), next);
    const page = render(
      <ThreadDrawer
        view={next}
        series={series}
        selected={selected(one)}
        now={2001}
        onClose={close}
      />,
    );
    expect(document.querySelector("#drawer-live svg")).toBeNull();
    expect(screen.getByText(/This thread is no longer reported/)).toBeDefined();
    page.rerender(
      <ThreadDrawer
        view={next}
        series={series}
        selected={{ ...selected(one), session, generation }}
        now={2001}
        onClose={close}
      />,
    );
    expect(document.querySelector("#drawer-live svg")).not.toBeNull();
    await screen.findByText(/0 summaries/);
  },
);

test("pinning CPU isolates drawer history, then rejoining restores the shared range", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(emptyHistory()));
  vi.stubGlobal("fetch", fetcher);
  render(<Drawer thread={selected(one)} />);
  await screen.findByText(/0 summaries/);
  fireEvent.click(screen.getByRole("button", { name: "15 min" }));
  await screen.findByText(/0 summaries/);
  fireEvent.click(screen.getByRole("button", { name: "Pin CPU" }));
  fireEvent.click(screen.getByRole("button", { name: "Zoom in for CPU" }));
  const start = (id: string) =>
    document
      .querySelector('[data-graph^="history-' + id + '-"]')
      ?.getAttribute("data-start");
  expect(start("cpu")).toBe("550");
  expect(start("delay")).toBe("100");
  expect(fetcher.mock.calls.at(-1)?.[0]).toContain("start=550");
  fireEvent.click(screen.getByRole("button", { name: "Rejoin CPU" }));
  expect(start("cpu")).toBe("100");
  await act(async () => {
    await Promise.resolve();
  });
});

test("drawer shows user/sys CPU split and plain-English wchan hints without guessing unknown symbols", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          rows: [
            {
              ts: 990,
              cpu_pct: 50,
              user_pct: 35,
              system_pct: 15,
              run_delay_pct: 0,
              read_bps: 0,
              write_bps: 0,
              samples: 20,
              expected_samples: 20,
              valid: 1,
              sample_counts: { running: 20 },
            },
          ],
          truncated: false,
        }),
      ),
    ),
  );
  const known: Thread = {
    ...one,
    state: "futex",
    wchan: "futex_wait_queue",
    cpu_pct: 50,
    user_pct: 35,
    system_pct: 15,
  };
  const { rerender } = render(
    <Drawer thread={selected(known)} view={liveView({ threads: [known] })} />,
  );
  await screen.findByText(/1 summaries/);
  expect(document.getElementById("drawer-state")?.textContent).toContain(
    "futex_wait_queue",
  );
  expect(document.getElementById("drawer-state")?.textContent).toContain(
    "Waiting on a futex",
  );
  expect(document.getElementById("drawer-tiles")?.textContent).toContain(
    "user 35.0% · sys 15.0%",
  );
  expect(document.getElementById("history-rows")?.textContent).toContain(
    "user 35.0% · sys 15.0%",
  );

  const unknown: Thread = { ...known, wchan: "mystery_vendor_wait" };
  rerender(
    <Drawer
      thread={selected(unknown)}
      view={liveView({ threads: [unknown] })}
    />,
  );
  expect(document.getElementById("drawer-state")?.textContent).toContain(
    "mystery_vendor_wait",
  );
  expect(document.querySelector("#drawer-state .wchan-hint")).toBeNull();
});
