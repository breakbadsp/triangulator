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
        try:
            raw = err.read().decode("utf-8", errors="replace")
            try:
                return err.code, json.loads(raw)
            except json.JSONDecodeError:
                return err.code, {"raw": raw}
        finally:
            err.close()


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

                # 7. Real-size baseline payload (>40 KiB: 120 series points + 64
                # groups + 96-bucket pipeline histograms) succeeds with 201,
                # while >256 KiB returns 413 and other routes stay at 16 KiB (R1-1).
                large_payload = {
                    **payload,
                    "name": "Full 120-point pipeline baseline",
                    "groups": [
                        {
                            "role": f"workers:worker-{i}",
                            "group": "workers",
                            "family": f"worker-{i}",
                            "thread_lifetimes": 4,
                            "cpu_pct": 12.3456789,
                            "run_delay_pct": 1.2345678,
                            "timeslices_per_s": 432.12345,
                            "voluntary_switches_per_s": None,
                            "major_faults_per_s": 0.0,
                            "read_bps": 12345.67,
                            "write_bps": 9876.54,
                        }
                        for i in range(64)
                    ],
                    "series": [
                        {
                            "elapsed_s": i * 5.0,
                            "cpu_pct": 80.123456789 + (i % 7) * 0.111,
                            "user_pct": 60.123456789,
                            "system_pct": 20.0,
                            "run_delay_pct": 12.3456789,
                            "rss_bytes": 100 * 1024 * 1024 + i * 4096,
                            "cgroup_throttled_pct": 15.25,
                            "host_cpu_pressure_pct": 1.125,
                            "cgroup_cpu_pressure_pct": 9.875,
                            "active_threads": 16,
                        }
                        for i in range(120)
                    ],
                    "pipeline": {
                        "pipeline_name": "orders",
                        "ring_drops": 0,
                        "truncated": False,
                        "bucket_edges": [
                            {"lo_ns": i * 1000, "hi_ns": (i + 1) * 1000}
                            for i in range(96)
                        ],
                        "stages": [
                            {
                                "id": 1,
                                "name": "match",
                                "enqueued": 100000,
                                "exited": 100000,
                                "dropped": 0,
                                "rate_hz": 166.6,
                                "sla_ns": 5000000,
                                "sla_breaches": 0,
                                "max_queue_depth": 12,
                                "wait": {
                                    "count": 100000,
                                    "p50_ns": 1000,
                                    "p95_ns": 5000,
                                    "p99_ns": 10000,
                                    "p999_ns": 20000,
                                    "max_ns": 50000,
                                    "mean_ns": 1500,
                                    "buckets": [1000] * 96,
                                },
                                "svc": {
                                    "count": 100000,
                                    "p50_ns": 2000,
                                    "p95_ns": 8000,
                                    "p99_ns": 15000,
                                    "p999_ns": 30000,
                                    "max_ns": 60000,
                                    "mean_ns": 2500,
                                    "buckets": [1000] * 96,
                                },
                            }
                        ],
                    },
                }
                encoded_len = len(json.dumps(large_payload).encode("utf-8"))
                self.assertGreater(encoded_len, 40000)
                self.assertLess(encoded_len, 256 * 1024)
                code, created_large = http_json(
                    f"{base_url}/api/baselines",
                    method="POST",
                    body=large_payload,
                    headers={"X-Triangulator": "1"},
                )
                self.assertEqual(code, 201, created_large)
                code, fetched_large = http_json(
                    f"{base_url}/api/baselines?id={created_large['id']}"
                )
                self.assertEqual(code, 200)
                self.assertEqual(len(fetched_large["series"]), 120)

                oversized = {**payload, "padding": "x" * (256 * 1024 + 512)}
                code, _ = http_json(
                    f"{base_url}/api/baselines",
                    method="POST",
                    body=oversized,
                    headers={"X-Triangulator": "1"},
                )
                self.assertEqual(code, 413)

                watches_oversized = {"rules": [{"prefix": "w", "wake_ms": 100}], "pad": "x" * 17000}
                code, _ = http_json(
                    f"{base_url}/api/watches",
                    method="POST",
                    body=watches_oversized,
                    headers={"X-Triangulator": "1"},
                )
                self.assertEqual(code, 413)
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stderr is not None:
                    proc.stderr.close()

    def test_large_sessions_query_bounded_across_retention_days(self):
        """Measure default-retention /api/sessions on a 150k-row multi-day DB (R1-8)."""
        if not COLLECTOR.exists():
            self.skipTest("collector binary not built")
        with tempfile.TemporaryDirectory(prefix="perf-sessions-large-") as tmp:
            home = Path(tmp)
            data = home / "data"
            data.mkdir()
            now = float(int(time.time()))
            # Create 3 day files within the 7-day default retention window,
            # totaling 150,000 rollup rows (above kMaxSessionScanRows = 100,000).
            for day_offset in (0, 1, 2):
                day_ts = now - day_offset * 86400.0 - 3600.0
                day_name = time.strftime("%Y-%m-%d", time.gmtime(day_ts))
                db_path = data / f"{day_name}.sqlite3"
                sid = str(1000 + day_offset)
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
                        CREATE TABLE resource_sample (
                            ts REAL NOT NULL, session TEXT NOT NULL, sequence INTEGER NOT NULL,
                            pid INTEGER NOT NULL, elapsed_s REAL, rss_bytes INTEGER,
                            PRIMARY KEY(session, sequence)
                        );
                        CREATE INDEX resource_time ON resource_sample(ts);
                    """)
                    db.execute(
                        "INSERT INTO session_target VALUES (?,?,?,?,?,?)",
                        (sid, "h", "big", 700 + day_offset, 100 + day_offset, day_ts),
                    )
                    # 250 buckets x 200 threads = 50,000 rollup rows per day.
                    rows = [
                        (day_ts + b * 5.0, sid, 1000 + t, f"worker-{t}", "workers",
                         2.5, 0.2, '{"running": 5}', 50, 10, 10.0, 1, 1, 100.0, 50.0, 0, 2.0, 0.5)
                        for b in range(250)
                        for t in range(200)
                    ]
                    db.executemany(
                        "INSERT INTO thread_rollup VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        rows,
                    )
                    res_rows = [
                        (day_ts + b * 5.0, sid, b + 1, 700 + day_offset, 5.0, 50 * 1024 * 1024)
                        for b in range(250)
                    ]
                    db.executemany(
                        "INSERT INTO resource_sample VALUES (?,?,?,?,?,?)",
                        res_rows,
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
                code, listed = http_json(f"http://127.0.0.1:{http}/api/sessions?target=h%2Fbig")
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                self.assertEqual(code, 200)
                self.assertFalse(listed["read_error"])
                self.assertTrue(listed["truncated"])
                self.assertLessEqual(listed["rows_scanned"], 100001)
                self.assertEqual(len(listed["sessions"]), 3)
                by_sid = {s["session"]: s for s in listed["sessions"]}
                for s in listed["sessions"]:
                    self.assertIsNotNone(s["first_ts"])
                    self.assertIsNotNone(s["last_ts"])
                # Newest day (session 1000) was fully scanned; oldest day
                # (session 1002) exceeded the 100k-row cap and reports null +
                # detail_truncated rather than misleading zero thread counts (R2-6).
                self.assertFalse(by_sid["1000"]["detail_truncated"])
                self.assertEqual(by_sid["1000"]["thread_lifetimes"], 200)
                self.assertTrue(by_sid["1002"]["detail_truncated"])
                self.assertIsNone(by_sid["1002"]["thread_lifetimes"])
                self.assertIsNone(by_sid["1002"]["rollup_rows"])
                self.assertLess(elapsed_ms, 2000.0, f"150k /api/sessions too slow: {elapsed_ms:.1f} ms")
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stderr is not None:
                    proc.stderr.close()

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
                if proc.stderr is not None:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
