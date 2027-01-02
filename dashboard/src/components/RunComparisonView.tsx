import { useMemo, useState } from "react";
import type {
  GoalMetric,
  SavedBaseline,
  SavedOverlayPoint,
} from "../api/performance";
import { formatNs } from "../api/pipeline";
import {
  compareRuns,
  drilldownStatus,
  type ComparisonMetricRow,
} from "../lib/compare";
import { bytes, date, duration, num, pct, perSec } from "../lib/format";

type OverlayMetricKey =
  | "cpu_pct"
  | "user_pct"
  | "system_pct"
  | "run_delay_pct"
  | "read_bps"
  | "write_bps"
  | "rss_bytes"
  | "cgroup_throttled_pct"
  | "host_cpu_pressure_pct"
  | "cgroup_cpu_pressure_pct"
  | "host_memory_pressure_pct"
  | "cgroup_memory_pressure_pct"
  | "pipeline_rate_hz"
  | "pipeline_p99_ns";

const OVERLAY_METRICS: readonly {
  readonly key: OverlayMetricKey;
  readonly label: string;
  readonly format: (v: number) => string;
}[] = [
  { key: "cpu_pct", label: "CPU %", format: (v) => pct(v) },
  { key: "user_pct", label: "User CPU %", format: (v) => pct(v) },
  { key: "system_pct", label: "System CPU %", format: (v) => pct(v) },
  { key: "run_delay_pct", label: "Runnable delay %", format: (v) => pct(v) },
  { key: "rss_bytes", label: "RSS memory", format: (v) => bytes(v) },
  { key: "read_bps", label: "Syscall read/s", format: (v) => perSec(v) },
  { key: "write_bps", label: "Syscall write/s", format: (v) => perSec(v) },
  {
    key: "cgroup_throttled_pct",
    label: "Cgroup CPU throttling %",
    format: (v) => pct(v),
  },
  {
    key: "host_cpu_pressure_pct",
    label: "Host CPU PSI %",
    format: (v) => pct(v),
  },
  {
    key: "cgroup_cpu_pressure_pct",
    label: "Cgroup CPU PSI %",
    format: (v) => pct(v),
  },
  {
    key: "host_memory_pressure_pct",
    label: "Host memory PSI %",
    format: (v) => pct(v),
  },
  {
    key: "cgroup_memory_pressure_pct",
    label: "Cgroup memory PSI %",
    format: (v) => pct(v),
  },
  {
    key: "pipeline_rate_hz",
    label: "Pipeline rate (msg/s)",
    format: (v) => `${num(v)}/s`,
  },
  {
    key: "pipeline_p99_ns",
    label: "Pipeline p99 latency",
    format: (v) => formatNs(v),
  },
];

function formatMetricValue(row: ComparisonMetricRow, value: number | null) {
  if (value === null) return "—";
  if (row.unit === "bytes") return bytes(value);
  if (row.unit === "B/s") return perSec(value);
  if (row.unit === "ns") return formatNs(value);
  if (row.unit === "%" || row.unit === "% of 1 core") return pct(value);
  return `${num(value)} ${row.unit}`;
}

function formatDelta(row: ComparisonMetricRow) {
  if (row.absolute_delta === null) return "—";
  const sign = row.absolute_delta > 0 ? "+" : "";
  if (row.unit === "bytes")
    return `${sign}${bytes(Math.abs(row.absolute_delta))}`.replace(
      /^\+/,
      row.absolute_delta < 0 ? "−" : "+",
    );
  if (row.unit === "ns")
    return `${row.absolute_delta < 0 ? "−" : "+"}${formatNs(Math.abs(row.absolute_delta))}`;
  return `${sign}${num(row.absolute_delta)} ${row.unit}`;
}

function sourceLabel(source: ComparisonMetricRow["source"]) {
  if (source === "derived_from_user_work") return "User work input";
  if (source === "user_input") return "User input";
  if (source === "pipeline_histogram") return "Pipeline histogram";
  return "Recorded";
}

