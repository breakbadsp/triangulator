// Read-only Scout MCP tools for session discovery (REQ-0027/REQ-0001),
// ranked performance diagnosis (REQ-0026), saved baseline listing (REQ-0027),
// and equivalent-work run comparison (REQ-0028/REQ-0029).
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  groupProcessLifetimes,
  parseBaselinesList,
  parseSavedBaseline,
  parseSessions,
  type GoalMetric,
  type RunUserContext,
  type SavedBaseline,
  type TestMode,
} from "../api/performance";
import { object, parseReplay } from "../api/replay";
import {
  compareRuns,
  drilldownStatus,
  profileRunToBaseline,
} from "../lib/compare";
import { rankProblems, type StoredEpisodeHint } from "../lib/diagnosis";
import { fullRecordedProfile, profile, type ProfileRun } from "../lib/profile";
import { windowInput, windowSchema } from "./history-tools";
import type { Tool } from "./mcp";
import { LIMITS, ToolError, type Fleet } from "./tools";

const GOALS: readonly GoalMetric[] = [
  "latency",
  "throughput",
  "cpu_cost",
  "memory",
  "general",
];

function targetInput(value: unknown, required: true): string;
function targetInput(value: unknown, required: false): string | undefined;
function targetInput(value: unknown, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new ToolError("Provide an exact target key.");
    return undefined;
  }
  if (
    typeof value !== "string" ||
    !value.trim() ||
    Buffer.byteLength(value) > 1024
  )
    throw new ToolError("Provide an exact target key (at most 1024 bytes).");
  return value;
}

function goalInput(value: unknown): GoalMetric {
  if (value === undefined) return "general";
  const found = GOALS.find((g) => g === value);
  if (!found) throw new ToolError(`goal must be one of ${GOALS.join(", ")}.`);
  return found;
}

function sessionInput(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value))
    throw new ToolError("session must be a numeric session ID.");
  return value;
}

function baselineIdInput(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9_-]{4,64}$/.test(value))
    throw new ToolError("Invalid baseline_id.");
  return value;
}

function parseOptionalUserContext(value: unknown): RunUserContext {
  if (!object(value)) return { goal: "general", test_mode: null };
  const goal = value.goal === undefined ? "general" : goalInput(value.goal);
  const testMode: TestMode | null =
    value.test_mode === "fixed_work"
      ? "fixed_work"
      : value.test_mode === "fixed_duration"
        ? "fixed_duration"
        : null;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const str = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null;
  return {
    build_label: str(value.build_label),
    workload: str(value.workload),
    goal,
    test_mode: testMode,
    concurrency: num(value.concurrency),
    offered_load: str(value.offered_load),
    work_completed: num(value.work_completed),
    work_unit: str(value.work_unit),
    errors: num(value.errors),
    phases: null,
  };
}

