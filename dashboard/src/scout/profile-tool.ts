import { randomUUID } from "node:crypto";
import {
  fullRecordedProfile,
  metrics,
  profile,
  type Profile,
} from "../lib/profile";
import { windowInput, windowSchema } from "./history-tools";
import { LIMITS, ToolError, type Fleet } from "./tools";
import type { Tool } from "./mcp";

function index(value: unknown) {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ToolError("Use a non-negative integer for run, offset or tid.");
  return value;
}

export function profileTool(
  get: (path: string) => Promise<unknown>,
  fleet: () => Promise<Fleet>,
): Tool {
  // Retain only the latest live summary for this stdio connection. A numeric
  // offset into a newly sampled ranking could silently skip a worker.
  let saved:
    | {
        id: string;
        query: string;
        data: Profile;
        access?: string;
        throttled?: boolean;
      }
    | undefined;
  const integer = { type: "integer", minimum: 0 };
  return {
    name: "performance_profile",
    description:
      "Inspect live performance or a recorded window [start,end) in Unix seconds. Combines bounded full-window thread rollups (catching short-lived workers), up to 64 replay snapshots, resource history, and optional pipeline histograms. Includes CPU, scheduling, waits, faults, I/O, resource context, findings and explicit coverage/limitations. Pass session to focus one process session. Pass next_offset unchanged as offset with the same target, tid and metric. Use detail for pages, tid for focus, metric to order by peak. Follow next_run across sessions.",
    inputSchema: {
      type: "object",
      required: ["target"],
      additionalProperties: false,
      properties: {
        target: {
          type: "string",
          description: "Exact target key from list_targets.",
        },
        window: windowSchema,
        session: {
          type: "string",
          description: "Optional exact session ID from list_sessions.",
        },
        detail: { type: "boolean" },
        tid: integer,
        metric: { type: "string", enum: metrics },
        run: integer,
        offset: { oneOf: [integer, { type: "string" }] },
      },
    },
    async run(args) {
      const target = args.target;
      if (
        typeof target !== "string" ||
        !target.trim() ||
        Buffer.byteLength(target) > 1024
      )
        throw new ToolError("Provide an exact target key.");
      const run = index(args.run),
        tid = args.tid === undefined ? undefined : index(args.tid);
      const metric = metrics.find((m) => m === args.metric);
      if (args.metric !== undefined && !metric)
        throw new ToolError(`Choose a metric from ${metrics.join(", ")}.`);
      if (args.detail !== undefined && typeof args.detail !== "boolean")
        throw new ToolError("detail must be boolean.");
      const sessionFilter =
        args.session === undefined
          ? undefined
          : typeof args.session === "string" && /^\d+$/.test(args.session)
            ? args.session
            : (() => {
                throw new ToolError("session must be a numeric session ID.");
              })();
      let data: Profile;
      let access, throttled;
      let offset = 0;
      let snapshotId: string | undefined;
      if (args.window !== undefined) {
        offset = index(args.offset);
        data = await fullRecordedProfile(
          windowInput(args.window),
          (path) =>
            get(path + "&" + new URLSearchParams({ target }).toString()),
          { concurrency: 1, session: sessionFilter },
        );
      } else {
        const query = JSON.stringify([target, tid, metric]);
        if (args.offset !== undefined && args.offset !== 0) {
          const [id, position] =
            typeof args.offset === "string" ? args.offset.split(":") : [];
          if (
            !saved ||
            id !== saved.id ||
            query !== saved.query ||
            !position ||
            !/^[1-9]\d*$/.test(position) ||
            args.offset !== id + ":" + position
          )
            throw new ToolError(
              "Live page expired or query changed. Start again without offset.",
            );
          offset = index(Number(position));
        } else {
          const live = await fleet();
          const view = live.views.get(target),
            info = live.targets.find((t) => t.key === target);
          if (!view || !info)
            throw new ToolError(
              "No readable view for this key. Check list_targets.",
            );
          data = profile(
            info.status === "live" && !info.archived
              ? [
                  {
                    ...view,
                    recorded_at: view.recorded_at ?? Date.now() / 1000,
                  },
                ]
              : [],
          );
          saved = {
            id: randomUUID(),
            query,
            data,
            access: info.access,
            throttled: info.throttled,
          };
        }
        data = saved.data;
        snapshotId = saved.id;
        access = saved.access;
        throttled = saved.throttled;
      }
      const selected = data.runs[run];
      const common = {
        target,
        source: data.window
          ? selected?.coverage.rollup_available
            ? "rollups + sampled replay"
            : "sampled replay"
          : "live fleet",
        window: data.window,
        access: access ?? "unknown",
        sampler_throttled: throttled ?? "unknown",
        coverage: selected?.coverage ?? "unknown",
        recordings: data.recordings,
        skipped: data.skipped,
        runs: data.runs.length,
      };
      if (!selected) {
        if (run) throw new ToolError("Run index out of range.");
        return JSON.stringify({
          ...common,
          message:
            "No usable observations. Check target status or recording availability.",
        });
      }
      const {
        threads,
        findings,
        pipeline,
        groups,
        session,
        pid,
        process_start,
        started_at,
        executable,
        command,
        first,
        last,
        frames,
        largest_observation_gap_s,
        recording_interval_s,
        memory_interval_s,
        resource_interval_s,
        cpus_allowed,
        sample_interval_ms,
        peak_packet_loss_pct,
        skipped_thread_samples,
        unknown_generation,
        unknown_switch_source,
        resource_readings,
        active_threads_mean,
        context,
        minor_faults,
        major_faults,
        observed_thread_sums,
        peaks,
      } = selected;
      const summary = {
        session,
        pid,
        process_start,
        started_at,
        executable,
        command,
        first,
        last,
        frames,
        largest_observation_gap_s,
        recording_interval_s,
        memory_interval_s,
        resource_interval_s,
        cpus_allowed,
        sample_interval_ms,
        peak_packet_loss_pct,
        skipped_thread_samples,
        unknown_generation,
        unknown_switch_source,
        resource_readings,
        active_threads_mean,
        context,
        minor_faults,
        major_faults,
        observed_thread_sums,
        peaks,
      };
      const matches = threads.filter((t) => tid === undefined || t.tid === tid);
      if (metric)
        matches.sort(
          (a, b) =>
            (b.metrics[metric]?.peak ?? -1) - (a.metrics[metric]?.peak ?? -1),
        );
      const limit = args.detail ? 20 : 3;
      const page = matches.slice(offset, offset + limit);
      const highlights = findings.slice(0, 5);
      const groupRows = groups.slice(0, 10);
      const pipelineSummary = pipeline
        ? {
            pipeline_name: pipeline.pipeline_name,
            ring_drops: pipeline.ring_drops,
            truncated: pipeline.truncated,
            stages: pipeline.stages.slice(0, 10).map((s) => ({
              name: s.name,
              exited: s.exited,
              dropped: s.dropped,
              rate_hz: s.rate_hz,
              sla_breaches: s.sla_breaches,
              wait_p99_ns: s.wait.count > 0 ? s.wait.p99_ns : null,
              svc_p99_ns: s.svc.count > 0 ? s.svc.p99_ns : null,
            })),
          }
        : null;
      for (;;) {
        const next = offset + page.length;
        const text = JSON.stringify({
          ...common,
          run,
          next_run: run + 1 < data.runs.length ? run + 1 : null,
          interpretation:
            "Recorded profiles combine bounded SQLite thread rollups (when available, catching short-lived workers) with up to 64 replay snapshots and resource history. Invalid rollups are excluded from means. Missing metrics are unknown. Process fault rates require distinct memory updates. Host and cgroup may include other processes. Narrow the window or filter by tid/session for finer detail.",
          ...summary,
          ...(pipelineSummary ? { pipeline: pipelineSummary } : {}),
          groups: groupRows,
          findings: highlights,
          omitted_findings: findings.length - highlights.length,
          thread_count: threads.length,
          matches: matches.length,
          offset,
          next_offset:
            next < matches.length
              ? snapshotId
                ? snapshotId + ":" + String(next)
                : next
              : null,
          threads: page,
        });
        if (Buffer.byteLength(text) <= LIMITS.bytes) return text;
        if (page.length > 1) page.pop();
        else if (groupRows.length > 0) groupRows.pop();
        else if (highlights.length > 0) highlights.pop();
        else
          throw new ToolError(
            "Profile exceeds 16 KiB. Narrow the time window or pass tid.",
          );
      }
    },
  };
}
