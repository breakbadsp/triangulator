import { HELP_DELAY } from "../help/createHelpTimer";
// Ported from 777cf3a:tests/dashboard_test.js (old start lines in names),
// with the D1 identity case of PR 165.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HelpGuideProvider } from "../help/HelpGuide";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  LiveResponse,
  MemoryLayout,
  MemoryRegion,
  MemorySummary,
} from "../api/types";
import { useObservation } from "../hooks/useObservation";
import { initialMemory } from "../lib/memoryView";
import type { ResourcePoint } from "../lib/assess/memory";
import { emptySeries } from "../lib/series";
import { NOW, memorySummary, rssHistory, view } from "../lib/test-fixtures";
import { MemoryMap } from "./MemoryMap";

let server: MemoryLayout = { available: false };
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  localStorage.setItem("triangulator:fold:memory", "open");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json(server))),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const hex = (value: number) => "0x" + value.toString(16);
const region = (
  start: number,
  size: number,
  kind: string,
  permissions = "rw-p",
  name = "",
): MemoryRegion => ({
  start: hex(start),
  end: hex(start + size),
  size,
  vmas: 1,
  kind,
  permissions,
  name,
});
interface Process {
  session?: string;
  pid?: number;
  comm?: string;
  seq?: number;
  updated?: number;
  heap?: number;
  values?: MemorySummary["values"];
  extra?: Partial<LiveResponse>;
}
function processView({
  session = "s",
  pid = 1,
  comm = "app",
  seq = 1,
  updated = NOW - 5,
  heap = 1 << 20,
  values = {},
  extra = {},
}: Process = {}) {
  const id = `${session}:${String(seq)}`;
  server = {
    available: true,
    id,
    pid,
    updated,
    regions: [
      region(0x7ffc00000000, 0x21000, "stack"),
      region(0x555500400000, heap, "heap"),
      region(0x555500000000, 0x200000, "file", "r-xp", `/usr/bin/${comm}`),
    ],
  };
  return view({
    health: { ...view().health, session, pid },
    threads: [{ tid: pid, name: comm }] as LiveResponse["threads"],
    memory: memorySummary(values, {
      pid,
      updated,
      layout_id: id,
      interval_s: 30,
    }),
    ...extra,
  });
}
function Harness({
  live,
  points = [],
}: {
  live: LiveResponse;
  points?: readonly ResourcePoint[];
}) {
  const memory = useObservation("t", { view: live, now: NOW }, 900);
  return (
    <HelpGuideProvider>
      <MemoryMap
        view={live}
        now={NOW}
        memory={memory.observation?.memory ?? initialMemory}
        dispatch={memory.memory}
        series={emptySeries}
        resourcePoints={points}
        scope="cgroup"
      />
    </HelpGuideProvider>
  );
}
const settle = () => act(() => vi.advanceTimersByTimeAsync(10));
const byId = (id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`no #${id}`);
  return element;
};
const factValue = (label: string) =>
  screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
const tile = (label: string) =>
  [...(screen.getByText(label).closest(".tile")?.children ?? [])].map(
    (child) => child.textContent,
  );

for (const [change, next] of [
  ["session", { session: "s2", comm: "newapp" }],
  ["PID", { pid: 2, seq: 2, comm: "newapp" }],
] as const)
  test(`D1 a ${change} change during hover and focus drops the old process and keeps the disclosures open`, async () => {
    const { rerender } = render(
      <Harness live={processView({ comm: "oldapp" })} />,
    );
    await settle();
    const fold = byId("memory-map").querySelector("details[data-fold]");
    const details = byId("memory-region-details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const bar = screen.getByRole("button", {
      name: /oldapp \(program image\)/,
    });
    fireEvent.mouseEnter(byId("memory-amap").closest(".card") as Element);
    act(() => {
      bar.focus();
    });
    fireEvent.mouseMove(bar, { clientX: 20, clientY: 20 });
    await act(() => vi.advanceTimersByTimeAsync(HELP_DELAY));
    expect(screen.getByRole("dialog").textContent).toContain("oldapp");

    rerender(<Harness live={processView(next)} />);
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect((byId("memory-region-details") as HTMLDetailsElement).open).toBe(
      true,
    );
    expect(fold?.hasAttribute("open")).toBe(true);
    expect(screen.queryAllByRole("dialog")).toEqual([]);
    expect(document.body.textContent).not.toContain("oldapp");
    expect(
      screen.getByRole("button", { name: /newapp \(program image\)/ }),
    ).toBeDefined();
  });

