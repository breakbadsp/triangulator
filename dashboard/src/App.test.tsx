import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { helpTopics } from "./help/topics";
import type { LiveResponse, TargetsResponse } from "./api/types";

// The target name in the top bar, not the thread of the same name.
const topBar = { ignore: "script, style, #threads-section *" };
const targets: TargetsResponse = {
  targets: [
    {
      key: "host/worker",
      host: "host",
      id: "worker",
      pid: 42,
      status: "live",
      process: { command: "worker --serve" },
    },
  ],
};
const live: LiveResponse = {
  health: {
    pid: 42,
    last_seen: 100,
    sampler_silent: false,
    target_absent: false,
  },
  threads: [{ tid: 42, name: "worker" }],
};
// The overview reads the target list and every live view in one request.
const fleet = { list: targets, live: { "host/worker": live } };
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

test.each(["/", "/?target=host%2Fworker"])(
  "renders the shell at %s with only registered help topics",
  async (url) => {
    history.replaceState(null, "", url);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(
            input === "/api/fleet"
              ? fleet
              : typeof input === "string" && input.startsWith("/api/targets")
                ? targets
                : live,
          ),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<App />);
    if (url.includes("target")) {
      await screen.findByRole("option", {
        name: /host · worker/,
        hidden: true,
      });
      await screen.findByText("worker", topBar);
      expect(screen.getByText("PID 42 · Live")).toBeDefined();
      expect(
        fetchMock.mock.calls.some(
          (call) => call[0] === "/api/live?target=host%2Fworker",
        ),
      ).toBe(true);
    } else {
      await screen.findByRole("link", {
        name: /host · worker:.*Open its dashboard/,
      });
      expect(
        screen.queryByRole("combobox", { name: "Selected monitoring target" }),
      ).toBeNull();
      expect(screen.getByRole("heading", { name: "Targets" })).toBeDefined();
      expect(
        fetchMock.mock.calls.every(
          (call) =>
            call[0] === "/api/fleet" ||
            call[0] === "/api/targets/control" ||
            call[0] === "/api/version",
        ),
      ).toBe(true);
    }
    // Only the target page has sections to navigate.
    const sections = screen.queryByRole("navigation", { name: "Sections" });
    if (url.includes("target")) {
      expect(container.querySelector('[data-activity="idle"]')).not.toBeNull();
      const timeline = container.querySelector<HTMLElement>("#timeline");
      if (!timeline) throw Error("Missing Timeline");
      expect(container.querySelector("#overview")?.nextElementSibling).toBe(
        timeline,
      );
      const fold = timeline.querySelector("details");
      expect(fold?.open).toBe(false);
      fireEvent.click(within(timeline).getByText("Timeline"));
      expect(fold?.open).toBe(true);
      expect(
        screen.getByRole("button", { name: "Previous recording" }),
      ).toBeDefined();
      expect(localStorage.getItem("triangulator:fold:timeline")).toBe("open");
      if (!sections) throw Error("Missing section navigation");
      expect(
        within(sections)
          .getAllByRole("link")
          .slice(0, 2)
          .map((link) => link.textContent),
      ).toEqual(["Summary", "Timeline"]);

      expect(
        screen.getByRole("link", { name: "Summary" }).getAttribute("href"),
      ).toBe("#overview");
    } else expect(sections).toBeNull();
    const help = container.querySelectorAll<HTMLElement>("[data-help]");
    expect(help.length).toBeGreaterThan(0);
    for (const element of help)
      expect(Object.hasOwn(helpTopics, element.dataset.help ?? "")).toBe(true);
  },
);

test("restores and saves the theme under the existing key", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(input === "/api/fleet" ? fleet : targets),
        ),
      ),
  );
  localStorage.setItem("triangulator:theme", "dark");
  render(<App />);
  const theme = screen.getByRole<HTMLSelectElement>("combobox", {
    name: "Color theme",
  });
  expect(theme.value).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  fireEvent.change(theme, { target: { value: "light" } });
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(localStorage.getItem("triangulator:theme")).toBe("light");
  fireEvent.change(theme, { target: { value: "auto" } });
  expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  expect(localStorage.getItem("triangulator:theme")).toBe("auto");
  await screen.findByRole("link", {
    name: /host · worker:.*Open its dashboard/,
  });
});

