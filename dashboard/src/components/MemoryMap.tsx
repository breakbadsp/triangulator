import { useGraph, useLocalPoints } from "../hooks/graphTime";
import { TimeChart } from "./TimeChart";

import { useContext } from "react";
import { ViewIdentityContext } from "../hooks/viewIdentityContext";
import type { ViewMode } from "../lib/assess";
import {
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { LiveResponse, MemorySummary, PressureScope } from "../api/types";
import { Help } from "../help/Help";
import { useHeld, useHolding } from "../hooks/useHeld";
import { useReadout } from "../hooks/useReadout";
import { memoryFaultRate } from "../lib/assess/index";
import {
  assessMemory,
  rssTrend,
  type ResourcePoint,
} from "../lib/assess/memory";
import { wantsFold, type Finding } from "../lib/findings";
import { duration, isNum, memoryBytes, signed } from "../lib/format";
import {
  formatCompactTime,
  memoryZoomDescriptor,
  memoryZoomTrend,
  type GraphDescriptor,
} from "../lib/graphAnalysis";
import {
  boundaryPoints,
  displaySpan,
  hex,
  kindColor,
  layoutComplete,
  memoryCharts,
  memoryFacts,
  memoryGrid,
  memoryLayoutDiff,
  memoryLimits,
  memoryMapItems,
  memoryModel,
  memoryNotes,
  memoryPerms,
  memoryGrows,
  memoryRegionCount,
  memoryRegionRows,
  memoryRowName,
  memorySubtitle,
  memoryTiles,
  memoryZoomFacts,
  type MemoryAction,
  type MemoryChart,
  type MemoryState,
} from "../lib/memoryView";
import type { Series } from "../lib/series";
import { Fold } from "./Fold";
import { Meter } from "./Resources";
import "./memory.css";

const DEFAULT_SUB =
  "The target's virtual address space: how much is mapped, how close it is to its limits, and what each region holds.";
const LEVEL_NAMES = {
  critical: "critical",
  serious: "serious",
  warning: "warning",
  info: "notice",
  good: "ok",
} as const;

/**
 * The Memory map section. The parts that hold values of one process (hover
 * snapshots, readouts, and their help cards) are keyed by the state's key,
 * so a new target, session, or PID remounts them. The fold and the member
 * regions disclosure are owned here, above that key, so they stay open.
 */
export function MemoryMap({
  view,
  mode = { kind: "live" },
  now,
  memory,
  dispatch,
  series,
  resourcePoints,
  scope,
  onInspectGraph,
}: {
  view: LiveResponse | undefined;
  mode?: ViewMode;
  now: number;
  memory: MemoryState;
  dispatch: (action: MemoryAction) => void;
  series: Series;
  resourcePoints: readonly ResourcePoint[];
  scope: PressureScope;
  onInspectGraph?: (descriptor: GraphDescriptor) => void;
}) {
  const context = useContext(ViewIdentityContext);
  const [regionsOpen, setRegionsOpen] = useState(false);
  const model = useMemo(() => {
    const value = memoryModel(memory);
    return mode.kind === "recorded" ? { ...value, complete: false } : value;
  }, [memory, mode.kind]);
  const m = view?.memory,
    available = !!m?.available;
  const faults = memoryFaultRate({
    series,
    mode,
    memoryHistory: memory.history,
  });
  const trend = view ? rssTrend(view, resourcePoints, now) : null;
  const findings =
    view && m?.available
      ? assessMemory(
          m,
          model.regions,
          view.resources?.available ? view.resources : null,
          faults,
          trend,
          scope,
        )
      : [];
  return (
    <ViewIdentityContext
      value={{
        ...context,
        // One process: a new layout of it must not release a held
        // snapshot. Help that reads a layout is keyed by the shown layout.
        key: JSON.stringify([context.key, memory.key]),
      }}
    >
      <section id="memory-map" className="block">
        <div className="section-head">
          <div>
            <Help
              key={memory.key}
              topic="memmap"
              as="div"
              sources={[
                "amap",
                "memdiff",
                "memkinds",
                "memlimits",
                "rss",
                "vmsize",
              ]}
            >
              <h2>Memory map</h2>
            </Help>
            <p id="memory-sub">
              {m?.available
                ? memorySubtitle(m, now) +
                  (mode.kind === "recorded"
                    ? " Historical view: a compatible cached layout is the latest layout, not the layout at the recording time."
                    : "")
                : DEFAULT_SUB}
            </p>
          </div>
        </div>
        <p id="memory-empty" className="socket-empty" hidden={available}>
          {available
            ? ""
            : m?.reason || "This collector does not report memory-map samples."}
        </p>
        <div id="memory-content" hidden={!available}>
          {view && m?.available && (
            <MemoryOverview
              key={memory.key}
              m={m}
              tiles={memoryTiles(
                m,
                view.resources,
                trend,
                faults,
                series.points,
                scope,
              )}
              findings={findings}
              stack={model.regions.find((region) => region.cat === "stack")}
              notes={memoryNotes(m, model.layout, model.regions.length)}
            />
          )}
          <Fold
            name="memory"
            className="fold memory-fold"
            summaryClassName="fold-summary fold-bar"
            autoOpen={wantsFold(findings, "memory")}
            summary={
              <span key={memory.key}>
                <h3>Address space &amp; zoom</h3>
                <span className="muted">
                  Every mapping, and a zoom into one
                </span>
              </span>
            }
          >
            {m?.available && (
              <MemoryZoomArea
                key={memory.key}
                m={m}
                now={now}
                memory={memory}
                model={model}
                dispatch={dispatch}
                regionsOpen={regionsOpen}
                onRegionsOpen={setRegionsOpen}
                onInspectGraph={onInspectGraph}
              />
            )}
          </Fold>
        </div>
      </section>
    </ViewIdentityContext>
  );
}

/**
 * Help that describes a layout closes when the shown layout changes. A held
 * snapshot keeps its layout, so its open help stays.
 */
function ShownLayout({ id, children }: { id: string; children: ReactNode }) {
  const context = useContext(ViewIdentityContext);
  return (
    <ViewIdentityContext
      value={{ ...context, key: JSON.stringify([context.key, id]) }}
    >
      {children}
    </ViewIdentityContext>
  );
}

function MemoryOverview({
  m,
  tiles,
  findings,
  stack,
  notes,
}: {
  m: MemorySummary;
  tiles: ReturnType<typeof memoryTiles>;
  findings: readonly Finding[];
  stack: Parameters<typeof memoryLimits>[1];
  notes: string;
}) {
  const tileHold = useHolding(),
    findingHold = useHolding(),
    limitHold = useHolding();
  const shownTiles = useHeld(tiles, tileHold.holding);
  const shownFindings = useHeld(findings, findingHold.holding);
  const limits = useHeld(
    { meters: memoryLimits(m, stack), facts: memoryFacts(m) },
    limitHold.holding,
  );
  return (
    <>
      <div
        id="memory-tiles"
        className="tiles memory-tiles"
        {...tileHold.handlers}
      >
        {shownTiles.map(([label, value, sub, bad]) => (
          <div key={label} className="card tile">
            <div className="label">{label}</div>
            <div className="value">{value}</div>
            <div className={bad ? "sub bad" : "sub"}>{sub}</div>
          </div>
        ))}
      </div>
      <div className="grid g-1-1 memory-cards">
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Findings</h3>

              <p>
                Worked out in the browser from the latest memory-map, resource
                and thread samples.
              </p>
            </div>
          </div>
          <div {...findingHold.handlers}>
            <ul id="memory-findings" className="mem-findings">
              {shownFindings.map((item) => (
                <li
                  key={`${item.level}|${item.title}`}
                  className="mem-finding"
                  style={
                    {
                      "--lvl": `var(--${item.level === "info" ? "accent" : item.level})`,
                    } as CSSProperties
                  }
                >
                  <span
                    className={
                      item.level === "warning" || item.level === "serious"
                        ? "sev dark"
                        : "sev"
                    }
                  >
                    {LEVEL_NAMES[item.level]}
                  </span>
                  <div>
                    <div className="t">{item.title}</div>
                    <div className="d">{item.detail}</div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="card">
          <div className="card-head">
            <div>
              <h3>Limits &amp; headroom</h3>

              <p>
                Limits that make mmap, malloc or thread creation fail, or stop
                the main stack from growing.
              </p>
            </div>
          </div>
          <div {...limitHold.handlers}>
            <div id="memory-limits">
              {limits.meters.map((meter) => (
                <Meter
                  key={meter.label}
                  label={meter.label}
                  sub={meter.sub}
                  value={meter.value}
                  max={meter.max}
                  text={meter.text}
                />
              ))}
            </div>
            <dl id="memory-facts" className="facts">
              {limits.facts.map(([label, value]) => (
                <div key={label}>
                  <dt className="help-fact">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          <p id="memory-notes" className="socket-note">
            {notes}
          </p>
        </div>
      </div>
    </>
  );
}

type Model = ReturnType<typeof memoryModel>;
const LEGEND = [
  ["var(--k-code)", "program / library code"],
  ["var(--k-heap)", "heap (brk)"],
  ["var(--k-anon)", "anonymous (arenas, mmap)"],
  ["var(--k-stack)", "stack"],
  ["var(--k-file)", "file mapping"],
  ["var(--k-guard)", "guard (no access)"],
  ["var(--k-kernel)", "kernel"],
] as const;

function MemoryZoomArea({
  m,
  now,
  memory,
  model,
  dispatch,
  regionsOpen,
  onRegionsOpen,
  onInspectGraph,
}: {
  m: MemorySummary;
  now: number;
  memory: MemoryState;
  model: Model;
  dispatch: (action: MemoryAction) => void;
  regionsOpen: boolean;
  onRegionsOpen: (open: boolean) => void;
  onInspectGraph?: (descriptor: GraphDescriptor) => void;
}) {
  const stamp = m.updated ?? now;
  return (
    <>
      <div className="grid g-mem">
        <AddressMap
          model={model}
          selected={memory.selected}
          now={now}
          stamp={stamp}
          onSelect={(row) => {
            dispatch({ type: "select", row });
          }}
        />
        <Zoom
          m={m}
          memory={memory}
          model={model}
          stamp={stamp}
          regionsOpen={regionsOpen}
          onRegionsOpen={onRegionsOpen}
          onInspectGraph={onInspectGraph}
        />
      </div>
      <MemoryDiffCard
        memory={memory}
        model={model}
        onSelect={(row) => {
          dispatch({ type: "select", row });
        }}
        onResetBaseline={() => {
          dispatch({ type: "resetBaseline" });
        }}
      />
    </>
  );
}

const DIFF_STATUS_LABEL = {
  added: "added",
  grew: "grew",
  shrank: "shrank",
  removed: "removed",
  vmas: "VMAs",
} as const;

function MemoryDiffCard({
  memory,
  model,
  onSelect,
  onResetBaseline,
}: {
  memory: MemoryState;
  model: Model;
  onSelect: (row: string) => void;
  onResetBaseline: () => void;
}) {
  const [compare, setCompare] = useState<"baseline" | "previous">("baseline");
  const reference = compare === "previous" ? memory.previous : memory.baseline;
  const diff = useMemo(
    () =>
      memoryLayoutDiff(model.layout, reference, memory.live?.comm, model.bars),
    [model.layout, reference, memory.live?.comm, model.bars],
  );
  if (!model.layout) return null;
  const complete = layoutComplete(model.layout);
  const summaryParts =
    diff.kind === "diff"
      ? [
          `Net ${signed(diff.netDelta)}${diff.elapsedS !== null ? ` over ${duration(diff.elapsedS)}` : ""}`,
          diff.grewCount ? `${String(diff.grewCount)} grew` : "",
          diff.addedCount ? `${String(diff.addedCount)} added` : "",
          diff.shrankCount ? `${String(diff.shrankCount)} shrank` : "",
          diff.removedCount ? `${String(diff.removedCount)} removed` : "",
        ].filter(Boolean)
      : [];
  return (
    <div id="memory-diff" className="card" style={{ marginTop: 14 }}>
      <div className="card-head">
        <div>
          <h3>Mapping changes (what grew?)</h3>
          <p>
            Virtual address space changes across layouts.{" "}
            {summaryParts.length > 0 && (
              <span>{summaryParts.join(" · ")}.</span>
            )}
          </p>
        </div>
        <div className="card-head-actions">
          <div className="seg" role="group" aria-label="Memory diff reference">
            <button
              type="button"
              aria-pressed={compare === "baseline"}
              onClick={() => {
                setCompare("baseline");
              }}
            >
              Since baseline
            </button>
            <button
              type="button"
              aria-pressed={compare === "previous"}
              onClick={() => {
                setCompare("previous");
              }}
            >
              Since previous
            </button>
          </div>
          <button
            type="button"
            className="graph-inspect-btn"
            disabled={!complete}
            onClick={onResetBaseline}
          >
            Reset baseline
          </button>
        </div>
      </div>
      {diff.kind === "incomplete" ? (
        <p id="memory-diff-empty" className="muted" style={{ fontSize: 13 }}>
          {diff.reason}
        </p>
      ) : diff.kind === "waiting" ? (
        <p id="memory-diff-empty" className="muted" style={{ fontSize: 13 }}>
          {!complete
            ? "Mapping diff is unavailable while the current layout is truncated, partial, or hidden."
            : compare === "previous"
              ? "Waiting for a second memory-map layout to compare against the previous snapshot."
              : "Baseline is set to the current layout. Waiting for the next layout snapshot to show changes."}
        </p>
      ) : diff.entries.length === 0 ? (
        <p id="memory-diff-empty" className="muted" style={{ fontSize: 13 }}>
          No mapping size or VMA changes between the selected snapshots.
        </p>
      ) : (
        <div className="table-wrap" style={{ maxHeight: 280 }}>
          <table>
            <thead>
              <tr>
                <th>Mapping</th>
                <th>Status</th>
                <th className="num">Change</th>
                <th className="num">Before → after</th>
                <th className="num">VMAs</th>
                <th />
              </tr>
            </thead>
            <tbody id="memory-diff-rows">
              {diff.entries.slice(0, 30).map((entry) => (
                <tr key={entry.key}>
                  <td title={entry.detail}>
                    <span className="diff-kind">
                      <i
                        className="sw"
                        style={{ background: kindColor(entry.cat) }}
                      />
                      <span className="mono">{entry.label}</span>
                    </span>
                  </td>
                  <td>
                    <span
                      className={
                        "diff-badge " +
                        (entry.status === "grew" || entry.status === "added"
                          ? "grew"
                          : entry.status === "shrank" ||
                              entry.status === "removed"
                            ? "shrank"
                            : "")
                      }
                    >
                      {DIFF_STATUS_LABEL[entry.status]}
                    </span>
                  </td>
                  <td
                    className={
                      "num mono" +
                      (entry.deltaBytes > 0
                        ? " diff-pos"
                        : entry.deltaBytes < 0
                          ? " diff-neg"
                          : "")
                    }
                  >
                    {entry.deltaBytes === 0 ? "0 B" : signed(entry.deltaBytes)}
                  </td>
                  <td className="num mono">
                    {memoryBytes(entry.beforeBytes)} →{" "}
                    {memoryBytes(entry.afterBytes)}
                  </td>
                  <td className="num mono">
                    {entry.deltaVmas === 0
                      ? String(entry.afterVmas)
                      : `${String(entry.afterVmas)} (${entry.deltaVmas > 0 ? "+" : ""}${String(entry.deltaVmas)})`}
                  </td>
                  <td className="num">
                    {entry.barKey && (
                      <button
                        type="button"
                        className="graph-inspect-btn"
                        aria-label={`Zoom into ${entry.label}`}
                        onClick={() => {
                          if (entry.barKey) onSelect(entry.barKey);
                        }}
                      >
                        Zoom
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AddressMap({
  model,
  selected,
  now,
  stamp,
  onSelect,
}: {
  model: Model;
  selected: string | null;
  now: number;
  stamp: number;
  onSelect: (row: string) => void;
}) {
  const hold = useHolding();
  const { readout, show, clear } = useReadout();
  // The map holds still under the pointer, as the old page skipped its
  // rebuild while hovered. The selection is live, so a click still selects.
  // An empty map has nothing to hold: the first layout shows at once.
  const shown = useHeld(
    {
      items: model.rows.length ? memoryMapItems(model.rows) : null,
      layoutId: model.layout?.id ?? "",
      count: memoryRegionCount(model.layout, model.regions.length, now),
    },
    hold.holding && model.rows.length > 0,
  );
  return (
    <ShownLayout id={shown.layoutId}>
      <div className="card" {...hold.handlers}>
        <div className="card-head">
          <div>
            <h3>
              Address space{" "}
              <span
                id="memory-region-count"
                className="muted"
                style={{ fontWeight: 400 }}
              >
                {shown.count}
              </span>
            </h3>

            <p>
              High addresses at the top. Unmapped spaces between mappings are
              shortened.
            </p>
          </div>
        </div>
        <Help topic="amap" as="div" readout={readout ?? undefined}>
          <div id="memory-amap" className="amap">
            {shown.items ? (
              shown.items.map((item, index) =>
                item.gap ? (
                  <GapRow key={`gap|${String(index)}`} text={item.text} />
                ) : (
                  <BarRow
                    key={item.bar.key}
                    item={item}
                    pressed={item.bar.key === selected}
                    onSelect={onSelect}
                    onMove={(event) => {
                      show(
                        event,
                        `bar|${shown.layoutId}|${item.bar.key}`,
                        item.name,
                        [
                          {
                            color: item.color,
                            value: item.range,
                            label: "Addresses",
                          },
                          {
                            color: item.color,
                            value: item.members,
                            label: "Mappings",
                          },
                        ],
                        stamp,
                      );
                    }}
                    onLeave={clear}
                  />
                ),
              )
            ) : (
              <p className="muted">
                No layout yet. It arrives with the next memory-map sample.
              </p>
            )}
          </div>
        </Help>

        <div className="legend">
          {LEGEND.map(([color, label]) => (
            <span key={label}>
              <i className="sw" style={{ background: color }} />
              {label}
            </span>
          ))}
        </div>

        <p className="mem-hint">
          The darker part of a bar is its size on a log scale, from 4 KB to the
          largest bar. Adjacent mappings of the same kind are joined into one
          bar. Mapped is not resident: a bar can be large and use little RAM.
          Click a bar to zoom.
        </p>
      </div>
    </ShownLayout>
  );
}
function GapRow({ text }: { text: string }) {
  return (
    <>
      <div className="addr">⋮</div>
      <div className="agap">{text}</div>
    </>
  );
}
function BarRow({
  item,
  pressed,
  onSelect,
  onMove,
  onLeave,
}: {
  item: Extract<ReturnType<typeof memoryMapItems>[number], { gap: false }>;
  pressed: boolean;
  onSelect: (row: string) => void;
  onMove: (event: MouseEvent) => void;
  onLeave: () => void;
}) {
  return (
    <>
      <div className="addr">{item.address}</div>
      <button
        type="button"
        className={item.onDark ? "arow on-dark" : "arow"}
        style={
          {
            "--kind": item.color,
            height: `${String(item.height)}px`,
          } as CSSProperties
        }
        aria-pressed={pressed}
        onClick={() => {
          onSelect(item.bar.key);
        }}
        onMouseMove={onMove}
        onMouseLeave={onLeave}
      >
        <div className="band" style={{ width: item.band }} />
        <span className="name">{item.name}</span>
        <span className="meta">{item.meta}</span>
      </button>
    </>
  );
}

function Zoom({
  m,
  memory,
  model,
  stamp,
  regionsOpen,
  onRegionsOpen,
  onInspectGraph,
}: {
  m: MemorySummary;
  memory: MemoryState;
  model: Model;
  stamp: number;
  regionsOpen: boolean;
  onRegionsOpen: (open: boolean) => void;
  onInspectGraph?: (descriptor: GraphDescriptor) => void;
}) {
  const hold = useHolding();
  const grid = useReadout(),
    regions = useReadout();
  const row = model.selected;
  const display = row
    ? displaySpan(row, memory.heapSpan, model.complete)
    : null;
  // The zoom holds still while the pointer or focus is in it, as the old page
  // skipped the zoom rebuild while its help was open. With no selection it
  // has nothing to hold.
  const shown = useHeld(
    {
      row,
      layoutId: model.layout?.id ?? "",
      facts: row
        ? memoryZoomFacts(row, m, model.complete, memory.history, memory.page)
        : [],
      grid:
        row && display
          ? memoryGrid(
              row,
              display,
              model.regions,
              memory.previous,
              model.complete,
              memory.page,
            )
          : null,
      displayLo: display?.lo ?? 0n,
      charts: memoryCharts(memory.history, model.complete),
      chartSeries: {
        "Heap mapping end ↑": {
          offset: true,
          points: boundaryPoints(memory.history, "heapEnd"),
        },
        "Main stack start ↓": {
          offset: true,
          points: boundaryPoints(memory.history, "stackStart"),
        },
        "Resident anonymous": {
          offset: false,
          points: memory.history.map((point) => ({
            t: point.t,
            value: point.anon,
          })),
        },
      } as const,
      members: row ? memoryRegionRows(row) : [],
    },
    hold.holding && !!row,
  );
  const shownRow = shown.row;
  return (
    <ShownLayout id={shown.layoutId}>
      <div className="grid">
        <div className="card" {...hold.handlers}>
          <div className="card-head">
            <div>
              <h3>
                Zoom:{" "}
                <code id="memory-zoom-name">
                  {shownRow ? memoryRowName(shownRow) : "—"}
                </code>
              </h3>

              <p id="memory-zoom-sub" className="mono">
                {shownRow
                  ? `${hex(shownRow.lo)} – ${hex(shownRow.hi)} · ${memoryPerms(shownRow)}${memoryGrows(shownRow.cat)}`
                  : ""}
              </p>
            </div>
          </div>
          <dl id="memory-zoom-facts" className="facts four">
            {shown.facts.map(([label, value]) => (
              <div key={label}>
                <dt className="help-fact">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p
            id="memory-grid-caption"
            className="muted"
            style={{ fontSize: 12, margin: "14px 0 6px" }}
          >
            {shown.grid ? shown.grid.caption : "No layout yet."}
            {shown.grid?.margin && (
              <>
                <br />
                Heap display margin
                <span>{shown.grid.margin}</span>
              </>
            )}
          </p>
          {shown.grid && shownRow && (
            <Help topic="memzoom" as="div" readout={grid.readout ?? undefined}>
              <div
                id="memory-grid"
                className="pagegrid"
                onMouseLeave={grid.clear}
              >
                {shown.grid.cells.map((cell, index) => {
                  const key = String(index);
                  if (cell.kind === "pad")
                    return <i key={key} className="pad" />;
                  const region = cell.kind === "region";
                  return (
                    <i
                      key={key}
                      className={
                        region
                          ? [
                              cell.cat === "guard" ? "cell-guard" : "",
                              cell.isNew ? "cell-new" : "",
                            ]
                              .filter(Boolean)
                              .join(" ") || undefined
                          : `cell-${cell.kind}`
                      }
                      style={
                        region
                          ? ({ "--kind": kindColor(cell.cat) } as CSSProperties)
                          : undefined
                      }
                      onMouseMove={(event) => {
                        grid.show(
                          event,
                          `cell|${shown.layoutId}|${shownRow.key}|${String(shown.displayLo)}|${key}`,
                          region ? cell.name : cell.label,
                          region
                            ? [
                                {
                                  color: kindColor(cell.cat),
                                  value: cell.address,
                                  label: "Address",
                                },
                              ]
                            : [],
                          stamp,
                        );
                      }}
                    />
                  );
                })}
              </div>
            </Help>
          )}

          <div id="memory-grid-legend" className="legend">
            {shown.grid?.legend.map((item) => (
              <span key={item.label}>
                <i
                  className={`sw ${item.className}`}
                  style={item.color ? { background: item.color } : undefined}
                />
                {item.label}
              </span>
            ))}
          </div>

          <p className="mem-hint">Cells show mappings, not resident pages.</p>
          <div id="memory-charts" className="mem-charts">
            {shown.charts.map((chart) => {
              const info = shown.chartSeries[chart.title];
              return (
                <ZoomChart
                  key={chart.title}
                  chart={chart}
                  points={info.points}
                  offset={info.offset}
                  onInspect={
                    onInspectGraph && !("empty" in chart)
                      ? () => {
                          onInspectGraph(
                            memoryZoomDescriptor(
                              chart.title,
                              chart.color,
                              info.offset,
                              info.points,
                            ),
                          );
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>
          <p className="mem-hint">
            Boundary offsets start at the first available sample. History covers
            up to 15 minutes.
          </p>
          <p className="mem-hint">
            Thread stacks can keep a fixed reserved size while residency
            changes.
          </p>
          <details
            id="memory-region-details"
            open={regionsOpen}
            onToggle={(event) => {
              onRegionsOpen(event.currentTarget.open);
            }}
          >
            <summary id="memory-regions-summary" className="help-label">
              Member regions
            </summary>
            <div
              className="table-wrap"
              style={{ maxHeight: 260, marginTop: 12 }}
            >
              <table>
                <thead>
                  <tr>
                    <th>Region</th>
                    <th>Start</th>
                    <th className="num">Size</th>
                    <th>Perms</th>
                    <th className="num">VMAs</th>
                  </tr>
                </thead>
                <Help
                  topic="memregions"
                  as="tbody"
                  id="memory-regions"
                  readout={regions.readout ?? undefined}
                >
                  {shown.members.map((item) => (
                    <tr key={item.key}>
                      <td
                        onMouseMove={(event) => {
                          if (shownRow && item.path)
                            regions.show(
                              event,
                              `region|${shownRow.key}|${item.start}|name`,
                              item.path,
                              [],
                              stamp,
                            );
                        }}
                        onMouseLeave={regions.clear}
                      >
                        {item.name}
                      </td>
                      <td className="mono">{item.start}</td>
                      <td className="num">{item.size}</td>
                      <td className="mono">{item.permissions}</td>
                      <td className="num">{item.vmas}</td>
                    </tr>
                  ))}
                </Help>
              </table>
            </div>
          </details>
        </div>
      </div>
    </ShownLayout>
  );
}

const CHART_WIDTH = 300,
  CHART_HEIGHT = 84;
function ZoomChart({
  chart,
  points,
  offset,
  onInspect,
}: {
  chart: MemoryChart;
  points: readonly { t: number; value: number | null }[];
  offset: boolean;
  onInspect?: () => void;
}) {
  const graph = useGraph("mem-zoom-" + chart.title, chart.title);
  const visible = useLocalPoints(graph, points);
  const valid = points.filter((point): point is { t: number; value: number } =>
    isNum(point.value),
  );
  const lo = valid.length ? Math.min(...valid.map((p) => p.value)) : null;
  const hi = valid.length ? Math.max(...valid.map((p) => p.value)) : null;
  const t0 = valid[0]?.t;
  const t1 = valid.at(-1)?.t;
  const fmt = offset ? signed : memoryBytes;
  const hasSpan = isNum(t0) && isNum(t1) && t1 >= t0;
  return (
    <div className="mem-chart">
      <div className="cap">
        <div className="cap-row">
          <h3>{chart.title}</h3>
          {onInspect && (
            <button
              type="button"
              className="graph-inspect-btn"
              aria-label={`Analyze ${chart.title}`}
              onClick={onInspect}
            >
              Analyze ↗
            </button>
          )}
        </div>
        <span>{graph.fixed ? "" : chart.trend}</span>
      </div>
      {graph.clock ? (
        <TimeChart
          topic="memzoom"
          graph={{ ...graph, note: "Tab only · 15 min" }}
          points={"empty" in chart ? [] : visible}
          height={128}
          series={[
            { label: chart.title, color: chart.color, get: (p) => p.value },
          ]}
          format={(v) => (isNum(v) ? fmt(v) : "—")}
          trend={memoryZoomTrend(
            visible.map((p) => ({ v: p.value })),
            offset,
          )}
          empty={"empty" in chart ? chart.empty : "Collecting…"}
        />
      ) : "empty" in chart ? (
        <div className="chart-empty" style={{ height: CHART_HEIGHT }}>
          {chart.empty}
        </div>
      ) : (
        <>
          <div className="mem-chart-body">
            <div className="mem-chart-y" aria-hidden="true">
              <span>{hi !== null ? fmt(hi) : ""}</span>
              <span>{lo !== null ? fmt(lo) : ""}</span>
            </div>
            <svg
              viewBox={`0 0 ${String(CHART_WIDTH)} ${String(CHART_HEIGHT)}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={`${chart.title}: ${chart.range}`}
            >
              <line
                x1={0}
                x2={CHART_WIDTH}
                y1={10}
                y2={10}
                stroke="var(--grid)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={0}
                x2={CHART_WIDTH}
                y1={CHART_HEIGHT - 10}
                y2={CHART_HEIGHT - 10}
                stroke="var(--axis)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              {chart.lines.map((line) => (
                <polyline
                  key={line.points}
                  points={line.points}
                  fill="none"
                  stroke={chart.color}
                  strokeWidth={line.dot ? 5 : 2}
                  vectorEffect="non-scaling-stroke"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
            </svg>
          </div>
          {hasSpan && (
            <div className="mem-chart-x" aria-hidden="true">
              <span>{formatCompactTime(t0, t1 - t0)}</span>
              <span>{formatCompactTime(t1, t1 - t0)}</span>
            </div>
          )}
          <div className="range">{chart.range}</div>
        </>
      )}
    </div>
  );
}