function buildOverlaySegments(
  points: readonly SavedOverlayPoint[],
  key: OverlayMetricKey,
  maxElapsed: number,
  maxVal: number,
  width: number,
  height: number,
  padLeft: number,
  padRight: number,
  padTop: number,
  padBottom: number,
): string[] {
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const safeMaxX = Math.max(maxElapsed, 1);
  const safeMaxY = Math.max(maxVal, 1e-6);
  const sorted = [...points].sort((a, b) => a.elapsed_s - b.elapsed_s);
  // Break lines across null points or elapsed jumps > 3x median spacing so gaps
  // are never bridged visually.
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = (sorted[i]?.elapsed_s ?? 0) - (sorted[i - 1]?.elapsed_s ?? 0);
    if (d > 0) gaps.push(d);
  }
  gaps.sort((a, b) => a - b);
  const typicalStep = gaps[Math.floor(gaps.length / 2)] ?? 10;
  const gapThreshold = Math.max(typicalStep * 3, 20);

  const segments: string[] = [];
  let current: string[] = [];
  let prevElapsed: number | null = null;

  for (const pt of sorted) {
    const val = pt[key];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      if (current.length > 0) {
        segments.push(current.join(" "));
        current = [];
      }
      prevElapsed = null;
      continue;
    }
    if (prevElapsed !== null && pt.elapsed_s - prevElapsed > gapThreshold) {
      if (current.length > 0) {
        segments.push(current.join(" "));
        current = [];
      }
    }
    const x = padLeft + (Math.max(0, pt.elapsed_s) / safeMaxX) * plotW;
    const y = padTop + plotH - (Math.max(0, val) / safeMaxY) * plotH;
    current.push(
      `${current.length === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`,
    );
    prevElapsed = pt.elapsed_s;
  }
  if (current.length > 0) segments.push(current.join(" "));
  return segments;
}