test("reports poll failures and keeps the last target name", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  let failed = false;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      if (typeof input === "string" && input.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      return failed
        ? Promise.reject(new Error("Collector unavailable"))
        : Promise.resolve(Response.json(live));
    }),
  );
  render(<App />);
  await screen.findByText("worker", topBar);
  failed = true;
  await waitFor(
    () => {
      // The socket panel has its own status badge.
      expect(
        screen.getAllByRole("status").map((status) => status.textContent),
      ).toContain("⚠ Collector unavailable. Displayed data is stale.");
    },
    { timeout: 2500 },
  );
  expect(screen.getByText("worker", topBar)).toBeDefined();
});

test("uses a safe default when stored theme data is invalid", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(input === "/api/fleet" ? fleet : targets),
        ),
      ),
  );
  localStorage.setItem("triangulator:theme", "invalid");
  render(<App />);
  expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  expect(
    screen.getByRole<HTMLSelectElement>("combobox", { name: "Color theme" })
      .value,
  ).toBe("auto");
  await screen.findByRole("link", {
    name: /host · worker:.*Open its dashboard/,
  });
});

// The served page computes the Summary in the browser from /api/live.
test("the target page shows the Summary with a load average after two ticks", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  let tick = 100;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      if (typeof input === "string" && input.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      tick++;
      return Promise.resolve(
        Response.json({
          ...live,
          health: { ...live.health, session: "s", last_seen: tick },
          threads: [
            {
              tid: 42,
              generation: 1,
              name: "worker",
              last_sample: tick,
              cpu_pct: 100,
              run_delay_pct: 0,
              state: "running",
            },
          ],
        }),
      );
    }),
  );
  const { container } = render(<App />);
  expect(container.querySelector("section#overview")).not.toBeNull();
  await waitFor(
    () => {
      expect(document.getElementById("hero-load")?.textContent).toBe("1.00");
      expect(
        container.querySelectorAll("#chart-load svg polygon").length,
      ).toBeGreaterThan(0);
    },
    { timeout: 4000 },
  );
});

// Click handlers cannot know whether the navigation completes, and a page
// that stays gets no event. The caches therefore go on arrival at the target.
function stubLocation(search: string, assign = vi.fn()) {
  history.replaceState(null, "", `/${search}`);
  vi.stubGlobal("location", {
    assign,
    hash: "",
    pathname: "/",
    search,
  });
  return assign;
}
function chooseTarget(key: string) {
  const select = screen.getByRole("combobox", {
    name: "Selected monitoring target",
  });
  const option = document.createElement("option");
  option.value = key;
  select.append(option);
  fireEvent.change(select, { target: { value: key } });
}
const cachesOf = (target: string) =>
  ["buffer", "threads", "frozen"].map((name) =>
    sessionStorage.getItem(`triangulator:${name}:${target}`),
  );

test("a target switch clears the caches of both targets when the new page loads", () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise(() => undefined)),
  );
  for (const [key, value] of [
    ["triangulator:buffer:host-a/orders", "old"],
    ["triangulator:threads:host-b/billing", "old"],
    ["triangulator:frozen:host-b/billing", "old"],
    ["triangulator:buffer:host-c/gateway", "keep"],
  ] as const)
    sessionStorage.setItem(key, value);
  const assign = stubLocation("?target=host-a%2Forders");
  const first = render(<App />);
  chooseTarget("host-b/billing");
  expect(assign).toHaveBeenCalledWith("/?target=host-b%2Fbilling");
  dispatchEvent(new Event("pagehide"));
  first.unmount();
  expect(cachesOf("host-a/orders")[0]).toBe("old");
  stubLocation("?target=host-b%2Fbilling");
  render(<App />);
  expect(cachesOf("host-a/orders")).toEqual([null, null, null]);
  expect(cachesOf("host-b/billing")).toEqual([null, null, null]);
  expect(sessionStorage.getItem("triangulator:buffer:host-c/gateway")).toBe(
    "keep",
  );
  sessionStorage.clear();
});

