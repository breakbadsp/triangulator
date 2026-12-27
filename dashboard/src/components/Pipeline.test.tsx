import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpGuideProvider } from "../help/HelpGuide";
import { Pipeline } from "./Pipeline";

describe("Pipeline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders nothing when pipeline telemetry is unavailable", () => {
    const { container } = render(
      <HelpGuideProvider>
        <Pipeline available={false} context={null} />
      </HelpGuideProvider>,
    );
    expect(container.querySelector("#pipeline")).toBeNull();
  });

  it("renders live stage table and latency histograms from /api/pipeline/live", async () => {
    const buckets = Array.from({ length: 96 }, (_, i) => (i === 12 ? 42 : 0));
    const edges = Array.from({ length: 96 }, (_, i) => ({
      lo_ns: i * 1000,
      hi_ns: (i + 1) * 1000,
    }));
    const payload = {
      available: true,
      pipeline_name: "oms_core",
      session: "123",
      pid: 4567,
      updated: 1700000000,
      stale: false,
      ring_drops: 0,
      bucket_edges: edges,
      stages: [
        {
          id: 2,
          parent_id: 0,
          is_substage: false,
          name: "wal_log_commit",
          sla_ns: 2000000,
          queue_capacity: 4096,
          enqueued: 500,
          dequeued: 500,
          exited: 500,
          dropped: 0,
          queue_depth: 0,
          max_queue_depth: 8,
          peak_3s_queue_depth: 8,
          in_service: 0,
          rate_hz: 500,
          little_l: 0.95,
          util_rho: 0.95,
          sla_breaches: 2,
          peak_3s_sla_breach: true,
          peak_3s_wait_p999_ns: 40000,
          peak_3s_svc_p999_ns: 4500000,
          wait: {
            count: 42,
            p50_ns: 12000,
            p95_ns: 25000,
            p99_ns: 35000,
            p999_ns: 40000,
            max_ns: 50000,
            mean_ns: 14000,
            buckets,
          },
          svc: {
            count: 42,
            p50_ns: 1900000,
            p95_ns: 3100000,
            p99_ns: 4200000,
            p999_ns: 4500000,
            max_ns: 5100000,
            mean_ns: 2000000,
            buckets,
          },
          session_wait: {
            count: 42,
            p50_ns: 12000,
            p95_ns: 25000,
            p99_ns: 35000,
            p999_ns: 40000,
            max_ns: 50000,
            mean_ns: 14000,
            buckets,
          },
          session_svc: {
            count: 42,
            p50_ns: 1900000,
            p95_ns: 3100000,
            p99_ns: 4200000,
            p999_ns: 4500000,
            max_ns: 5100000,
            mean_ns: 2000000,
            buckets,
          },
        },
      ],
      tail_spans: [
        {
          ts: 1700000000,
          stage_id: 2,
          stage_name: "wal_log_commit",
          msg_id: 9001,
          wait_ns: 15000,
          svc_ns: 5100000,
          drop_reason: 0,
          tid: 4570,
          flags: 2,
        },
      ],
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <HelpGuideProvider>
        <Pipeline available={true} context="test/oms" />
      </HelpGuideProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("oms_core")).toBeTruthy();
    });
    expect(screen.getAllByText("wal_log_commit").length).toBeGreaterThan(0);
    expect(screen.getByText("Download Perfetto JSON")).toBeTruthy();
  });
});