export function RunComparisonView({
  baseline,
  candidate,
  goal,
  onGoalChange,
  onSwap,
  onInspect,
  replayBounds,
}: {
  baseline: SavedBaseline;
  candidate: SavedBaseline;
  goal: GoalMetric;
  onGoalChange: (goal: GoalMetric) => void;
  onSwap: () => void;
  onInspect: (at: number) => void;
  replayBounds?: { first: number | null; last: number | null } | null;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [overlayMetric, setOverlayMetric] =
    useState<OverlayMetricKey>("cpu_pct");

  const comparison = useMemo(
    () => compareRuns({ baseline, candidate, goal }),
    [baseline, candidate, goal],
  );
  const baseDrill = useMemo(
    () => drilldownStatus(baseline, replayBounds),
    [baseline, replayBounds],
  );
  const candDrill = useMemo(
    () => drilldownStatus(candidate, replayBounds),
    [candidate, replayBounds],
  );

  const visibleMetrics = showUnchanged
    ? comparison.metrics
    : comparison.metrics.filter(
        (m) => m.verdict !== "unchanged" || m.category === "efficiency",
      );
  const unchangedCount = comparison.metrics.filter(
    (m) => m.verdict === "unchanged",
  ).length;

  const availableOverlayMetrics = OVERLAY_METRICS.filter(
    (m) =>
      comparison.overlay.baseline_series.some(
        (p) => typeof p[m.key] === "number",
      ) ||
      comparison.overlay.candidate_series.some(
        (p) => typeof p[m.key] === "number",
      ),
  );
  const activeOverlay =
    availableOverlayMetrics.find((m) => m.key === overlayMetric) ??
    availableOverlayMetrics[0] ??
    OVERLAY_METRICS[0];
  const overlayKey = activeOverlay?.key ?? "cpu_pct";
  const maxY = Math.max(
    ...comparison.overlay.baseline_series.map((p) => p[overlayKey] ?? 0),
    ...comparison.overlay.candidate_series.map((p) => p[overlayKey] ?? 0),
    0,
  );
  const svgW = 640;
  const svgH = 190;
  const baseSegs = buildOverlaySegments(
    comparison.overlay.baseline_series,
    overlayKey,
    comparison.overlay.max_elapsed_s,
    maxY * 1.1 || 1,
    svgW,
    svgH,
    56,
    14,
    14,
    26,
  );
  const candSegs = buildOverlaySegments(
    comparison.overlay.candidate_series,
    overlayKey,
    comparison.overlay.max_elapsed_s,
    maxY * 1.1 || 1,
    svgW,
    svgH,
    56,
    14,
    14,
    26,
  );

  return (
    <div className="compare-view">
      <div className="profile-controls">
        <h3>Run comparison</h3>
        <label>
          Goal{" "}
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
        <button type="button" onClick={onSwap}>
          Swap baseline &amp; candidate
        </button>
      </div>

      <div className="compare-pair">
        {[
          {
            role: "Baseline (A)",
            run: baseline,
            drill: baseDrill,
            badgeClass: "baseline-badge",
          },
          {
            role: "Candidate (B)",
            run: candidate,
            drill: candDrill,
            badgeClass: "candidate-badge",
          },
        ].map(({ role, run, drill, badgeClass }) => (
          <div key={role} className="compare-run-card">
            <div className="compare-run-head">
              <span className={`profile-badge ${badgeClass}`}>{role}</span>
              <strong>{run.name}</strong>
              {run.user_context.build_label && (
                <span className="profile-badge">
                  Build: {run.user_context.build_label} (user input)
                </span>
              )}
            </div>
            <p className="profile-note">
              PID {run.identity.pid} · session {run.identity.session} ·{" "}
              {date(run.window.start)} – {date(run.window.end)} (
              {duration(run.window.duration_s)})
            </p>
            {(run.user_context.workload ||
              run.user_context.work_completed !== null) && (
              <p className="profile-note">
                User context:{" "}
                {[
                  run.user_context.workload,
                  run.user_context.offered_load
                    ? `load ${run.user_context.offered_load}`
                    : null,
                  run.user_context.work_completed !== null
                    ? `${num(run.user_context.work_completed, 0)} ${run.user_context.work_unit || "work"}`
                    : null,
                  run.user_context.concurrency !== null
                    ? `concurrency ${String(run.user_context.concurrency)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
            <div className="compare-drill">
              <span
                className={`profile-badge ${drill.status === "expired" ? "warn-badge" : ""}`}
              >
                {drill.status === "available"
                  ? "Recordings available"
                  : drill.status === "partial"
                    ? "Partial recordings"
                    : "Recordings expired — summary usable"}
              </span>
              {drill.status !== "expired" && (
                <button
                  type="button"
                  onClick={() => {
                    onInspect(run.window.observed_first ?? run.window.start);
                  }}
                >
                  Open original recording
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {comparison.comparability_warnings.length > 0 && (
        <div
          className="compare-warnings"
          role="region"
          aria-label="Comparability warnings"
        >
          <h4>Comparability checks</h4>
          <ul>
            {comparison.comparability_warnings.map((w, i) => (
              <li
                key={`${w.code}-${String(i)}`}
                className={`sev-${w.severity}`}
              >
                <strong>{w.title}:</strong> {w.detail}
              </li>
            ))}
          </ul>
          {comparison.unsupported_claims.length > 0 && (
            <p className="profile-note">
              <strong>Unsupported claims:</strong>{" "}
              {comparison.unsupported_claims.join(" ")}
            </p>
          )}
        </div>
      )}

      <div className="compare-headlines">
        <div className="compare-headline-box">
          <h4>Improvements ({comparison.improvements.length})</h4>
          {comparison.improvements.length === 0 ? (
            <p className="profile-note">No clear improvements measured.</p>
          ) : (
            <ul>
              {comparison.improvements.slice(0, 6).map((m) => (
                <li key={m.key}>
                  <strong>{m.label}</strong>:{" "}
                  {formatMetricValue(m, m.baseline_value)} →{" "}
                  {formatMetricValue(m, m.candidate_value)} (
                  {m.relative_pct !== null
                    ? `${m.relative_pct > 0 ? "+" : ""}${m.relative_pct.toFixed(1)}%`
                    : formatDelta(m)}
                  )
                  {m.source !== "recorded" && (
                    <span className="profile-badge">
                      {sourceLabel(m.source)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="compare-headline-box">
          <h4>Regressions ({comparison.regressions.length})</h4>
          {comparison.regressions.length === 0 ? (
            <p className="profile-note">No regressions measured.</p>
          ) : (
            <ul>
              {comparison.regressions.slice(0, 6).map((m) => (
                <li key={m.key}>
                  <strong>{m.label}</strong>:{" "}
                  {formatMetricValue(m, m.baseline_value)} →{" "}
                  {formatMetricValue(m, m.candidate_value)} (
                  {m.relative_pct !== null
                    ? `${m.relative_pct > 0 ? "+" : ""}${m.relative_pct.toFixed(1)}%`
                    : formatDelta(m)}
                  )
                  {m.source !== "recorded" && (
                    <span className="profile-badge">
                      {sourceLabel(m.source)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {availableOverlayMetrics.length > 0 && activeOverlay && (
        <div className="compare-overlay">
          <div className="profile-controls">
            <h4>Elapsed-time overlay (from scenario start)</h4>
            <label>
              Metric{" "}
              <select
                value={overlayKey}
                onChange={(e) => {
                  setOverlayMetric(e.target.value as OverlayMetricKey);
                }}
              >
                {availableOverlayMetrics.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <span className="profile-note">
              <span className="overlay-key baseline-line" /> Baseline A ·{" "}
              <span className="overlay-key candidate-line" /> Candidate B · Gaps
              stay broken
            </span>
          </div>
          <svg
            className="compare-svg"
            viewBox={`0 0 ${String(svgW)} ${String(svgH)}`}
            role="img"
            aria-label={`Elapsed-time overlay for ${activeOverlay.label}`}
          >
            <line
              x1="56"
              y1="14"
              x2="56"
              y2={svgH - 26}
              className="overlay-axis"
            />
            <line
              x1="56"
              y1={svgH - 26}
              x2={svgW - 14}
              y2={svgH - 26}
              className="overlay-axis"
            />
            <text x="50" y="20" textAnchor="end" className="overlay-label">
              {activeOverlay.format(maxY * 1.1 || 0)}
            </text>
            <text
              x="50"
              y={svgH - 26}
              textAnchor="end"
              className="overlay-label"
            >
              0
            </text>
            <text
              x="56"
              y={svgH - 8}
              textAnchor="start"
              className="overlay-label"
            >
              0 s
            </text>
            <text
              x={svgW - 14}
              y={svgH - 8}
              textAnchor="end"
              className="overlay-label"
            >
              {duration(comparison.overlay.max_elapsed_s)}
            </text>
            {baseSegs.map((d, i) => (
              <path
                key={`b-${String(i)}`}
                d={d}
                fill="none"
                className="overlay-path-baseline"
              />
            ))}
            {candSegs.map((d, i) => (
              <path
                key={`c-${String(i)}`}
                d={d}
                fill="none"
                className="overlay-path-candidate"
              />
            ))}
          </svg>
        </div>
      )}

      <div className="profile-controls">
        <h4>Metric comparison</h4>
        <label>
          <input
            type="checkbox"
            checked={showUnchanged}
            onChange={(e) => {
              setShowUnchanged(e.target.checked);
            }}
          />{" "}
          Show unchanged metrics ({unchangedCount})
        </label>
      </div>
      <div className="profile-scroll">
        <table>
          <thead>
            <tr>
              <th>Metric</th>
              <th>Source</th>
              <th>Baseline (A)</th>
              <th>Candidate (B)</th>
              <th>Change</th>
              <th>Relative</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {visibleMetrics.map((m) => (
              <tr key={m.key}>
                <th title={m.note}>
                  {m.label}
                  {m.is_estimate ? " (est.)" : ""}
                </th>
                <td>{sourceLabel(m.source)}</td>
                <td>{formatMetricValue(m, m.baseline_value)}</td>
                <td>{formatMetricValue(m, m.candidate_value)}</td>
                <td>{formatDelta(m)}</td>
                <td>
                  {m.zero_baseline
                    ? "— (0 base)"
                    : m.relative_pct !== null
                      ? `${m.relative_pct > 0 ? "+" : ""}${m.relative_pct.toFixed(1)}%`
                      : "—"}
                </td>
                <td className={`verdict-${m.verdict}`}>
                  {m.within_noise ? "Within noise" : m.verdict}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {comparison.thread_groups.length > 0 && (
        <details open>
          <summary>
            Thread group comparison ({comparison.thread_groups.length} roles)
          </summary>
          <div className="profile-scroll">
            <table>
              <thead>
                <tr>
                  <th>Role (group / family)</th>
                  <th>Match</th>
                  <th>Threads A → B</th>
                  <th>CPU A → B</th>
                  <th>CPU Δ</th>
                  <th>Run delay A → B</th>
                  <th>Switches/s A → B</th>
                </tr>
              </thead>
              <tbody>
                {comparison.thread_groups.map((g) => (
                  <tr key={g.role}>
                    <th>{g.role}</th>
                    <td>
                      <span
                        className={`profile-badge ${g.status !== "matched" ? "warn-badge" : ""}`}
                      >
                        {g.status}
                      </span>
                    </td>
                    <td>
                      {g.baseline_threads ?? "—"} → {g.candidate_threads ?? "—"}
                    </td>
                    <td>
                      {pct(g.baseline_cpu_pct ?? undefined)} →{" "}
                      {pct(g.candidate_cpu_pct ?? undefined)}
                    </td>
                    <td>
                      {g.cpu_delta !== null
                        ? `${g.cpu_delta > 0 ? "+" : ""}${g.cpu_delta.toFixed(1)}%`
                        : "—"}
                    </td>
                    <td>
                      {pct(g.baseline_run_delay_pct ?? undefined)} →{" "}
                      {pct(g.candidate_run_delay_pct ?? undefined)}
                    </td>
                    <td>
                      {num(g.baseline_switches_per_s ?? undefined)} →{" "}
                      {num(g.candidate_switches_per_s ?? undefined)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
