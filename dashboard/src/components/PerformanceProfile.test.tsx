import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { PerformanceProfile } from "./PerformanceProfile";
import { view } from "../lib/test-fixtures";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("start and end mark an interval, peak opens its recording, and the same range can be inspected again", async () => {
  const inspect = vi.fn();
  const time = vi.spyOn(Date, "now").mockReturnValue(10000000);
  const fetch = vi.fn((url: string) => {
    const parsed = new URL(url, "http://test");
    if (parsed.pathname === "/api/replay") {
      const at = Number(parsed.searchParams.get("at"));
      const snapshot = {
        ...view(),
        recorded_at: at > 10001 ? 10001 : 9999,
        threads: [
          {
            tid: 22,
            generation: 3,
            name: "engine",
            cpu_pct: 70,
            run_delay_pct: 20,
            switches_per_s: 40,
          },
        ],
      };
      return Promise.resolve(
        Response.json({ first: 9999, last: 10001, snapshot }),
      );
    }
    return Promise.resolve(
      Response.json({ error: "not found" }, { status: 404 }),
    );
  });
  vi.stubGlobal("fetch", fetch);
  render(<PerformanceProfile onInspect={inspect} />);
  const initialCalls = fetch.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Start profiling" }));
  expect(fetch).toHaveBeenCalledTimes(initialCalls);
  time.mockReturnValue(10002000);
  fireEvent.click(screen.getByRole("button", { name: "End profiling" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /Runnable delay.*engine/ }),
  );
  expect(inspect).toHaveBeenCalledWith(10001);
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  await screen.findByText(/1 distinct recording/);
});

test("invalid ranges and gaps are explicit", async () => {
  const fetch = vi.fn((url: string) => {
    const parsed = new URL(url, "http://test");
    if (parsed.pathname === "/api/replay")
      return Promise.resolve(
        Response.json({ first: null, last: null, snapshot: null }),
      );
    return Promise.resolve(
      Response.json({ error: "not found" }, { status: 404 }),
    );
  });
  vi.stubGlobal("fetch", fetch);
  render(<PerformanceProfile onInspect={vi.fn()} />);
  const before = fetch.mock.calls.length;
  fireEvent.change(screen.getByLabelText("From"), {
    target: { value: "2027-05-05T11:00" },
  });
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2027-05-05T10:00" },
  });
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  expect(screen.getByRole("alert").textContent).toMatch(/start before/);
  expect(fetch).toHaveBeenCalledTimes(before);
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2027-05-05T11:00:01" },
  });
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  await screen.findByText(/No usable recordings/);
});

test("select lifetime, save baseline, compare runs, swap direction, and show expired drill-down cleanly", async () => {
  const savedStore = new Map<string, Record<string, unknown>>();
  const inspect = vi.fn();
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    const parsed = new URL(url, "http://test");
    if (parsed.pathname === "/api/sessions") {
      return Promise.resolve(
        Response.json({
          window_s: 5,
          truncated: false,
          read_error: false,
          sessions: [
            {
              session: "101",
              host: "app1",
              target: "orders",
              target_key: "app1/orders",
              pid: 4200,
              process_start: 1000,
              first_seen: 1000,
              first_ts: 1000,
              last_ts: 1060,
              rollup_rows: 12,
              valid_rollups: 12,
              invalid_rollups: 0,
              samples: 120,
              expected_samples: 120,
              thread_lifetimes: 2,
              resource_samples: 30,
              peak_rss_bytes: 100 * 2 ** 20,
              has_pipeline: false,
              exit: null,
            },
          ],
        }),
      );
    }
    if (parsed.pathname === "/api/baselines" && init?.method === "POST") {
      const body = JSON.parse(
        typeof init.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      const id = "bl-saved-1";
      const stored = { ...body, id, schema_version: 1, created_at: 2000 };
      savedStore.set(id, stored);
      return Promise.resolve(
        Response.json({ id, baseline: stored }, { status: 201 }),
      );
    }
    if (parsed.pathname === "/api/baselines") {
      const id = parsed.searchParams.get("id");
      if (id && savedStore.has(id))
        return Promise.resolve(Response.json(savedStore.get(id)));
      return Promise.resolve(
        Response.json({
          baselines: [...savedStore.values()],
          max_baselines: 100,
          max_bytes: 262144,
          read_errors: 0,
        }),
      );
    }
    if (parsed.pathname === "/api/replay") {
      const at = Number(parsed.searchParams.get("at"));
      const snapshot = {
        ...view(),
        recorded_at: Math.min(1060, Math.max(1000, at - 1)),
        health: {
          ...view().health,
          session: "101",
          pid: 4200,
          last_seen: 1060,
        },
        threads: [
          {
            tid: 10,
            generation: 1,
            name: "worker-1",
            group: "workers",
            cpu_pct: 95,
            run_delay_pct: 30,
            switches_per_s: 400,
            state: "running",
            last_sample: 1050,
          },
        ],
        resources: {
          available: true,
          pid: 4200,
          session: "101",
          updated: 1050,
          memory: { rss: 100 * 2 ** 20 },
        },
      };
      return Promise.resolve(
        Response.json({ first: 1000, last: 1060, snapshot }),
      );
    }
    return Promise.resolve(
      Response.json({ error: "not found" }, { status: 404 }),
    );
  });
  vi.stubGlobal("fetch", fetch);

  render(
    <PerformanceProfile
      targetKey="app1/orders"
      replayBounds={{ first: 5000, last: 6000 }}
      opened={1}
      onInspect={inspect}
    />,
  );

  // Pick discovered process lifetime without typing timestamps or PIDs.
  const lifetimeSelect = await screen.findByLabelText("Process lifetime");
  const option = lifetimeSelect.querySelectorAll("option")[1];
  expect(option?.textContent).toContain("PID 4200");
  fireEvent.change(lifetimeSelect, { target: { value: option?.value ?? "" } });

  // Ranked diagnosis appears with separate Severity, Confidence, Scope.
  await screen.findByText(/Ranked diagnosis/);
  expect(screen.getByText(/Confidence:/)).toBeTruthy();

  // Save as baseline with user build label and work completed.
  fireEvent.click(screen.getByRole("button", { name: "Save as baseline" }));
  fireEvent.change(screen.getByLabelText("Name *"), {
    target: { value: "Before optimization" },
  });
  fireEvent.change(screen.getByLabelText("Build label (user input)"), {
    target: { value: "v1.0" },
  });
  fireEvent.change(screen.getByLabelText("Work completed (user input)"), {
    target: { value: "10000" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Confirm save baseline" }),
  );
  await screen.findByText(/Saved baseline "Before optimization"/);

  // Compare with saved baseline and swap direction.
  fireEvent.click(
    screen.getByRole("button", { name: "Compare with baseline" }),
  );
  await screen.findByText("Run comparison");
  expect(
    screen.getAllByText(/Recordings expired — summary usable/).length,
  ).toBeGreaterThan(0);
  expect(
    screen.getByRole("img", { name: /Elapsed-time overlay/ }),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Swap baseline & candidate" }),
  );
  expect(screen.getByText("Run comparison")).toBeTruthy();
});