test("a cancelled target switch keeps trends and the final view through a reload", () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise(() => undefined)),
  );
  for (const name of ["buffer", "threads", "frozen"])
    sessionStorage.setItem(`triangulator:${name}:host-a/orders`, "kept");
  const assign = stubLocation("?target=host-a%2Forders");
  const first = render(<App />);
  chooseTarget("host-b/billing");
  expect(assign).toHaveBeenCalled();
  // The user chose "Stay" at an unsaved-draft prompt, then reloads later.
  dispatchEvent(new Event("pagehide"));
  first.unmount();
  stubLocation("?target=host-a%2Forders");
  const reloaded = render(<App />);
  expect(cachesOf("host-a/orders")).toEqual(["kept", "kept", "kept"]);
  dispatchEvent(new Event("pagehide"));
  reloaded.unmount();
  // The reload consumed the stale intent: a later arrival at the old
  // destination does not forget this target.
  stubLocation("?target=host-b%2Fbilling");
  render(<App />);
  expect(cachesOf("host-a/orders")).toEqual(["kept", "kept", "kept"]);
  sessionStorage.clear();
});

test("a cancelled target switch followed by the overview keeps the target's trends", () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(() => new Promise(() => undefined)),
  );
  sessionStorage.setItem("triangulator:buffer:host-a/orders", "kept");
  stubLocation("?target=host-a%2Forders");
  const first = render(<App />);
  chooseTarget("host-b/billing");
  first.unmount();
  stubLocation("");
  render(<App />);
  expect(cachesOf("host-a/orders")[0]).toBe("kept");
  sessionStorage.clear();
});

test("the target page shows the last process exit that /api/live reports", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) =>
      Promise.resolve(
        Response.json(
          typeof input === "string" && input.startsWith("/api/targets")
            ? targets
            : {
                ...live,
                health: { ...live.health, session: "n", target_absent: true },
                threads: [],
                exit: {
                  pid: 42,
                  name: "worker",
                  ended_at: 100,
                  reason: "killed",
                  signal: 9,
                  signal_name: "SIGKILL",
                  next_session: "n",
                  kernel_log: "read",
                  messages: [],
                },
              },
        ),
      ),
    ),
  );
  render(<App />);
  expect(
    await screen.findByText("Killed by SIGKILL", {}, { timeout: 2000 }),
  ).toBeDefined();
  expect(
    document.querySelector("section#overview section#process-exit"),
  ).not.toBeNull();
});

test.each([
  [false, /^Stuck now: send/],
  [true, /^send was stuck when the data ended/],
])("a stuck stage with a silent sampler (%s)", async (silent, title) => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const reply = (path: string) => {
    if (path.startsWith("/api/targets")) return targets;
    if (path.startsWith("/api/pipeline/spans")) return { spans: [] };
    if (path.startsWith("/api/pipeline/history")) {
      const end = Number(new URL(path, "http://test").searchParams.get("end"));
      return {
        available: true,
        bucket_s: 1,
        stages: [{ id: 1, name: "send", sla_ns: 1e6, queue_capacity: 64 }],
        series: [5, 4, 3].map((ago) => ({
          ts: end - ago,
          stage_id: 1,
          rate_hz: 0,
          max_queue_depth: 9,
        })),
      };
    }
    return {
      ...live,
      pipeline_available: true,
      health: { ...live.health, sampler_silent: silent },
    };
  };
  vi.stubGlobal("fetch", (path: string) =>
    Promise.resolve(Response.json(reply(path))),
  );
  render(<App />);
  expect(
    await screen.findByRole("heading", { name: title }, { timeout: 2000 }),
  ).toBeDefined();
  const pair = document.querySelectorAll("#pipeline, #performance-profile");
  expect(Array.from(pair, (section) => section.id)).toEqual([
    "pipeline",
    "performance-profile",
  ]);
  let top = 200;
  for (const [i, section] of pair.entries()) {
    vi.spyOn(section, "getClientRects").mockReturnValue(
      Object.assign([new DOMRect()], { item: () => null }),
    );
    vi.spyOn(section, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, i === 0 ? -100 : top),
    );
  }
  for (const name of ["Pipeline", "Profile"]) {
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(
        screen.getByRole("link", { name }).getAttribute("aria-current"),
      ).toBe("location");
    });
    top = 0;
  }
});

// Old test 2950: the thread fragment must not discard the selected target.
test("a thread URL opens the drawer and closing it keeps the target query", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker#thread=42");
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(
            (typeof input === "string" ? input : "").startsWith("/api/targets")
              ? targets
              : (typeof input === "string" ? input : "").startsWith(
                    "/api/history",
                  )
                ? { rows: [], truncated: false }
                : live,
          ),
        ),
      ),
  );
  render(<App />);
  await waitFor(() => {
    expect(document.querySelector("#drawer.open")).not.toBeNull();
  });
  fireEvent.click(screen.getByRole("button", { name: "Close thread details" }));
  expect(location.search).toBe("?target=host%2Fworker");
  expect(location.hash).toBe("");
  expect(document.querySelector("#drawer.open")).toBeNull();
});

