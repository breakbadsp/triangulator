import type { LiveResponse, Target } from "../api/types";
import { fleetAssessment } from "./assess";
import { VERDICTS, type Finding, type Level } from "./findings";
import {
  asResourcePoints,
  RSS_TREND_WINDOWS,
  type ResourcePoint,
} from "./assess/memory";
import { ago, isNum } from "./format";
import { endedTarget } from "./exit";
import { fleetName } from "./target";

export interface TileModel {
  inactive: boolean;
  archived: boolean;
  archivedSession: string | null;
  key: string;
  host: string;
  id: string;
  name: string;
  level: Level | "unknown";
  verdict: string;
  search: string;
  card: { proc: string; findings: readonly Finding[]; more: number } | null;
  /** Its sampler runs on the collector host, so local test control applies. */
  local: boolean;
  /** How Remove applies to a discovered target, or null for a target table. */
  discovered: { rule: string | null; otherRule: boolean } | null;
  /** A configured name with no process: the tile says what it waits for. */
  waiting: string | null;
}

export const FLEET_POLL_MS = 5000;

export interface FleetRss {
  session: string;
  points: readonly ResourcePoint[];
}

export function observeRss(
  view: LiveResponse,
  previous?: FleetRss,
): FleetRss | undefined {
  const { health, resources } = view;
  const rss = resources?.memory?.rss;
  const at = resources?.updated;
  if (
    !health.session ||
    health.sampler_silent ||
    health.target_absent ||
    !resources?.available ||
    resources.stale ||
    resources.session !== health.session ||
    resources.pid !== health.pid ||
    !isNum(rss) ||
    !isNum(at)
  )
    return;

  const last = previous?.points.at(-1);
  // A poll can see the same resource sample twice. A long pause breaks the trend.
  const gap = 2 * Math.max(FLEET_POLL_MS / 1000, resources.interval_s ?? 0);
  const continuous =
    previous?.session === health.session &&
    last?.pid === health.pid &&
    at >= last.t &&
    at - last.t <= gap;
  if (continuous && at === last.t) return previous;
  const start = at - Math.max(...RSS_TREND_WINDOWS);
  const kept = continuous
    ? previous.points.filter((point) => point.t >= start)
    : [];
  const sample = asResourcePoints([
    {
      ts: at,
      pid: health.pid,
      elapsed_s: resources.elapsed_s ?? null,
      rss_bytes: rss,
    },
  ]);
  return { session: health.session, points: [...kept, ...sample] };
}

export function tileModel(
  target: Target,
  view: LiveResponse | null | undefined,
  now: number,
  points?: readonly ResourcePoint[],
): TileModel {
  const assessment = fleetAssessment(view, now, points);
  const level =
    target.archived && assessment?.level === "good"
      ? "unknown"
      : (assessment?.level ?? "unknown");
  const name = fleetName(target, view ?? undefined);
  const findings = assessment?.findings ?? [];
  const health = view?.health;
  const process =
    view?.process?.session === health?.session ? view?.process : null;
  const waiting =
    target.status === "absent" && target.name_selected && target.rule
      ? target.rule
      : null;
  return {
    inactive:
      target.archived === true || (!waiting && !!view && !!endedTarget(view)),
    archived: target.archived === true,
    archivedSession: target.archived ? (target.session ?? null) : null,
    key: target.key,
    host: target.host,
    id: target.id,
    name,
    level,
    verdict: target.archived
      ? "No longer monitored"
      : level === "unknown"
        ? "No data"
        : VERDICTS[level],
    search: (name + " " + target.key).toLowerCase(),
    local: target.local === true,
    discovered:
      target.name_selected || target.other_rule_selected
        ? {
            rule: target.rule ?? null,
            otherRule: target.other_rule_selected === true,
          }
        : null,
    waiting,
    card: findings.some((item) => item.level !== "info")
      ? {
          proc: [
            health?.pid ? "PID " + String(health.pid) : "",
            isNum(process?.started_at)
              ? "Started " + ago(now - process.started_at)
              : "",
            process?.command,
          ]
            .filter(Boolean)
            .join(" · "),
          findings: findings.slice(0, 4),
          more: Math.max(0, findings.length - 4),
        }
      : null,
  };
}

export function fleetCounts(
  tiles: readonly TileModel[],
): Record<TileModel["level"], number> {
  const counts = {
    critical: 0,
    serious: 0,
    warning: 0,
    info: 0,
    good: 0,
    unknown: 0,
  };
  for (const tile of tiles) counts[tile.level]++;
  return counts;
}
export function fleetQuery(search: string): URLSearchParams {
  const query = new URLSearchParams();
  if (search.trim()) query.set("q", search.trim());
  return query;
}
export function targetHref(key: string, search: string): string {
  return (
    "?" +
    new URLSearchParams([["target", key], ...fleetQuery(search)]).toString()
  );
}
export function backHref(search: string): string {
  const query = new URLSearchParams(
    [...new URLSearchParams(search)].filter(([name]) => name === "q"),
  ).toString();
  return "./" + (query ? "?" + query : "");
}

/** Saved keys that still exist come first, then new keys in server order. */
export function mergeOrder(
  saved: readonly string[],
  keys: readonly string[],
): string[] {
  const present = new Set(keys);
  const kept = [...new Set(saved)].filter((key) => present.has(key));
  const known = new Set(kept);
  return [...kept, ...keys.filter((key) => !known.has(key))];
}
/** Puts `from` at the place of `to`; the keys in between shift by one. */
export function moveKey(
  order: readonly string[],
  from: string,
  to: string,
): string[] {
  const target = order.indexOf(to);
  if (from === to || target < 0 || !order.includes(from)) return [...order];
  const rest = order.filter((key) => key !== from);
  rest.splice(target, 0, from);
  return rest;
}
