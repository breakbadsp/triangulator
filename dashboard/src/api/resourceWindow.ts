import { asResourcePoints, type ResourcePoint } from "../lib/assess/memory";
import { getJson } from "./client";
import type { ResourceHistory } from "./types";

const QUIET_S = 30;

/**
 * Reads the last `range` seconds of resource samples before `end`. A repeated
 * read asks again only for the newest bucket and later ones, and keeps the
 * earlier ones: a 24 h reply is over a megabyte, and a poll changes one row.
 *
 * It reads the whole range again after an incomplete reply, and after
 * `QUIET_S` seconds with nothing new. The second case finds samples that the
 * sampler stamped with an earlier time after its clock was set back.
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
      kept && newest ? Math.floor(newest.t / kept.bucket) * kept.bucket : start;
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
