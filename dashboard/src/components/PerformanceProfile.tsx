import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getJson, postJson } from "../api/client";
import {
  groupProcessLifetimes,
  parseBaselinesList,
  parseSavedBaseline,
  parseSessions,
  type GoalMetric,
  type ProcessLifetime,
  type RunUserContext,
  type SavedBaseline,
  type SavedBaselineSummary,
  type TestMode,
} from "../api/performance";
import { Help } from "../help/Help";
import {
  buildBaselinePayload,
  drilldownStatus,
  profileRunToBaseline,
} from "../lib/compare";
import { rankProblems } from "../lib/diagnosis";
import { bytes, clock, date, duration, num, pct, perSec } from "../lib/format";
import {
  fullRecordedProfile,
  metrics,
  type Metric,
  type Profile,
  type ProfileRun,
  type ProfileWindow,
} from "../lib/profile";
import { RunComparisonView } from "./RunComparisonView";
import "./profile.css";

const labels: Record<Metric, string> = {
  cpu_pct: "CPU",
  user_pct: "User",
  system_pct: "System",
  run_delay_pct: "Runnable delay",
  timeslices_per_s: "Scheduler timeslices/s",
  voluntary_switches_per_s: "Voluntary switches/s",
  major_faults_per_s: "Major faults/s",
  read_bps: "Read",
  write_bps: "Write",
};
const format = (key: string, value?: number) =>
  key.endsWith("_pct")
    ? pct(value)
    : key.endsWith("_bps")
      ? perSec(value)
      : key.endsWith("_bytes")
        ? bytes(value)
        : num(value);
const local = (at: number) =>
  new Date(at * 1000 - new Date(at * 1000).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, -1);

type Inspect = (at: number) => void;
type ModeTab = "inspect" | "compare" | "baselines";
type State =
  | { kind: "idle" }
  | { kind: "running"; start: number }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; data: Profile; window: ProfileWindow };

