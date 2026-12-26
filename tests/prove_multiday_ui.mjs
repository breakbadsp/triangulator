#!/usr/bin/env node
/**
 * End-to-end headless Chromium usability proof for multi-day runtime,
 * process down/up recovery, and intermittent graph gaps on process switching.
 *
 * Uses the real compiled collector (build/triangulator-collector with embedded
 * dashboard/dist/index.html) and real Chromium over CDP.
 *
 * Usage:
 *   node tests/prove_multiday_ui.mjs [--json REPORT.json] [--report-only]
 */

import dgram from "node:dgram";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FLAG_NAME_SELECTED = 2;
const DAY_S = 86400;

function parseArgs(argv) {
  const opts = { json: null, reportOnly: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json" && argv[i + 1]) opts.json = argv[++i];
    else if (argv[i] === "--report-only") opts.reportOnly = true;
  }
  return opts;
}

async function freeTcpPort() {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

async function freeUdpPort() {
  const sock = dgram.createSocket("udp4");
  sock.bind(0, "127.0.0.1");
  await once(sock, "listening");
  const port = sock.address().port;
  await new Promise((r) => sock.close(r));
  return port;
}

function utcDay(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

function targetDir(dataDir, key) {
  return join(dataDir, "targets", Buffer.from(key, "utf8").toString("hex"));
}

// Wire encoders matching common/target_wire.hpp, wire.hpp, resource_wire.hpp, exit_wire.hpp
function packAnnounce(session, targetId, host, pid, flags = FLAG_NAME_SELECTED, processStart = 5000n) {
  const buf = Buffer.alloc(152);
  buf.write("TTGT", 0, "ascii");
  buf.writeUInt8(1, 4);
  buf.writeUInt8(0, 5);
  buf.writeUInt8(flags, 6);
  buf.writeUInt8(0, 7);
  buf.writeBigUInt64LE(BigInt(session), 8);
  buf.writeUInt32LE(pid, 16);
  buf.writeUInt32LE(1000, 20);
  buf.writeBigUInt64LE(pid === 0 ? 0n : BigInt(processStart), 24);
  buf.writeBigUInt64LE(1_000_000n, 32);
  buf.writeBigUInt64LE(1_000_000_000n, 40);
  buf.writeUInt32LE(1000, 48);
  buf.writeUInt32LE(1000, 52);
  buf.write(targetId.slice(0, 31), 56, "utf8");
  buf.write(host.slice(0, 63), 88, "utf8");
  return buf;
}

function packTick(session, pid, seq, { comm = "worker", state = "R", utime = 0n, intervalMs = 1000 } = {}) {
  const wallNs = BigInt(Date.now()) * 1_000_000n;
  const monoNs = process.hrtime.bigint();
  const absent = pid === 0 || pid === null;
  const buf = Buffer.alloc(absent ? 48 : 48 + 112);
  buf.write("TMON", 0, "ascii");
  buf.writeUInt8(2, 4);
  buf.writeUInt8(absent ? 1 : 0, 5);
  buf.writeUInt8(0, 6);
  buf.writeUInt8(1, 7);
  buf.writeBigUInt64LE(BigInt(session), 8);
  buf.writeUInt32LE(seq, 16);
  buf.writeUInt16LE(absent ? 0 : 1, 20);
  buf.writeBigUInt64LE(monoNs, 24);
  buf.writeBigUInt64LE(wallNs, 32);
  buf.writeUInt32LE(intervalMs, 40);
  buf.writeUInt32LE(absent ? 0 : pid, 44);
  if (!absent) {
    const o = 48;
    buf.writeUInt32LE(pid, o + 0);
    buf.writeUInt8(state.charCodeAt(0), o + 4);
    buf.writeUInt8(0, o + 5);
    buf.writeUInt16LE(0, o + 6);
    buf.writeBigUInt64LE(BigInt(utime), o + 8);
    buf.writeBigUInt64LE(0n, o + 16);
    buf.writeBigUInt64LE(0n, o + 24);
    buf.writeBigUInt64LE(BigInt(seq + 1), o + 32);
    buf.writeBigUInt64LE(0n, o + 40);
    buf.writeBigUInt64LE(0n, o + 48);
    buf.writeBigUInt64LE(0n, o + 56);
    buf.write(comm.slice(0, 15), o + 64, "utf8");
    buf.write("nanosleep", o + 80, "utf8");
  }
  return buf;
}

const RESOURCE_FIELD_INDEX = {
  host_cpu_some_avg10: 0,
  host_memory_some_avg10: 4,
  host_io_some_avg10: 8,
  fd_open: 24,
  fd_soft_limit: 25,
  rss_bytes: 108,
  vm_size_bytes: 114,
  host_mem_total_bytes: 118,
  host_mem_available_bytes: 119,
};

function packResource(session, pid, seq, { rss = 64 * 1024 * 1024, vm = 128 * 1024 * 1024, fdOpen = 24 } = {}) {
  const wallNs = BigInt(Date.now()) * 1_000_000n;
  const monoNs = process.hrtime.bigint();
  const fieldCount = 140;
  const buf = Buffer.alloc(64 + fieldCount * 8 + 128);
  buf.write("TRES", 0, "ascii");
  buf.writeUInt8(1, 4);
  buf.writeUInt8(1, 5); // summary
  buf.writeUInt8(0, 6);
  buf.writeUInt8(1, 7);
  buf.writeBigUInt64LE(BigInt(session), 8);
  buf.writeUInt32LE(seq, 16);
  buf.writeUInt16LE(fieldCount, 20);
  buf.writeBigUInt64LE(monoNs, 24);
  buf.writeBigUInt64LE(wallNs, 32);
  buf.writeUInt32LE(5000, 40);
  buf.writeUInt32LE(pid, 44);
  buf.writeBigUInt64LE(5000n, 48);
  buf.writeUInt32LE(0, 56);
  const UNAVAIL = (1n << 64n) - 1n;
  for (let i = 0; i < fieldCount; i++) {
    buf.writeBigUInt64LE(UNAVAIL, 64 + i * 8);
  }
  const setVal = (name, val) => buf.writeBigUInt64LE(BigInt(val), 64 + RESOURCE_FIELD_INDEX[name] * 8);
  setVal("host_cpu_some_avg10", 120);
  setVal("host_memory_some_avg10", 0);
  setVal("host_io_some_avg10", 0);
  setVal("fd_open", fdOpen);
  setVal("fd_soft_limit", 1024);
  setVal("rss_bytes", rss);
  setVal("vm_size_bytes", vm);
  setVal("host_mem_available_bytes", 8n * 1024n * 1024n * 1024n);
  setVal("host_mem_total_bytes", 16n * 1024n * 1024n * 1024n);
  buf.write("/user.slice/soak.service", 64 + fieldCount * 8, "utf8");
  return buf;
}

function packExit(pid, endedSession, nextSession, comm = "daily-app") {
  const wallNs = BigInt(Date.now()) * 1_000_000n;
  const buf = Buffer.alloc(72 + 6 * 192);
  buf.write("TEND", 0, "ascii");
  buf.writeUInt8(2, 4);
  buf.writeUInt8(0, 5);
  buf.writeUInt8(0, 6);
  buf.writeUInt8(0, 7);
  buf.writeUInt32LE(pid, 8);
  buf.writeUInt32LE(0, 12);
  buf.writeBigUInt64LE(5000n, 16);
  buf.writeBigUInt64LE(wallNs, 24);
  buf.writeBigUInt64LE(BigInt(endedSession), 32);
  buf.writeBigUInt64LE(BigInt(nextSession), 40);
  buf.write(comm.slice(0, 15), 48, "utf8");
  buf.writeInt32LE(0, 64); // exit code 0
  buf.writeUInt8(1, 68);   // wait status known
  return buf;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exit;
  } finally {
    clearTimeout(timer);
  }
}

class BrowserSession {
  constructor(profileDir) {
    this.profileDir = profileDir;
    this.proc = null;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
  }

  async start() {
    this.proc = spawn(
      process.env.CHROMIUM || "chromium",
      [
        "--headless=new",
        "--disable-background-networking",
        "--disable-component-update",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${this.profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let debugPort = null;
    for (let i = 0; i < 150; i++) {
      try {
        debugPort = (await readFile(join(this.profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0].trim();
        if (debugPort) break;
      } catch {
        // waiting
      }
      await delay(100);
    }
    if (!debugPort) throw new Error("Chromium DevToolsActivePort timed out");
    const tabs = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const pageTab = tabs.find((t) => t.type === "page");
    this.ws = new WebSocket(pageTab.webSocketDebuggerUrl);
    await once(this.ws, "open");
    this.ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) {
        const req = this.pending.get(msg.id);
        if (req) {
          this.pending.delete(msg.id);
          clearTimeout(req.timer);
          if (msg.error) req.reject(new Error(JSON.stringify(msg.error)));
          else req.resolve(msg.result);
        }
      }
      if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(msg.params.exceptionDetails?.text || "Runtime exception");
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.consoleErrors.push(msg.params.args?.map((a) => a.value ?? a.description).join(" ") || "console.error");
      }
    });
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 12000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result.value;
  }

  async navigate(url) {
    const loadPromise = new Promise((resolve) => {
      const handler = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.method === "Page.loadEventFired") {
          this.ws.removeEventListener("message", handler);
          resolve();
        }
      };
      this.ws.addEventListener("message", handler);
    });
    await this.send("Page.navigate", { url });
    await Promise.race([loadPromise, delay(6000)]);
  }

  async until(fn, desc, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await delay(150);
    }
    throw new Error(`Timed out waiting for: ${desc}`);
  }

  async close() {
    if (this.ws) this.ws.close();
    await stopChild(this.proc);
  }
}

