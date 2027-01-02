// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import type { SavedBaseline } from "../api/performance";
import { compareRuns } from "../lib/compare";
import { serve } from "./serve";

function makeSaved(
  id: string,
  name: string,
  cpuPct: number,
  work: number,
  peakRss: number,
): SavedBaseline {
  return {
    id,
    schema_version: 1,
    created_at: 2000,
    name,
    target_key: "app1/orders",
    identity: {
      host: "app1",
      target: "orders",
      session: id === "bl-before" ? "101" : "202",
      pid: 42,
      process_start: id === "bl-before" ? 1000 : 2000,
      started_at: 900,
      executable: "/usr/bin/orders",
      command: "/usr/bin/orders",
      cpus_allowed: "0-3",
      cgroup_quota_us: 200000,
      cgroup_period_us: 100000,
      cgroup_memory_max_bytes: 1_000_000_000,
    },
    window: {
      start: 1000,
      end: 1100,
      observed_first: 1000,
      observed_last: 1100,
      duration_s: 100,
      observed_duration_s: 100,
      straddles_start: false,
      straddles_end: false,
    },
    user_context: {
      build_label: id === "bl-before" ? "v1" : "v2",
      workload: "steady-10k",
      goal: "cpu_cost",
      test_mode: "fixed_duration",
      concurrency: 4,
      offered_load: "100/s",
      work_completed: work,
      work_unit: "orders",
      errors: 0,
      phases: null,
    },
    metrics: {
      cpu_pct: cpuPct,
      user_pct: cpuPct * 0.8,
      system_pct: cpuPct * 0.2,
      run_delay_pct: 2,
      timeslices_per_s: 500,
      voluntary_switches_per_s: null,
      major_faults_per_s: 0,
      read_bps: 1000,
      write_bps: 500,
      total_cpu_s: cpuPct,
      total_switches: 50_000,
      total_voluntary_switches: null,
      total_major_faults: 0,
      total_minor_faults: 1000,
      total_read_bytes: 100_000,
      total_write_bytes: 50_000,
      process_minor_faults_per_s: 10,
      process_major_faults_per_s: 0,
      peak_rss_bytes: peakRss,
      mean_rss_bytes: peakRss * 0.9,
      peak_swap_bytes: 0,
      cgroup_throttled_pct: 0,
      host_cpu_pressure_pct: 1,
      host_memory_pressure_pct: 0,
      host_io_pressure_pct: 0,
      cgroup_cpu_pressure_pct: 0,
      cgroup_memory_pressure_pct: 0,
      cgroup_io_pressure_pct: 0,
      tcp_rx_queue_peak: 0,
      tcp_tx_queue_peak: 0,
      storage_read_bps: 0,
      storage_write_bps: 0,
      active_threads_mean: 4,
      thread_lifetimes: 4,
      weighting: "rollup_time_weighted",
      switch_source: "schedstat",
    },
    coverage: {
      replay_snapshots: 20,
      largest_observation_gap_s: 5,
      rollup_valid_rows: 80,
      rollup_invalid_rows: 0,
      rollup_missing_samples: 0,
      rollup_truncated: false,
      short_lived_threads: 0,
      resource_readings: 50,
      resource_truncated: false,
      peak_packet_loss_pct: 0,
      pipeline_ring_drops: 0,
      unknowns: [],
    },
    groups: [
      {
        role: "workers:worker",
        group: "workers",
        family: "worker",
        thread_lifetimes: 4,
        cpu_pct: cpuPct,
        run_delay_pct: 2,
        timeslices_per_s: 500,
        voluntary_switches_per_s: null,
        major_faults_per_s: 0,
        read_bps: 1000,
        write_bps: 500,
      },
    ],
    series: [{ elapsed_s: 0, cpu_pct: cpuPct, rss_bytes: peakRss }],
    pipeline: null,
  };
}

