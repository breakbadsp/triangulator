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
    const at = Number(new URL(url, "http://test").searchParams.get("at"));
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
  });
  vi.stubGlobal("fetch", fetch);
  render(<PerformanceProfile onInspect={inspect} />);
  fireEvent.click(screen.getByRole("button", { name: "Start profiling" }));
  expect(fetch).not.toHaveBeenCalled();
  time.mockReturnValue(10002000);
  fireEvent.click(screen.getByRole("button", { name: "End profiling" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /Runnable delay.*engine/ }),
  );
  expect(inspect).toHaveBeenCalledWith(10001);
  expect(fetch).toHaveBeenCalledTimes(4);
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  await screen.findByText(/1 distinct recording/);
  expect(fetch).toHaveBeenCalledTimes(8);
});
test("invalid ranges and gaps are explicit", async () => {
  const fetch = vi.fn(() =>
    Promise.resolve(Response.json({ first: null, last: null, snapshot: null })),
  );
  vi.stubGlobal("fetch", fetch);
  render(<PerformanceProfile onInspect={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("From"), {
    target: { value: "2027-05-05T11:00" },
  });
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2027-05-05T10:00" },
  });
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  expect(screen.getByRole("alert").textContent).toMatch(/start before/);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2027-05-05T11:00:01" },
  });
  fireEvent.click(screen.getByRole("button", { name: "View profile" }));
  await screen.findByText(/No usable recordings/);
});
