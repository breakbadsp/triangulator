import { getJson } from "./client";
import { parseReplay } from "./replay";
import { replaySnapshotToPoint, sampleReplayTimes } from "../lib/graphAnalysis";
import type { Point } from "../lib/series";

export async function fetchReplaySeries(
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Point[]> {
  const times = sampleReplayTimes(start, end, 32);
  if (!times.length) return [];
  const raw: (Point | null)[] = new Array<Point | null>(times.length).fill(
    null,
  );
  let cursor = 0;
  const worker = async () => {
    while (!signal.aborted && cursor < times.length) {
      const index = cursor++;
      const at = times[index];
      if (at === undefined) continue;
      const reply = parseReplay(
        await getJson<unknown>(
          `/api/replay?${new URLSearchParams({ at: String(at), direction: "at" })}`,
          signal,
        ),
      );
      if (
        reply.snapshot &&
        reply.snapshot.recorded_at >= start &&
        reply.snapshot.recorded_at <= end
      )
        raw[index] = replaySnapshotToPoint(reply.snapshot);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, times.length) }, worker));
  const byTime = new Map<number, Point>();
  for (const item of raw) if (item) byTime.set(item.t, item);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}