for (const [change, next] of [
  ["session", { session: "s2" }],
  ["PID", { pid: 2, seq: 2 }],
] as const)
  for (const label of ["Memory map"])
    test(`D1 a ${change} change closes the ${label} guide and keeps the disclosures open`, async () => {
      const { rerender } = render(<Harness live={processView()} />);
      await settle();
      const fold = byId("memory-map").querySelector("details[data-fold]");
      const details = byId("memory-region-details") as HTMLDetailsElement;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      const help = screen
        .getByRole("heading", { name: label })
        .closest("[data-help]") as Element;
      fireEvent.click(
        within(help as HTMLElement).getByRole("button", { name: /^Explain / }),
      );
      expect(document.getElementById("help-guide")).not.toBeNull();

      rerender(<Harness live={processView(next)} />);
      await settle();
      expect(document.getElementById("help-guide")).toBeNull();
      expect(byId("memory-map").querySelector("details[data-fold]")).toBe(fold);
      expect(fold?.hasAttribute("open")).toBe(true);
      expect((byId("memory-region-details") as HTMLDetailsElement).open).toBe(
        true,
      );
    });

test("2138 a held zoom shows its snapshot until release, and other parts are not held", async () => {
  const live = (size: number, vmas: number) =>
    processView({
      updated: NOW - 5,
      values: { vm_size_bytes: size, vma_count: vmas },
    });
  const { rerender } = render(<Harness live={live(4 << 20, 100)} />);
  await settle();
  expect(factValue("Share of VmSize")).toBe("25.0%");
  const zoom = byId("memory-zoom-facts").closest(".card") as Element;
  fireEvent.mouseEnter(zoom);
  rerender(<Harness live={live(8 << 20, 777)} />);
  expect(factValue("Share of VmSize")).toBe("25.0%");
  expect(tile("Mappings (VMAs)")[1]).toBe("777");
  fireEvent.mouseLeave(zoom);
  expect(factValue("Share of VmSize")).toBe("12.5%");
});

test("1801 the resident tile uses the steady RSS trend", async () => {
  const history = rssHistory([[7, 300, 100, 2]], { dip: 15 });
  render(
    <Harness
      live={processView({
        pid: 7,
        extra: { resources: history.view.resources },
      })}
      points={history.points}
    />,
  );
  await settle();
  expect(tile("Resident (RSS)")[2]).toMatch(
    /^▲ 1[12][0-9](\.[0-9])? MiB \/ min$/,
  );
});

test("2066 the zoom legend in the page names the grid's kinds", async () => {
  render(<Harness live={processView({ heap: 0x3000 })} />);
  await settle();
  const legend = [...byId("memory-grid-legend").children].map((item) => [
    item.textContent,
    item.firstElementChild?.className,
  ]);
  expect(legend).toContainEqual(["heap (brk)", "sw "]);
  // The heap's display margin is not mapped.
  expect(legend).toContainEqual(["not mapped", "sw cell-none"]);
});

test("2153 2232 the zoom caption and boundary chart in the page", async () => {
  const { rerender } = render(<Harness live={processView()} />);
  await settle();
  expect(byId("memory-grid-caption").textContent).toMatch(
    /^Top = high address\. One square = \d+ bytes, \d+ squares\./,
  );
  rerender(
    <Harness
      live={processView({ seq: 2, updated: NOW + 25, heap: (1 << 20) + 4096 })}
    />,
  );
  await settle();
  // The summary names a layout that never arrives: a missing sample.
  const lagging = processView({ seq: 3, updated: NOW + 55 });
  server = { ...server, available: false };
  rerender(<Harness live={lagging} />);
  await settle();
  rerender(<Harness live={processView({ seq: 4, updated: NOW + 85 })} />);
  await settle();
  const heap = screen.getByRole("img", { name: /^Heap mapping end ↑/ });
  expect(heap.querySelectorAll("polyline").length).toBe(2);
  expect(heap.getAttribute("aria-label")).toBe(
    "Heap mapping end ↑: Offset: 0 B → 0 B",
  );
});

test("null, zero and unknown values show as unknown, with byte units", async () => {
  render(
    <Harness
      live={processView({
        heap: 2 ** 31,
        values: {
          vma_count: 0,
          max_map_count: 0,
          vm_size_bytes: null,
          address_space_limit_bytes: null,
          stack_limit_bytes: null,
        },
      })}
    />,
  );
  await settle();
  expect(tile("Virtual size (VmSize)")).toEqual([
    "Virtual size (VmSize)",
    "—",
    "limit: unlimited · peak —",
  ]);
  expect(tile("Mappings (VMAs)")).toEqual([
    "Mappings (VMAs)",
    "0",
    "limit unknown",
  ]);
  expect(tile("Anonymous / file / shared")).toEqual([
    "Anonymous / file / shared",
    "—",
    "needs resource samples",
  ]);
  expect(tile("Major faults")).toEqual(["Major faults", "—", "— since start"]);
  expect(factValue("Peak virtual size")).toBe("—");
  expect(factValue("Size (mapped)")).toBe("2.0 GiB");
  expect(factValue("Share of VmSize")).toBe("—");
  expect(factValue("Page size")).toBe("Unknown");
  expect(factValue("Heap mapping size change")).toBe("Collecting…");
  const meters = [...byId("memory-limits").children].map(
    (meter) => meter.textContent,
  );
  expect(meters).toEqual([
    "Mappingsvm.max_map_count0 / 0",
    "Address spaceno RLIMIT_AS limit—",
    "Main stackno RLIMIT_STACK limit132.0 KiB",
  ]);
});