test.each(["table", "map"])(
  "a held %s thread opens history from its own session after a poll",
  async (surface) => {
    history.replaceState(null, "", "/?target=host%2Fworker");
    const thread = {
      tid: 42,
      generation: 1,
      name: "session A worker",
      state: "running",
      cpu_pct: 10,
      last_sample: 100,
    };
    let liveCalls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : "";
      if (url.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      if (url.startsWith("/api/history"))
        return Promise.resolve(Response.json({ rows: [], truncated: false }));
      // Only /api/live answers count as polls.
      if (url.startsWith("/api/watches") || url.startsWith("/api/version"))
        return Promise.resolve(Response.json({}, { status: 404 }));
      liveCalls++;
      return Promise.resolve(
        Response.json({
          ...live,
          health: {
            ...live.health,
            session: liveCalls === 1 ? "session-A" : "session-B",
          },
          threads: [
            liveCalls === 1 ? thread : { ...thread, name: "session B worker" },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    const row = await waitFor(() => {
      const item = document.querySelector<HTMLElement>(
        "#threads tr[data-tid='42']",
      );
      expect(item?.textContent).toContain("session A worker");
      return item as HTMLElement;
    });
    const tile = document.querySelector<HTMLElement>("#mosaic [data-tid='42']");
    if (!tile) throw new Error("Missing thread map tile");
    if (surface === "table") fireEvent.focus(row);
    else fireEvent.mouseEnter(tile);
    await waitFor(
      () => {
        expect(liveCalls).toBeGreaterThanOrEqual(2);
      },
      { timeout: 2500 },
    );
    await act(async () => {
      await Promise.resolve();
    });
    if (surface === "table")
      expect(row.textContent).toContain("session A worker");
    else expect(tile.getAttribute("aria-label")).toContain("session A worker");
    if (surface === "table") fireEvent.keyDown(row, { key: "Enter" });
    else fireEvent.click(tile);
    await waitFor(() => {
      const request = fetchMock.mock.calls
        .map(([input]) => (typeof input === "string" ? input : ""))
        .find((url) => url.startsWith("/api/history?"));
      expect(request).toBeDefined();
      expect(
        new URL(request ?? "", "http://test").searchParams.get("session"),
      ).toBe("session-A");
    });
    expect(document.getElementById("history-title")?.textContent).toBe(
      "session A worker",
    );
  },
);

test("a finding action filters the thread table", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const blocked: LiveResponse = {
    ...live,
    health: { ...live.health, session: "s" },
    threads: [
      {
        tid: 42,
        name: "blocked",
        state: "kernel",
        last_sample: 100,
        cpu_pct: 0,
      },
      {
        tid: 43,
        name: "running",
        state: "running",
        last_sample: 100,
        cpu_pct: 10,
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(
            (typeof input === "string" ? input : "").startsWith("/api/targets")
              ? targets
              : blocked,
          ),
        ),
      ),
  );
  render(<App />);
  const finding = await screen.findByText(/in uninterruptible/);
  const action = finding.closest<HTMLElement>("[data-action]");
  if (!action) throw new Error("Missing finding action");
  fireEvent.click(action);
  expect(
    [...document.querySelectorAll("#threads tr[data-tid]")].map((row) =>
      row.getAttribute("data-tid"),
    ),
  ).toEqual(["42"]);
});

// The Resources section: its own history poll, and the Summary findings use
// the same history and pressure scope.
const resourceLive = (extra: Partial<LiveResponse> = {}): LiveResponse => ({
  ...live,
  health: { ...live.health, session: "s" },
  threads: [{ tid: 42, name: "worker", last_sample: 100, cpu_pct: 1 }],
  resources: {
    available: true,
    session: "s",
    pid: 42,
    updated: 100,
    network: { tcp_timeouts: { delta: 0, per_s: 0, total: 4 } },
  },
  ...extra,
});
const span = (url: string) => {
  const query = new URL(url, "http://test").searchParams;
  return Number(query.get("end")) - Number(query.get("start"));
};
const timeouts = (delta: number) =>
  Response.json({
    rows: [{ ts: 1, pid: 42, elapsed_s: 1, tcp_timeouts_delta: delta }],
    bucket_s: 1,
    truncated: false,
    read_error: false,
  });

// Old test 558: range clicks refresh at once, but only one loop polls.
test("resource range changes keep one polling loop, with overlapping requests and failures", async () => {
  vi.useFakeTimers();
  try {
    history.replaceState(null, "", "/?target=host%2Fworker");
    const calls: {
      url: string;
      resolve: (response: Response) => void;
      reject: (error: Error) => void;
    }[] = [];
    let dayCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation((input) => {
        const url = typeof input === "string" ? input : "";
        if (url.startsWith("/api/targets"))
          return Promise.resolve(Response.json(targets));
        // The Memory use chips read 24 h in a separate, slower loop.
        if (url.startsWith("/api/resources") && span(url) === 86400) {
          dayCalls++;
          return Promise.resolve(timeouts(0));
        }
        if (url.startsWith("/api/resources"))
          return new Promise((resolve, reject) => {
            calls.push({ url, resolve, reject });
          });
        return Promise.resolve(Response.json(resourceLive()));
      }),
    );
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(calls.map((call) => span(call.url))).toEqual([900]);
    expect(calls[0]?.url).toContain("target=host%2Fworker");
    const range = within(
      screen.getByRole("group", { name: "Resource history range" }),
    );
    fireEvent.click(range.getByRole("button", { name: "1 h" }));
    fireEvent.click(range.getByRole("button", { name: "6 h" }));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(calls.map((call) => span(call.url))).toEqual([900, 3600, 21600]);
    // The answers arrive in reverse order; only the 6 h answer is shown.
    await act(async () => {
      calls[2]?.resolve(timeouts(7));
      calls[1]?.resolve(timeouts(99));
      calls[0]?.resolve(timeouts(55));
      await vi.advanceTimersByTimeAsync(10);
    });
    const inRange = () =>
      document.querySelector('#netstack tr[data-counter="tcp_timeouts"]')
        ?.children[2]?.textContent;
    expect(inRange()).toBe("7");
    await act(() => vi.advanceTimersByTimeAsync(4900));
    expect(calls).toHaveLength(3);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(calls.map((call) => span(call.url))).toEqual([
      900, 3600, 21600, 21600,
    ]);
    // A failed poll keeps the last good history and the single loop.
    await act(async () => {
      calls[3]?.reject(new Error("Collector unavailable"));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(inRange()).toBe("7");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(calls).toHaveLength(5);
    // A range change does not read the 24 h again; it polls each 60 s.
    expect(dayCalls).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

// The Memory use chips read their own 24 h query, so a range change must not
// empty them while a new read is on the way.
test("the Memory use chips keep their values when the range changes, also at 24 h", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : "";
      if (url.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      if (!url.startsWith("/api/resources"))
        return Promise.resolve(Response.json(resourceLive()));
      // RSS doubles every 4 h, so every chip is a rise.
      const seconds = span(url);
      const end = Number(new URL(url, "http://test").searchParams.get("end"));
      const rows = Array.from({ length: seconds / 60 + 1 }, (_, i) => {
        const age = seconds - i * 60;
        return {
          ts: Math.round(end - age),
          pid: 42,
          elapsed_s: 60,
          rss_bytes: Math.round(64 * 2 ** 20 * 2 ** ((86400 - age) / 14400)),
        };
      });
      return Promise.resolve(
        Response.json({
          rows,
          bucket_s: 60,
          truncated: false,
          read_error: false,
        }),
      );
    }),
  );
  render(<App />);
  const chips = () =>
    [...document.querySelectorAll("#rss-changes li")].map((li) =>
      li.textContent.replace(/\s+/g, " "),
    );
  await waitFor(() => {
    expect(chips().every((chip) => chip.includes("▲"))).toBe(true);
  });
  const settled = chips();
  const range = within(
    screen.getByRole("group", { name: "Memory history range" }),
  );
  // Read right after each click, before any new answer arrives.
  for (const label of ["24 h", "6 h", "1 h", "15 min", "24 h"]) {
    fireEvent.click(range.getByRole("button", { name: label }));
    expect(chips()).toEqual(settled);
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(chips()).toEqual(settled);
  }
});

test("the Summary findings use the Resources history and pressure scope", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const now = Date.now() / 1000;
  const view = resourceLive({
    threads: [
      {
        tid: 42,
        name: "worker",
        last_sample: 100,
        cpu_pct: 1,
        major_faults_per_s: 20,
      },
    ],
    memory: { available: true, pid: 42 },
    resources: {
      available: true,
      session: "s",
      pid: 42,
      updated: now,
      pressure: {
        cgroup: { memory: { some: { pct: 0 } } },
        host: { memory: { some: { pct: 10 } } },
      },
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : "";
      if (url.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      if (url.startsWith("/api/resources"))
        return Promise.resolve(
          Response.json({
            rows: Array.from({ length: 7 }, (_, index) => ({
              ts: now - 60 + index * 10,
              pid: 42,
              elapsed_s: 10,
              rss_bytes: (100 + index * 4) * 2 ** 20,
            })),
            bucket_s: 10,
            truncated: false,
            read_error: false,
          }),
        );
      return Promise.resolve(Response.json(view));
    }),
  );
  render(<App />);
  // The Memory map section lists the same memory findings; this is the Summary.
  const summary = () =>
    within(document.getElementById("overview") as HTMLElement);
  expect(
    await summary().findByText("Resident memory grows without a plateau"),
  ).toBeDefined();
  // The cgroup has no memory pressure; the host has 10%.
  expect(
    summary().queryByText(
      "Major page faults and memory pressure rise together",
    ),
  ).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Pressure scope" }), {
    target: { value: "host" },
  });
  expect(
    summary().getByText("Major page faults and memory pressure rise together"),
  ).toBeDefined();
});

test("selecting the Settings tab reads the watch rules again", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const rules = {
    rules: [{ prefix: "worker", wake_ms: 500 }],
    source: "config",
    saved_error: null,
    revision: "r1",
    limits: {
      prefix_max_bytes: 15,
      wake_ms_min: 10,
      wake_ms_max: 3600000,
      max_rules: 64,
    },
  };
  const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
    const url = typeof input === "string" ? input : "";
    return Promise.resolve(
      Response.json(
        url.startsWith("/api/targets")
          ? targets
          : url.startsWith("/api/watches")
            ? rules
            : live,
      ),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<App />);
  await screen.findByRole("button", { name: "Save" });
  const reads = () =>
    fetchMock.mock.calls.filter(
      ([input]) => input === "/api/watches?target=host%2Fworker",
    ).length;
  await waitFor(() => {
    expect(reads(), "the editor and the assessment each read once").toBe(2);
  });
  fireEvent.click(screen.getByRole("link", { name: "Settings" }));
  await waitFor(() => {
    expect(reads()).toBe(3);
  });
  // The matching column counts the live threads of the target.
  expect(document.querySelector("#watch-rows .watch-count")?.textContent).toBe(
    "1",
  );
});

// Replaces test_monitor.py showAlerting: the separate alert program has no API.
test.each(["startup", "settings", "lost field"])(
  "alerts stay hidden with no alert requests: %s",
  async (mode) => {
    vi.useFakeTimers();
    try {
      history.replaceState(
        null,
        "",
        "/?target=host%2Fworker" + (mode === "settings" ? "#settings" : ""),
      );
      let hasAlerts = mode === "lost field";
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockImplementation((input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          urls.push(url);
          if (url.startsWith("/api/targets"))
            return Promise.resolve(Response.json(targets));
          if (url.startsWith("/api/watches"))
            return Promise.resolve(Response.json({}, { status: 404 }));
          return Promise.resolve(
            Response.json({
              ...live,
              ...(hasAlerts ? { alerts: [] } : {}),
            }),
          );
        }),
      );
      render(<App />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      const assertHidden = () => {
        expect(
          document.querySelector('[id*="alert"], [data-help="alerts"]'),
        ).toBeNull();
        expect(
          screen.queryByText(/Open alerts|Recent alerts|Alert settings/),
        ).toBeNull();
        expect(urls.some((url) => url.includes("/api/alert-settings"))).toBe(
          false,
        );
      };
      assertHidden();
      hasAlerts = false;
      await act(() => vi.advanceTimersByTimeAsync(1100));
      assertHidden();
    } finally {
      vi.useRealTimers();
    }
  },
);

// A navigation can end without an unload: a Ctrl-click, an unsaved Settings
// draft that the user keeps ("Stay"), or a page that returns from the
// back/forward cache. The page must stay live and keep its trends.
function stubLiveTarget(targetList = targets) {
  history.replaceState(null, "", "/?target=host%2Fworker");
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          Response.json(
            typeof input === "string" && input.startsWith("/api/targets")
              ? targetList
              : { ...live, health: { ...live.health, session: "s1" } },
          ),
        ),
      ),
  );
}
async function renderLiveTarget(targetList = targets) {
  stubLiveTarget(targetList);
  render(<App />);
  await waitFor(() => {
    expect(document.title).toContain(" · Thread monitor");
  });
}