async function seedMultiDayHistory(dataDir, host, targetId, days = 7) {
  const key = `${host}/${targetId}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const replayDir = join(targetDir(dataDir, key), "replay");
  await mkdir(replayDir, { recursive: true });

  for (let d = days; d >= 1; d--) {
    const dayStart = nowSec - d * DAY_S;
    const dayName = utcDay(dayStart);
    const pid = 1000 + (days - d);
    const session = String(80000 + d);

    const mainDb = new DatabaseSync(join(dataDir, `${dayName}.sqlite3`));
    mainDb.exec(`
      CREATE TABLE IF NOT EXISTS session_target (
        session TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL, target TEXT NOT NULL,
        pid INTEGER NOT NULL, process_start INTEGER NOT NULL, first_seen REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_sample (
        ts REAL NOT NULL, session TEXT NOT NULL, sequence INTEGER NOT NULL,
        pid INTEGER NOT NULL, elapsed_s REAL, rss_bytes INTEGER, vm_size_bytes INTEGER,
        fd_open INTEGER, fd_soft_limit INTEGER, host_mem_available_bytes INTEGER,
        host_mem_total_bytes INTEGER, host_cpu_some_pct REAL,
        flags INTEGER NOT NULL DEFAULT 0, cgroup TEXT NOT NULL DEFAULT '',
        sockets TEXT NOT NULL DEFAULT '[]', sockets_complete INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(session, sequence)
      );
    `);
    mainDb
      .prepare("INSERT OR REPLACE INTO session_target VALUES (?,?,?,?,?,?)")
      .run(session, host, targetId, pid, 5000 + d, dayStart);
    const insRes = mainDb.prepare(
      `INSERT OR REPLACE INTO resource_sample(
        ts,session,sequence,pid,elapsed_s,rss_bytes,vm_size_bytes,fd_open,fd_soft_limit,
        host_mem_available_bytes,host_mem_total_bytes,host_cpu_some_pct
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    // Process UP for 8 hours each day, DOWN for 16 hours
    for (let step = 0; step < 16; step++) {
      const ts = dayStart + step * 1800;
      insRes.run(
        ts, session, step, pid, 1800,
        (60 + step) * 1024 * 1024, 150 * 1024 * 1024, 24, 1024,
        8 * 1024 ** 3, 16 * 1024 ** 3, d === 3 && step === 5 ? 35.0 : 1.5,
      );
    }
    mainDb.close();

    const rDb = new DatabaseSync(join(replayDir, `${dayName}.sqlite3`));
    rDb.exec("CREATE TABLE IF NOT EXISTS process_snapshot (ts REAL PRIMARY KEY NOT NULL, snapshot TEXT NOT NULL)");
    const insSnap = rDb.prepare("INSERT OR REPLACE INTO process_snapshot VALUES (?,?)");
    for (let step = 0; step < 8; step++) {
      const ts = dayStart + step * 3600;
      const snap = {
        target: key,
        recorded_at: ts,
        recording_interval_s: 1,
        process: { session, pid, started_at: dayStart, command: `/usr/bin/${targetId}`, executable: `/usr/bin/${targetId}` },
        health: {
          session, pid, last_seen: ts, target_absent: false, sampler_silent: false,
          sample_interval_ms: 1000, packet_loss_pct: 0, raw_samples: 10,
          bad_packets: 0, duplicates: 0, late_packets: 0,
        },
        threads: [{
          tid: pid, generation: 1, name: targetId, group: "worker", state: "running",
          state_mix: { running: 20 }, last_sample: ts,
          cpu_pct: d === 3 && step === 2 ? 95.0 : 12.0, run_delay_pct: 0, switches_per_s: 4, cpu: 0,
        }],
        groups: { worker: 1 },
        resources: {
          available: true, session, pid, updated: ts,
          memory: { rss: 64 * 1024 * 1024, vm_size: 150 * 1024 * 1024 },
          fds: { open: 24, soft_limit: 1024 },
          host_memory: { total: 16 * 1024 ** 3, available: 8 * 1024 ** 3 },
        },
        memory: { available: false },
        exit: null,
      };
      insSnap.run(ts, JSON.stringify(snap));
    }
    rDb.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const results = [];
  const tmpRoot = await mkdtemp(join(ROOT, "build/multiday-ui-"));
  const dataDir = join(tmpRoot, "data");
  const profileDir = join(tmpRoot, "chrome");
  await mkdir(dataDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const host = "omarchy-ui";
  const alphaKey = `${host}/alpha`;
  const betaKey = `${host}/beta`;
  const dailyKey = `${host}/daily-app`;

  await seedMultiDayHistory(dataDir, host, "daily-app", 6);

  const httpPort = await freeTcpPort();
  const udpPort = await freeUdpPort();
  const base = `http://127.0.0.1:${httpPort}`;
  const configPath = join(tmpRoot, "collector.toml");
  await writeFile(
    configPath,
    `udp_host = "127.0.0.1"\nudp_port = ${udpPort}\nhttp_host = "127.0.0.1"\nhttp_port = ${httpPort}\n` +
      `data_dir = "${dataDir}"\nretention_days = 7\nstore_raw = false\nmax_targets = 16\n` +
      `max_live_samples = 20000\nreplay_interval_s = 1\nsampler_ips = ["127.0.0.1"]\n`,
  );

  const collector = spawn(join(ROOT, "build/triangulator-collector"), [configPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const sender = dgram.createSocket("udp4");
  const sendPkt = (buf) => sender.send(buf, udpPort, "127.0.0.1");

  // Mutable live target simulation state
  const state = {
    seq: 0,
    alpha: { session: 1001, pid: 4101, utime: 10n },
    beta: { session: 2001, pid: 4201, utime: 10n },
    daily: { mode: "up", session: 3001, pid: 4301, utime: 10n, resSeq: 0 },
  };

  let tickTimer = null;
  const startTicking = () => {
    tickTimer = setInterval(() => {
      const s = state.seq++;
      state.alpha.utime += 25n;
      state.beta.utime += 15n;
      if (s % 5 === 0) {
        sendPkt(packAnnounce(state.alpha.session, "alpha", host, state.alpha.pid));
        sendPkt(packAnnounce(state.beta.session, "beta", host, state.beta.pid));
        sendPkt(
          packAnnounce(
            state.daily.session,
            "daily-app",
            host,
            state.daily.mode === "up" ? state.daily.pid : 0,
          ),
        );
      }
      sendPkt(packTick(state.alpha.session, state.alpha.pid, s, { comm: "alpha", utime: state.alpha.utime }));
      sendPkt(packTick(state.beta.session, state.beta.pid, s, { comm: "beta", utime: state.beta.utime }));
      if (state.daily.mode === "up") {
        state.daily.utime += 20n;
        sendPkt(packTick(state.daily.session, state.daily.pid, s, { comm: "daily-app", utime: state.daily.utime }));
        if (s % 2 === 0) {
          sendPkt(
            packResource(state.daily.session, state.daily.pid, state.daily.resSeq++, {
              rss: (64 + (state.daily.pid === 4302 ? 8 : 0)) * 1024 * 1024,
            }),
          );
        }
      } else if (state.daily.mode === "down") {
        sendPkt(packTick(state.daily.session, 0, s));
      }
    }, 1000);
  };

  const browser = new BrowserSession(profileDir);

  try {
    // Wait for collector HTTP
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/api/targets`)).ok) break;
      } catch {
        // wait
      }
      await delay(50);
    }
    startTicking();
    await browser.start();

    // Wait for all 3 targets to appear live
    for (let i = 0; i < 80; i++) {
      const data = await (await fetch(`${base}/api/targets`)).json();
      if (data.targets.length >= 3) break;
      await delay(150);
    }

    const inspectChartGap = async (targetKey) => {
      return await browser.eval(`(() => {
        const raw = sessionStorage.getItem(${JSON.stringify("triangulator:buffer:" + targetKey)});
        const parsed = raw ? JSON.parse(raw) : null;
        const pts = parsed?.points || [];
        let maxGap = 0;
        for (let i = 1; i < pts.length; i++) {
          maxGap = Math.max(maxGap, pts[i].t - pts[i - 1].t);
        }
        const svg = document.querySelector("#chart-load svg");
        const polylines = svg ? svg.querySelectorAll("polyline").length : 0;
        const polygons = svg ? svg.querySelectorAll("polygon").length : 0;
        const empty = !!document.querySelector("#chart-load .chart-empty");
        return { storedPoints: pts.length, maxGapSec: +maxGap.toFixed(2), polylines, polygons, empty };
      })()`);
    };

    // =========================================================================
    // UI-1: Intermittent Graph Gap on Process Switching
    // =========================================================================
    await browser.navigate(`${base}/?target=${encodeURIComponent(alphaKey)}`);
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#chart-load svg polyline').length")) >= 1,
      "alpha initial load chart",
    );
    // Accumulate ~7 seconds of continuous live samples
    await delay(6500);
    const baseline = await inspectChartGap(alphaKey);

    // Path 1A: Switch via FleetPage to beta for ONLY 1.5s (< 3.5s gapLimit), then return to alpha
    await browser.eval("document.querySelector('#fleet-back').click()");
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#fleet-grid > article').length")) >= 3,
      "fleet page after leaving alpha",
    );
    await browser.eval(
      `document.querySelector('article[data-key=${JSON.stringify(betaKey)}] a.ft-name').click()`,
    );
    await browser.until(
      async () => (await browser.eval("location.search")).includes("beta"),
      "beta target page (short visit)",
    );
    await delay(1200);
    await browser.eval("document.querySelector('#fleet-back').click()");
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#fleet-grid > article').length")) >= 3,
      "fleet page returning to alpha (short)",
    );
    await browser.eval(
      `document.querySelector('article[data-key=${JSON.stringify(alphaKey)}] a.ft-name').click()`,
    );
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#chart-load svg polyline').length")) >= 1,
      "alpha chart after short visit",
    );
    await delay(2500);
    const afterShortSwitch = await inspectChartGap(alphaKey);

    // Path 1B: Switch via FleetPage to beta for 6 seconds (> 3.5s gapLimit), then return to alpha!
    await browser.eval("document.querySelector('#fleet-back').click()");
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#fleet-grid > article').length")) >= 3,
      "fleet page before long beta visit",
    );
    await browser.eval(
      `document.querySelector('article[data-key=${JSON.stringify(betaKey)}] a.ft-name').click()`,
    );
    await browser.until(
      async () => (await browser.eval("location.search")).includes("beta"),
      "beta target page (6s visit)",
    );
    await delay(6000);
    await browser.eval("document.querySelector('#fleet-back').click()");
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#fleet-grid > article').length")) >= 3,
      "fleet page returning from 6s beta visit",
    );
    await browser.eval(
      `document.querySelector('article[data-key=${JSON.stringify(alphaKey)}] a.ft-name').click()`,
    );
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#chart-load svg polyline').length")) >= 1,
      "alpha chart after 6s beta visit",
    );
    // Wait for 3 new live ticks so the post-gap segment has >=2 points and renders as a second polyline!
    await delay(3500);
    const afterLongSwitch = await inspectChartGap(alphaKey);

    const gapReproduced = afterLongSwitch.polylines >= 2 || afterLongSwitch.maxGapSec > 3.5;
    results.push({
      id: "UI-GAP-01",
      category: "graph-gap",
      title: "Switching A -> Fleet -> B (6s) -> Fleet -> A causes no broken graph gap",
      status: gapReproduced ? "FAIL" : "PASS",
      detail: gapReproduced
        ? `REPRODUCED INTERMITTENT GAP! Short (<3.5s) switch had ${afterShortSwitch.polylines} polyline(s) (maxGap=${afterShortSwitch.maxGapSec}s), ` +
          `but 6s switch via FleetPage produced ${afterLongSwitch.polylines} disjoint polyline segments (maxGap=${afterLongSwitch.maxGapSec}s). ` +
          `Root cause: FleetPage links do not call markDeparture(), so alpha's stale sessionStorage buffer survives untouched while viewing beta and creates a gap > 3.5s on return.`
        : `No gap reproduced (polylines=${afterLongSwitch.polylines}, maxGap=${afterLongSwitch.maxGapSec}s).`,
      evidence: { baseline, afterShortSwitch, afterLongSwitch },
    });

    // Path 1C: Switch via TopBar <select> dropdown A -> B (5s) -> A produces no broken gap
    await browser.eval(`(() => {
      const sel = document.querySelector('#target-select');
      sel.value = ${JSON.stringify(betaKey)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.until(
      async () => (await browser.eval("location.search")).includes("beta"),
      "beta via select dropdown",
    );
    await delay(5000);
    await browser.eval(`(() => {
      const sel = document.querySelector('#target-select');
      sel.value = ${JSON.stringify(alphaKey)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.until(
      async () => (await browser.eval("location.search")).includes("alpha"),
      "alpha via select dropdown",
    );
    await delay(3000);
    const afterSelectSwitch = await inspectChartGap(alphaKey);
    const selectGap = afterSelectSwitch.polylines >= 2 || afterSelectSwitch.maxGapSec > 3.5;
    results.push({
      id: "UI-GAP-02",
      category: "graph-gap",
      title: "Switching via TopBar <select> A -> B (5s) -> A starts clean with zero graph gap",
      status: selectGap ? "FAIL" : "PASS",
      detail: selectGap
        ? `Graph gap after dropdown switch (polylines=${afterSelectSwitch.polylines}, maxGap=${afterSelectSwitch.maxGapSec}s).`
        : `Clean continuous chart after dropdown switch (polylines=${afterSelectSwitch.polylines}, maxGap=${afterSelectSwitch.maxGapSec}s).`,
      evidence: afterSelectSwitch,
    });

    // Path 1D: Check the 15-minute full-buffer (901 points) periodic-save stall bug!
    // Navigate to FleetPage first so TargetPage's pagehide handler does not overwrite our seeded 901-point buffer.
    await browser.navigate(`${base}/`);
    await browser.until(
      async () => (await browser.eval("document.querySelectorAll('#fleet-grid > article').length")) >= 3,
      "fleet page before 901-point buffer seed",
    );
    const saveStallEvidence = await browser.eval(`(() => {
      // Check how points.length behaves once BUFFER_SECS=900 is filled at 1 Hz:
      // [tick-900 .. tick] inclusive is 901 points, and 901 % 5 === 1 !== 0!
      const now = Math.floor(Date.now() / 1000) - 2;
      const pts = [];
      for (let t = now - 900; t <= now; t++) {
        pts.push({ t, cpu: 10, rd: 0, sw: 1, rb: 0, wb: 0, mf: 0, n: 1, busy: 1, active: 1, s: { running: 1 }, born: 0, died: 0, rss: null, vm: null, l1: 0.1 });
      }
      const key = ${JSON.stringify("triangulator:buffer:" + alphaKey)};
      const session = ${JSON.stringify(String(state.alpha.session))};
      sessionStorage.setItem(key, JSON.stringify({ session, points: pts, ids: ["4101:0"], loadState: { t: now, averages: [0.1, 0.1, 0.1] } }));
      sessionStorage.removeItem("triangulator:departure");
      return { seededCount: pts.length, mod5: pts.length % 5 };
    })()`);
    await browser.navigate(`${base}/?target=${encodeURIComponent(alphaKey)}`);
    // A save is due every 5 ticks, so 15 s allows for a slow page load. With the
    // stall, the seeded buffer never changes.
    const readFullBuffer = () => browser.eval(`(() => {
      const raw = sessionStorage.getItem(${JSON.stringify("triangulator:buffer:" + alphaKey)});
      const pts = raw ? JSON.parse(raw).points : [];
      const lastStored = pts.at(-1)?.t ?? 0;
      const now = Date.now() / 1000;
      return { storedCount: pts.length, lastStored, ageOfLastStoredSec: +(now - lastStored).toFixed(1) };
    })()`);
    let afterFullBuffer = await readFullBuffer();
    const seededLast = afterFullBuffer.lastStored;
    for (let i = 0; i < 60 && afterFullBuffer.lastStored < seededLast + 4; i++) {
      await delay(250);
      afterFullBuffer = await readFullBuffer();
    }
    // The trim at 900 s keeps 899 to 901 points, by where the live ticks fall.
    const periodicSaveStalled = afterFullBuffer.storedCount < 895 || afterFullBuffer.lastStored < seededLast + 4;
    results.push({
      id: "UI-GAP-03",
      category: "graph-gap",
      title: "After 15 min runtime (901 buffered points), periodic sessionStorage save continues updating",
      status: periodicSaveStalled ? "FAIL" : "PASS",
      detail: periodicSaveStalled
        ? `BUG: Once the 15-min buffer fills to 901 points (901 % 5 === 1), useObservation's \`points.length % 5 === 0\` periodic save NEVER FIRES AGAIN! ` +
          `Last persisted point was ${afterFullBuffer.ageOfLastStoredSec}s stale after 15s of live ticks (count=${afterFullBuffer.storedCount}).`
        : `Periodic save updated cleanly (age=${afterFullBuffer.ageOfLastStoredSec}s).`,
      evidence: { saveStallEvidence, afterFullBuffer },
    });

    // =========================================================================
    // UI-2: Process Goes Down and Comes Back Up While Tab Is Open
    // =========================================================================
    await browser.navigate(`${base}/?target=${encodeURIComponent(dailyKey)}`);
    await browser.until(
      async () => (await browser.eval("document.querySelector('#target-meta')?.textContent || ''")).includes("PID 4301"),
      "daily-app live PID 4301",
    );
    await delay(2500);

    // Transition daily-app to DOWN (clean exit)
    state.daily.mode = "down";
    const oldSess = state.daily.session;
    state.daily.session = 3002;
    sendPkt(packAnnounce(state.daily.session, "daily-app", host, 0));
    sendPkt(packTick(state.daily.session, 0, state.seq++));
    sendPkt(packExit(4301, oldSess, state.daily.session, "daily-app"));

    await browser.until(
      async () => (await browser.eval("!document.querySelector('#exited')?.hidden")),
      "daily-app frozen #exited banner",
    );

    // Now simulate next day: daily-app comes back UP with NEW PID 4302!
    state.daily.session = 3003;
    state.daily.pid = 4302;
    state.daily.mode = "up";
    sendPkt(packAnnounce(state.daily.session, "daily-app", host, 4302));
    sendPkt(packTick(state.daily.session, 4302, state.seq++, { comm: "daily-app", utime: 30n }));
    sendPkt(packResource(state.daily.session, 4302, state.daily.resSeq++, { rss: 72 * 1024 * 1024 }));
    // A stuck tab never resumes, so a bounded wait still detects it.
    const returnedAt = Date.now();
    let stuckAfterReturn;
    do {
      await delay(250);
      stuckAfterReturn = await browser.eval(`({
        exitedHidden: document.querySelector('#exited')?.hidden,
        exitedText: document.querySelector('#exited-text')?.textContent?.trim(),
        targetMeta: document.querySelector('#target-meta')?.textContent?.trim(),
      })`);
    } while (!stuckAfterReturn.exitedHidden && Date.now() - returnedAt < 15000);
    stuckAfterReturn.resumedAfterMs = Date.now() - returnedAt;
    results.push({
      id: "UI-DOWNUP-01",
      category: "down-up-ui",
      title: "Open dashboard tab resumes live view (or clearly transitions) when scheduled process returns next day",
      status: stuckAfterReturn.exitedHidden ? "PASS" : "FAIL",
      detail: stuckAfterReturn.exitedHidden
        ? `Tab transitioned to live PID 4302 (${stuckAfterReturn.targetMeta}) after ${stuckAfterReturn.resumedAfterMs} ms.`
        : `USABILITY ISSUE: Open tab remains frozen on yesterday's exited PID 4301 (${stuckAfterReturn.targetMeta}; banner: ${stuckAfterReturn.exitedText}) indefinitely after new PID 4302 starts, until user manually clicks 'Show live'.`,
      evidence: stuckAfterReturn,
    });

    // Wait for daily-app to transition to PID 4302 (either automatically on clean exit, or click if still shown)
    if (!stuckAfterReturn.exitedHidden) {
      await browser.eval("document.querySelector('#exited-live')?.click()");
    }
    await browser.until(
      async () => (await browser.eval("document.querySelector('#target-meta')?.textContent || ''")).includes("PID 4302"),
      "daily-app switched to live PID 4302",
    );
    // Switch resource range to 24 h so yesterday's seeded PIDs + PID 4301 + PID 4302 are all in range
    await browser.eval("document.querySelector('button[data-res-range=\"86400\"]')?.click()");
    await delay(2500);

    const postRestartHistory = await browser.eval(`({
      rssMarkers: document.querySelectorAll('#chart-rss svg line.chart-marker').length,
      rssPolylines: document.querySelectorAll('#chart-rss svg polyline').length,
      memoryVerdict: document.querySelector('#memory-verdict')?.textContent?.trim(),
      memoryVerdictKind: document.querySelector('#memory-verdict')?.dataset?.kind,
      pressureEmpty: !!document.querySelector('#chart-pressure .chart-empty'),
      pressureText: document.querySelector('#chart-pressure .chart-empty')?.textContent?.trim() || '',
      pressurePolylines: document.querySelectorAll('#chart-pressure svg polyline').length,
    })`);

    results.push({
      id: "UI-DOWNUP-02",
      category: "down-up-ui",
      title: "Memory use chart shows cross-restart history with restart markers and no false leak alert",
      status:
        postRestartHistory.rssMarkers >= 1 &&
        postRestartHistory.memoryVerdictKind !== "growing"
          ? "PASS"
          : "FAIL",
      detail: `restartMarkers=${postRestartHistory.rssMarkers}, verdictKind=${postRestartHistory.memoryVerdictKind} ("${postRestartHistory.memoryVerdict}")`,
      evidence: postRestartHistory,
    });

    results.push({
      id: "UI-DOWNUP-03",
      category: "down-up-ui",
      title: "Resources section (PSI / FD / queues) preserves 24h history across process restarts",
      status: !postRestartHistory.pressureEmpty && postRestartHistory.pressurePolylines >= 1 ? "PASS" : "WARN",
      detail:
        postRestartHistory.pressureEmpty
          ? `USABILITY GAP: Resources.tsx filters stored points by \`point.pid === current.pid\`, so right after a daily restart 24h PSI/FD/socket history disappears ("${postRestartHistory.pressureText}") even though /api/resources returned all days!`
          : `Pressure chart rendered ${postRestartHistory.pressurePolylines} series after restart (Note: still filtered to current PID only).`,
      evidence: postRestartHistory,
    });

    // =========================================================================
    // UI-3: Multi-Day GraphInspector Usability (7d RSS + Process Load presets)
    // =========================================================================
    await browser.eval(`(() => {
      const btn = document.querySelector('button[aria-label="Analyze Resident (RSS) history"]')
        || [...document.querySelectorAll('button.graph-inspect-btn')].find(b => b.getAttribute('aria-label')?.includes('Resident'));
      btn?.click();
    })()`);
    await delay(1000);
    const rssInspector = await browser.eval(`(() => {
      const dialog = document.querySelector('.gi-backdrop, [role="dialog"]');
      const presets = [...document.querySelectorAll('.gi-presets button, [role="dialog"] .seg button')].map(b => b.textContent.trim());
      const btn7d = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '7 d');
      if (btn7d) btn7d.click();
      return { opened: !!dialog, presets };
    })()`);
    await delay(1500);
    const rss7d = await browser.eval(`({
      markers: document.querySelectorAll('[role="dialog"] svg line.chart-marker').length,
      polylines: document.querySelectorAll('[role="dialog"] svg polyline').length,
      error: document.querySelector('[role="dialog"] .bad')?.textContent?.trim() || '',
    })`);
    await browser.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await delay(300);

    await browser.eval(`document.querySelector('button[aria-label="Analyze Process load history"]')?.click()`);
    await delay(800);
    const loadPresets = await browser.eval(`
      [...document.querySelectorAll('[role="dialog"] .seg button, [role="dialog"] button')]
        .map(b => b.textContent.trim())
        .filter(t => /^\\d+\\s*(min|h|d)$/.test(t))
    `);
    await browser.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");

    results.push({
      id: "UI-MULTIDAY-01",
      category: "multiday-ui",
      title: "GraphInspector 7d resource view renders multi-day history with daily restart markers",
      status: rssInspector.opened && rss7d.markers >= 4 && !rss7d.error ? "PASS" : "FAIL",
      detail: `opened=${rssInspector.opened}, 7d restart markers=${rss7d.markers}, polylines=${rss7d.polylines}, error="${rss7d.error}"`,
      evidence: { rssInspector, rss7d },
    });

    const hasMultiDayLoad = loadPresets.some((p) => p.endsWith("d"));
    results.push({
      id: "UI-MULTIDAY-02",
      category: "multiday-ui",
      title: "GraphInspector Process Load offers multi-day (>24h) preset for multi-day/week runtime",
      status: hasMultiDayLoad ? "PASS" : "WARN",
      detail: hasMultiDayLoad
        ? `Available Process Load presets: ${loadPresets.join(", ")}`
        : `USABILITY GAP: Process Load GraphInspector caps presets at 24 h (${loadPresets.join(", ")}) and samples only 32 points via /api/replay (1 sample every 45 min over 24 h).`,
      evidence: { loadPresets },
    });

    results.push({
      id: "UI-HEALTH-01",
      category: "ui-stability",
      title: "Zero uncaught JS runtime exceptions during all multi-day & switching flows",
      status: browser.exceptions.length === 0 ? "PASS" : "FAIL",
      detail: `exceptions=${browser.exceptions.length}, consoleErrors=${browser.consoleErrors.length}`,
      evidence: { exceptions: browser.exceptions, consoleErrors: browser.consoleErrors },
    });
  } finally {
    if (tickTimer) clearInterval(tickTimer);
    sender.close();
    await browser.close();
    await stopChild(collector);
    await rm(tmpRoot, { recursive: true, force: true });
  }

  const counts = { PASS: 0, FAIL: 0, WARN: 0 };
  console.log("\n=== Triangulator Multi-Day / Graph-Gap Chromium E2E Audit ===");
  for (const r of results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    console.log(`[${r.status.padEnd(4)}] ${r.id.padEnd(14)} (${r.category.padEnd(11)}) ${r.title}`);
    console.log(`       ${r.detail}`);
  }
  console.log(`\nSummary: ${counts.PASS} PASS, ${counts.FAIL} FAIL, ${counts.WARN} WARN`);

  if (opts.json) {
    await writeFile(opts.json, JSON.stringify({ counts, results }, null, 2) + "\n");
  }
  if (!opts.reportOnly && counts.FAIL > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
