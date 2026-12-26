#!/usr/bin/env node
/**
 * Headless Chromium UI auditor for a live Triangulator collector (soak or production).
 *
 * Read-only against the collector: opens FleetPage and live target pages, checks for
 * JS exceptions / CSP violations, checks whether target switching introduces graph gaps,
 * and outputs structured JSON to stdout.
 *
 * Usage:
 *   node scripts/soak/soak_ui_check.mjs --url http://127.0.0.1:9401 [--switch-wait-ms 5000]
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function parseArgs(argv) {
  const opts = { url: "http://127.0.0.1:9401", switchWaitMs: 5000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--url" && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, "");
    else if (argv[i] === "--switch-wait-ms" && argv[i + 1]) opts.switchWaitMs = Number(argv[++i]);
  }
  return opts;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const t = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exit;
  } finally {
    clearTimeout(t);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profile = await mkdtemp(join(tmpdir(), "tri-soak-ui-"));
  const proc = spawn(
    process.env.CHROMIUM || "chromium",
    [
      "--headless=new",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let ws;
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  const consoleErrors = [];

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 12000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result.value;
  };

  const navigate = async (url) => {
    const loaded = new Promise((resolve) => {
      const onMsg = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.method === "Page.loadEventFired") {
          ws.removeEventListener("message", onMsg);
          resolve();
        }
      };
      ws.addEventListener("message", onMsg);
    });
    await send("Page.navigate", { url });
    await Promise.race([loaded, delay(6000)]);
  };

  const until = async (fn, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await delay(150);
    }
    return false;
  };

  try {
    let debugPort = null;
    for (let i = 0; i < 120; i++) {
      try {
        debugPort = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0].trim();
        if (debugPort) break;
      } catch {
        // waiting
      }
      await delay(100);
    }
    if (!debugPort) throw new Error("Chromium DevToolsActivePort timed out");
    const tabs = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
    await once(ws, "open");
    ws.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) {
        const req = pending.get(msg.id);
        if (req) {
          pending.delete(msg.id);
          clearTimeout(req.timer);
          if (msg.error) req.reject(new Error(JSON.stringify(msg.error)));
          else req.resolve(msg.result);
        }
      }
      if (msg.method === "Runtime.exceptionThrown") {
        exceptions.push(msg.params.exceptionDetails?.text || "Runtime exception");
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        consoleErrors.push(msg.params.args?.map((a) => a.value ?? a.description).join(" ") || "console.error");
      }
    });

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__cspViolations=[];addEventListener('securitypolicyviolation',e=>window.__cspViolations.push(e.violatedDirective))",
    });

    await navigate(`${opts.url}/`);
    await until(async () => (await evaluate("document.querySelectorAll('#fleet-grid > article').length")) > 0, 8000);

    const fleetSummary = await evaluate(`(() => {
      const active = [...document.querySelectorAll('#fleet-grid > article')].map(el => ({
        key: el.dataset.key,
        level: el.dataset.level,
        name: el.querySelector('.ft-name')?.textContent?.trim() || '',
        waiting: el.querySelector('.ft-waiting')?.textContent?.trim() || null,
      }));
      const inactive = [...document.querySelectorAll('#fleet-inactive-grid article')].map(el => ({
        key: el.dataset.key,
        level: el.dataset.level,
      }));
      return {
        title: document.title,
        activeCount: active.length,
        inactiveCount: inactive.length,
        active,
        inactive,
        cspViolations: window.__cspViolations || [],
      };
    })()`);

    // Pick up to 2 live (non-waiting) targets to test process-switch graph continuity
    const liveKeys = fleetSummary.active.filter((t) => !t.waiting && t.level !== "unknown").map((t) => t.key);
    let switchGapCheck = { skipped: true, reason: "fewer than 2 live targets" };
    if (liveKeys.length >= 2) {
      const [keyA, keyB] = liveKeys;
      await navigate(`${opts.url}/?target=${encodeURIComponent(keyA)}`);
      await until(async () => (await evaluate("document.querySelectorAll('#chart-load svg polyline').length")) >= 1, 8000);
      await delay(4000);

      // Navigate A -> Fleet -> B -> wait -> Fleet -> A
      await evaluate("document.querySelector('#fleet-back')?.click()");
      await until(async () => (await evaluate("document.querySelectorAll('#fleet-grid > article').length")) > 0, 6000);
      await evaluate(`document.querySelector('article[data-key=${JSON.stringify(keyB)}] a.ft-name')?.click()`);
      await delay(opts.switchWaitMs);
      await evaluate("document.querySelector('#fleet-back')?.click()");
      await until(async () => (await evaluate("document.querySelectorAll('#fleet-grid > article').length")) > 0, 6000);
      await evaluate(`document.querySelector('article[data-key=${JSON.stringify(keyA)}] a.ft-name')?.click()`);
      await until(async () => (await evaluate("document.querySelectorAll('#chart-load svg polyline').length")) >= 1, 8000);
      await delay(3000);

      switchGapCheck = await evaluate(`(() => {
        const raw = sessionStorage.getItem(${JSON.stringify("triangulator:buffer:" + keyA)});
        const pts = raw ? JSON.parse(raw).points || [] : [];
        let maxGapSec = 0;
        for (let i = 1; i < pts.length; i++) maxGapSec = Math.max(maxGapSec, pts[i].t - pts[i - 1].t);
        const polylines = document.querySelectorAll('#chart-load svg polyline').length;
        return {
          skipped: false,
          targetA: ${JSON.stringify(keyA)},
          targetB: ${JSON.stringify(keyB)},
          storedPoints: pts.length,
          maxGapSec: +maxGapSec.toFixed(2),
          polylines,
          gapDetected: polylines >= 2 || maxGapSec > 3.5,
        };
      })()`);
    }

    const report = {
      ok: exceptions.length === 0 && fleetSummary.cspViolations.length === 0,
      url: opts.url,
      fleet: fleetSummary,
      switchGapCheck,
      exceptions,
      consoleErrors,
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (ws) ws.close();
    await stopChild(proc);
    await rm(profile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err) }));
  process.exit(1);
});