function readEpisodesBestEffort(
  storePath: string,
  target: string,
  start: number,
  end: number,
): StoredEpisodeHint[] {
  if (!existsSync(storePath)) return [];
  let store: DatabaseSync | undefined;
  try {
    store = new DatabaseSync(storePath, { readOnly: true });
    const rows = store
      .prepare(
        "SELECT id, first, last, active, detail FROM incident WHERE target=? AND first<? AND last>=? ORDER BY first DESC LIMIT 20",
      )
      .all(target, end, start);
    const out: StoredEpisodeHint[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        typeof row.first !== "number" ||
        typeof row.last !== "number" ||
        typeof row.detail !== "string"
      )
        continue;
      const parsed: unknown = JSON.parse(row.detail);
      if (!object(parsed) || !object(parsed.item)) continue;
      out.push({
        id: row.id,
        kind: typeof parsed.type === "string" ? parsed.type : "unknown",
        severity: typeof parsed.level === "string" ? parsed.level : "warning",
        start: row.first,
        end: row.active === 1 ? null : row.last,
        summary:
          typeof parsed.item.title === "string"
            ? parsed.item.title.slice(0, 200)
            : "",
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    store?.close();
  }
}

async function replayBoundsFor(
  get: (path: string) => Promise<unknown>,
  target: string,
): Promise<{ first: number | null; last: number | null } | null> {
  try {
    const reply = parseReplay(
      await get(`/api/replay?${new URLSearchParams({ target }).toString()}`),
    );
    return { first: reply.first, last: reply.last };
  } catch {
    return null;
  }
}

interface ResolvedRun {
  baseline: SavedBaseline;
  drilldown: ReturnType<typeof drilldownStatus> | null;
}

async function resolveRunRef(
  raw: unknown,
  get: (path: string) => Promise<unknown>,
): Promise<ResolvedRun> {
  if (!object(raw))
    throw new ToolError(
      "Run reference must be an object with either baseline_id or { target, window }.",
    );
  if (raw.baseline_id !== undefined) {
    const id = baselineIdInput(raw.baseline_id);
    const fetched = await get(
      `/api/baselines?${new URLSearchParams({ id }).toString()}`,
    );
    const baseline = parseSavedBaseline(fetched);
    if (!baseline)
      throw new ToolError(`Saved baseline ${id} is unreadable or missing.`);
    const bounds = await replayBoundsFor(get, baseline.target_key);
    return { baseline, drilldown: drilldownStatus(baseline, bounds) };
  }
  const target = targetInput(raw.target, true);
  const window = windowInput(raw.window);
  const session = sessionInput(raw.session);
  const userContext = parseOptionalUserContext(raw.user_context);
  const data = await fullRecordedProfile(
    window,
    (path) => get(path + "&" + new URLSearchParams({ target }).toString()),
    { concurrency: 1, session },
  );
  if (data.runs.length === 0)
    throw new ToolError(
      `No usable recordings or rollups for ${target} in [${String(window.start)}, ${String(window.end)}).`,
    );
  if (data.runs.length > 1) {
    const ids = data.runs
      .map((r) => `session=${r.session} (PID ${String(r.pid)})`)
      .join(", ");
    throw new ToolError(
      `Window crosses ${String(data.runs.length)} sessions (${ids}). Pass an explicit session ID to avoid mixing runs across a restart.`,
    );
  }
  const run = data.runs[0];
  if (!run) throw new ToolError("No run found.");
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, 120)
      : `${target} (${run.session})`;
  return {
    baseline: profileRunToBaseline(
      { name, targetKey: target, run, window, userContext },
      `window:${target}:${run.session}`,
    ),
    drilldown: {
      status: "available",
      detail: "Computed directly from current recordings and rollups.",
    },
  };
}

const runRefSchema = {
  type: "object",
  description:
    "Either { baseline_id } for a saved baseline, or { target, window, session?, name?, user_context? } for a recorded interval.",
  properties: {
    baseline_id: { type: "string" },
    target: { type: "string" },
    window: windowSchema,
    session: { type: "string" },
    name: { type: "string" },
    user_context: {
      type: "object",
      properties: {
        build_label: { type: "string" },
        workload: { type: "string" },
        goal: { type: "string", enum: GOALS },
        test_mode: { type: "string", enum: ["fixed_duration", "fixed_work"] },
        concurrency: { type: "number" },
        offered_load: { type: "string" },
        work_completed: { type: "number" },
        work_unit: { type: "string" },
        errors: { type: "number" },
      },
    },
  },
};

export function performanceTools(
  get: (path: string) => Promise<unknown>,
  fleet: () => Promise<Fleet>,
  storePath: string,
): Tool[] {
  return [
    {
      name: "list_sessions",
      description:
        "Discover monitored process lifetimes and sampler sessions across stored day files. Groups reconnect sessions sharing (host, target, pid, process_start) while keeping restarts separate, and shows observed bounds, thread lifetimes, peak RSS, pipeline availability, exits, and reconnect gaps. Bounded to 16 KiB.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "string",
            description: "Optional exact target key from list_targets.",
          },
          window: windowSchema,
        },
      },
      async run(args) {
        const target = targetInput(args.target, false);
        const window =
          args.window !== undefined ? windowInput(args.window) : undefined;
        const params = new URLSearchParams();
        if (target) params.set("target", target);
        if (window) {
          params.set("start", String(window.start));
          params.set("end", String(window.end));
        }
        const query = params.toString();
        const raw = await get(`/api/sessions${query ? `?${query}` : ""}`);
        const parsed = parseSessions(raw);
        if (!parsed)
          throw new ToolError(
            "Collector returned an unreadable sessions reply.",
          );
        const lifetimes = groupProcessLifetimes(parsed.sessions);
        const rows = lifetimes.map((l) => ({
          target_key: l.target_key,
          host: l.host,
          target: l.target,
          pid: l.pid,
          process_start: l.process_start,
          sessions: l.sessions.map((s) => s.session),
          first_ts: l.first_ts,
          last_ts: l.last_ts,
          detail_truncated: l.detail_truncated,
          rollup_rows: l.rollup_rows,
          valid_rollups: l.valid_rollups,
          invalid_rollups: l.invalid_rollups,
          thread_lifetimes: l.thread_lifetimes,
          resource_samples: l.resource_samples,
          peak_rss_bytes: l.peak_rss_bytes,
          has_pipeline: l.has_pipeline,
          exit: l.exit,
          reconnect_gaps: l.reconnect_gaps,
          boundary_uncertain: l.boundary_uncertain,
        }));
        const total = rows.length;
        for (;;) {
          const text = JSON.stringify({
            target: target ?? null,
            window: window ?? null,
            window_s: parsed.window_s,
            truncated: parsed.truncated,
            read_error: parsed.read_error,
            lifetimes: rows,
            omitted_lifetimes: total - rows.length,
          });
          if (Buffer.byteLength(text) <= LIMITS.bytes) return text;
          if (!rows.length)
            throw new ToolError(
              "Session list exceeds 16 KiB. Filter by target or window.",
            );
          rows.pop();
        }
      },
    },
    {
      name: "diagnose_performance",
      description:
        "Rank the most serious performance problems for a live target or recorded window [start,end), grouping related symptoms, separating severity from confidence, separating host/cgroup/application effects, incorporating stored incidents when available, and optionally comparing against a saved baseline or reference window. Distinguishes quiet complete intervals from recording gaps. Bounded to 16 KiB.",
      inputSchema: {
        type: "object",
        required: ["target"],
        additionalProperties: false,
        properties: {
          target: { type: "string", description: "Exact target key." },
          window: windowSchema,
          session: { type: "string" },
          goal: { type: "string", enum: GOALS },
          reference_baseline_id: {
            type: "string",
            description: "Optional saved baseline ID from list_baselines.",
          },
          reference_window: windowSchema,
        },
      },
      async run(args) {
        const target = targetInput(args.target, true);
        const goal = goalInput(args.goal);
        const session = sessionInput(args.session);
        let selected: ProfileRun | undefined;
        let window = undefined;
        let source = "live fleet";
        if (args.window !== undefined) {
          window = windowInput(args.window);
          const data = await fullRecordedProfile(
            window,
            (path) =>
              get(path + "&" + new URLSearchParams({ target }).toString()),
            { concurrency: 1, session },
          );
          if (data.runs.length > 1) {
            const ids = data.runs
              .map((r) => `session=${r.session} (PID ${String(r.pid)})`)
              .join(", ");
            throw new ToolError(
              `Window crosses ${String(data.runs.length)} sessions (${ids}). Pass session to diagnose one process lifetime cleanly.`,
            );
          }
          selected = data.runs[0];
          source = selected?.coverage.rollup_available
            ? "rollups + sampled replay"
            : "sampled replay";
        } else {
          const live = await fleet();
          const view = live.views.get(target);
          const info = live.targets.find((t) => t.key === target);
          if (!view || !info)
            throw new ToolError("No readable live view for this target key.");
          const prof = profile(
            info.status === "live" && !info.archived
              ? [
                  {
                    ...view,
                    recorded_at: view.recorded_at ?? Date.now() / 1000,
                  },
                ]
              : [],
          );
          selected = prof.runs[0];
        }

        if (!selected) {
          return JSON.stringify({
            target,
            source,
            window: window ?? null,
            diagnosis_status: "insufficient_data",
            summary:
              "No usable recordings or live observations found for this target/window.",
            problems: [],
            coverage_notes: [
              "Check target status, replay recording settings, or choose another time range.",
            ],
          });
        }

        let reference: SavedBaseline | ProfileRun | null = null;
        if (args.reference_baseline_id !== undefined) {
          const resolved = await resolveRunRef(
            { baseline_id: args.reference_baseline_id },
            get,
          );
          reference = resolved.baseline;
        } else if (args.reference_window !== undefined) {
          const refWin = windowInput(args.reference_window);
          const refData = await fullRecordedProfile(
            refWin,
            (path) =>
              get(path + "&" + new URLSearchParams({ target }).toString()),
            { concurrency: 1 },
          );
          reference = refData.runs[0] ?? null;
        }

        const episodes = readEpisodesBestEffort(
          storePath,
          target,
          window?.start ?? selected.first - 60,
          window?.end ?? selected.last + 1,
        );
        const report = rankProblems({
          run: selected,
          window,
          reference,
          episodes,
          goal,
        });
        const problems = [...report.problems];
        const total = problems.length;
        for (;;) {
          const text = JSON.stringify({
            target,
            source,
            window: window ?? null,
            session: selected.session,
            pid: selected.pid,
            diagnosis_status: report.status,
            goal: report.goal,
            summary: report.summary,
            reference_label: report.reference_label,
            problems,
            omitted_problems: total - problems.length,
            coverage: selected.coverage,
            coverage_notes: report.coverage_notes,
          });
          if (Buffer.byteLength(text) <= LIMITS.bytes) return text;
          if (!problems.length)
            throw new ToolError(
              "Diagnosis exceeds 16 KiB. Narrow the time window.",
            );
          problems.pop();
        }
      },
    },
    {
      name: "list_baselines",
      description:
        "List saved performance baselines (read-only) with build labels, workloads, goals, observed windows, key metrics, and whether original recordings remain available for drill-down or have expired. Bounded to 16 KiB.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "string",
            description: "Optional exact target key to filter saved baselines.",
          },
        },
      },
      async run(args) {
        const target = targetInput(args.target, false);
        const query = target
          ? `?${new URLSearchParams({ target }).toString()}`
          : "";
        const parsed = parseBaselinesList(await get(`/api/baselines${query}`));
        if (!parsed)
          throw new ToolError(
            "Collector returned an unreadable baselines reply.",
          );
        const boundsCache = new Map<
          string,
          { first: number | null; last: number | null } | null
        >();
        const rows = [];
        for (const item of parsed.baselines) {
          let bounds = boundsCache.get(item.target_key);
          if (bounds === undefined) {
            bounds = await replayBoundsFor(get, item.target_key);
            boundsCache.set(item.target_key, bounds);
          }
          rows.push({
            id: item.id,
            name: item.name,
            target_key: item.target_key,
            created_at: item.created_at,
            identity: {
              session: item.identity.session,
              pid: item.identity.pid,
              executable: item.identity.executable,
              cpus_allowed: item.identity.cpus_allowed,
            },
            window: item.window,
            user_context: item.user_context,
            key_metrics: {
              cpu_pct: item.metrics.cpu_pct,
              run_delay_pct: item.metrics.run_delay_pct,
              peak_rss_bytes: item.metrics.peak_rss_bytes,
            },
            drilldown: drilldownStatus(item, bounds),
          });
        }
        const total = rows.length;
        for (;;) {
          const text = JSON.stringify({
            target: target ?? null,
            max_baselines: parsed.max_baselines,
            read_errors: parsed.read_errors,
            baselines: rows,
            omitted_baselines: total - rows.length,
          });
          if (Buffer.byteLength(text) <= LIMITS.bytes) return text;
          if (!rows.length)
            throw new ToolError(
              "Baseline list exceeds 16 KiB. Filter by target.",
            );
          rows.pop();
        }
      },
    },
    {
      name: "compare_runs",
      description:
        "Compare a baseline run against a candidate run (saved baseline IDs, recorded windows, or repeated trial arrays) using the exact dashboard comparison rules. Reports comparability warnings first, separates rate/total/per-operation cost, combines compatible pipeline histograms, prevents zero-baseline fabricated percentages, and matches thread groups. Read-only and bounded to 16 KiB.",
      inputSchema: {
        type: "object",
        required: ["baseline", "candidate"],
        additionalProperties: false,
        properties: {
          baseline: {
            oneOf: [
              runRefSchema,
              { type: "array", items: runRefSchema, minItems: 1, maxItems: 10 },
            ],
          },
          candidate: {
            oneOf: [
              runRefSchema,
              { type: "array", items: runRefSchema, minItems: 1, maxItems: 10 },
            ],
          },
          goal: { type: "string", enum: GOALS },
          include_unchanged: { type: "boolean" },
        },
      },
      async run(args) {
        const goal = args.goal === undefined ? undefined : goalInput(args.goal);
        const includeUnchanged = args.include_unchanged === true;
        const resolveList = async (raw: unknown): Promise<ResolvedRun[]> => {
          const items = Array.isArray(raw) ? raw : [raw];
          if (items.length === 0 || items.length > 10)
            throw new ToolError("Provide 1 to 10 run references per side.");
          const out: ResolvedRun[] = [];
          for (const item of items) out.push(await resolveRunRef(item, get));
          return out;
        };
        const baseList = await resolveList(args.baseline);
        const candList = await resolveList(args.candidate);
        const basePrimary = baseList[0];
        const candPrimary = candList[0];
        if (!basePrimary || !candPrimary)
          throw new ToolError("Both baseline and candidate are required.");
        const result = compareRuns({
          baseline: basePrimary.baseline,
          candidate: candPrimary.baseline,
          goal,
          baselineTrials: baseList.map((r) => r.baseline),
          candidateTrials: candList.map((r) => r.baseline),
        });
        const shownMetrics = includeUnchanged
          ? [...result.metrics]
          : result.metrics.filter(
              (m) => m.verdict !== "unchanged" || m.category === "efficiency",
            );
        const groups = [...result.thread_groups];
        const totalMetrics = shownMetrics.length;
        const totalGroups = groups.length;
        for (;;) {
          const text = JSON.stringify({
            goal: result.goal,
            repeatability: result.repeatability,
            baseline: { ...result.baseline, drilldown: basePrimary.drilldown },
            candidate: {
              ...result.candidate,
              drilldown: candPrimary.drilldown,
            },
            comparability_warnings: result.comparability_warnings,
            unsupported_claims: result.unsupported_claims,
            work_basis: result.work_basis,
            improvements: result.improvements.slice(0, 6),
            regressions: result.regressions.slice(0, 6),
            metrics: shownMetrics,
            omitted_metrics: totalMetrics - shownMetrics.length,
            unchanged_metrics_count: result.metrics.filter(
              (m) => m.verdict === "unchanged",
            ).length,
            thread_groups: groups,
            omitted_groups: totalGroups - groups.length,
          });
          if (Buffer.byteLength(text) <= LIMITS.bytes) return text;
          if (groups.length > 0) groups.pop();
          else if (shownMetrics.length > 0) shownMetrics.pop();
          else
            throw new ToolError(
              "Run comparison exceeds 16 KiB. Omit include_unchanged.",
            );
        }
      },
    },
  ];
}
