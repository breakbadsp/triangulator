// @vitest-environment node
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test } from "vitest";
import type { LiveResponse, Target } from "../api/types";
import { fleetAssessment } from "../lib/assess";
import { memorySummary } from "../lib/test-fixtures";
import { serve } from "./serve";

interface Reply {
  id: number;
  result?: {
    content?: { text: string }[];
    isError?: boolean;
    tools?: { name: string }[];
  };
  error?: { code: number };
}

let server: Server | undefined;
afterEach(() => server?.close());

const now = () => Date.now() / 1000;

function target(key: string, extra: Partial<Target> = {}): Target {
  return {
    key,
    host: "app-host",
    id: key,
    pid: 7,
    status: "live",
    process: { command: "/usr/bin/" + key },
    ...extra,
  };
}

function live(cpu: number): LiveResponse {
  return {
    health: {
      session: "s1",
      pid: 7,
      last_seen: now(),
      sampler_silent: false,
      target_absent: false,
      packet_loss_pct: 0.5,
      sample_interval_ms: 200,
    },
    threads: [
      {
        tid: 7,
        name: "orders",
        last_sample: now(),
        cpu_pct: cpu,
        state: "running",
      },
    ],
  };
}

/**
 * A collector stand-in that records each request it gets. It answers
 * /api/resources with `resources` and every other path with `fleet`.
 */
async function collector(fleet: object, resources: object = { rows: [] }) {
  const requests: string[] = [];
  server = createServer((request, response) => {
    requests.push(`${String(request.method)} ${String(request.url)}`);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        String(request.url).startsWith("/api/resources?") ? resources : fleet,
      ),
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, requests };
}

function config(text: string) {
  const path = join(
    mkdtempSync(join(tmpdir(), "tri-scout-")),
    "collector.toml",
  );
  writeFileSync(path, text);
  return path;
}

const enabled = (port: number, on = true) =>
  `http_host = "0.0.0.0"\nhttp_port = ${String(port)}\n[scout]\nenabled = ${String(on)}\n`;

const call = (id: number, name: string, args: object = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

/** Runs serve on the given lines and returns its status and replies. */
async function session(configPath: string, lines: readonly string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs: string[] = [];
  let text = "";
  output.on("data", (chunk: Buffer) => (text += chunk.toString()));
  input.end(lines.join("\n") + "\n");
  const status = await serve({
    configPath,
    input,
    output,
    log: (line) => logs.push(line),
  });
  const replies = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Reply);
  return { status, replies, logs };
}

const resultText = (reply: Reply | undefined) =>
  reply?.result?.content?.[0]?.text ?? "";

test("with the switch off, tri-scout exits 2, answers nothing, and sends no request", async () => {
  const { port, requests } = await collector({});
  for (const path of [
    config(`http_port = ${String(port)}\n`),
    config(enabled(port, false)),
    config("[scout]\nenabled = 'yes'\n"),
    join(tmpdir(), "no-such-dir", "collector.toml"),
  ]) {
    const run = await session(path, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
      call(2, "status_now"),
    ]);
    expect(run.status).toBe(2);
    expect(run.replies).toEqual([]);
    expect(run.logs[0]).toContain("tri-scout is disabled");
  }
  expect(requests).toEqual([]);
});

test("status_now gives the target page assessment with data completeness, using GET only", async () => {
  const busy = live(99);
  const { port, requests } = await collector({
    list: { targets: [target("idle"), target("orders", { throttled: true })] },
    live: { idle: live(1), orders: busy },
  });
  const run = await session(config(enabled(port)), [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    call(3, "status_now"),
    call(4, "status_now", { target: "nope" }),
  ]);
  expect(run.status).toBe(0);
  expect(run.replies.map((reply) => reply.id)).toEqual([1, 2, 3, 4]);
  expect(run.replies[1]?.result?.tools?.map((tool) => tool.name)).toEqual([
    "timeseries",
    "top_threads",
    "compare",
    "performance_profile",
    "list_sessions",
    "diagnose_performance",
    "list_baselines",
    "compare_runs",
    "list_targets",
    "status_now",
    "list_incidents",
    "get_incident",
  ]);
  const status = JSON.parse(resultText(run.replies[2])) as {
    targets: {
      key: string;
      level: string;
      findings: { title: string }[];
      data: Record<string, unknown>;
    }[];
  };
  // A thread at 99% CPU is serious on the Targets page; worst target first.
  expect(status.targets.map((row) => [row.key, row.level])).toEqual([
    ["orders", "serious"],
    ["idle", "good"],
  ]);
  expect(status.targets[0]?.findings.map((item) => item.title)).toEqual(
    fleetAssessment(busy, now())?.findings.map((item) => item.title),
  );
  expect(status.targets[0]?.data).toMatchObject({
    status: "live",
    view_readable: true,
    sampler_throttled: true,
    packet_loss_pct: 0.5,
    sample_interval_ms: 200,
    session: "s1",
    resource_history: true,
  });
  expect(run.replies[3]?.result?.isError).toBe(true);
  expect(resultText(run.replies[3])).toContain("Unknown target nope");
  expect(requests.map((request) => request.split("&")[0])).toEqual([
    "GET /api/fleet",
    "GET /api/resources?target=idle",
    "GET /api/resources?target=orders",
    "GET /api/fleet",
  ]);
});

