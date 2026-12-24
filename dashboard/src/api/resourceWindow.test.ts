import { afterEach, expect, test, vi } from "vitest";
import { resourceWindow } from "./resourceWindow";
import type { ResourceHistory } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A collector with one sample at each given time, combined as it does. */
function collector(times: number[]) {
  const asked: URLSearchParams[] = [];
  const faults: Partial<ResourceHistory> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation((input) => {
      const query = new URLSearchParams(
        typeof input === "string" ? input.split("?")[1] : "",
      );
      asked.push(query);
      const start = Number(query.get("start")),
        end = Number(query.get("end"));
      const bucket = Math.max(
        1,
        Number(query.get("bucket") ?? 1),
        Math.ceil((end - start) / 1000),
      );
      const rows = new Map<number, { ts: number; samples: number }>();
      for (const ts of times.toSorted((a, b) => a - b)) {
        if (ts < start || ts > end) continue;
        const row = rows.get(Math.floor(ts / bucket));
        if (row) row.samples++;
        else rows.set(Math.floor(ts / bucket), { ts, samples: 1 });
      }
      return Promise.resolve(
        Response.json({
          rows: [...rows.values()],
          bucket_s: bucket,
          truncated: false,
          read_error: false,
          ...faults,
        }),
      );
    }),
  );
  return { asked, faults };
}
const { signal } = new AbortController();
const every = (step: number, from: number, to: number) =>
  Array.from(
    { length: Math.floor((to - from) / step) + 1 },
    (_, index) => from + index * step,
  );
const shape = (points: readonly { t: number; samples?: number }[]) =>
  points.map(({ t, samples }) => [t, samples]);

test("repeated reads ask only for the newest samples and give the whole range", async () => {
  const times = every(2, 100_000, 121_600);
  const { asked } = collector(times);
  const read = resourceWindow(21_600);
  await read(signal, 121_600);
  for (let end = 121_605; end <= 121_700; end += 5) {
    times.push(...every(2, (times.at(-1) ?? 0) + 2, end));
    const points = await read(signal, end);
    const whole = await resourceWindow(21_600)(signal, end);
    // The oldest bucket is only partly in the range. It leaves as a whole.
    expect(shape(points).slice(1)).toEqual(
      shape(whole).slice(whole.length - points.length + 1),
    );
    expect(whole.length - points.length).toBeLessThanOrEqual(1);
    const repeated = asked.at(-2);
    expect(repeated?.get("bucket")).toBe("22");
    expect(end - Number(repeated?.get("start"))).toBeLessThan(90 + 2 * 22 + 5);
  }
});

test.each([5, 60])(
  "with a steady clock, a read every %i s asks for the whole day once",
  async (poll) => {
    const times = every(2, 1_000_000, 1_086_400);
    const { asked } = collector(times);
    const read = resourceWindow(86_400);
    for (let end = 1_086_400; end <= 1_087_000; end += poll) {
      times.push(...every(2, (times.at(-1) ?? 0) + 2, end));
      await read(signal, end);
    }
    const spans = asked.map(
      (query) => Number(query.get("end")) - Number(query.get("start")),
    );
    expect(spans[0]).toBe(86_400);
    // The overlap, up to two buckets of 87 s, and one poll.
    expect(Math.max(...spans.slice(1))).toBeLessThan(90 + 2 * 87 + poll);
  },
);

test("a reply that is incomplete or a quiet time reads the whole range next", async () => {
  const times = every(2, 1000, 1900);
  const { asked, faults } = collector(times);
  const read = resourceWindow(900);
  const start = () => Number(asked.at(-1)?.get("start"));
  await read(signal, 1900);
  faults.read_error = true;
  times.push(1902);
  await read(signal, 1905);
  expect(start()).toBe(1810);
  faults.read_error = false;
  await read(signal, 1910);
  expect(start()).toBe(1010);
  // The sampler clock went back: the new samples are before the newest one.
  times.push(1803, 1805);
  await read(signal, 1915);
  await read(signal, 1940);
  expect(start()).toBe(1812);
  const points = await read(signal, 1945);
  expect(start()).toBe(1045);
  expect(points.map((point) => point.t)).toContain(1805);
});

test("a view that the kept samples do not cover reads the whole range", async () => {
  const { asked } = collector(every(2, 1000, 1900));
  const read = resourceWindow(300);
  const start = () => Number(asked.at(-1)?.get("start"));
  await read(signal, 1900);
  await read(signal, 1500);
  expect(start()).toBe(1200);
  await read(signal, 5000);
  expect(start()).toBe(4700);
  // One second back: the newest sample is the same, the oldest is not.
  await read(signal, 1801);
  await read(signal, 1800);
  expect(start()).toBe(1500);
});

test.each([
  [6, 5],
  [20, 5],
  [28, 5],
  [40, 5],
  [70, 5],
  [200, 5],
  [6, 60],
  [40, 60],
  [100, 60],
  [200, 60],
])(
  "no sample is lost after the sampler clock goes back %i s, read every %i s",
  async (back, poll) => {
    const times = every(2, 1000, 1900);
    collector(times);
    const read = resourceWindow(900);
    await read(signal, 1900);
    let points: Awaited<ReturnType<typeof read>> = [],
      whole = points;
    let end = 1900;
    for (let now = 1902; now <= 2300; now += 2) {
      times.push(now - back + 1);
      if (now - end < poll) continue;
      end = now;
      points = await read(signal, end);
      whole = await resourceWindow(900)(signal, end);
    }
    expect(shape(points)).toEqual(shape(whole));
  },
);
