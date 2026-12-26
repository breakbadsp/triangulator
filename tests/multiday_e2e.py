#!/usr/bin/env python3
"""Accelerated multi-day / multi-week end-to-end usability test suite.

Runs against the real compiled collector (build/triangulator-collector),
alerting evaluator (alerting/), and tri-scout (dashboard/dist/tri-scout.mjs)
to uncover long-runtime, scheduled down/up, retention, and false-positive /
false-negative issues without waiting weeks in real time.

Usage:
    python3 tests/multiday_e2e.py [--json REPORT.json] [--report-only]
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))

from alerting.engine import AlertEngine
from alerting.log import AlertLog
from alerting.monitor import FleetAlertEvaluator
from alerting.settings import DEFAULT_ALERTS, validate_alerts
from wire import (
    EXIT_HEADER,
    EXIT_LINE_SIZE,
    EXIT_LINES,
    HEADER,
    RECORD,
    RESOURCE_HEADER,
    RESOURCE_SUMMARY,
    SUMMARY_FIELDS,
    TARGET_ABSENT,
    UNAVAILABLE,
)

ANNOUNCE = struct.Struct("<4sBBBBQIIQQQII32s64s")
FLAG_RELEASED = 1
FLAG_NAME_SELECTED = 2
FLAG_OTHER_RULE = 4
DAY_S = 86400


@dataclass
class CheckResult:
    id: str
    category: str
    title: str
    status: str  # PASS, FAIL, WARN
    detail: str
    evidence: dict


def free_port(kind: int) -> int:
    with socket.socket(type=kind) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def utc_day(ts: float) -> str:
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).date().isoformat()


def target_dir(data_dir: Path, key: str) -> Path:
    return data_dir / "targets" / key.encode("utf-8").hex()


def pack_announce(
    session: int,
    target_id: str,
    host: str = "omarchy-e2e",
    pid: int = 1001,
    flags: int = FLAG_NAME_SELECTED,
    process_start: int = 5000,
) -> bytes:
    start_val = 0 if pid == 0 else process_start
    return ANNOUNCE.pack(
        b"TTGT",
        1,
        0,
        flags,
        0,
        session,
        pid,
        1000,
        start_val,
        1_000_000,
        1_000_000_000,
        1000,
        1000,
        target_id.encode()[:31],
        host.encode()[:63],
    )


def pack_tick(
    session: int,
    pid: int | None,
    sequence: int,
    wall_ns: int | None = None,
    mono_ns: int | None = None,
    comm: str = "worker",
    state: str = "S",
    utime: int = 0,
    wchan: str = "nanosleep",
    interval_ms: int = 1000,
) -> bytes:
    wall_ns = time.time_ns() if wall_ns is None else wall_ns
    mono_ns = time.monotonic_ns() if mono_ns is None else mono_ns
    if pid is None:
        return HEADER.pack(
            b"TMON", 2, TARGET_ABSENT, 0, 1, session, sequence, 0,
            mono_ns, wall_ns, interval_ms, 0,
        )
    header = HEADER.pack(
        b"TMON", 2, 0, 0, 1, session, sequence, 1,
        mono_ns, wall_ns, interval_ms, pid,
    )
    record = RECORD.pack(
        pid, ord(state), 0, 0, utime, 0, 0, sequence, 0, 0, 0,
        comm.encode()[:15], wchan.encode()[:31],
    )
    return header + record


def pack_resource(
    session: int,
    pid: int,
    sequence: int,
    rss_bytes: int = 64 * 1024 * 1024,
    vm_size_bytes: int = 256 * 1024 * 1024,
    fd_open: int = 32,
    fd_soft_limit: int = 1024,
    wall_ns: int | None = None,
    mono_ns: int | None = None,
) -> bytes:
    wall_ns = time.time_ns() if wall_ns is None else wall_ns
    mono_ns = time.monotonic_ns() if mono_ns is None else mono_ns
    header = RESOURCE_HEADER.pack(
        b"TRES", 1, RESOURCE_SUMMARY, 0, 1, session, sequence, len(SUMMARY_FIELDS),
        mono_ns, wall_ns, 5000, pid, 5000, 0,
    )
    values = [UNAVAILABLE] * len(SUMMARY_FIELDS)
    overrides = {
        "fd_open": fd_open,
        "fd_soft_limit": fd_soft_limit,
        "rss_bytes": rss_bytes,
        "vm_size_bytes": vm_size_bytes,
        "host_mem_available_bytes": 8 * 1024**3,
        "host_mem_total_bytes": 16 * 1024**3,
        "host_cpu_some_avg10": 50,
        "host_memory_some_avg10": 0,
        "host_io_some_avg10": 0,
    }
    for name, val in overrides.items():
        if name in SUMMARY_FIELDS:
            values[SUMMARY_FIELDS.index(name)] = val
    body = struct.pack(f"<{len(SUMMARY_FIELDS)}Q", *values)
    cgroup = b"/user.slice/soak.service".ljust(128, b"\0")
    return header + body + cgroup


def pack_exit(
    pid: int,
    ended_session: int,
    next_session: int,
    comm: str = "worker",
    wait_status: int = 0,
    wall_ns: int | None = None,
) -> bytes:
    wall_ns = time.time_ns() if wall_ns is None else wall_ns
    header = EXIT_HEADER.pack(
        b"TEND", 2, 0, 0, 0, pid, 0, 5000, wall_ns,
        ended_session, next_session, comm.encode()[:15], wait_status, 1,
    )
    return header + b"\0" * (EXIT_LINES * EXIT_LINE_SIZE)


def make_snapshot(
    target_key: str,
    ts: float,
    session: str,
    pid: int,
    *,
    absent: bool = False,
    cpu_pct: float = 12.0,
    rss_bytes: int = 64 * 1024 * 1024,
    fd_open: int = 32,
    state: str = "running",
) -> dict:
    threads = [] if absent else [
        {
            "tid": pid,
            "generation": 1,
            "name": target_key.split("/", 1)[-1][:15],
            "group": "worker",
            "state": state,
            "state_mix": {state: 20},
            "last_sample": ts,
            "cpu_pct": cpu_pct,
            "run_delay_pct": 0.0,
            "switches_per_s": 5.0,
            "cpu": 0,
        }
    ]
    return {
        "target": target_key,
        "recorded_at": ts,
        "recording_interval_s": 1.0,
        "process": None if absent else {
            "session": session,
            "pid": pid,
            "started_at": ts - 3600,
            "command": f"/usr/bin/{target_key.split('/', 1)[-1]}",
            "executable": f"/usr/bin/{target_key.split('/', 1)[-1]}",
        },
        "health": {
            "session": session,
            "pid": 0 if absent else pid,
            "last_seen": ts,
            "target_absent": absent,
            "sampler_silent": False,
            "sample_interval_ms": 1000,
            "packet_loss_pct": 0.0,
            "raw_samples": 10,
            "bad_packets": 0,
            "duplicates": 0,
            "late_packets": 0,
        },
        "threads": threads,
        "groups": {} if absent else {"worker": 1},
        "resources": {
            "available": not absent,
            "session": session,
            "pid": pid,
            "updated": ts,
            "memory": {"rss": rss_bytes, "vm_size": rss_bytes * 2},
            "fds": {"open": fd_open, "soft_limit": 1024},
            "host_memory": {"total": 16 * 1024**3, "available": 8 * 1024**3},
        },
        "memory": {"available": False},
        "exit": None,
    }


def seed_day_files(
    data_dir: Path,
    now_ts: float,
    host: str,
    days_back: int = 14,
) -> dict:
    """Seed 14 days of realistic multi-target SQLite day files + replay files."""
    data_dir.mkdir(parents=True, exist_ok=True)
    # Use noon UTC on each day so day-file boundaries are unambiguous.
    today_midnight = int(now_ts // DAY_S) * DAY_S
    seeded = {"main_days": [], "steady_replay_days": [], "inactive_replay_days": []}

    for offset in range(days_back, 0, -1):
        day_base = today_midnight - offset * DAY_S + 12 * 3600
        day_name = utc_day(day_base)
        seeded["main_days"].append(day_name)

        main_db = data_dir / f"{day_name}.sqlite3"
        with sqlite3.connect(main_db) as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS session_target ("
                "session TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL, target TEXT NOT NULL, "
                "pid INTEGER NOT NULL, process_start INTEGER NOT NULL, first_seen REAL NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS resource_sample ("
                "ts REAL NOT NULL, session TEXT NOT NULL, sequence INTEGER NOT NULL, "
                "pid INTEGER NOT NULL, elapsed_s REAL, rss_bytes INTEGER, vm_size_bytes INTEGER, "
                "fd_open INTEGER, fd_soft_limit INTEGER, host_mem_available_bytes INTEGER, "
                "host_mem_total_bytes INTEGER, flags INTEGER NOT NULL DEFAULT 0, "
                "cgroup TEXT NOT NULL DEFAULT '', sockets TEXT NOT NULL DEFAULT '[]', "
                "sockets_complete INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session, sequence))"
            )
            # 1. Steady process runs every day
            steady_sess = str(10000 + offset)
            db.execute(
                "INSERT OR REPLACE INTO session_target VALUES (?,?,?,?,?,?)",
                (steady_sess, host, "steady", 2000, 100, day_base),
            )
            for seq in range(6):
                db.execute(
                    "INSERT OR REPLACE INTO resource_sample("
                    "ts,session,sequence,pid,elapsed_s,rss_bytes,vm_size_bytes,fd_open,fd_soft_limit,"
                    "host_mem_available_bytes,host_mem_total_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (day_base + seq * 600, steady_sess, seq, 2000, 600.0,
                     64 * 1024**2, 128 * 1024**2, 24, 1024, 8 * 1024**3, 16 * 1024**3),
                )

            # 2. Daily scheduled process runs each day with a NEW pid and session
            daily_sess = str(20000 + offset)
            daily_pid = 3000 + (days_back - offset)
            db.execute(
                "INSERT OR REPLACE INTO session_target VALUES (?,?,?,?,?,?)",
                (daily_sess, host, "daily-job", daily_pid, 200 + offset, day_base),
            )
            for seq in range(4):
                db.execute(
                    "INSERT OR REPLACE INTO resource_sample("
                    "ts,session,sequence,pid,elapsed_s,rss_bytes,vm_size_bytes,fd_open,fd_soft_limit,"
                    "host_mem_available_bytes,host_mem_total_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (day_base + seq * 600, daily_sess, seq, daily_pid, 600.0,
                     48 * 1024**2, 96 * 1024**2, 18, 1024, 8 * 1024**3, 16 * 1024**3),
                )

            # 3. Inactive / retired weekly process only ran on days 14..12 ago
            if offset >= 12:
                ret_sess = str(30000 + offset)
                db.execute(
                    "INSERT OR REPLACE INTO session_target VALUES (?,?,?,?,?,?)",
                    (ret_sess, host, "retired-weekly", 4000 + offset, 300, day_base),
                )
        db.close()

        # Seed replay day files for steady (all 14 days) and retired-weekly (days 14..12)
        steady_replay = target_dir(data_dir, f"{host}/steady") / "replay"
        steady_replay.mkdir(parents=True, exist_ok=True)
        seeded["steady_replay_days"].append(day_name)
        with sqlite3.connect(steady_replay / f"{day_name}.sqlite3") as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS process_snapshot "
                "(ts REAL PRIMARY KEY NOT NULL, snapshot TEXT NOT NULL)"
            )
            snap = make_snapshot(f"{host}/steady", day_base, str(10000 + offset), 2000)
            db.execute("INSERT OR REPLACE INTO process_snapshot VALUES (?,?)", (day_base, json.dumps(snap)))
        db.close()

        if offset >= 12:
            ret_replay = target_dir(data_dir, f"{host}/retired-weekly") / "replay"
            ret_replay.mkdir(parents=True, exist_ok=True)
            seeded["inactive_replay_days"].append(day_name)
            with sqlite3.connect(ret_replay / f"{day_name}.sqlite3") as db:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS process_snapshot "
                    "(ts REAL PRIMARY KEY NOT NULL, snapshot TEXT NOT NULL)"
                )
                snap = make_snapshot(
                    f"{host}/retired-weekly", day_base, str(30000 + offset), 4000 + offset
                )
                db.execute("INSERT OR REPLACE INTO process_snapshot VALUES (?,?)", (day_base, json.dumps(snap)))
            db.close()

    return seeded


class CollectorHarness:
    def __init__(self, workdir: Path, retention_days: int = 7, replay_interval_s: float = 0.5,
                 sampler_ip: str = "127.0.0.1"):
        self.workdir = workdir
        self.data_dir = workdir / "data"
        self.http_port = free_port(socket.SOCK_STREAM)
        self.udp_port = free_port(socket.SOCK_DGRAM)
        self.base = f"http://127.0.0.1:{self.http_port}"
        self.config = workdir / "collector.toml"
        self.config.write_text(
            f'udp_host = "127.0.0.1"\n'
            f'udp_port = {self.udp_port}\n'
            f'http_host = "127.0.0.1"\n'
            f'http_port = {self.http_port}\n'
            f'data_dir = "{self.data_dir}"\n'
            f'retention_days = {retention_days}\n'
            f'store_raw = false\n'
            f'max_targets = 16\n'
            f'max_live_samples = 20000\n'
            f'replay_interval_s = {replay_interval_s}\n'
            f'sampler_ips = {json.dumps(sorted({"127.0.0.1", sampler_ip}))}\n',
            encoding="utf-8",
        )
        self.proc: subprocess.Popen | None = None
        self.sender = socket.socket(type=socket.SOCK_DGRAM)
        self.sender.bind((sampler_ip, 0))

    def start(self) -> None:
        self.proc = subprocess.Popen(
            [str(ROOT / "build/triangulator-collector"), str(self.config)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            try:
                self.get("/api/targets")
                return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError(f"collector did not become ready: {self.stop()}")

    def stop(self) -> str:
        if self.proc is None:
            return ""
        if self.proc.poll() is None:
            self.proc.terminate()
        _, stderr = self.proc.communicate(timeout=10)
        self.proc = None
        return stderr.decode("utf-8", "replace")

    def close(self) -> None:
        self.stop()
        self.sender.close()

    def send(self, packet: bytes) -> None:
        self.sender.sendto(packet, ("127.0.0.1", self.udp_port))

    def get(self, path: str) -> tuple[int, dict]:
        try:
            with urllib.request.urlopen(self.base + path, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def wait_for(self, predicate, timeout: float = 6.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                if predicate():
                    return True
            except Exception:
                pass
            time.sleep(0.05)
        return False


def run_retention_and_multiday_checks(results: list[CheckResult]) -> None:
    """Scenario 1: 14-day rollover, retention pruning (active vs inactive), multi-day queries."""
    host = "omarchy-e2e"
    now_ts = time.time()
    with tempfile.TemporaryDirectory(prefix="tri-multiday-ret-") as tmp:
        workdir = Path(tmp)
        data_dir = workdir / "data"
        seed_day_files(data_dir, now_ts, host, days_back=14)

        harness = CollectorHarness(workdir, retention_days=7, replay_interval_s=0.5)
        try:
            harness.start()
            # Send live packets for steady on today (Day 0) so Flush + active ReplayWriter run
            sess = 90001
            for seq in range(4):
                harness.send(pack_announce(sess, "steady", host, pid=2000, flags=FLAG_NAME_SELECTED))
                harness.send(pack_tick(sess, 2000, seq, comm="steady"))
                if seq == 0:
                    harness.send(pack_resource(sess, 2000, seq))
                time.sleep(0.35)

            steady_key = f"{host}/steady"
            steady_replay_dir = target_dir(data_dir, steady_key) / "replay"
            harness.wait_for(lambda: (steady_replay_dir / f"{utc_day(time.time())}.sqlite3").exists())

            cutoff_day = utc_day(now_ts - 6 * DAY_S)
            main_days = sorted(p.stem for p in data_dir.glob("????-??-??.sqlite3"))
            old_main = [d for d in main_days if d < cutoff_day]
            results.append(CheckResult(
                id="RET-01",
                category="retention",
                title="Main rollup/resource day files pruned past retention_days",
                status="PASS" if not old_main else "FAIL",
                detail=f"cutoff={cutoff_day}; remaining={len(main_days)} files; expired_left={old_main}",
                evidence={"cutoff": cutoff_day, "main_days": main_days, "expired": old_main},
            ))

            steady_days = sorted(p.stem for p in steady_replay_dir.glob("????-??-??.sqlite3"))
            old_steady = [d for d in steady_days if d < cutoff_day]
            results.append(CheckResult(
                id="RET-02",
                category="retention",
                title="Active target replay day files pruned past retention_days",
                status="PASS" if not old_steady else "FAIL",
                detail=f"cutoff={cutoff_day}; steady replay files={len(steady_days)}; expired_left={old_steady}",
                evidence={"cutoff": cutoff_day, "steady_days": steady_days, "expired": old_steady},
            ))

            retired_replay_dir = target_dir(data_dir, f"{host}/retired-weekly") / "replay"
            retired_days = sorted(p.stem for p in retired_replay_dir.glob("????-??-??.sqlite3"))
            old_retired = [d for d in retired_days if d < cutoff_day]
            results.append(CheckResult(
                id="RET-03",
                category="retention",
                title="Inactive/stopped target replay day files pruned past retention_days",
                status="PASS" if not old_retired else "FAIL",
                detail=(
                    "All expired replay files of stopped targets were pruned."
                    if not old_retired else
                    f"BUG: {len(old_retired)} expired replay files ({old_retired}) remain unpruned forever "
                    f"because ReplayWriter::Prune() only runs when that target writes a new day!"
                ),
                evidence={"cutoff": cutoff_day, "retired_days": retired_days, "expired": old_retired},
            ))

            # Query 7-day resources across UTC midnight rollovers for daily-job (multiple PIDs across days!)
            q = urllib.parse.urlencode({
                "target": f"{host}/daily-job",
                "start": str(now_ts - 6.5 * DAY_S),
                "end": str(now_ts),
            })
            code, payload = harness.get(f"/api/resources?{q}")
            pids = sorted({row["pid"] for row in payload.get("rows", []) if row.get("pid")})
            results.append(CheckResult(
                id="MULTIDAY-01",
                category="multiday",
                title="7-day /api/resources query spans UTC day rollovers & multiple daily PIDs",
                status="PASS" if code == 200 and len(pids) >= 5 else "FAIL",
                detail=f"HTTP {code}; rows={len(payload.get('rows', []))}; distinct PIDs across days={len(pids)}",
                evidence={"status": code, "row_count": len(payload.get("rows", [])), "pids": pids},
            ))

            # Check query exceeding retention_days (e.g. 14d when retention_days=7)
            q_over = urllib.parse.urlencode({
                "target": steady_key,
                "start": str(now_ts - 14 * DAY_S),
                "end": str(now_ts),
            })
            code_over, payload_over = harness.get(f"/api/resources?{q_over}")
            results.append(CheckResult(
                id="MULTIDAY-02",
                category="multiday",
                title="Querying wider than retention_days fails cleanly with 400",
                status="PASS" if code_over == 400 else "WARN",
                detail=f"HTTP {code_over}: {payload_over.get('error', '')}",
                evidence={"status": code_over, "payload": payload_over},
            ))
        finally:
            harness.close()


def run_down_up_lifecycle_checks(results: list[CheckResult]) -> None:
    """Scenario 2 & 3: Scheduled down/up (process_names vs process_patterns), collector restart during downtime."""
    host = "omarchy-e2e"
    with tempfile.TemporaryDirectory(prefix="tri-multiday-life-") as tmp:
        workdir = Path(tmp)
        harness = CollectorHarness(workdir, retention_days=7, replay_interval_s=0.5)
        try:
            harness.start()
            # --- Part A: process_names target (stays Waiting with TARGET_ABSENT while down) ---
            s1, s2, s3 = 50001, 50002, 50003
            for seq in range(5):
                harness.send(pack_announce(s1, "daily-named", host, pid=1001, flags=FLAG_NAME_SELECTED))
                harness.send(pack_tick(s1, 1001, seq, comm="daily-named", interval_ms=200))
                harness.send(pack_resource(s1, 1001, seq, rss_bytes=50 * 1024**2))
                time.sleep(0.25)

            key_named = f"{host}/daily-named"
            harness.wait_for(
                lambda: len(harness.get(f"/api/live?target={urllib.parse.quote(key_named)}")[1].get("threads", [])) > 0
            )
            # Allow one collector refresh so last_body_ and replay snapshot are captured
            time.sleep(0.7)

            # Process intentionally stops -> sampler sends TTGT, TMON(TARGET_ABSENT), TEND
            for seq in range(8):
                harness.send(pack_announce(s2, "daily-named", host, pid=0, flags=FLAG_NAME_SELECTED))
                harness.send(pack_tick(s2, None, seq, interval_ms=200))
                if seq < 3:
                    harness.send(pack_exit(1001, s1, s2, comm="daily-named", wait_status=0))
                time.sleep(0.35)
            harness.wait_for(
                lambda: harness.get(f"/api/live?target={urllib.parse.quote(key_named)}")[1]["health"]["target_absent"] is True
            )
            time.sleep(0.8)

            # Check whether TARGET_ABSENT downtime writes unbounded replay snapshots to disk!
            # At most 2 snapshots (absent + exit report) are expected here: later ones are a minute apart.
            replay_dir = target_dir(harness.data_dir, key_named) / "replay"
            absent_snapshots = 0
            total_snapshots = 0
            for db_path in replay_dir.glob("*.sqlite3"):
                with sqlite3.connect(db_path) as db:
                    for (raw,) in db.execute("SELECT snapshot FROM process_snapshot"):
                        total_snapshots += 1
                        if json.loads(raw).get("health", {}).get("target_absent") is True:
                            absent_snapshots += 1
                db.close()
            results.append(CheckResult(
                id="DOWN-01",
                category="down-up",
                title="Down process_names target does not bloat replay SQLite with TARGET_ABSENT snapshots",
                status="PASS" if absent_snapshots <= 2 else "FAIL",
                detail=(
                    f"Recorded {total_snapshots} total snapshots ({absent_snapshots} absent transition frame(s), bounded <= 2)."
                    if absent_snapshots <= 2 else
                    f"BUG: Recorded {absent_snapshots}/{total_snapshots} empty TARGET_ABSENT snapshots during downtime! "
                    f"At replay_interval_s=1, a process down for 16h/day writes 57,600 empty snapshots/day."
                ),
                evidence={"total_snapshots": total_snapshots, "absent_snapshots": absent_snapshots},
            ))

            # Check /api/last-target before vs after collector restart during downtime
            _, last_before = harness.get(f"/api/last-target?target={urllib.parse.quote(key_named)}")
            # The real sampler sends a tick every second but its announcement only every 10 s, so after
            # a restart the first datagram is usually a tick without a name. Test both orders. The exit
            # report is not repeated.
            after = {}
            for order in ("announcement first", "ticks first"):
                harness.stop()
                harness.start()
                if order == "ticks first":
                    for seq in range(6, 12):
                        harness.send(pack_tick(s2, None, seq, interval_ms=200))
                        time.sleep(0.25)
                for seq in range(12, 16):
                    harness.send(pack_announce(s2, "daily-named", host, pid=0, flags=FLAG_NAME_SELECTED))
                    harness.send(pack_tick(s2, None, seq, interval_ms=200))
                    time.sleep(0.25)
                quoted = urllib.parse.quote(key_named)
                registered = harness.wait_for(lambda: any(
                    t["key"] == key_named and not t.get("archived")
                    for t in harness.get("/api/fleet")[1]["list"]["targets"]))
                time.sleep(0.6)
                live_after = harness.get(f"/api/live?target={quoted}")[1]
                after[order] = {
                    "registered": registered,
                    "threads": bool(harness.get(f"/api/last-target?target={quoted}")[1].get("threads")),
                    "named": bool(live_after["health"].get("last_target")),
                    "exit": (live_after.get("exit") or {}).get("exit_code") == 0,
                }
            kept = bool(last_before.get("threads")) and all(all(checks.values()) for checks in after.values())
            results.append(CheckResult(
                id="DOWN-02",
                category="down-up",
                title="The final view and the exit survive collector restarts while target is down",
                status="PASS" if kept else "FAIL",
                detail=f"before={bool(last_before.get('threads'))}; after={after}",
                evidence=after,
            ))

            # Process comes back up next day with NEW PID 2002 (session s3)
            for seq in range(5):
                harness.send(pack_announce(s3, "daily-named", host, pid=2002, flags=FLAG_NAME_SELECTED))
                harness.send(pack_tick(s3, 2002, seq, comm="daily-named", interval_ms=200))
                harness.send(pack_resource(s3, 2002, seq, rss_bytes=55 * 1024**2))
                time.sleep(0.25)
            harness.wait_for(lambda: harness.get(f"/api/live?target={urllib.parse.quote(key_named)}")[1]["health"]["pid"] == 2002)
            now_ts = time.time()
            _, res_both = harness.get(
                f"/api/resources?{urllib.parse.urlencode({'target': key_named, 'start': str(now_ts - 600), 'end': str(now_ts + 5)})}"
            )
            seen_pids = sorted({r["pid"] for r in res_both.get("rows", []) if r.get("pid")})
            results.append(CheckResult(
                id="UP-01",
                category="down-up",
                title="Returning process preserves continuous resource history across old & new PIDs",
                status="PASS" if seen_pids == [1001, 2002] else "FAIL",
                detail=f"Resource history PIDs after return: {seen_pids} (expected [1001, 2002])",
                evidence={"pids": seen_pids, "rows": len(res_both.get("rows", []))},
            ))

            # --- Part B: process_patterns target (released -> archived -> collector restart -> returns) ---
            p1, p2 = 60001, 60002
            key_pat = f"{host}/weekly-pat"
            for seq in range(5):
                harness.send(pack_announce(p1, "weekly-pat", host, pid=3001, flags=FLAG_OTHER_RULE))
                harness.send(pack_tick(p1, 3001, seq, comm="weekly-pat", interval_ms=200))
                harness.send(pack_resource(p1, 3001, seq, rss_bytes=70 * 1024**2))
                time.sleep(0.25)
            harness.wait_for(lambda: harness.get(f"/api/live?target={urllib.parse.quote(key_pat)}")[1]["health"]["pid"] == 3001)
            time.sleep(0.7)

            # Exits cleanly and sampler releases slot (kReleased)
            harness.send(pack_exit(3001, p1, p2, comm="weekly-pat", wait_status=0))
            harness.send(pack_announce(p2, "weekly-pat", host, pid=0, flags=FLAG_OTHER_RULE | FLAG_RELEASED))
            harness.send(pack_announce(p1, "weekly-pat", host, pid=0, flags=FLAG_OTHER_RULE | FLAG_RELEASED))
            harness.wait_for(lambda: any(
                t["key"] == key_pat and t.get("archived") is True
                for t in harness.get("/api/fleet")[1]["list"]["targets"]
            ))

            # Collector restarts while pattern target is down
            harness.stop()
            harness.start()
            code_live, _ = harness.get(f"/api/live?target={urllib.parse.quote(key_pat)}")
            code_res, res_pat = harness.get(
                f"/api/resources?{urllib.parse.urlencode({'target': key_pat, 'start': str(time.time() - 600), 'end': str(time.time() + 5)})}"
            )
            _, fleet_after_restart = harness.get("/api/fleet")
            in_fleet = any(t["key"] == key_pat for t in fleet_after_restart["list"]["targets"])
            results.append(CheckResult(
                id="DOWN-03",
                category="down-up",
                title="Pattern-matched target down across collector restart remains discoverable on UI",
                status="PASS" if (in_fleet and code_live == 200) else "FAIL",
                detail=(
                    f"in_fleet={in_fleet}, /api/live HTTP={code_live}, /api/resources HTTP={code_res} (rows={len(res_pat.get('rows', []))}). "
                    + ("" if in_fleet else "BUG: Archived targets are memory-only; after collector restart, stopped pattern targets vanish from FleetPage and /api/live returns 404 even though SQLite history exists.")
                ),
                evidence={"in_fleet": in_fleet, "live_http": code_live, "resources_http": code_res, "rows": len(res_pat.get("rows", []))},
            ))

            # Pattern target comes back up next week (PID 4001, session 60003)
            p3 = 60003
            for seq in range(3):
                harness.send(pack_announce(p3, "weekly-pat", host, pid=4001, flags=FLAG_OTHER_RULE))
                harness.send(pack_tick(p3, 4001, seq, comm="weekly-pat"))
                harness.send(pack_resource(p3, 4001, seq, rss_bytes=72 * 1024**2))
                time.sleep(0.35)
            back_up = harness.wait_for(lambda: any(
                t["key"] == key_pat and not t.get("archived") and t["pid"] == 4001
                for t in harness.get("/api/fleet")[1]["list"]["targets"]
            ))
            results.append(CheckResult(
                id="UP-02",
                category="down-up",
                title="Pattern-matched target cleanly returns to active Fleet list with new PID",
                status="PASS" if back_up else "FAIL",
                detail=f"Returned active with PID 4001: {back_up}",
                evidence={"returned_active": back_up},
            ))
        finally:
            harness.close()


def run_temporary_name_check(results: list[CheckResult]) -> None:
    """A view restored under the temporary name "<peer>/default" must not follow the slot to its real name."""
    host, peer = "omarchy-e2e-2", "127.0.0.2"
    with tempfile.TemporaryDirectory(prefix="tri-multiday-names-") as tmp:
        # 127.0.0.1 owns the data from before targets had names, so use a second sampler.
        harness = CollectorHarness(Path(tmp), sampler_ip=peer)
        shown = lambda key: harness.get(f"/api/last-target?target={urllib.parse.quote(key)}")[1]
        listed = lambda key: any(t["key"] == key and not t.get("archived")
                                 for t in harness.get("/api/fleet")[1]["list"]["targets"])
        try:
            harness.start()
            # Target A runs, and its ticks arrive before its announcement.
            for seq in range(10):
                harness.send(pack_tick(70001, 1001, seq, comm="A-worker", interval_ms=200))
                time.sleep(0.25)
            recorded = harness.wait_for(lambda: shown(f"{peer}/default").get("threads"))
            time.sleep(0.8)
            harness.stop()
            harness.start()
            # Target B never ran. Its ticks also come first.
            for seq in range(8):
                harness.send(pack_tick(70002, None, seq, interval_ms=200))
                time.sleep(0.25)
            adopted = bool(shown(f"{peer}/default").get("threads"))
            for seq in range(8, 12):
                harness.send(pack_announce(70002, "B", host, pid=0, flags=FLAG_NAME_SELECTED))
                harness.send(pack_tick(70002, None, seq, interval_ms=200))
                time.sleep(0.25)
            registered = harness.wait_for(lambda: listed(f"{host}/B"))
            time.sleep(0.6)
            foreign = bool(shown(f"{host}/B").get("threads"))
            pointer = harness.get(f"/api/live?target={urllib.parse.quote(f'{host}/B')}")[1]["health"].get("last_target")
            evidence = {"recorded": recorded, "adopted_under_temporary_name": adopted, "registered": registered,
                        "foreign_view": foreign, "pointer": pointer}
            results.append(CheckResult(
                id="DOWN-04",
                category="down-up",
                title="A target never shows the final view of another target",
                status="PASS" if recorded and adopted and registered and not foreign and not pointer else "FAIL",
                detail=str(evidence),
                evidence=evidence,
            ))
        finally:
            harness.close()


def run_alerting_fp_fn_checks(results: list[CheckResult]) -> None:
    """Scenario 4: Alerting false positives / false negatives over 48h simulated down/up & faults."""
    with tempfile.TemporaryDirectory(prefix="tri-multiday-alerts-") as tmp:
        alerts_cfg = dict(DEFAULT_ALERTS)
        alerts_cfg["reminder_secs"] = 1800
        validate_alerts(alerts_cfg)
        log = AlertLog(tmp)
        delivered: list[dict] = []
        t0 = 1_750_000_000.0
        engine = AlertEngine(alerts_cfg, log, delivered.append, t0)
        evaluator = FleetAlertEvaluator(engine, alerts_cfg, dashboard_url="http://127.0.0.1:9401")

        def fleet_payload(targets_spec: list[tuple[str, dict, bool]]) -> dict:
            tlist = []
            live = {}
            for key, view, archived in targets_spec:
                host, tid = key.split("/", 1)
                tlist.append({
                    "key": key, "host": host, "id": tid,
                    "pid": view["health"]["pid"],
                    "session": view["health"]["session"],
                    "status": "absent" if view["health"]["target_absent"] else "live",
                    "archived": archived,
                })
                live[key] = view
            return {"list": {"targets": tlist}, "live": live}

        # 1. Steady process healthy for 24h (step every 60s -> 1440 polls)
        steady_key = "omarchy/steady"
        daily_key = "omarchy/daily-named"
        weekly_key = "omarchy/weekly-pat"
        fault_key = "omarchy/fault-injector"

        # Hour 0..1: All 4 targets healthy
        for step in range(30):
            ts = t0 + step * 5.0
            evaluator.poll_once(fleet_payload([
                (steady_key, make_snapshot(steady_key, ts, "100", 1001, cpu_pct=5.0), False),
                (daily_key, make_snapshot(daily_key, ts, "200", 2001, cpu_pct=8.0), False),
                (weekly_key, make_snapshot(weekly_key, ts, "300", 3001, cpu_pct=3.0), False),
                (fault_key, make_snapshot(fault_key, ts, "400", 4001, cpu_pct=5.0), False),
            ]), ts)

        # Hour 1: weekly-pat exits cleanly (TEND) and then gets archived after 5 ticks; daily-named exits & waits
        ts_exit = t0 + 200.0
        weekly_exit_view = make_snapshot(weekly_key, ts_exit, "301", 0, absent=True)
        weekly_exit_view["exit"] = {"pid": 3001, "reason": "exited", "exit_code": 0, "next_session": "301"}
        daily_exit_view = make_snapshot(daily_key, ts_exit, "201", 0, absent=True)
        daily_exit_view["exit"] = {"pid": 2001, "reason": "exited", "exit_code": 0, "next_session": "201"}
        evaluator.poll_once(fleet_payload([
            (steady_key, make_snapshot(steady_key, ts_exit, "100", 1001, cpu_pct=5.0), False),
            (daily_key, daily_exit_view, False),
            (weekly_key, weekly_exit_view, False),
            (fault_key, make_snapshot(fault_key, ts_exit, "400", 4001, cpu_pct=5.0), False),
        ]), ts_exit)

        # Next 12 hours: weekly-pat is archived, daily-named stays absent, fault-injector has a 25s CPU=98% fault at +1000s
        fault_start = ts_exit + 1000.0
        fault_end = fault_start + 25.0
        # Build explicit timestamp schedule: fine 5s steps around the fault window, 300s steps otherwise
        schedule: list[float] = []
        t_cur = ts_exit + 10.0
        while t_cur < fault_start - 15.0:
            schedule.append(t_cur)
            t_cur += 300.0
        t_cur = fault_start - 10.0
        while t_cur <= fault_end + 40.0:
            schedule.append(t_cur)
            t_cur += 5.0
        t_cur = fault_end + 300.0
        while t_cur <= ts_exit + 12 * 3600:
            schedule.append(t_cur)
            t_cur += 300.0

        for ts in schedule:
            in_fault = fault_start <= ts <= fault_end
            cpu_val = 98.0 if in_fault else 5.0
            evaluator.poll_once(fleet_payload([
                (steady_key, make_snapshot(steady_key, ts, "100", 1001, cpu_pct=5.0), False),
                (daily_key, make_snapshot(daily_key, ts, "201", 0, absent=True), False),
                (weekly_key, weekly_exit_view, True),  # archived!
                (fault_key, make_snapshot(fault_key, ts, "400", 4001, cpu_pct=cpu_val), False),
            ]), ts)

        # Hour 13: daily-named returns with new PID 2002 (session "202")!
        ts_return = ts_exit + 12 * 3600 + 60.0
        for i in range(4):
            now_r = ts_return + i * 5.0
            evaluator.poll_once(fleet_payload([
                (steady_key, make_snapshot(steady_key, now_r, "100", 1001, cpu_pct=5.0), False),
                (daily_key, make_snapshot(daily_key, now_r, "202", 2002, cpu_pct=6.0), False),
                (weekly_key, weekly_exit_view, True),  # still archived for the week
                (fault_key, make_snapshot(fault_key, now_r, "400", 4001, cpu_pct=5.0), False),
            ]), now_r)

        steady_alerts = [e for e in delivered if e.get("target") == steady_key or e.get("group", "").startswith(steady_key)]
        results.append(CheckResult(
            id="ALERT-01",
            category="alerting",
            title="Zero false positives on healthy steady target over 12h",
            status="PASS" if not steady_alerts else "FAIL",
            detail=f"Delivered {len(steady_alerts)} alerts for steady healthy target",
            evidence={"steady_alerts": steady_alerts[:5]},
        ))

        fault_opened = [e for e in delivered if e.get("rule") == "cpu_critical" and e.get("status") == "opened" and fault_key in e.get("group", "")]
        fault_resolved = [e for e in delivered if e.get("rule") == "cpu_critical" and e.get("status") == "resolved" and fault_key in e.get("group", "")]
        results.append(CheckResult(
            id="ALERT-02",
            category="alerting",
            title="Injected CPU fault detected (no false negative) and resolved on recovery",
            status="PASS" if (len(fault_opened) == 1 and len(fault_resolved) == 1) else "FAIL",
            detail=f"cpu_critical opened={len(fault_opened)}, resolved={len(fault_resolved)}",
            evidence={"opened": len(fault_opened), "resolved": len(fault_resolved)},
        ))

        daily_open_after_return = [k for k in engine.open if k[1] == daily_key or k[1].startswith(daily_key + ":")]
        results.append(CheckResult(
            id="ALERT-03",
            category="alerting",
            title="Daily process alerts resolve cleanly when process returns with new PID",
            status="PASS" if not daily_open_after_return else "FAIL",
            detail=f"Remaining open alerts on {daily_key} after return: {daily_open_after_return}",
            evidence={"open_keys": [list(k) for k in daily_open_after_return]},
        ))

        weekly_reminders = [e for e in delivered if e.get("rule") == "process_exited" and e.get("status") == "reminder" and e.get("group") == weekly_key]
        weekly_still_open = any(k[1] == weekly_key and k[0] == "process_exited" for k in engine.open)
        results.append(CheckResult(
            id="ALERT-04",
            category="alerting",
            title="Scheduled/archived clean-exit target does not spam endless process_exited reminders",
            status="PASS" if (not weekly_still_open and len(weekly_reminders) == 0) else "FAIL",
            detail=(
                f"weekly_still_open={weekly_still_open}, reminder_count_in_12h={len(weekly_reminders)}. "
                + ("" if not weekly_reminders else
                   "BUG/USABILITY GAP: Clean exit (code 0) of an intentionally down weekly pattern-matched target "
                   "leaves process_exited open forever while archived, firing reminders every 30 min (48/day)!")
            ),
            evidence={"weekly_still_open": weekly_still_open, "reminders_12h": len(weekly_reminders)},
        ))


def run_scout_multiday_checks(results: list[CheckResult]) -> None:
    """Scenario 5: tri-scout multi-day scan accuracy (FP/FN) & behavior on orphaned old replay files."""
    scout_bin = ROOT / "build/tri-scout.mjs"
    if not scout_bin.exists():
        results.append(CheckResult(
            id="SCOUT-01",
            category="scout",
            title="tri-scout bundle available",
            status="WARN",
            detail="build/tri-scout.mjs not built; run `make scout`.",
            evidence={},
        ))
        return

    with tempfile.TemporaryDirectory(prefix="tri-multiday-scout-") as tmp:
        workdir = Path(tmp)
        data_dir = workdir / "data"
        host = "omarchy-e2e"
        now_ts = time.time()
        seed_day_files(data_dir, now_ts, host, days_back=10)

        # Inject a real kernel-wait (D) episode into today's replay for omarchy/faulty
        today = utc_day(now_ts)
        faulty_key = f"{host}/faulty"
        faulty_replay = target_dir(data_dir, faulty_key) / "replay"
        faulty_replay.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(faulty_replay / f"{today}.sqlite3") as db:
            db.execute("CREATE TABLE IF NOT EXISTS process_snapshot (ts REAL PRIMARY KEY NOT NULL, snapshot TEXT NOT NULL)")
            for i in range(12):
                ts = now_ts - 600 + i * 5
                is_stuck = 2 <= i <= 8
                snap = make_snapshot(
                    faulty_key, ts, "70001", 7001,
                    cpu_pct=0.0 if is_stuck else 10.0,
                    state="kernel" if is_stuck else "running",
                )
                db.execute("INSERT OR REPLACE INTO process_snapshot VALUES (?,?)", (ts, json.dumps(snap)))
        db.close()

        cfg = workdir / "collector.toml"
        cfg.write_text(
            f'data_dir = "{data_dir}"\nretention_days = 7\n[scout]\nenabled = true\n',
            encoding="utf-8",
        )
        t_start = time.monotonic()
        scout_db = data_dir / "scout/incidents.sqlite3"
        scout_env = {**os.environ, "TRIANGULATOR_HOME": str(workdir)}
        proc = subprocess.Popen(
            ["node", str(scout_bin), "scan", "--config", str(cfg)],
            cwd=str(ROOT),
            env=scout_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            # Let tri-scout complete at least one full scan pass without contending on SQLite locks
            time.sleep(3.5)
        finally:
            if proc.poll() is None:
                proc.terminate()
            _, stderr_text = proc.communicate(timeout=5)
        elapsed_ms = (time.monotonic() - t_start) * 1000
        if not scout_db.exists():
            results.append(CheckResult(
                id="SCOUT-01",
                category="scout",
                title="tri-scout scan completes over multi-day data",
                status="FAIL",
                detail=f"rc={proc.returncode}, stderr={stderr_text.strip()[:200]}",
                evidence={"rc": proc.returncode, "stderr": stderr_text},
            ))
            return

        with sqlite3.connect(scout_db) as db:
            incidents = db.execute(
                "SELECT target, rank, detail, active FROM incident"
            ).fetchall()
            cursors = db.execute("SELECT source, ts FROM cursor").fetchall()
        db.close()

        steady_inc = [r for r in incidents if r[0] == f"{host}/steady"]
        faulty_inc = [r for r in incidents if r[0] == faulty_key]
        scanned_retired = any(c[0] == f"{host}/retired-weekly" for c in cursors)

        results.append(CheckResult(
            id="SCOUT-01",
            category="scout",
            title="tri-scout detects injected fault (no FN) and stays quiet on healthy target (no FP)",
            status="PASS" if (len(faulty_inc) >= 1 and len(steady_inc) == 0) else "FAIL",
            detail=f"elapsed={elapsed_ms:.0f}ms; steady_incidents={len(steady_inc)}, faulty_incidents={len(faulty_inc)}",
            evidence={"elapsed_ms": round(elapsed_ms, 1), "incidents": incidents},
        ))
        results.append(CheckResult(
            id="SCOUT-02",
            category="scout",
            title="tri-scout ignores replay files older than retention_days on orphaned targets",
            status="PASS" if not scanned_retired else "WARN",
            detail=(
                "Skipped expired orphaned target replay files."
                if not scanned_retired else
                "WARN: tri-scout still opens and scans expired replay files (>retention_days) of inactive targets, "
                "compounding CPU burn when unpruned files accumulate."
            ),
            evidence={"cursors": cursors},
        ))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", type=Path, help="Write JSON report to this path")
    parser.add_argument("--report-only", action="store_true", help="Exit 0 even when usability bugs are found")
    args = parser.parse_args()

    collector_bin = ROOT / "build/triangulator-collector"
    if not collector_bin.exists():
        print(f"error: {collector_bin} missing; run `make all scout` first", file=sys.stderr)
        return 2

    results: list[CheckResult] = []
    run_retention_and_multiday_checks(results)
    run_down_up_lifecycle_checks(results)
    run_temporary_name_check(results)
    run_alerting_fp_fn_checks(results)
    run_scout_multiday_checks(results)

    counts = {"PASS": 0, "FAIL": 0, "WARN": 0}
    print("\n=== Triangulator Multi-Day / Multi-Week Backend E2E Audit ===")
    for item in results:
        counts[item.status] = counts.get(item.status, 0) + 1
        print(f"[{item.status:4s}] {item.id:11s} ({item.category:9s}) {item.title}")
        print(f"       {item.detail}")
    print(f"\nSummary: {counts['PASS']} PASS, {counts['FAIL']} FAIL, {counts['WARN']} WARN")

    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps({"counts": counts, "results": [asdict(r) for r in results]}, indent=2) + "\n",
            encoding="utf-8",
        )
    if args.report_only:
        return 0
    return 1 if counts["FAIL"] > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