test("a cancelled navigation to the overview leaves the page live and editable", async () => {
  await renderLiveTarget();
  const cancel = (event: Event) => {
    event.preventDefault();
  };
  document.addEventListener("click", cancel);
  fireEvent.click(document.getElementById("fleet-back") as HTMLElement);
  document.removeEventListener("click", cancel);
  expect(document.getElementById("watch-recorded-readonly")).toBeNull();
  sessionStorage.clear();
});

test("a cancelled target switch leaves the page live and keeps its caches", async () => {
  await renderLiveTarget({
    targets: [
      ...targets.targets,
      {
        key: "host-b/billing",
        host: "host-b",
        id: "billing",
        pid: 43,
        status: "live",
        process: null,
      },
    ],
  });
  sessionStorage.setItem("triangulator:buffer:host/worker", "kept");
  const assign = vi.fn();
  vi.stubGlobal("location", {
    assign,
    hash: "",
    pathname: location.pathname,
    search: location.search,
  });
  const select = screen.getByRole("combobox", {
    name: "Selected monitoring target",
  });
  fireEvent.change(select, { target: { value: "host-b/billing" } });
  expect(assign).toHaveBeenCalled();
  expect(document.getElementById("watch-recorded-readonly")).toBeNull();
  expect(sessionStorage.getItem("triangulator:buffer:host/worker")).toBe(
    "kept",
  );
  sessionStorage.clear();
});