test("QA-108: status_now reports RSS growth from the stored resource samples", async () => {
  // 120 s of RSS that rises 8 MiB/s, as the scanner and the target page read it.
  const at = now();
  const rows = Array.from({ length: 24 }, (_, index) => ({
    ts: at - 115 + index * 5,
    pid: 7,
    elapsed_s: 5,
    rss_bytes: (100 + 40 * index) * 2 ** 20,
  }));
  const leak: LiveResponse = {
    ...live(1),
    resources: {
      available: true,
      memory: { rss: rows.at(-1)?.rss_bytes ?? null, anon: 1 },
    },
    memory: memorySummary({}, { pid: 7 }),
  };
  const titles = async (resources: object) => {
    const { port, requests } = await collector(
      { list: { targets: [target("leak")] }, live: { leak } },
      resources,
    );
    const run = await session(config(enabled(port)), [call(1, "status_now")]);
    server?.close();
    const status = JSON.parse(resultText(run.replies[0])) as {
      targets: { findings: { title: string }[]; data: object }[];
    };
    return {
      titles: status.targets[0]?.findings.map((item) => item.title),
      data: status.targets[0]?.data,
      requests,
    };
  };
  const growing = await titles({ rows });
  expect(growing.titles).toContain("Resident memory grows without a plateau");
  const [, query] = growing.requests[1]?.split("?") ?? [];
  const params = new URLSearchParams(query);
  expect(params.get("target")).toBe("leak");
  expect(Number(params.get("end")) - Number(params.get("start"))).toBe(360);
  // An unreadable reply leaves the rule without data, and says so.
  const unreadable = await titles({});
  expect(unreadable.titles).not.toContain(
    "Resident memory grows without a plateau",
  );
  expect(unreadable.data).toMatchObject({ resource_history: false });
});

test("each result stays inside the size limit and says what it left out", async () => {
  const targets = Array.from({ length: 300 }, (_, index) =>
    target(`target-${String(index)}`),
  );
  const { port } = await collector({ list: { targets }, live: {} });
  const run = await session(config(enabled(port)), [
    call(1, "list_targets"),
    call(2, "status_now"),
  ]);
  for (const reply of run.replies) {
    const text = resultText(reply);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_384);
    const result = JSON.parse(text) as {
      targets: unknown[];
      omitted_targets: number;
    };
    expect(result.targets.length).toBeGreaterThan(0);
    expect(result.targets.length + result.omitted_targets).toBe(300);
  }
  const status = JSON.parse(resultText(run.replies[1])) as {
    targets: { level: string; data: { view_readable: boolean } }[];
  };
  expect(status.targets[0]).toMatchObject({
    level: "unknown",
    data: { view_readable: false },
  });
});

test("turning the switch off ends a running session at its next tool call", async () => {
  const { port, requests } = await collector({
    list: { targets: [] },
    live: {},
  });
  const path = config(enabled(port));
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: Reply[] = [];
  const first = new Promise<void>((resolve) =>
    output.on("data", (chunk: Buffer) => {
      replies.push(JSON.parse(chunk.toString()) as Reply);
      resolve();
    }),
  );
  const running = serve({
    configPath: path,
    input,
    output,
    log: () => undefined,
  });
  input.write(call(1, "list_targets") + "\n");
  await first;
  writeFileSync(path, enabled(port, false));
  input.end(call(2, "list_targets") + "\n" + call(3, "list_targets") + "\n");
  expect(await running).toBe(2);
  expect(replies.map((reply) => [reply.id, reply.result?.isError])).toEqual([
    [1, false],
    [2, true],
  ]);
  expect(requests).toEqual(["GET /api/fleet"]);
});