test("a collector without memory samples shows its reason", () => {
  render(
    <Harness
      live={view({
        memory: { available: false, reason: "No memory-map samples yet." },
      })}
    />,
  );
  expect(byId("memory-empty").textContent).toBe("No memory-map samples yet.");
  expect(byId("memory-content").hidden).toBe(true);
});

test("a map under the pointer before its first layout shows the layout when it arrives", async () => {
  render(<Harness live={processView()} />);
  fireEvent.mouseEnter(byId("memory-amap").closest(".card") as Element);
  fireEvent.mouseEnter(byId("memory-zoom-facts").closest(".card") as Element);
  expect(byId("memory-amap").textContent).toContain("No layout yet");
  await settle();
  expect(
    screen.getByRole("button", { name: /app \(program image\)/ }),
  ).toBeDefined();
  expect(factValue("Size (mapped)")).toBe("1.0 MiB");
});

test("QA-098 a held map keeps its layout across a new layout of the same process", async () => {
  const heapBar = () =>
    screen.getByRole("button", { name: /^\[heap\]/ }).textContent;
  const { rerender } = render(<Harness live={processView({ heap: 4096 })} />);
  await settle();
  expect(heapBar()).toContain("4.0 KiB");
  const map = byId("memory-amap").closest(".card") as Element;
  fireEvent.mouseEnter(map);
  fireEvent.mouseMove(screen.getByRole("button", { name: /^\[heap\]/ }), {
    clientX: 20,
    clientY: 20,
  });
  await act(() => vi.advanceTimersByTimeAsync(HELP_DELAY));
  expect(screen.getByRole("dialog").textContent).toContain("– 0x555500401000");

  rerender(<Harness live={processView({ seq: 2, heap: 8192 })} />);
  await settle();
  expect(heapBar()).toContain("4.0 KiB");
  expect(screen.getByRole("dialog").textContent).toContain("– 0x555500401000");

  // The new layout shows on release, and the help of the old one closes.
  fireEvent.mouseLeave(map);
  expect(heapBar()).toContain("8.0 KiB");
  expect(screen.queryAllByRole("dialog")).toEqual([]);

  fireEvent.mouseEnter(map);
  rerender(<Harness live={processView({ pid: 2, seq: 3, heap: 0x3000 })} />);
  await settle();
  expect(heapBar()).toContain("12.0 KiB");
});

test("memory-map diff shows grown and added regions, zooms to selection, and resets baseline", async () => {
  const { rerender } = render(
    <Harness live={processView({ heap: 1 << 20 })} />,
  );
  await settle();
  expect(byId("memory-diff-empty").textContent).toContain("Baseline is set");

  // Second layout: heap grew by 2 MiB and a new anonymous arena appeared.
  const second = processView({
    seq: 2,
    updated: NOW + 30,
    heap: 3 << 20,
  });
  server = {
    ...server,
    regions: [
      ...(server.regions ?? []),
      region(0x7f1000000000, 4 << 20, "anonymous", "rw-p", ""),
    ],
  };
  rerender(<Harness live={second} />);
  await settle();

  const rows = byId("memory-diff-rows");
  expect(rows.textContent).toContain("[anonymous] @ 0x7f1000000000");
  expect(rows.textContent).toContain("+4.0 MiB");
  expect(rows.textContent).toContain("[heap]");
  expect(rows.textContent).toContain("+2.0 MiB");

  fireEvent.click(
    screen.getByRole("button", {
      name: "Zoom into [anonymous] @ 0x7f1000000000",
    }),
  );
  expect(byId("memory-zoom-name").textContent).toContain("[anonymous]");

  // Resetting baseline makes the current layout the new reference point.
  fireEvent.click(screen.getByRole("button", { name: "Reset baseline" }));
  expect(byId("memory-diff-empty").textContent).toContain("Baseline is set");

  // Switching to Since previous still shows the diff against layout 1.
  fireEvent.click(screen.getByRole("button", { name: "Since previous" }));
  expect(byId("memory-diff-rows").textContent).toContain("[heap]");

  // A truncated layout reports incomplete status instead of false removals
  // and disables Reset baseline.
  const truncated = processView({ seq: 3, updated: NOW + 60, heap: 3 << 20 });
  server = { ...server, flags: { regions_truncated: true } };
  rerender(<Harness live={truncated} />);
  await settle();
  expect(byId("memory-diff-empty").textContent).toContain("unavailable");
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Reset baseline" })
      .disabled,
  ).toBe(true);
});