test("leaving for the overview saves the trends this tab collected", async () => {
  await renderLiveTarget();
  const leave = (event: Event) => {
    event.preventDefault();
  };
  document.addEventListener("click", leave);
  fireEvent.click(document.getElementById("fleet-back") as HTMLElement);
  document.removeEventListener("click", leave);
  dispatchEvent(new Event("pagehide"));
  const saved = JSON.parse(
    sessionStorage.getItem("triangulator:buffer:host/worker") ?? "null",
  ) as { session: string } | null;
  expect(saved?.session).toBe("s1");
  sessionStorage.clear();
});

test("the page source explains collection and restores its opener", async () => {
  await renderLiveTarget();
  fireEvent.click(screen.getByText("Data sources"));
  expect(screen.queryByRole("dialog")).toBeNull();
  const opener = screen.getByRole("button", { name: "Page source" });
  fireEvent.click(opener);
  const guide = screen.getByRole("complementary", {
    name: "How to read this page",
  });
  expect(guide.textContent).toContain("/proc");
  expect(guide.querySelector("nav")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close metric guide" }));
  expect(document.activeElement).toBe(opener);
});

// Pinned 1939, 1969, 1977 and 1997 now inspect React's rendered elements.
test("dashboard has one source button per section and none on labels or controls", async () => {
  await renderLiveTarget();
  const ids = [
    "overview",
    "timeline",
    "performance-profile",
    "threads-section",
    "resources",
    "memory-map",
    "monitor",
    "collector-settings",
  ];
  expect(document.querySelectorAll("main .help-info")).toHaveLength(ids.length);
  for (const id of ids) {
    const section = document.getElementById(id);
    expect(section?.querySelectorAll(".help-info").length, id).toBe(1);
  }
  expect(
    document.querySelectorAll(
      "header .help-info, #tiles .help-info, th .help-info, .seg .help-info",
    ),
  ).toHaveLength(0);
  fireEvent.click(
    screen.getByRole("button", { name: "Explain Process overview" }),
  );
  const guide = document.getElementById("help-guide");
  expect(guide?.textContent).toContain("/proc/PID/task/TID/stat");
  expect(guide?.textContent).toContain("/proc/PID/status");
});

test("clicking a widget tile opens the historical GraphInspector and can jump to Timeline", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const now = Math.floor(Date.now() / 1000);
  const peakAt = now - 300;
  const view = resourceLive({
    resources: {
      available: true,
      session: "s",
      pid: 42,
      updated: now,
      pressure: {
        cgroup: { cpu: { some: { pct: 25 } } },
      },
      fds: { open: 920, soft_limit: 1000 },
    },
  });
  const recordedFrame: LiveResponse = {
    ...view,
    recorded_at: peakAt,
    health: { ...view.health, session: "hist-s", last_seen: peakAt },
    threads: [
      {
        tid: 42,
        name: "peak-worker",
        state: "running",
        cpu_pct: 95,
        last_sample: peakAt,
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : "";
      if (url.startsWith("/api/targets"))
        return Promise.resolve(Response.json(targets));
      if (url.startsWith("/api/resources"))
        return Promise.resolve(
          Response.json({
            rows: [
              {
                ts: now - 600,
                pid: 42,
                elapsed_s: 10,
                rss_bytes: 1024,
                fd_open: 200,
                cgroup_cpu_some_pct: 5,
              },
              {
                ts: peakAt,
                pid: 42,
                elapsed_s: 10,
                rss_bytes: 1024,
                fd_open: 950,
                cgroup_cpu_some_pct: 42,
              },
              {
                ts: now - 10,
                pid: 42,
                elapsed_s: 10,
                rss_bytes: 1024,
                fd_open: 920,
                cgroup_cpu_some_pct: 25,
              },
            ],
            bucket_s: 10,
            truncated: false,
            read_error: false,
          }),
        );
      if (url.startsWith("/api/replay")) {
        const parsed = new URL(url, "http://test");
        return Promise.resolve(
          Response.json({
            first: now - 3600,
            last: now,
            interval_s: 10,
            ...(parsed.searchParams.has("at")
              ? { snapshot: recordedFrame }
              : {}),
          }),
        );
      }
      return Promise.resolve(Response.json(view));
    }),
  );
  render(<App />);
  const fdTile = await screen.findByRole("button", {
    name: /^Open files: 920\./,
  });
  expect(fdTile.getAttribute("data-severity")).toBe("critical");
  // Widget graph shows Y ticks with unit and X timestamps.
  expect(fdTile.querySelector(".spark-y")?.textContent).toContain("FDs");
  expect(fdTile.querySelectorAll(".spark-x span")).toHaveLength(2);

  fireEvent.click(fdTile);
  const dialog = await screen.findByRole("dialog", {
    name: "Analyze Open file descriptors",
  });
  await waitFor(() => {
    expect(dialog.textContent).toContain("950");
    expect(dialog.textContent).toContain("Critical");
  });

  // Jump from peak directly into Timeline recorded view.
  fireEvent.click(
    within(dialog).getByRole("button", { name: /Inspect peak on Timeline/ }),
  );
  await waitFor(() => {
    expect(
      screen.queryByRole("dialog", { name: /Analyze Open file/ }),
    ).toBeNull();
    expect(document.getElementById("target-meta")?.textContent).toContain(
      "Historical",
    );
  });
});

