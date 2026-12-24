import { asResourcePoints, type ResourcePoint } from "../lib/assess/memory";
import { getJson } from "./client";
import type { ResourceHistory } from "./types";

const QUIET_S = 30;
/** Longer than `QUIET_S` and than the slowest poll, 60 s. */
const OVERLAP_S = 90;

/**
 * Reads the last `range` seconds of resource samples before `end`. A repeated
 * read asks again only for the last `OVERLAP_S` seconds, and keeps the earlier
 * rows: a 24 h reply is over a megabyte, and a poll changes one row.
 *
 * After the sampler clock is set back, new samples are older than the newest
 * kept one. A small step stays in the overlap. During a larger one nothing
 * newer arrives, and after `QUIET_S` seconds of that the next read is whole, as
 * after an incomplete reply.
 */
export function resourceWindow(range: number) {
  let held: {
    points: readonly ResourcePoint[];
    start: number;
    bucket: number;
    changedAt: number;
  } | null = null;
  return async (
    signal: AbortSignal,
    end: number,
  ): Promise<readonly ResourcePoint[]> => {
    const start = end - range;
    const newest = held?.points.at(-1);
    const kept =
      held &&
      newest &&
      held.start <= start &&
      newest.t >= start &&
      newest.t <= end
        ? held
        : null;
    const from =
      kept && newest
        ? Math.max(
            start,
            Math.floor((newest.t - OVERLAP_S) / kept.bucket) * kept.bucket,
          )
        : start;
    const query = new URLSearchParams({
      start: String(from),
      end: String(end),
    });
    if (kept) query.set("bucket", String(kept.bucket));
    const reply = await getJson<ResourceHistory>(
      `/api/resources?${query.toString()}`,
      signal,
    );
    // RSS assessment needs every process boundary, including unavailable rows.
    const read = asResourcePoints(reply.rows.filter((row) => row.ts <= end));
    const points = kept
      ? [
          ...kept.points.filter((point) => point.t >= start && point.t < from),
          ...read,
        ]
      : read;
    const last = read.at(-1);
    const same = last?.t === newest?.t && last?.samples === newest?.samples;
    const changedAt = kept && same ? kept.changedAt : end;
    const complete = !reply.truncated && !reply.read_error;
    held =
      complete && end - changedAt < QUIET_S
        ? { points, start, bucket: reply.bucket_s, changedAt }
        : null;
    return points;
  };
}