test("Scout list_sessions, list_baselines, diagnose_performance, and compare_runs stay read-only, bounded, and match dashboard math", async () => {
  const before = makeSaved("bl-before", "Before", 100, 10_000, 100 * 2 ** 20);
  const after = makeSaved("bl-after", "After", 70, 10_000, 140 * 2 ** 20);
  const requests: { method: string | undefined; path: string }[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname });
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/sessions") {
      res.end(
        JSON.stringify({
          window_s: 5,
          truncated: false,
          read_error: false,
          sessions: [
            {
              session: "101",
              host: "app1",
              target: "orders",
              target_key: "app1/orders",
              pid: 42,
              process_start: 1000,
              first_seen: 1000,
              first_ts: 1000,
              last_ts: 1100,
              rollup_rows: 20,
              valid_rollups: 20,
              invalid_rollups: 0,
              samples: 200,
              expected_samples: 200,
              thread_lifetimes: 4,
              resource_samples: 50,
              peak_rss_bytes: 100 * 2 ** 20,
              has_pipeline: false,
              exit: null,
            },
            {
              session: "102",
              host: "app1",
              target: "orders",
              target_key: "app1/orders",
              pid: 42,
              process_start: 1000,
              first_seen: 1120,
              first_ts: 1120,
              last_ts: 1200,
              rollup_rows: 16,
              valid_rollups: 16,
              invalid_rollups: 0,
              samples: 160,
              expected_samples: 160,
              thread_lifetimes: 4,
              resource_samples: 40,
              peak_rss_bytes: 105 * 2 ** 20,
              has_pipeline: false,
              exit: null,
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === "/api/baselines") {
      const id = url.searchParams.get("id");
      if (id === "bl-before") {
        res.end(JSON.stringify(before));
        return;
      }
      if (id === "bl-after") {
        res.end(JSON.stringify(after));
        return;
      }
      res.end(
        JSON.stringify({
          baselines: [before, after],
          max_baselines: 100,
          max_bytes: 262144,
          read_errors: 0,
        }),
      );
      return;
    }
    if (url.pathname === "/api/replay") {
      // Simulate expired day files (first=5000 > baseline window end 1100)
      res.end(
        JSON.stringify({
          first: 5000,
          last: 6000,
          interval_s: 1,
          snapshot: null,
        }),
      );
      return;
    }
    if (url.pathname === "/api/fleet") {
      const at = Date.now() / 1000;
      res.end(
        JSON.stringify({
          list: {
            targets: [
              {
                key: "app1/orders",
                host: "app1",
                id: "orders",
                pid: 42,
                status: "live",
                process: { command: "/usr/bin/orders" },
              },
            ],
          },
          live: {
            "app1/orders": {
              recorded_at: at,
              health: {
                session: "202",
                pid: 42,
                last_seen: at,
                sampler_silent: false,
                target_absent: false,
              },
              threads: [
                {
                  tid: 7,
                  generation: 1,
                  name: "worker-1",
                  cpu_pct: 96,
                  run_delay_pct: 25,
                  switches_per_s: 300,
                  state: "running",
                  last_sample: at,
                },
              ],
            },
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "scout-perf-"));
  const configPath = join(dir, "collector.toml");
  writeFileSync(
    configPath,
    `http_port = ${String(port)}\n[scout]\nenabled = true\n`,
  );

  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => (text += chunk.toString()));
  input.end(
    [
      { id: 1, name: "list_sessions", arguments: { target: "app1/orders" } },
      { id: 2, name: "list_baselines", arguments: { target: "app1/orders" } },
      {
        id: 3,
        name: "compare_runs",
        arguments: {
          baseline: { baseline_id: "bl-before" },
          candidate: { baseline_id: "bl-after" },
          goal: "cpu_cost",
        },
      },
      {
        id: 4,
        name: "diagnose_performance",
        arguments: { target: "app1/orders", goal: "latency" },
      },
    ]
      .map((item) =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: item.id,
          method: "tools/call",
          params: { name: item.name, arguments: item.arguments },
        }),
      )
      .join("\n") + "\n",
  );

  try {
    const status = await serve({ configPath, input, output, log: () => {} });
    expect(status).toBe(0);
    const replies = text
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            id: number;
            result?: { isError?: boolean; content: { text: string }[] };
          },
      );
    expect(replies).toHaveLength(4);
    for (const r of replies) {
      expect(r.result?.isError).toBe(false);
      expect(
        Buffer.byteLength(r.result?.content[0]?.text ?? ""),
      ).toBeLessThanOrEqual(16_384);
    }

    const sessions = JSON.parse(replies[0]?.result?.content[0]?.text ?? "") as {
      lifetimes: { sessions: string[]; reconnect_gaps: { gap_s: number }[] }[];
    };
    expect(sessions.lifetimes).toHaveLength(1);
    expect(sessions.lifetimes[0]?.sessions).toEqual(["101", "102"]);
    expect(sessions.lifetimes[0]?.reconnect_gaps[0]?.gap_s).toBe(20);

    const baselines = JSON.parse(
      replies[1]?.result?.content[0]?.text ?? "",
    ) as {
      baselines: { id: string; drilldown: { status: string } }[];
    };
    expect(baselines.baselines).toHaveLength(2);
    expect(baselines.baselines[0]?.drilldown.status).toBe("expired");

    const compared = JSON.parse(replies[2]?.result?.content[0]?.text ?? "") as {
      improvements: { key: string; relative_pct: number }[];
      regressions: { key: string; relative_pct: number }[];
      baseline: { drilldown: { status: string } };
    };
    const dashboardExpected = compareRuns({
      baseline: before,
      candidate: after,
      goal: "cpu_cost",
    });
    expect(compared.baseline.drilldown.status).toBe("expired");
    expect(compared.improvements[0]?.key).toBe(
      dashboardExpected.improvements[0]?.key,
    );
    expect(compared.improvements[0]?.relative_pct).toBeCloseTo(
      dashboardExpected.improvements[0]?.relative_pct ?? 0,
      6,
    );
    expect(compared.regressions.some((r) => r.key === "peak_rss_bytes")).toBe(
      true,
    );

    const diagnosis = JSON.parse(
      replies[3]?.result?.content[0]?.text ?? "",
    ) as {
      diagnosis_status: string;
      problems: { category: string }[];
    };
    expect(diagnosis.diagnosis_status).toBe("problems_found");
    expect(diagnosis.problems[0]?.category).toBe(
      "cpu_starvation_or_throttling",
    );

    // Strictly read-only GET requests only!
    expect(requests.every((r) => r.method === "GET")).toBe(true);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
