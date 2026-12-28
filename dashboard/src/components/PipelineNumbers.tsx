import { useState } from "react";
import { formatNs } from "../api/pipeline";
import type { PipelineView } from "../hooks/usePipeline";
import { byDecade } from "../lib/pipelineView";

const COLUMNS = [
  "under 10 µs",
  "10–100 µs",
  "0.1–1 ms",
  "1–10 ms",
  "10–100 ms",
  "over 100 ms",
];

/** How often each stage is slow, and all values of the lanes as text. */
export function PipelineNumbers({
  view,
  traceHref,
}: {
  readonly view: PipelineView;
  readonly traceHref: string;
}) {
  const [activity, setActivity] = useState<"wait" | "svc">("svc");
  const { rows, history } = view;
  const shown = rows.filter(
    ({ stage }) => activity === "svc" || stage.wait.count > 0,
  );
  return (
    <details className="pl-numbers">
      <summary>How often is each stage slow? All numbers</summary>
      <div className="pl-numbers-head">
        <div className="seg" role="group" aria-label="Time to count">
          {(
            [
              ["svc", "Work"],
              ["wait", "Wait"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={activity === id}
              onClick={() => {
                setActivity(id);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <a href={traceHref} download="pipeline-trace.json">
          Download these messages (Perfetto trace)
        </a>
      </div>
      <div className="pl-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Stage</th>
              {COLUMNS.map((label) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
              <th scope="col">Half under</th>
              <th scope="col">99% under</th>
              <th scope="col">
                Longest {activity === "svc" ? "work" : "wait"}
              </th>
              <th scope="col">Limit (work)</th>
              <th scope="col">Over limit, at least</th>
              <th scope="col">Deepest queue</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(({ stage, kind }) => {
              const times = stage[activity];
              const counts = byDecade(times.buckets, history.bucket_edges);
              return (
                <tr key={stage.id} data-kind={kind}>
                  <th scope="row">{stage.name}</th>
                  {counts.map((count, index) => (
                    <td
                      key={COLUMNS[index]}
                      className="pl-heat"
                      data-none={count === 0}
                      style={{
                        ["--heat" as string]:
                          count > 0
                            ? `${String(8 + (Math.log10(count) / Math.max(1, Math.log10(times.count))) * 34)}%`
                            : "0%",
                      }}
                    >
                      {count.toLocaleString()}
                    </td>
                  ))}
                  <td>{formatNs(times.p50_ns)}</td>
                  <td>{formatNs(times.p99_ns)}</td>
                  <td>{formatNs(times.max_ns)}</td>
                  <td>
                    {stage.sla_ns > 0 ? formatNs(stage.sla_ns) : "no limit"}
                  </td>
                  <td>
                    {stage.sla_ns > 0
                      ? stage.sla_breaches.toLocaleString()
                      : "no limit"}
                  </td>
                  <td>
                    {stage.queue_capacity > 0
                      ? `${stage.max_queue_depth.toLocaleString()} of ${stage.queue_capacity.toLocaleString()}`
                      : "no queue"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}
