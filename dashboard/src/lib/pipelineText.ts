import { formatNs } from "../api/pipeline";
import type { PipelineView } from "../hooks/usePipeline";
import type { Finding, Level } from "./findings";
import { clock, duration } from "./format";
import { busyShare, delayedMessages, type Stall } from "./pipelineView";

export interface Headline {
  readonly level: Level;
  readonly title: string;
  /** Where the stalls are, and what they have in common. */
  readonly pattern: string | null;
  readonly volume: string;
}

export const count = (n: number, one: string) =>
  `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

export const worstStall = (stalls: readonly Stall[]): Stall | null =>
  stalls.reduce<Stall | null>(
    (worst, stall) => (worst && worst.peak.ns >= stall.peak.ns ? worst : stall),
    null,
  );

/** In how many stalls each stage was slow, most frequent first. */
function placesOf(stalls: readonly Stall[]): string | null {
  const places = new Map<string, number>();
  for (const { name } of stalls.flatMap(({ stages }) => stages))
    places.set(name, (places.get(name) ?? 0) + 1);
  if (places.size < 2 || stalls.length < 2) return null;
  const list = [...places].sort((a, b) => b[1] - a[1]);
  return `Slow stages: ${list.map(([name, n]) => `${name} in ${String(n)}`).join(", ")}.`;
}

/**
 * Background work that ran during the stalls. Work that always runs is there
 * in each stall too, so the sentence also says how much of the time it runs.
 */
function commonOf(view: PipelineView): string | null {
  const { common, moments, stalls, rows, history } = view;
  if (!common) return null;
  const known = moments.filter((moment) => moment !== null).length;
  const share =
    common.count < known
      ? `${view.spans.truncated ? "at least " : ""}${String(common.count)} of ${String(known)}`
      : known === 2
        ? "both"
        : `all ${String(known)}`;
  const busy = busyShare(rows, common.stage.id, history.bucket_s);
  const usual =
    busy < 0.01 ? "under 1%" : `about ${String(Math.round(busy * 100))}%`;
  return `${common.stage.name} ran during the longest delay of ${share}${known < stalls.length ? " that have details" : ""}${busy <= 1 ? `, and ${usual} of the time overall` : ""}.`;
}

export function pipelineHeadline(view: PipelineView): Headline {
  const { rows, stalls, stuck, allowanceNs, range, quietSince } = view;
  const main = rows.filter((row) => row.kind === "main");
  const messages = Math.max(0, ...main.map((row) => row.stage.exited));
  const volume = `${count(messages, "message")} in the ${duration(range.end - range.start)} before ${clock(range.end)}.`;
  const last = stalls.at(-1);
  const notes =
    (quietSince === null ? "" : ` No messages since ${clock(quietSince)}.`) +
    (allowanceNs === null
      ? " The program sets no limits, so the page cannot say what is too slow."
      : "");
  const pattern =
    [placesOf(stalls), commonOf(view)].filter(Boolean).join(" ") || null;
  if (stuck) {
    const held = `finished nothing for ${String(stuck.seconds)} s${stuck.queue > 0 ? `, with ${count(stuck.queue, "message")} in its queue` : ""}`;
    // The process or the sampler has ended since: nothing is known about now.
    return quietSince === null
      ? {
          level: "critical",
          title: `Stuck now: ${stuck.stage.name} has ${held}`,
          pattern,
          volume,
        }
      : {
          level: "warning",
          title: `${stuck.stage.name} was stuck when the data ended at ${clock(quietSince)}: it had ${held}`,
          pattern,
          volume: volume + notes,
        };
  }
  const worst = worstStall(stalls);
  if (worst && last && allowanceNs !== null) {
    const delayed = Math.max(
      ...main.map(({ stage }) =>
        delayedMessages(stage, allowanceNs, view.history.bucket_edges),
      ),
    );
    const { ns, activity, stage } = worst.peak;
    const what = `${activity === "work" ? "a message took" : "a message waited"} ${formatNs(ns)} ${activity === "work" ? "in" : "for"} ${stage.name} at ${clock(worst.peak.ts)}`;
    return {
      level: "warning",
      title:
        stalls.length === 1
          ? `1 stall: ${what}`
          : `${String(stalls.length)} stalls. The worst: ${what}`,
      pattern,
      volume: `At least ${delayed.toLocaleString()} of ${count(messages, "message")} were delayed over ${formatNs(allowanceNs)} in the ${duration(range.end - range.start)} before ${clock(range.end)}.${stalls.length > 1 ? ` The last stall was at ${clock(last.peak.ts)}.` : ""}${notes}`,
    };
  }
  let slowest = { name: "", ns: 0 };
  for (const { stage } of main) {
    const ns = Math.max(stage.wait.max_ns, stage.svc.max_ns);
    if (ns > slowest.ns) slowest = { name: stage.name, ns };
  }
  return {
    level: allowanceNs === null ? "info" : "good",
    title:
      slowest.ns === 0
        ? "No message finished"
        : `${allowanceNs === null ? "The" : "No stalls. The"} longest delay was ${formatNs(slowest.ns)} in ${slowest.name}`,
    pattern: null,
    volume: volume + notes,
  };
}

/** The line in the Summary, or null when the pipeline needs no attention. */
export function pipelineFinding(view: PipelineView): Finding | null {
  const { level, title, pattern, volume } = pipelineHeadline(view);
  if (level === "good" || level === "info") return null;
  const last = view.stalls.at(-1);
  const when = last
    ? `In the ${duration(view.range.end - view.range.start)} before ${clock(view.range.end)}, last at ${clock(last.peak.ts)}. `
    : "";
  return {
    type: "pipeline",
    level,
    title,
    detail: `${pattern ? when + pattern : volume} See Pipeline below.`,
    key: "pipeline",
    action: { section: "pipeline" },
  };
}
