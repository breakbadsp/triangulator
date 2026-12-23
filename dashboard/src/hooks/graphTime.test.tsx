import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  GraphTime,
  useGraphTime,
  useProcessGraph,
  useResourceGraph,
} from "./graphTime";
import { TimeChart } from "../components/TimeChart";
import { GraphToolbar } from "../components/GraphControls";
import { ingest, emptySeries } from "../lib/series";

const sample = (t: number) => ({
  health: {
    pid: 1,
    session: "worker",
    last_seen: t,
    sampler_silent: false,
    target_absent: false,
  },
  threads: [{ name: "worker", tid: 1, last_sample: t, cpu_pct: 50 }],
});
const buffer = [700, 750, 800, 850, 900, 950, 1000].reduce(
  (s, t) => ingest(s, sample(t)),
  emptySeries,
).points;
function Graphs() {
  const a = useProcessGraph("a", "CPU", buffer);
  const b = useProcessGraph("b", "Switches", buffer);
  const churn = useProcessGraph("churn", "Churn", buffer, true);
  const rss = useResourceGraph("rss", "RSS", []);
  const vm = useResourceGraph("vm", "VM", []);
  return (
    <>
      {[a, b].map((g) => (
        <TimeChart
          key={g.id}
          graph={g}
          id={g.id}
          topic="load"
          points={g.points}
          series={[{ label: g.title, color: "blue", get: (p) => p.cpu }]}
        />
      ))}
      <output>
        {[a, b, churn, rss, vm].map((g) => g.points.length).join(",")}
      </output>
    </>
  );
}
function Dashboard({
  recorded = false,
  inspect = () => undefined,
}: {
  recorded?: boolean;
  inspect?: (at: number) => void;
}) {
  const clock = useGraphTime({
    buffer,
    now: recorded ? 500 : 1000,
    replay: true,
    span: 300,
    recorded,
    resume: () => undefined,
    inspect,
  });
  return (
    <GraphTime value={clock}>
      <GraphToolbar />
      <Graphs />
    </GraphTime>
  );
}
afterEach(() => vi.unstubAllGlobals());
function server() {
  const requests: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(
        typeof input === "string" ? input : "",
        location.href,
      );
      requests.push(url);
      const t = Number(url.searchParams.get("at"));
      return Promise.resolve(
        Response.json(
          url.pathname === "/api/resources"
            ? { rows: [], bucket_s: 5 }
            : {
                first: 1,
                last: 1000,
                interval_s: 5,
                snapshot: { ...sample(t), recorded_at: t },
              },
        ),
      );
    }),
  );
  return requests;
}
test("one replay batch and resource query serve linked graphs, and local churn stays empty", async () => {
  const requests = server();
  render(<Dashboard recorded />);
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Load graph history" }));
  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toBe("32,32,0,0,0");
  });
  expect(requests.filter((u) => u.pathname === "/api/resources")).toHaveLength(
    1,
  );
  expect(requests.filter((u) => u.pathname === "/api/replay")).toHaveLength(32);
  expect(
    requests.every(
      (u) =>
        Number(u.searchParams.get("at") ?? u.searchParams.get("end")) <= 500,
    ),
  ).toBe(true);
});
test("shared crosshair, explicit inspection and brush zoom respect the pin", () => {
  server();
  const inspect = vi.fn();
  const { container } = render(<Dashboard inspect={inspect} />);
  const hit = container.querySelector("#a rect.chart-hit");
  if (!hit) throw new Error("No CPU chart");
  fireEvent.pointerMove(hit, { clientX: 319, clientY: 25 });
  expect(
    container.querySelectorAll(".graph-readout")[1]?.textContent,
  ).toContain("Switches 50");
  fireEvent.pointerDown(hit, { clientX: 319, button: 0 });
  fireEvent.pointerUp(hit, { clientX: 319 });
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Inspect this moment"));
  expect(inspect).toHaveBeenCalledWith(850);
  fireEvent.click(screen.getByRole("button", { name: "Pin Switches" }));
  fireEvent.pointerDown(hit, { clientX: 230, button: 0 });
  fireEvent.pointerUp(hit, { clientX: 408 });
  expect(
    container.querySelector('[data-graph="a"]')?.getAttribute("data-start"),
  ).toBe("800");
  expect(
    container.querySelector('[data-graph="b"]')?.getAttribute("data-start"),
  ).toBe("700");
});
test("abandoned history cannot replace live samples", async () => {
  const requests = server();
  render(<Dashboard />);
  fireEvent.click(
    screen.getByRole("button", { name: "Earlier for linked graphs" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Resume live graphs" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(requests.length).toBeLessThan(32);
  expect(screen.getByRole("status").textContent).toBe("7,7,7,0,0");
});

test("a recorded view cannot read the later live pin, and returning restores it", async () => {
  server();
  const { rerender, container } = render(<Dashboard />);
  fireEvent.click(screen.getByRole("button", { name: "Pin CPU" }));
  rerender(<Dashboard recorded />);
  fireEvent.click(screen.getByRole("button", { name: "Load graph history" }));
  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toBe("32,32,0,0,0");
  });
  const cpu = () => container.querySelector('[data-graph="a"]');
  expect(cpu()?.getAttribute("data-end")).toBe("500");
  expect(cpu()?.getAttribute("data-pinned")).toBe("false");
  rerender(<Dashboard />);
  expect(cpu()?.getAttribute("data-end")).toBe("1000");
  expect(cpu()?.getAttribute("data-pinned")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Rejoin all" }));
  expect(cpu()?.getAttribute("data-pinned")).toBe("false");
});