test("live performance profiles page and focus on workers within the byte limit", async () => {
  const busy = live(100);
  const threads = Array.from({ length: 100 }, (_, i) => ({
    name: "worker",
    tid: i + 1,
    generation: 1,
    cpu_pct: i,
    user_pct: i,
    system_pct: 0,
    switches_per_s: 100 - i,
    run_delay_pct: 0,
    read_bps: 42,
    write_bps: 50,
    major_faults_per_s: 0,
  }));
  const current = { ...busy, threads };
  const { port, requests } = await collector({
    list: {
      targets: [target("orders", { access: "limited", throttled: true })],
    },
    live: { orders: current },
  });
  const input = new PassThrough(),
    output = new PassThrough();
  const running = serve({
    input,
    output,
    configPath: config(enabled(port)),
    log: () => undefined,
  });
  const query = (id: number, args: object) =>
    new Promise<Reply>((resolve) => {
      output.once("data", (chunk: Buffer) => {
        resolve(JSON.parse(chunk.toString()) as Reply);
      });
      input.write(
        call(id, "performance_profile", { target: "orders", ...args }) + "\n",
      );
    });
  const read = (reply: Reply) =>
    JSON.parse(resultText(reply)) as {
      threads: { tid: number }[];
      next_offset: string;
    };
  const first = read(await query(1, {}));
  expect(first.next_offset).toEqual(expect.any(String));
  const offset = first.next_offset;
  current.threads = current.threads.map((t) => ({
    ...t,
    cpu_pct: 100 - t.cpu_pct,
  }));
  const second = await query(2, { detail: true, offset });
  expect(read(second).threads[0]?.tid).toBe(97);
  expect(Buffer.byteLength(resultText(second))).toBeLessThanOrEqual(16384);
  current.health = { ...busy.health, session: "after-restart" };
  expect(read(await query(3, { offset }))).toMatchObject({
    session: "s1",
    threads: [{ tid: 97 }, { tid: 96 }, { tid: 95 }],
  });
  expect((await query(4, { offset, metric: "read_bps" })).result?.isError).toBe(
    true,
  );
  const replacement = read(await query(5, { tid: 4 }));
  expect(replacement).toMatchObject({
    session: "after-restart",
    threads: [{ tid: 4 }],
  });
  expect((await query(6, { offset })).result?.isError).toBe(true);
  expect(
    read(await query(7, { metric: "timeslices_per_s" })).threads[0]?.tid,
  ).toBe(1);
  expect(
    (await query(8, { window: { start: 100, end: 100 } })).result?.isError,
  ).toBe(true);
  input.end();
  expect(await running).toBe(0);
  expect(requests).toEqual(Array<string>(3).fill("GET /api/fleet"));
  expect(first).toMatchObject({
    source: "live fleet",
    thread_count: 100,
    access: "limited",
    sampler_throttled: true,
  });
  expect(first.threads[0]?.tid).toBe(100);
});

test("historical performance profiles use exact target replay and report missing memory baselines", async () => {
  const snapshot = {
    ...live(40),
    recorded_at: 100,
    threads: [
      {
        tid: 7,
        generation: 2,
        name: "worker",
        run_delay_pct: null,
        switches_per_s: 100,
      },
    ],
    memory: memorySummary({ minor_faults: 200 }, { pid: 7, updated: 100 }),
  };
  const { port, requests } = await collector({
    first: 100,
    last: 100,
    interval_s: 1,
    snapshot,
  });
  const run = await session(config(enabled(port)), [
    call(1, "performance_profile", {
      target: "host/orders",
      window: { start: 100, end: 101 },
    }),
  ]);
  expect(JSON.parse(resultText(run.replies[0]))).toMatchObject({
    source: "sampled replay",
    recordings: 1,
    minor_faults: { n: 1, per_s: null },
    observed_thread_sums: { voluntary_switches_per_s: { mean: 100 } },
  });
  expect(
    requests.filter((path) => path.startsWith("GET /api/replay?")),
  ).toHaveLength(2);
  expect(
    requests.every(
      (path) =>
        path.startsWith("GET /api/") && path.includes("target=host%2Forders"),
    ),
  ).toBe(true);
});
