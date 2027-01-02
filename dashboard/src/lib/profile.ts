import { parseReplay } from "../api/replay";
import type { LiveResponse, Thread } from "../api/types";
import { isNum } from "./format";
import { fleetAssessment } from "./assess";
import { LEVEL_ORDER, type Finding } from "./findings";

export type ProfileWindow = { start: number; end: number };
export const metrics = [
  "cpu_pct",
  "user_pct",
  "system_pct",
  "run_delay_pct",
  "timeslices_per_s",
  "voluntary_switches_per_s",
  "major_faults_per_s",
  "read_bps",
  "write_bps",
] as const;
export type Metric = (typeof metrics)[number];
type Frame = LiveResponse & { recorded_at: number };
type Stat = { mean: number; peak: number; at: number; n: number };
type Stats = Partial<Record<Metric, Stat>>;
function add(stat: Stat | undefined, value: number, at: number): Stat {
  if (!stat) return { mean: value, peak: value, at, n: 1 };
  stat.mean += (value - stat.mean) / ++stat.n;
  if (value > stat.peak) {
    stat.peak = value;
    stat.at = at;
  }
  return stat;
}

function reading(t: Thread, key: Metric) {
  // In Engine::Snapshot both rates use the same elapsed interval. A null
  // delay alongside a switch rate identifies status fallback. Older views
  // without the delay field cannot identify the counter.
  if (key === "timeslices_per_s")
    return isNum(t.run_delay_pct) ? t.switches_per_s : null;
  if (key === "voluntary_switches_per_s")
    return t.run_delay_pct === null ? t.switches_per_s : null;
  return t[key];
}
function threadRow(t: Thread, at: number) {
  return {
    tid: t.tid,
    generation: t.generation ?? null,
    name: t.name,
    first: at,
    last: at,
    observations: 0,
    metrics: {} as Stats,
    states: new Map<string, number>(),
    waits: new Map<string, number>(),
  };
}
function count(counts: Map<string, number>, key?: string) {
  if (key && key !== "0" && key !== "-")
    counts.set(key, (counts.get(key) ?? 0) + 1);
}
function most(counts: Map<string, number>) {
  return Array.from(counts, ([name, n]) => ({ name, n })).sort(
    (a, b) => b.n - a.n,
  );
}
type MemoryReading = {
  at: number;
  minor_faults?: number | null;
  major_faults?: number | null;
};
function counter(
  readings: MemoryReading[],
  key: "minor_faults" | "major_faults",
) {
  const valid = readings.filter((r) => isNum(r[key]));
  const first = valid[0],
    last = valid.at(-1);
  if (!first || !last) return null;
  const reset = valid.some(
    (r, i) => i > 0 && Number(r[key]) < Number(valid[i - 1]?.[key]),
  );
  return {
    first: first.at,
    last: last.at,
    n: valid.length,
    total: last[key],
    reset,
    per_s:
      !reset && last.at > first.at
        ? (Number(last[key]) - Number(first[key])) / (last.at - first.at)
        : null,
  };
}
function summarize(frames: Frame[], window?: ProfileWindow) {
  const first = frames[0],
    last = frames.at(-1);
  if (!first || !last) throw Error("No observations in session.");
  const { session, pid } = first.health;
  const rows = new Map<string, ReturnType<typeof threadRow>>();
  const memory = new Map<number, MemoryReading>();
  const resources = new Set<number>();
  const context: Record<string, Stat> = {};
  const totals: Stats = {};
  const findings = new Map<
    string,
    Pick<Finding, "title" | "detail" | "level"> & { at: number }
  >();
  let skippedThreads = 0,
    unknownGeneration = 0,
    unknownSwitches = 0;
  let peakLoss: number | null = null;
  const inside = (at?: number): at is number =>
    isNum(at) && (!window || (at >= window.start && at < window.end));
  for (const frame of frames) {
    const at = frame.recorded_at;
    const loss = frame.health.packet_loss_pct;
    if (isNum(loss)) peakLoss = Math.max(peakLoss ?? 0, loss);
    const sum: Partial<Record<Metric, number>> = {};
    const current = frame.threads.filter(
      (t) => !t.stale && (!isNum(t.last_sample) || inside(t.last_sample)),
    );
    skippedThreads += frame.threads.length - current.length;
    for (const t of current) {
      if (t.generation == null) unknownGeneration++;
      if (t.run_delay_pct === undefined && isNum(t.switches_per_s))
        unknownSwitches++;
      const id = JSON.stringify([
        t.tid,
        t.generation ?? null,
        t.generation == null ? at : null,
      ]);
      const row = rows.get(id) ?? threadRow(t, at);
      rows.set(id, row);
      row.last = at;
      row.observations++;
      count(row.states, t.state);
      count(row.waits, t.wchan);
      for (const key of metrics) {
        const value = reading(t, key);
        if (!isNum(value)) continue;
        row.metrics[key] = add(row.metrics[key], value, at);
        sum[key] = (sum[key] ?? 0) + value;
      }
    }
    for (const key of metrics) {
      const value = sum[key];
      if (isNum(value)) totals[key] = add(totals[key], value, at);
    }
    const m = frame.memory;
    if (
      m?.available &&
      !m.stale &&
      m.pid === pid &&
      inside(m.updated) &&
      m.updated <= at &&
      m.values
    ) {
      memory.set(m.updated, {
        at: m.updated,
        minor_faults: m.values.minor_faults,
        major_faults: m.values.major_faults,
      });
    }
    const r = frame.resources;
    if (
      r?.available &&
      !r.stale &&
      r.pid === pid &&
      r.session === session &&
      inside(r.updated) &&
      r.updated <= at &&
      !resources.has(r.updated)
    ) {
      resources.add(r.updated);
      const values = {
        rss_bytes: r.memory?.rss,
        swap_bytes: r.memory?.swap,
        cgroup_throttled_pct: r.cgroup_limits?.cpu?.throttled_pct,
        cgroup_quota_us: r.cgroup_limits?.cpu?.quota_us,
        cgroup_period_us: r.cgroup_limits?.cpu?.period_us,
        cgroup_memory_max_bytes: r.cgroup_limits?.memory?.max,
        host_cpu_pressure_pct: r.pressure?.host?.cpu?.some?.pct,
        host_memory_pressure_pct: r.pressure?.host?.memory?.some?.pct,
        host_io_pressure_pct: r.pressure?.host?.io?.some?.pct,
        cgroup_cpu_pressure_pct: r.pressure?.cgroup?.cpu?.some?.pct,
        cgroup_memory_pressure_pct: r.pressure?.cgroup?.memory?.some?.pct,
        cgroup_io_pressure_pct: r.pressure?.cgroup?.io?.some?.pct,
        tcp_rx_queue: r.sockets?.tcp?.rx_queue,
        tcp_tx_queue: r.sockets?.tcp?.tx_queue,
        storage_read_bps: r.io?.read_bps,
        storage_write_bps: r.io?.write_bps,
      };
      for (const [key, value] of Object.entries(values))
        if (isNum(value)) context[key] = add(context[key], value, at);
    }
    const observed = {
      ...frame,
      threads: current,
      memory: m && inside(m.updated) && m.pid === pid ? m : undefined,
      resources:
        r && inside(r.updated) && r.pid === pid && r.session === session
          ? r
          : undefined,
    };
    for (const item of fleetAssessment(observed, at)?.findings ?? []) {
      if (item.level === "info") continue;
      const key = item.key ?? item.title;
      const previous = findings.get(key);
      if (
        !previous ||
        LEVEL_ORDER.indexOf(previous.level) > LEVEL_ORDER.indexOf(item.level)
      )
        findings.set(key, {
          title: item.title,
          level: item.level,
          detail: item.detail,
          at,
        });
    }
  }
  const readings = [...memory.values()].sort((a, b) => a.at - b.at);
  const threads = Array.from(rows.values(), ({ states, waits, ...row }) => ({
    ...row,
    states: most(states),
    waits: most(waits),
  })).sort(
    (a, b) => (b.metrics.cpu_pct?.mean ?? -1) - (a.metrics.cpu_pct?.mean ?? -1),
  );
  const peaks = metrics.flatMap((metric) => {
    let peak;
    for (const t of threads) {
      const stat = t.metrics[metric];
      if (stat && (!peak || stat.peak > peak.value))
        peak = {
          metric,
          tid: t.tid,
          generation: t.generation,
          name: t.name,
          value: stat.peak,
          at: stat.at,
        };
    }
    return peak ? [peak] : [];
  });
  return {
    session,
    pid,
    first: first.recorded_at,
    last: last.recorded_at,
    frames: frames.length,
    largest_observation_gap_s: window
      ? Math.max(
          first.recorded_at - window.start,
          window.end - last.recorded_at,
          ...frames
            .slice(1)
            .map(
              (frame, i) =>
                frame.recorded_at -
                (frames[i]?.recorded_at ?? frame.recorded_at),
            ),
        )
      : null,
    recording_interval_s: last.recording_interval_s ?? null,
    memory_interval_s: last.memory?.interval_s ?? null,
    resource_interval_s: last.resources?.interval_s ?? null,
    cpus_allowed:
      last.process?.session === session ? last.process?.cpus_allowed : null,
    sample_interval_ms: last.health.sample_interval_ms ?? null,
    peak_packet_loss_pct: peakLoss,
    skipped_thread_samples: skippedThreads,
    unknown_generation: unknownGeneration,
    unknown_switch_source: unknownSwitches,
    resource_readings: resources.size,
    context,
    minor_faults: counter(readings, "minor_faults"),
    major_faults: counter(readings, "major_faults"),
    observed_thread_sums: totals,
    peaks,
    findings: [...findings.values()].sort(
      (a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level),
    ),
    threads,
  };
}
export type ProfileRun = ReturnType<typeof summarize>;
export function profile(frames: Frame[], window?: ProfileWindow) {
  const groups = new Map<string, Frame[]>();
  let skipped = 0;
  for (const frame of frames) {
    const h = frame.health;
    if (!h.session || !h.pid || h.sampler_silent || h.target_absent) {
      skipped++;
      continue;
    }
    const id = JSON.stringify([h.session, h.pid]);
    const group = groups.get(id) ?? [];
    group.push(frame);
    groups.set(id, group);
  }
  return {
    window,
    recordings: frames.length,
    skipped,
    runs: Array.from(groups.values(), (group) => summarize(group, window)),
  };
}
export type Profile = ReturnType<typeof profile>;

// Inspect the entire span, including its last recording, even when it exceeds
// the request budget. 'previous' is strictly before the exclusive slot end.
export async function recordedProfile(
  window: ProfileWindow,
  get: (path: string) => Promise<unknown>,
  concurrency: 1 | 4 = 4,
) {
  const { start, end } = window;
  const slots = Math.max(1, Math.min(64, Math.ceil((end - start) * 2)));
  const frames = new Map<number, Frame>();
  let cursor = 0;
  async function worker() {
    while (cursor < slots) {
      const slot = ++cursor;
      const at = slot === slots ? end : start + ((end - start) * slot) / slots;
      const { snapshot } = parseReplay(
        await get(`/api/replay?direction=previous&at=${String(at)}`),
      );
      if (
        snapshot &&
        snapshot.recorded_at >= start &&
        snapshot.recorded_at < end
      )
        frames.set(snapshot.recorded_at, snapshot);
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(slots, concurrency) }, worker),
    );
  } catch (error) {
    cursor = slots;
    throw error;
  }
  return profile(
    [...frames.values()].sort((a, b) => a.recorded_at - b.recorded_at),
    window,
  );
}
