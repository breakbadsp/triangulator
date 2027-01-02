"""End-to-end tests for /api/sessions, /api/rollups/summary, /api/baselines, and Scout."""

import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
COLLECTOR = ROOT / "build/triangulator-collector"
SCOUT = ROOT / "build/tri-scout.mjs"


def free_port(kind):
    with socket.socket(type=kind) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http_json(url, method="GET", body=None, headers=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            return err.code, json.loads(raw)
        except json.JSONDecodeError:
            return err.code, {"raw": raw}


def populate_day_files(data_dir: Path, base_ts: float):
    """Seed two UTC day files with sessions, short-lived workers, TID reuse, and resources."""
    # Place base_ts on today's UTC day so retention_days=7 keeps it.
    day_name = time.strftime("%Y-%m-%d", time.gmtime(base_ts))
    db_path = data_dir / f"{day_name}.sqlite3"
    with sqlite3.connect(db_path) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS session_target (
                session TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL,
                target TEXT NOT NULL, pid INTEGER NOT NULL,
                process_start INTEGER NOT NULL, first_seen REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS thread_rollup (
                ts REAL NOT NULL, session TEXT NOT NULL, tid INTEGER NOT NULL,
                name TEXT NOT NULL, group_name TEXT NOT NULL, cpu_pct REAL,
                run_delay_pct REAL, sample_counts TEXT NOT NULL, timeslices_delta INTEGER,
                samples INTEGER NOT NULL, expected_samples REAL NOT NULL, valid INTEGER NOT NULL,
                generation INTEGER NOT NULL, read_bps REAL, write_bps REAL,
                major_faults_delta INTEGER, user_pct REAL, system_pct REAL,
                PRIMARY KEY(ts, session, tid, generation)
            );
            CREATE TABLE IF NOT EXISTS resource_sample (
                ts REAL NOT NULL, session TEXT NOT NULL, sequence INTEGER NOT NULL,
                pid INTEGER NOT NULL, elapsed_s REAL, rss_bytes INTEGER,
                cgroup_cpu_throttled_pct REAL, host_cpu_some_pct REAL,
                cgroup_cpu_some_pct REAL, host_memory_some_pct REAL,
                cgroup_memory_some_pct REAL, host_io_some_pct REAL,
                cgroup_io_some_pct REAL, flags INTEGER NOT NULL DEFAULT 0,
                cgroup TEXT NOT NULL DEFAULT '', sockets TEXT NOT NULL DEFAULT '[]',
                sockets_complete INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY(session, sequence)
            );
        """)
        # Session 101 (before) and Session 202 (after restart, same PID, different process_start)
        db.execute(
            "INSERT INTO session_target VALUES (?,?,?,?,?,?)",
            ("101", "host1", "orders", 4200, 1000, base_ts),
        )
        db.execute(
            "INSERT INTO session_target VALUES (?,?,?,?,?,?)",
            ("202", "host1", "orders", 4200, 2000, base_ts + 200),
        )
        # Session 101: 10 valid 5s buckets + 1 short-lived worker (valid=0) + 1 TID reuse collision
        for i in range(10):
            ts = base_ts + i * 5
            db.execute(
                "INSERT INTO thread_rollup VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (ts, "101", 10, "worker-1", "workers", 80.0, 25.0,
                 '{"running": 10}', 500, 10, 10.0, 1, 1, 1000.0, 500.0, 0, 60.0, 20.0),
            )
            db.execute(
                "INSERT INTO resource_sample(ts,session,sequence,pid,elapsed_s,rss_bytes,cgroup_cpu_throttled_pct,host_cpu_some_pct,cgroup_cpu_some_pct) VALUES (?,?,?,?,?,?,?,?,?)",
                (ts, "101", i + 1, 4200, 5.0, 100 * 1024 * 1024, 30.0, 1.0, 25.0),
            )
        # Short-lived worker (valid=0, never seen in replay)
        db.execute(
            "INSERT INTO thread_rollup VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (base_ts + 25, "101", 99, "short-job", "jobs", None, None,
             '{"running": 2}', None, 2, 10.0, 0, 1, None, None, None, None, None),
        )
        # Session 202: faster CPU, higher RSS
        for i in range(10):
            ts = base_ts + 200 + i * 5
            db.execute(
                "INSERT INTO thread_rollup VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (ts, "202", 10, "worker-1", "workers", 50.0, 2.0,
                 '{"running": 10}', 300, 10, 10.0, 1, 1, 1000.0, 500.0, 0, 40.0, 10.0),
            )
            db.execute(
                "INSERT INTO resource_sample(ts,session,sequence,pid,elapsed_s,rss_bytes,cgroup_cpu_throttled_pct,host_cpu_some_pct,cgroup_cpu_some_pct) VALUES (?,?,?,?,?,?,?,?,?)",
                (ts, "202", i + 1, 4200, 5.0, 150 * 1024 * 1024, 0.0, 1.0, 1.0),
            )
        db.commit()
    return db_path


class PerformanceWorkflowTests(unittest.TestCase):
    def test_sessions_rollups_baselines_expiry_and_scout(self):
        if not COLLECTOR.exists():
            self.skipTest("collector binary not built")
        with tempfile.TemporaryDirectory(prefix="perf-workflow-") as tmp:
            home = Path(tmp)
            data = home / "data"
            data.mkdir()
            base_ts = float(int(time.time()) - 600)
            db_path = populate_day_files(data, base_ts)
            udp = free_port(socket.SOCK_DGRAM)
            http = free_port(socket.SOCK_STREAM)
            cfg = home / "collector.toml"
            cfg.write_text(
                f'udp_host = "127.0.0.1"\nudp_port = {udp}\n'
                f'http_host = "127.0.0.1"\nhttp_port = {http}\n'
                f'data_dir = "{data}"\nretention_days = 7\n'
                f"[scout]\nenabled = true\n"
            )
            base_url = f"http://127.0.0.1:{http}"
            proc = subprocess.Popen(
                [COLLECTOR, cfg],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    try:
                        code, _ = http_json(f"{base_url}/api/version")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.05)
                else:
                    self.fail("collector did not start")

                # 1. Session discovery separates restarts with reused PID.
                code, sessions = http_json(
                    f"{base_url}/api/sessions?target=host1%2Forders&start={base_ts - 10}&end={base_ts + 400}"
                )
                self.assertEqual(code, 200)
                self.assertEqual(len(sessions["sessions"]), 2)
                self.assertEqual(
                    {s["process_start"] for s in sessions["sessions"]},
                    {1000, 2000},
                )

                # 2. Rollup summary catches short-lived worker without contaminating means.
                code, summary = http_json(
                    f"{base_url}/api/rollups/summary?target=host1%2Forders&start={base_ts}&end={base_ts + 100}"
                )
                self.assertEqual(code, 200)
                self.assertEqual(len(summary["sessions"]), 1)
                s101 = summary["sessions"][0]
                self.assertEqual(s101["short_lived_threads"], 1)
                self.assertAlmostEqual(s101["totals"]["cpu_pct"]["mean"], 80.0, places=3)
                self.assertTrue(any(t["tid"] == 99 and t["short_lived"] for t in s101["threads"]))

                # 3. Baselines require X-Triangulator: 1 (CSRF protection).
                payload = {
                    "name": "Before optimization",
                    "target_key": "host1/orders",
                    "window": {
                        "start": base_ts,
                        "end": base_ts + 50,
                        "observed_first": base_ts,
                        "observed_last": base_ts + 45,
                        "duration_s": 50,
                        "observed_duration_s": 50,
                        "straddles_start": False,
                        "straddles_end": False,
                    },
                    "identity": {
                        "host": "host1",
                        "target": "orders",
                        "session": "101",
                        "pid": 4200,
                        "process_start": 1000,
                        "started_at": base_ts - 10,
                        "executable": "/usr/bin/orders",
                        "command": "/usr/bin/orders",
                        "cpus_allowed": "0-3",
                        "cgroup_quota_us": 200000,
                        "cgroup_period_us": 100000,
                        "cgroup_memory_max_bytes": None,
                    },
                    "user_context": {
                        "build_label": "v1.0",
                        "workload": "10k steady",
                        "goal": "cpu_cost",
                        "test_mode": "fixed_duration",
                        "work_completed": 10000,
                        "work_unit": "orders",
                    },
                    "metrics": {
                        "cpu_pct": 80.0,
                        "total_cpu_s": 40.0,
                        "run_delay_pct": 25.0,
                        "peak_rss_bytes": 100 * 1024 * 1024,
                        "weighting": "rollup_time_weighted",
                        "switch_source": "schedstat",
                        "thread_lifetimes": 2,
                    },
                    "coverage": {
                        "replay_snapshots": 10,
                        "rollup_valid_rows": 10,
                        "rollup_invalid_rows": 1,
                        "short_lived_threads": 1,
                        "unknowns": [],
                    },
                    "groups": [],
                    "series": [{"elapsed_s": 0, "cpu_pct": 80.0}],
                    "pipeline": None,
                }
                code, _ = http_json(f"{base_url}/api/baselines", method="POST", body=payload)
                self.assertEqual(code, 403)
                code, created = http_json(
                    f"{base_url}/api/baselines",
                    method="POST",
                    body=payload,
                    headers={"X-Triangulator": "1"},
                )
                self.assertEqual(code, 201)
                bl_id = created["id"]

                # 4. Simulate day-file retention expiry: baseline remains usable!
                db_path.unlink()
                code, fetched = http_json(f"{base_url}/api/baselines?id={bl_id}")
                self.assertEqual(code, 200)
                self.assertEqual(fetched["name"], "Before optimization")

                # 5. If tri-scout.mjs is built, verify real MCP stdio interaction.
                if SCOUT.exists():
                    # Re-seed day files for live Scout comparison against saved baseline.
                    populate_day_files(data, base_ts)
                    calls = [
                        {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                         "params": {"name": "list_sessions", "arguments": {"target": "host1/orders"}}},
                        {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                         "params": {"name": "list_baselines", "arguments": {"target": "host1/orders"}}},
                        {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                         "params": {"name": "compare_runs", "arguments": {
                             "baseline": {"baseline_id": bl_id},
                             "candidate": {
                                 "target": "host1/orders",
                                 "window": {"start": base_ts + 200, "end": base_ts + 250},
                                 "session": "202",
                                 "user_context": {"build_label": "v2.0", "work_completed": 10000, "work_unit": "orders"},
                             },
                             "goal": "cpu_cost",
                         }}},
                    ]
                    scout_proc = subprocess.run(
                        ["node", str(SCOUT), "serve", "--config", str(cfg)],
                        input="\n".join(json.dumps(c) for c in calls) + "\n",
                        env={**os.environ, "TRIANGULATOR_HOME": str(home)},
                        capture_output=True,
                        text=True,
                        timeout=20,
                        check=False,
                    )
                    self.assertEqual(scout_proc.returncode, 0, scout_proc.stderr)
                    replies = [json.loads(line) for line in scout_proc.stdout.splitlines() if line.strip()]
                    self.assertEqual(len(replies), 3)
                    for reply in replies:
                        self.assertFalse(reply["result"].get("isError", False), reply)
                        text = reply["result"]["content"][0]["text"]
                        self.assertLessEqual(len(text.encode("utf-8")), 16384)
                    cmp_result = json.loads(replies[2]["result"]["content"][0]["text"])
                    self.assertTrue(
                        any(m["key"] == "cpu_ms_per_work" for m in cmp_result["improvements"]),
                        cmp_result,
                    )
                    self.assertTrue(
                        any(m["key"] == "peak_rss_bytes" for m in cmp_result["regressions"]),
                        cmp_result,
                    )

                # 6. Delete baseline cleanly.
                code, deleted = http_json(
                    f"{base_url}/api/baselines/delete",
                    method="POST",
                    body={"id": bl_id},
                    headers={"X-Triangulator": "1"},
                )
                self.assertEqual(code, 200)
                self.assertTrue(deleted["deleted"])
            finally:
                proc.terminate()
                proc.wait(timeout=5)

    def test_large_rollup_summary_query_cost(self):
        """Measure /api/rollups/summary latency on 50,000 rows (200 threads x 250 buckets)."""
        if not COLLECTOR.exists():
            self.skipTest("collector binary not built")
        with tempfile.TemporaryDirectory(prefix="perf-large-") as tmp:
            home = Path(tmp)
            data = home / "data"
            data.mkdir()
            base_ts = float(int(time.time()) - 2000)
            day_name = time.strftime("%Y-%m-%d", time.gmtime(base_ts))
            db_path = data / f"{day_name}.sqlite3"
            with sqlite3.connect(db_path) as db:
                db.executescript("""
                    CREATE TABLE session_target (
                        session TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL,
                        target TEXT NOT NULL, pid INTEGER NOT NULL,
                        process_start INTEGER NOT NULL, first_seen REAL NOT NULL
                    );
                    CREATE TABLE thread_rollup (
                        ts REAL NOT NULL, session TEXT NOT NULL, tid INTEGER NOT NULL,
                        name TEXT NOT NULL, group_name TEXT NOT NULL, cpu_pct REAL,
                        run_delay_pct REAL, sample_counts TEXT NOT NULL, timeslices_delta INTEGER,
                        samples INTEGER NOT NULL, expected_samples REAL NOT NULL, valid INTEGER NOT NULL,
                        generation INTEGER NOT NULL, read_bps REAL, write_bps REAL,
                        major_faults_delta INTEGER, user_pct REAL, system_pct REAL,
                        PRIMARY KEY(ts, session, tid, generation)
                    );
                    CREATE INDEX rollup_thread ON thread_rollup(session, tid, ts);
                """)
                db.execute("INSERT INTO session_target VALUES ('999','h','big',7,1, ?)", (base_ts,))
                rows = [
                    (base_ts + b * 5.0, "999", 1000 + t, f"worker-{t}", "workers",
                     2.5, 0.2, '{"running": 5}', 50, 10, 10.0, 1, 1, 100.0, 50.0, 0, 2.0, 0.5)
                    for b in range(250)
                    for t in range(200)
                ]
                db.executemany(
                    "INSERT INTO thread_rollup VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    rows,
                )
                db.commit()
            udp = free_port(socket.SOCK_DGRAM)
            http = free_port(socket.SOCK_STREAM)
            cfg = home / "collector.toml"
            cfg.write_text(
                f'udp_host = "127.0.0.1"\nudp_port = {udp}\n'
                f'http_host = "127.0.0.1"\nhttp_port = {http}\n'
                f'data_dir = "{data}"\nretention_days = 7\n'
            )
            proc = subprocess.Popen([COLLECTOR, cfg], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    try:
                        code, _ = http_json(f"http://127.0.0.1:{http}/api/version")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.05)
                t0 = time.monotonic()
                code, summary = http_json(
                    f"http://127.0.0.1:{http}/api/rollups/summary?target=h%2Fbig&start={base_ts}&end={base_ts + 1300}&limit=200&buckets=60"
                )
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                self.assertEqual(code, 200)
                self.assertEqual(summary["rows_read"], 50000)
                self.assertEqual(summary["sessions"][0]["thread_lifetimes_total"], 200)
                self.assertLess(elapsed_ms, 5000.0, f"50k rollup summary too slow: {elapsed_ms:.1f} ms")
            finally:
                proc.terminate()
                proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