export function PerformanceProfile({
  onInspect,
  recordedAt,
  targetKey,
  replayBounds,
  opened = 0,
}: {
  onInspect: Inspect;
  recordedAt?: number;
  targetKey?: string;
  replayBounds?: { first: number | null; last: number | null } | null;
  opened?: number;
}) {
  const [tab, setTab] = useState<ModeTab>("inspect");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [from, setFrom] = useState(() =>
    local(Math.floor(Date.now() / 1000) - 300),
  );
  const [to, setTo] = useState(() => local(Math.floor(Date.now() / 1000)));
  const [run, setRun] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [goal, setGoal] = useState<GoalMetric>("general");

  // Process lifetimes & saved baselines
  const [lifetimes, setLifetimes] = useState<ProcessLifetime[]>([]);
  const [sessionsTruncated, setSessionsTruncated] = useState(false);
  const [selectedLifetimeId, setSelectedLifetimeId] = useState("");
  const [baselines, setBaselines] = useState<readonly SavedBaselineSummary[]>(
    [],
  );
  const [baselinesNote, setBaselinesNote] = useState<string | null>(null);

  // Comparison state (Baseline A vs Candidate B)
  const [compareBaseline, setCompareBaseline] = useState<SavedBaseline | null>(
    null,
  );
  const [compareCandidate, setCompareCandidate] =
    useState<SavedBaseline | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);

  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (state.kind !== "running") return;
    const timer = setInterval(() => {
      setElapsed(Date.now() / 1000 - state.start);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [state]);

  const refreshMetadata = useCallback(
    async (signal: AbortSignal) => {
      try {
        const rawSessions = await getJson<unknown>("/api/sessions", signal);
        const parsed = parseSessions(rawSessions);
        if (parsed && !signal.aborted) {
          setLifetimes(groupProcessLifetimes(parsed.sessions));
          setSessionsTruncated(parsed.truncated);
        }
      } catch {
        // Sessions endpoint may be absent in unit-test mocks or older collectors.
      }
      try {
        const path = targetKey
          ? `/api/baselines?${new URLSearchParams({ target: targetKey }).toString()}`
          : "/api/baselines";
        const rawBaselines = await getJson<unknown>(path, signal);
        const parsed = parseBaselinesList(rawBaselines);
        if (parsed && !signal.aborted) setBaselines(parsed.baselines);
      } catch {
        // Baselines endpoint may be absent in minimal mocks.
      }
    },
    [targetKey],
  );

  // Load sessions and baselines only when the user opens Profile, switches
  // to Compare/Baselines, or clicks Discover runs (zero extra requests on
  // initial target page load).
  const [metadataLoaded, setMetadataLoaded] = useState(false);
  useEffect(() => {
    if (opened === 0) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const rawSessions = await getJson<unknown>("/api/sessions", signal);
        const parsed = parseSessions(rawSessions);
        if (parsed && !signal.aborted) {
          setLifetimes(groupProcessLifetimes(parsed.sessions));
          setSessionsTruncated(parsed.truncated);
        }
      } catch {
        // Sessions endpoint may be absent in unit-test mocks or older collectors.
      }
      try {
        const path = targetKey
          ? `/api/baselines?${new URLSearchParams({ target: targetKey }).toString()}`
          : "/api/baselines";
        const rawBaselines = await getJson<unknown>(path, signal);
        const parsed = parseBaselinesList(rawBaselines);
        if (parsed && !signal.aborted) setBaselines(parsed.baselines);
      } catch {
        // Baselines endpoint may be absent in minimal mocks.
      }
      if (!signal.aborted) setMetadataLoaded(true);
    })();
    return () => {
      controller.abort();
    };
  }, [opened, targetKey]);

  function triggerMetadataLoad() {
    const controller = new AbortController();
    void refreshMetadata(controller.signal).then(() => {
      setMetadataLoaded(true);
    });
  }

  async function load(window: ProfileWindow, session?: string) {
    active.current?.abort();
    if (!(
      window.start >= 0 &&
      window.end > window.start &&
      window.end <= 253402214400
    )) {
      setState({
        kind: "error",
        message: "Choose a start before the end of the profile.",
      });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    try {
      const data = await fullRecordedProfile(
        window,
        (path) => getJson(path, controller.signal),
        { session },
      );
      if (!controller.signal.aborted) {
        setRun(0);
        setState({ kind: "ready", data, window });
        if (!metadataLoaded) triggerMetadataLoad();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        controller.abort();
        setState({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "Could not load recordings.",
        });
      }
    }
  }

  async function fetchFullBaseline(id: string): Promise<SavedBaseline | null> {
    const controller = new AbortController();
    const raw = await getJson<unknown>(
      `/api/baselines?${new URLSearchParams({ id }).toString()}`,
      controller.signal,
    );
    return parseSavedBaseline(raw);
  }

  const [currentUserContext, setCurrentUserContext] = useState<RunUserContext>({
    goal: "general",
    test_mode: null,
  });

  async function compareCurrentWithBaseline(
    baselineId: string,
    currentRun: ProfileRun,
    currentWindow: ProfileWindow,
    userContext: RunUserContext = currentUserContext,
  ) {
    setCompareLoading(true);
    setCompareError(null);
    try {
      const base = await fetchFullBaseline(baselineId);
      if (!base) throw Error("Saved baseline could not be loaded.");
      const cand = profileRunToBaseline(
        {
          name: `Current · PID ${String(currentRun.pid)}`,
          targetKey: targetKey || base.target_key,
          run: currentRun,
          window: currentWindow,
          userContext: { ...userContext, goal },
        },
        `current:${currentRun.session}`,
      );
      setCompareBaseline(base);
      setCompareCandidate(cand);
      setTab("compare");
    } catch (error) {
      setCompareError(
        error instanceof Error ? error.message : "Could not load baseline.",
      );
    } finally {
      setCompareLoading(false);
    }
  }

  async function loadIntoCompareSlot(
    slot: "baseline" | "candidate",
    baselineId: string,
  ) {
    setCompareLoading(true);
    setCompareError(null);
    try {
      const full = await fetchFullBaseline(baselineId);
      if (!full) throw Error("Saved baseline could not be loaded.");
      if (slot === "baseline") setCompareBaseline(full);
      else setCompareCandidate(full);
      setTab("compare");
    } catch (error) {
      setCompareError(
        error instanceof Error ? error.message : "Could not load baseline.",
      );
    } finally {
      setCompareLoading(false);
    }
  }

  async function deleteBaseline(id: string) {
    setBaselinesNote(null);
    try {
      await postJson("/api/baselines/delete", { id });
      setBaselines((prev) => prev.filter((b) => b.id !== id));
      if (compareBaseline?.id === id) setCompareBaseline(null);
      if (compareCandidate?.id === id) setCompareCandidate(null);
      setBaselinesNote("Deleted saved baseline.");
    } catch (error) {
      setBaselinesNote(
        error instanceof Error ? error.message : "Could not delete baseline.",
      );
    }
  }

  const running = state.kind === "running";
  const selected = state.kind === "ready" ? state.data.runs[run] : undefined;
  const chosenLifetime = lifetimes.find((l) => l.id === selectedLifetimeId);

  function selectLifetime(lifetimeId: string, warmupSkipS = 0) {
    setSelectedLifetimeId(lifetimeId);
    const lt = lifetimes.find((l) => l.id === lifetimeId);
    if (!lt || lt.first_ts === null || lt.last_ts === null) return;
    const start = Math.min(lt.last_ts - 1, lt.first_ts + warmupSkipS);
    const end = Math.max(start + 1, lt.last_ts + 1);
    setFrom(local(start));
    setTo(local(end));
    void load(
      { start, end },
      lt.sessions.length === 1 ? lt.sessions[0]?.session : undefined,
    );
  }

  return (
    <section
      className="block card performance-profile"
      id="performance-profile"
    >
      <Help
        as="div"
        topic="profile"
        sources={["timeline", "switches", "delay"]}
      >
        <h2>Performance profile</h2>
      </Help>

      <div className="profile-tabs" role="tablist" aria-label="Profile views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "inspect"}
          className={tab === "inspect" ? "active" : ""}
          onClick={() => {
            setTab("inspect");
          }}
        >
          Inspect &amp; diagnose
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "compare"}
          className={tab === "compare" ? "active" : ""}
          onClick={() => {
            setTab("compare");
            triggerMetadataLoad();
          }}
        >
          Compare runs
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "baselines"}
          className={tab === "baselines" ? "active" : ""}
          onClick={() => {
            setTab("baselines");
            triggerMetadataLoad();
          }}
        >
          Saved baselines ({baselines.length})
        </button>
      </div>

      {tab === "inspect" && (
        <>
          <div className="profile-controls">
            <button
              type="button"
              className="primary"
              onClick={() => {
                const now = Date.now() / 1000;
                if (running) {
                  setTo(local(now));
                  void load({ start: state.start, end: now });
                } else {
                  active.current?.abort();
                  setFrom(local(now));
                  setElapsed(0);
                  setState({ kind: "running", start: now });
                }
              }}
            >
              {running ? "End profiling" : "Start profiling"}
            </button>
            {running ? (
              <>
                <strong>
                  Started {clock(state.start)} · {Math.floor(elapsed)} s
                </strong>
                <button
                  type="button"
                  onClick={() => {
                    setState({ kind: "idle" });
                  }}
                >
                  Cancel
                </button>
              </>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void load({
                    start: Date.parse(from) / 1000,
                    end: Date.parse(to) / 1000,
                  });
                }}
              >
                <label>
                  From
                  <input
                    type="datetime-local"
                    required
                    step="any"
                    value={from}
                    onChange={(e) => {
                      setFrom(e.target.value);
                    }}
                  />
                </label>
                <label>
                  To
                  <input
                    type="datetime-local"
                    required
                    step="any"
                    value={to}
                    onChange={(e) => {
                      setTo(e.target.value);
                    }}
                  />
                </label>
                <button type="submit">View profile</button>
                {recordedAt !== undefined && (
                  <button
                    type="button"
                    onClick={() => {
                      setFrom(local(recordedAt - 300));
                      setTo(local(recordedAt + 0.001));
                    }}
                  >
                    Use 5 min to timeline cursor
                  </button>
                )}
              </form>
            )}
          </div>

          {!running && (
            <div className="profile-controls">
              <button type="button" onClick={triggerMetadataLoad}>
                {lifetimes.length > 0
                  ? "Refresh process lifetimes"
                  : "Discover process lifetimes"}
              </button>
              {lifetimes.length > 0 && (
                <label>
                  Process lifetime{" "}
                  <select
                    aria-label="Process lifetime"
                    value={selectedLifetimeId}
                    onChange={(e) => {
                      selectLifetime(e.target.value, 0);
                    }}
                  >
                    <option value="">Choose a recorded process run…</option>
                    {lifetimes.map((lt) => (
                      <option key={lt.id} value={lt.id}>
                        PID {lt.pid} ·{" "}
                        {lt.first_ts !== null ? date(lt.first_ts) : "?"} –{" "}
                        {lt.last_ts !== null ? clock(lt.last_ts) : "?"} ·{" "}
                        {lt.thread_lifetimes === null
                          ? "threads unknown (scan truncated)"
                          : lt.detail_truncated
                            ? `${String(lt.thread_lifetimes)}+ threads (partial)`
                            : `${String(lt.thread_lifetimes)} threads`}
                        {lt.sessions.length > 1
                          ? ` · ${String(lt.sessions.length)} sessions (reconnected)`
                          : ""}
                        {lt.exit ? ` · exited (${lt.exit.reason})` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {chosenLifetime &&
                chosenLifetime.first_ts !== null &&
                chosenLifetime.last_ts !== null &&
                chosenLifetime.last_ts - chosenLifetime.first_ts > 20 && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        selectLifetime(chosenLifetime.id, 10);
                      }}
                    >
                      Skip 10 s warm-up
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        selectLifetime(chosenLifetime.id, 30);
                      }}
                    >
                      Skip 30 s warm-up
                    </button>
                  </>
                )}
            </div>
          )}
          {sessionsTruncated && (
            <p className="profile-note">
              Session discovery hit the collector scan cap; older runs show
              unknown or partial thread counts until loaded.
            </p>
          )}
          {chosenLifetime && chosenLifetime.reconnect_gaps.length > 0 && (
            <p className="profile-note">
              Sampler reconnected {chosenLifetime.reconnect_gaps.length}{" "}
              {chosenLifetime.reconnect_gaps.length === 1 ? "time" : "times"}{" "}
              during PID {chosenLifetime.pid} (uncertain boundaries across
              gaps).
            </p>
          )}

          <p className="profile-note">
            Marks a time range in existing recordings and thread rollups.
            Sampling stays unchanged. Times are local, end exclusive.
          </p>
          {state.kind === "loading" && (
            <p role="status">Reading recorded observations and rollups…</p>
          )}
          {state.kind === "error" && <p role="alert">{state.message}</p>}
          {state.kind === "ready" && (
            <>
              <p role="status">
                <strong>
                  {date(state.window.start)} – {date(state.window.end)}
                </strong>{" "}
                · {duration(state.window.end - state.window.start)} ·{" "}
                {state.data.recordings}{" "}
                {state.data.recordings === 1
                  ? "distinct recording"
                  : "distinct recordings"}{" "}
                · {state.data.skipped} unavailable
              </p>
              {!selected ? (
                <p>
                  No usable recordings in this period. Check recording settings
                  or choose another range.
                </p>
              ) : (
                <>
                  {state.data.runs.length > 1 && (
                    <label>
                      Range crosses {state.data.runs.length} sessions · select
                      one to inspect or save separately{" "}
                      <select
                        value={run}
                        onChange={(e) => {
                          setRun(Number(e.target.value));
                        }}
                      >
                        {state.data.runs.map((r, i) => (
                          <option key={i} value={i}>
                            PID {r.pid} · {date(r.first)} · session {r.session}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <Report
                    key={`${selected.session}-${String(run)}`}
                    run={selected}
                    window={state.window}
                    targetKey={targetKey || "default"}
                    goal={goal}
                    onGoalChange={setGoal}
                    baselines={baselines}
                    onSaved={(saved) => {
                      setBaselines((prev) => [saved, ...prev]);
                    }}
                    onContextChange={setCurrentUserContext}
                    onCompareWith={(baselineId, userContext) => {
                      setCurrentUserContext(userContext);
                      void compareCurrentWithBaseline(
                        baselineId,
                        selected,
                        state.window,
                        userContext,
                      );
                    }}
                    onInspect={onInspect}
                  />
                </>
              )}
            </>
          )}
        </>
      )}

      {tab === "compare" && (
        <>
          <div className="profile-controls">
            <label>
              Baseline (A){" "}
              <select
                aria-label="Select baseline A"
                value={compareBaseline?.id ?? ""}
                onChange={(e) => {
                  if (e.target.value)
                    void loadIntoCompareSlot("baseline", e.target.value);
                }}
              >
                <option value="">Choose saved baseline…</option>
                {baselines.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.user_context.build_label
                      ? ` (${b.user_context.build_label})`
                      : ""}{" "}
                    · {date(b.window.start)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Candidate (B){" "}
              <select
                aria-label="Select candidate B"
                value={compareCandidate?.id ?? ""}
                onChange={(e) => {
                  if (e.target.value)
                    void loadIntoCompareSlot("candidate", e.target.value);
                }}
              >
                <option value="">Choose saved baseline…</option>
                {baselines.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.user_context.build_label
                      ? ` (${b.user_context.build_label})`
                      : ""}{" "}
                    · {date(b.window.start)}
                  </option>
                ))}
              </select>
            </label>
            {selected && state.kind === "ready" && (
              <button
                type="button"
                onClick={() => {
                  setCompareCandidate(
                    profileRunToBaseline(
                      {
                        name: `Current · PID ${String(selected.pid)}`,
                        targetKey: targetKey || "default",
                        run: selected,
                        window: state.window,
                        userContext: { ...currentUserContext, goal },
                      },
                      `current:${selected.session}`,
                    ),
                  );
                }}
              >
                Use current profile as Candidate B
              </button>
            )}
          </div>
          {compareLoading && <p role="status">Loading saved baseline…</p>}
          {compareError && <p role="alert">{compareError}</p>}
          {compareBaseline && compareCandidate ? (
            <RunComparisonView
              baseline={compareBaseline}
              candidate={compareCandidate}
              goal={goal}
              onGoalChange={setGoal}
              onSwap={() => {
                setCompareBaseline(compareCandidate);
                setCompareCandidate(compareBaseline);
              }}
              onInspect={onInspect}
              replayBounds={replayBounds}
            />
          ) : (
            <p className="profile-note">
              Select a saved baseline (A) and either a second saved baseline or
              the currently inspected profile (B) to compare equivalent work,
              latency, resource costs, and thread groups.
            </p>
          )}
        </>
      )}

      {tab === "baselines" && (
        <div>
          {baselinesNote && <p role="status">{baselinesNote}</p>}
          {baselines.length === 0 ? (
            <p className="profile-note">
              No saved baselines yet. Inspect a recorded interval and choose{" "}
              <strong>Save as baseline</strong> to preserve its summary,
              histograms, and elapsed-time overlay across restarts and data
              expiry.
            </p>
          ) : (
            <div className="profile-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Name &amp; build</th>
                    <th>Interval</th>
                    <th>Goal / workload</th>
                    <th>CPU / Peak RSS</th>
                    <th>Recordings</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {baselines.map((b) => {
                    const drill = drilldownStatus(b, replayBounds);
                    return (
                      <tr key={b.id}>
                        <th>
                          {b.name}
                          {b.user_context.build_label && (
                            <span className="profile-badge">
                              {b.user_context.build_label}
                            </span>
                          )}
                        </th>
                        <td>
                          {date(b.window.start)} (
                          {duration(b.window.duration_s)})
                        </td>
                        <td>
                          {b.user_context.goal}
                          {b.user_context.workload
                            ? ` · ${b.user_context.workload}`
                            : ""}
                        </td>
                        <td>
                          {pct(b.metrics.cpu_pct ?? undefined)} ·{" "}
                          {bytes(b.metrics.peak_rss_bytes ?? undefined)}
                        </td>
                        <td>
                          <span
                            className={`profile-badge ${drill.status === "expired" ? "warn-badge" : ""}`}
                            title={drill.detail}
                          >
                            {drill.status}
                          </span>
                        </td>
                        <td className="baseline-actions">
                          {selected && state.kind === "ready" && (
                            <button
                              type="button"
                              onClick={() => {
                                void compareCurrentWithBaseline(
                                  b.id,
                                  selected,
                                  state.window,
                                );
                              }}
                            >
                              Compare with current
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              void loadIntoCompareSlot("baseline", b.id);
                            }}
                          >
                            Set A
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void loadIntoCompareSlot("candidate", b.id);
                            }}
                          >
                            Set B
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void deleteBaseline(b.id);
                            }}
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function Report({
  run,
  window,
  targetKey,
  goal,
  onGoalChange,
  baselines,
  onSaved,
  onContextChange,
  onCompareWith,
  onInspect,
}: {
  run: ProfileRun;
  window: ProfileWindow;
  targetKey: string;
  goal: GoalMetric;
  onGoalChange: (goal: GoalMetric) => void;
  baselines: readonly SavedBaselineSummary[];
  onSaved: (saved: SavedBaselineSummary) => void;
  onContextChange: (context: RunUserContext) => void;
  onCompareWith: (baselineId: string, context: RunUserContext) => void;
  onInspect: Inspect;
}) {
  const [sort, setSort] = useState<Metric>("cpu_pct");
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(25);
  const [saveOpen, setSaveOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [saveName, setSaveName] = useState(
    () => `PID ${String(run.pid)} · ${date(window.start)}`,
  );
  const [buildLabel, setBuildLabel] = useState("");
  const [workload, setWorkload] = useState("");
  const [testMode, setTestMode] = useState<TestMode | "">("");
  const [concurrency, setConcurrency] = useState("");
  const [offeredLoad, setOfferedLoad] = useState("");
  const [workCompleted, setWorkCompleted] = useState("");
  const [workUnit, setWorkUnit] = useState("requests");
  const [errorsCount, setErrorsCount] = useState("");
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [compareBaselineId, setCompareBaselineId] = useState(
    () => baselines[0]?.id ?? "",
  );

  const buildCurrentContext = useCallback((): RunUserContext => {
    const parseOptNum = (s: string) => {
      if (!s.trim()) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    return {
      build_label: buildLabel.trim() || null,
      workload: workload.trim() || null,
      goal,
      test_mode: testMode === "" ? null : testMode,
      concurrency: parseOptNum(concurrency),
      offered_load: offeredLoad.trim() || null,
      work_completed: parseOptNum(workCompleted),
      work_unit: workCompleted.trim() ? workUnit.trim() || "ops" : null,
      errors: parseOptNum(errorsCount),
      phases: {
        measured_start: window.start,
        measured_end: window.end,
      },
    };
  }, [
    buildLabel,
    workload,
    goal,
    testMode,
    concurrency,
    offeredLoad,
    workCompleted,
    workUnit,
    errorsCount,
    window.start,
    window.end,
  ]);

  useEffect(() => {
    onContextChange(buildCurrentContext());
  }, [buildCurrentContext, onContextChange]);

  const diagnosis = useMemo(
    () => rankProblems({ run, window, goal }),
    [run, window, goal],
  );

  const rows = run.threads
    .filter(
      (t) =>
        t.name.toLowerCase().includes(filter.toLowerCase()) ||
        String(t.tid).includes(filter),
    )
    .sort(
      (a, b) => (b.metrics[sort]?.mean ?? -1) - (a.metrics[sort]?.mean ?? -1),
    );
  const totals = run.observed_thread_sums;
  const peaks = run.peaks.filter(
    (p) =>
      [
        "cpu_pct",
        "run_delay_pct",
        "timeslices_per_s",
        "voluntary_switches_per_s",
        "major_faults_per_s",
      ].includes(p.metric) && p.value > 0,
  );

  async function handleSave(e: { preventDefault: () => void }) {
    e.preventDefault();
    if (!saveName.trim()) return;
    setSaving(true);
    setSaveStatus(null);
    try {
      const payload = buildBaselinePayload({
        name: saveName,
        targetKey,
        run,
        window,
        userContext: buildCurrentContext(),
      });
      const reply = await postJson<{ id: string; baseline: SavedBaseline }>(
        "/api/baselines",
        payload,
      );
      onSaved(reply.baseline);
      setSaveStatus(`Saved baseline "${reply.baseline.name}".`);
      setSaveOpen(false);
    } catch (error) {
      setSaveStatus(
        error instanceof Error ? error.message : "Could not save baseline.",
      );
    } finally {
      setSaving(false);
    }
  }

  const contextFields = (
    <div className="baseline-grid">
      <label>
        Build label (user input)
        <input
          type="text"
          placeholder="e.g. git:a1b2c3 or v2.1"
          value={buildLabel}
          onChange={(e) => {
            setBuildLabel(e.target.value);
          }}
        />
      </label>
      <label>
        Workload description (user input)
        <input
          type="text"
          placeholder="e.g. 10k req/s steady load"
          value={workload}
          onChange={(e) => {
            setWorkload(e.target.value);
          }}
        />
      </label>
      <label>
        Goal metric
        <select
          value={goal}
          onChange={(e) => {
            onGoalChange(e.target.value as GoalMetric);
          }}
        >
          <option value="general">General</option>
          <option value="latency">Latency</option>
          <option value="throughput">Throughput</option>
          <option value="cpu_cost">CPU cost</option>
          <option value="memory">Memory</option>
        </select>
      </label>
      <label>
        Test mode
        <select
          value={testMode}
          onChange={(e) => {
            const v = e.target.value;
            setTestMode(v === "fixed_duration" || v === "fixed_work" ? v : "");
          }}
        >
          <option value="">Unspecified</option>
          <option value="fixed_duration">Fixed duration</option>
          <option value="fixed_work">Fixed amount of work</option>
        </select>
      </label>
      <label>
        Concurrency (user input)
        <input
          type="number"
          min="1"
          step="any"
          placeholder="e.g. 16"
          value={concurrency}
          onChange={(e) => {
            setConcurrency(e.target.value);
          }}
        />
      </label>
      <label>
        Offered load (user input)
        <input
          type="text"
          placeholder="e.g. 5000 req/s"
          value={offeredLoad}
          onChange={(e) => {
            setOfferedLoad(e.target.value);
          }}
        />
      </label>
      <label>
        Work completed (user input)
        <input
          type="number"
          min="0"
          step="any"
          placeholder="e.g. 50000"
          value={workCompleted}
          onChange={(e) => {
            setWorkCompleted(e.target.value);
          }}
        />
      </label>
      <label>
        Work unit
        <input
          type="text"
          placeholder="requests"
          value={workUnit}
          onChange={(e) => {
            setWorkUnit(e.target.value);
          }}
        />
      </label>
      <label>
        Errors (user input)
        <input
          type="number"
          min="0"
          step="1"
          placeholder="0"
          value={errorsCount}
          onChange={(e) => {
            setErrorsCount(e.target.value);
          }}
        />
      </label>
    </div>
  );

  return (
    <>
      <div className="profile-controls">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setSaveOpen((prev) => !prev);
            setContextOpen(false);
          }}
        >
          {saveOpen ? "Close baseline form" : "Save as baseline"}
        </button>
        <button
          type="button"
          onClick={() => {
            setContextOpen((prev) => !prev);
            setSaveOpen(false);
          }}
        >
          {contextOpen
            ? "Hide run context"
            : "Set run context (build / work count)"}
        </button>
        {baselines.length > 0 && (
          <>
            <select
              aria-label="Baseline to compare with"
              value={compareBaselineId || baselines[0]?.id || ""}
              onChange={(e) => {
                setCompareBaselineId(e.target.value);
              }}
            >
              {baselines.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                  {b.user_context.build_label
                    ? ` (${b.user_context.build_label})`
                    : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => {
                const id = compareBaselineId || baselines[0]?.id;
                if (id) onCompareWith(id, buildCurrentContext());
              }}
            >
              Compare with baseline
            </button>
          </>
        )}
      </div>

      {saveStatus && <p role="status">{saveStatus}</p>}
      {contextOpen && !saveOpen && (
        <div className="baseline-save-form">
          <h4>Run context (user input for Compare with baseline)</h4>
          <p className="profile-note">
            Kept separate from recorded metrics. Enter work completed here so
            Compare with baseline computes per-operation efficiency.
          </p>
          {contextFields}
        </div>
      )}
      {saveOpen && (
        <form
          className="baseline-save-form"
          onSubmit={(e) => {
            void handleSave(e);
          }}
        >
          <h4>Save as baseline (user context kept separate from recordings)</h4>
          <p className="profile-note">
            Stored on the collector host outside day-file retention so it stays
            comparable after restarts and data expiry. A reused binary path or
            PID cannot prove the binary version; enter a build label if needed.
          </p>
          <div className="baseline-grid">
            <label>
              Name *
              <input
                type="text"
                required
                maxLength={120}
                value={saveName}
                onChange={(e) => {
                  setSaveName(e.target.value);
                }}
              />
            </label>
          </div>
          {contextFields}
          <div className="profile-controls">
            <button type="submit" className="primary" disabled={saving}>
              {saving ? "Saving…" : "Confirm save baseline"}
            </button>
            <button
              type="button"
              onClick={() => {
                setSaveOpen(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <p>
        PID {run.pid} · {run.threads.length}{" "}
        {run.threads.length === 1 ? "thread lifetime" : "thread lifetimes"}
        {run.coverage.short_lived_threads > 0
          ? ` (${String(run.coverage.short_lived_threads)} short-lived)`
          : ""}{" "}
        · {run.frames} {run.frames === 1 ? "observation" : "observations"}
        {run.coverage.rollup_available
          ? ` + ${String(run.coverage.rollup_valid_rows)} valid rollups`
          : ""}{" "}
        from {date(run.first)} to {date(run.last)} · CPU affinity{" "}
        {run.cpus_allowed ?? "unknown"}
        {run.executable ? ` · ${run.executable}` : ""}
      </p>
      <div className="profile-summary">
        <span>
          Observed CPU <strong>{pct(totals.cpu_pct?.mean)}</strong>
        </span>
        <span>
          Process minor faults/s <strong>{num(run.minor_faults?.per_s)}</strong>
        </span>
        <span>
          Process major faults/s <strong>{num(run.major_faults?.per_s)}</strong>
        </span>
        <span>
          Peak RSS <strong>{bytes(run.context.rss_bytes?.peak)}</strong>
        </span>
      </div>
      <p className="profile-note">
        {run.coverage.rollup_available
          ? "Backed by bounded thread rollups plus up to 64 replay snapshots and resource history."
          : "Up to 64 snapshots."}{" "}
        The longest snapshot gap for this session was{" "}
        {num(run.largest_observation_gap_s)} s including window edges. A dash
        means unavailable.
      </p>
      <details>
        <summary>Sampling, rollups and coverage</summary>
        <p className="profile-note">
          Latest sampler interval {num(run.sample_interval_ms)} ms · Recording
          interval {num(run.recording_interval_s)} s · Resources{" "}
          {num(run.resource_interval_s)} s · Memory {num(run.memory_interval_s)}{" "}
          s
        </p>
        {run.coverage.rollup_available && (
          <p className="profile-note">
            Rollups: {run.coverage.rollup_valid_rows} valid,{" "}
            {run.coverage.rollup_invalid_rows} invalid (excluded from means),{" "}
            {run.coverage.rollup_missing_samples} missing samples,{" "}
            {run.coverage.short_lived_threads} short-lived workers discovered.
          </p>
        )}
        <p className="profile-note">
          {run.coverage.unknowns.join(" ")} Rolling rates can include earlier
          work. CPU sums observed threads, 100% per core. Peak packet loss{" "}
          {pct(run.peak_packet_loss_pct)}. Skipped {run.skipped_thread_samples}{" "}
          stale or earlier thread observations.
        </p>
        {run.coverage.affected_metrics.length > 0 && (
          <ul className="profile-note">
            {run.coverage.affected_metrics.map((m, i) => (
              <li key={i}>
                <strong>{m.metric}:</strong> {m.reason}
              </li>
            ))}
          </ul>
        )}
        <p className="profile-note">
          Process fault rates need two distinct memory readings without a
          counter reset. Minor {run.minor_faults?.n ?? 0}, major{" "}
          {run.major_faults?.n ?? 0}.
          {(run.major_faults?.reset || run.minor_faults?.reset) &&
            " Counter reset detected."}
        </p>
      </details>

      <div className="profile-controls">
        <h3>Ranked diagnosis</h3>
        <label>
          Goal{" "}
          <select
            aria-label="Diagnosis goal"
            value={goal}
            onChange={(e) => {
              onGoalChange(e.target.value as GoalMetric);
            }}
          >
            <option value="general">General</option>
            <option value="latency">Latency</option>
            <option value="throughput">Throughput</option>
            <option value="cpu_cost">CPU cost</option>
            <option value="memory">Memory</option>
          </select>
        </label>
        <span
          className={`profile-badge ${diagnosis.status === "problems_found" ? "warn-badge" : ""}`}
        >
          {diagnosis.status === "quiet_complete"
            ? "Quiet · complete coverage"
            : diagnosis.status === "quiet_with_gaps"
              ? "Quiet · gaps present"
              : diagnosis.status === "insufficient_data"
                ? "Insufficient data"
                : `${String(diagnosis.problems.length)} ranked`}
        </span>
      </div>
      <p className="profile-note">{diagnosis.summary}</p>
      {diagnosis.problems.length > 0 && (
        <div className="profile-ranked">
          {diagnosis.problems.map((p) => (
            <article key={p.id} className="ranked-card">
              <div className="ranked-head">
                <span className="profile-badge">#{p.rank}</span>
                <strong className={p.severity}>{p.title}</strong>
                <span className="profile-badge">Severity: {p.severity}</span>
                <span className="profile-badge">
                  Confidence: {p.confidence}
                </span>
                <span className="profile-badge">Scope: {p.scope}</span>
                <button
                  type="button"
                  onClick={() => {
                    onInspect(p.inspect.at);
                  }}
                >
                  Inspect peak ({clock(p.inspect.at)})
                </button>
              </div>
              <p className="profile-note">
                Interval: {clock(p.interval.start)} – {clock(p.interval.end)} (
                {duration(p.interval.duration_s)}) · Basis:{" "}
                {p.basis.replaceAll("_", " ")}
              </p>
              {p.measured_values.length > 0 && (
                <p className="profile-note">
                  <strong>Measured:</strong>{" "}
                  {p.measured_values
                    .map(
                      (m) =>
                        `${m.metric}: ${num(m.value)} ${m.unit} (${m.source})`,
                    )
                    .join(" · ")}
                </p>
              )}
              {p.supporting_signals.length > 0 && (
                <p className="profile-note">
                  <strong>Supporting:</strong> {p.supporting_signals.join(" ")}
                </p>
              )}
              {p.conflicting_signals.length > 0 && (
                <p className="profile-note">
                  <strong>Caveats / conflicting:</strong>{" "}
                  {p.conflicting_signals.join(" ")}
                </p>
              )}
              {p.plausible_explanations.length > 0 && (
                <p className="profile-note">
                  <strong>Plausible explanations:</strong>{" "}
                  {p.plausible_explanations.join(" ")}
                </p>
              )}
              <p className="profile-note">
                <strong>Next check:</strong> {p.next_check}
                {p.parallel_wait_note ? ` (${p.parallel_wait_note})` : ""}
              </p>
            </article>
          ))}
        </div>
      )}

      <h3>Highlights</h3>
      {run.findings.length === 0 && (
        <p>
          {run.threads.length
            ? "No warnings in the sampled recordings."
            : "No fresh thread observations in this session."}
        </p>
      )}
      {run.findings.length > 0 && (
        <div className="profile-findings">
          {run.findings.map((f, i) => (
            <button
              type="button"
              key={i}
              onClick={() => {
                onInspect(f.at);
              }}
            >
              <strong className={f.level}>
                {clock(f.at)} · {f.title}
              </strong>{" "}
              {f.detail}
            </button>
          ))}
        </div>
      )}
      {peaks.length > 0 && (
        <>
          <p className="profile-note">
            Highest observed thread values. Select a peak to inspect its
            recording.
          </p>
          <div className="profile-peaks">
            {peaks.map((p) => (
              <button
                type="button"
                key={p.metric}
                onClick={() => {
                  onInspect(p.at);
                }}
              >
                {labels[p.metric]}
                <strong>{format(p.metric, p.value)}</strong>
                {p.name} · {p.tid} · {clock(p.at)}
              </button>
            ))}
          </div>
        </>
      )}
      <details>
        <summary>
          Resource context · {run.resource_readings} distinct readings
        </summary>
        {run.resource_readings === 0 ? (
          <p>No fresh resource readings in this interval.</p>
        ) : (
          <div className="profile-scroll">
            <table>
              <thead>
                <tr>
                  <th>Measurement</th>
                  <th>Mean</th>
                  <th>Peak</th>
                  <th>Peak time</th>
                  <th>Readings</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(run.context).map(([key, stat]) => (
                  <tr key={key}>
                    <th>{key.replaceAll("_", " ")}</th>
                    <td>{format(key, stat.mean)}</td>
                    <td>{format(key, stat.peak)}</td>
                    <td>{date(stat.at)}</td>
                    <td>{stat.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
      <div className="profile-controls">
        <h3>Thread means</h3>
        <input
          type="search"
          placeholder="Name or TID"
          aria-label="Filter profile threads"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
          }}
        />
        <label>
          Sort by{" "}
          <select
            value={sort}
            onChange={(e) => {
              setSort(metrics.find((m) => m === e.target.value) ?? "cpu_pct");
            }}
          >
            {metrics.map((key) => (
              <option key={key} value={key}>
                {labels[key]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="profile-note">
        Read and write include pipes, sockets and cached files. Wait channels
        are sampled from replay snapshots. Select a value to inspect its peak.
      </p>
      <div className="profile-scroll">
        <table>
          <thead>
            <tr>
              <th>Thread · TID / generation</th>
              <th>Samples</th>
              {metrics.map((m) => (
                <th key={m}>{labels[m]}</th>
              ))}
              <th>States</th>
              <th>Wait channels</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((t) => (
              <tr key={JSON.stringify([t.tid, t.generation, t.first])}>
                <th>
                  {t.name} · {t.tid} / {t.generation ?? "?"}
                  {t.short_lived && (
                    <span className="profile-badge">short-lived</span>
                  )}
                </th>
                <td>{t.observations}</td>
                {metrics.map((m) => {
                  const stat = t.metrics[m];
                  return (
                    <td key={m}>
                      {stat ? (
                        <button
                          type="button"
                          title={`Peak ${format(m, stat.peak)} at ${date(stat.at)} · ${String(stat.n)} readings`}
                          onClick={() => {
                            onInspect(stat.at);
                          }}
                        >
                          {format(m, stat.mean)}
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                  );
                })}
                {[t.states, t.waits].map((items, i) => (
                  <td key={i}>
                    {items.map((x) => x.name + " ×" + String(x.n)).join(", ") ||
                      "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && <p>No matching threads.</p>}
      {rows.length > limit && (
        <button
          type="button"
          onClick={() => {
            setLimit(limit + 25);
          }}
        >
          Show more threads ({rows.length - limit} remaining)
        </button>
      )}
    </>
  );
}