test("linked zoom leaves current health live, preserves independent pins and rejoins", async () => {
  history.replaceState(null, "", "/?target=host%2Fworker");
  const now = Math.floor(Date.now() / 1000);
  const sample = resourceLive({
    threads: [{ tid: 42, name: "worker", last_sample: now, cpu_pct: 10 }],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : "";
      return Promise.resolve(
        Response.json(
          url.startsWith("/api/targets")
            ? targets
            : url.startsWith("/api/resources")
              ? { rows: [], bucket_s: 10 }
              : url.startsWith("/api/replay")
                ? { first: null, last: null, interval_s: 10 }
                : sample,
        ),
      );
    }),
  );
  render(<App />);
  await screen.findByText("worker", topBar);
  const pin = await screen.findByRole("button", { name: "Pin Process load" });
  fireEvent.click(pin);
  const load = document.querySelector('[data-graph="chart-load-deep"]');
  const states = document.querySelector('[data-graph="chart-states-deep"]');
  const pinned = load?.getAttribute("data-start");
  expect(pinned).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Earlier for linked graphs" }),
  );
  expect(states?.getAttribute("data-start")).not.toEqual(pinned);
  expect(load?.getAttribute("data-start")).toEqual(pinned);
  expect(screen.getByText("PID 42 · Live")).toBeDefined();
  fireEvent.click(
    screen.getByRole("button", { name: "Earlier for Process load" }),
  );
  const shifted = load?.getAttribute("data-start");
  expect(shifted).not.toEqual(pinned);
  fireEvent.click(screen.getByRole("button", { name: "Resume live graphs" }));
  expect(load?.getAttribute("data-start")).toEqual(shifted);
  fireEvent.click(screen.getByRole("button", { name: "Rejoin Process load" }));
  expect(load?.getAttribute("data-start")).toEqual(
    states?.getAttribute("data-start"),
  );
});
