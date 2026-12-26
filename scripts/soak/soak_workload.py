#!/usr/bin/env python3
"""Controlled multi-process workload generator for Omarchy soak testing.

Spawns real Linux processes with distinct /proc/<pid>/comm names so
triangulator-sampler discovers them authentically, while logging every
ground-truth lifecycle and fault event to manifest.jsonl for exact
false-positive / false-negative auditing.

Usage:
    python3 scripts/soak/soak_workload.py --manifest PATH [--profile fast|daily]
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

PR_SET_NAME = 15

PROFILES = {
    # Fast profile: exercises full UP/DOWN, archive/return, fault/recover, and churn in ~5 min.
    "fast": {
        "daily_up_s": 75,
        "daily_down_s": 40,
        "weekly_up_s": 50,
        "weekly_down_s": 50,
        "fault_period_s": 90,
        "fault_duration_s": 18,
        "churn_period_s": 90,
        "churn_duration_s": 25,
    },
    # Daily profile: realistic multi-day / multi-week Omarchy soak.
    "daily": {
        "daily_up_s": 3600 * 4,     # 4h up, 2h down -> 4 full daily cycles per 24h
        "daily_down_s": 3600 * 2,
        "weekly_up_s": 3600 * 3,    # 3h up, 9h down -> 2 archive/return cycles per 24h
        "weekly_down_s": 3600 * 9,
        "fault_period_s": 3600 * 3, # controlled 20s CPU spike every 3h
        "fault_duration_s": 20,
        "churn_period_s": 3600 * 2, # brief 2nd instance overlap every 2h
        "churn_duration_s": 120,
    },
}


def set_comm(name: str) -> None:
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    raw = name.encode("utf-8")[:15] + b"\0"
    libc.prctl(PR_SET_NAME, ctypes.c_char_p(raw), 0, 0, 0)


def run_worker(comm: str, mode: str, control_file: str | None) -> int:
    """Child process entrypoint: sets /proc/PID/comm and stays alive cleanly."""
    set_comm(comm)
    stop = threading.Event()

    def handle_sig(_signum, _frame):
        stop.set()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    # Keep 2 light sleeping helper threads so thread-group metrics look realistic
    def helper(idx: int) -> None:
        set_comm(f"wk-{idx}")
        while not stop.is_set():
            stop.wait(1.0)

    threads = [threading.Thread(target=helper, args=(i,), daemon=True) for i in range(2)]
    for t in threads:
        t.start()

    # Hold a stable ~8 MiB buffer so RSS is steady and measurable
    _stable_buf = bytearray(8 * 1024 * 1024)
    _stable_buf[0] = 1
    _stable_buf[-1] = 1

    if mode != "fault":
        while not stop.is_set():
            stop.wait(0.5)
        return 0

    # Fault-capable worker: checks control_file for "cpu" command to burn 100% of one core
    burn_flag = threading.Event()

    def burner() -> None:
        set_comm("fault-cpu")
        x = 0
        while not stop.is_set():
            if burn_flag.is_set():
                # Tight loop for ~10ms chunks
                end = time.monotonic() + 0.02
                while time.monotonic() < end and burn_flag.is_set() and not stop.is_set():
                    x = (x * 1664525 + 1013904223) & 0xFFFFFFFF
            else:
                stop.wait(0.1)

    burn_thread = threading.Thread(target=burner, daemon=True)
    burn_thread.start()

    while not stop.is_set():
        cmd = ""
        if control_file and os.path.exists(control_file):
            try:
                cmd = Path(control_file).read_text(encoding="utf-8").strip()
            except OSError:
                cmd = ""
        if cmd == "cpu":
            burn_flag.set()
        else:
            burn_flag.clear()
        stop.wait(0.2)
    burn_flag.clear()
    return 0


class ManifestLog:
    def __init__(self, path: Path):
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def emit(self, role: str, comm: str, event: str, pid: int | None = None, **extra) -> None:
        rec = {
            "ts": round(time.time(), 3),
            "role": role,
            "comm": comm,
            "event": event,
            "pid": pid,
            **extra,
        }
        line = json.dumps(rec) + "\n"
        with self._lock:
            with self.path.open("a", encoding="utf-8") as fh:
                fh.write(line)


def spawn_child(comm: str, mode: str = "steady", control_file: Path | None = None) -> subprocess.Popen:
    cmd = [sys.executable, str(Path(__file__).resolve()), "--worker", comm, "--mode", mode]
    if control_file is not None:
        cmd.extend(["--control-file", str(control_file)])
    return subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def stop_child(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def run_controller(manifest_path: Path, profile_name: str, overrides: dict) -> int:
    cfg = {**PROFILES[profile_name], **{k: v for k, v in overrides.items() if v is not None}}
    log = ManifestLog(manifest_path)
    stop = threading.Event()

    def handle_sig(_signum, _frame):
        stop.set()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    control_dir = Path(tempfile.mkdtemp(prefix="tri-soak-ctrl-"))
    fault_ctrl = control_dir / "fault.cmd"
    fault_ctrl.write_text("idle", encoding="utf-8")

    children: dict[str, subprocess.Popen | None] = {
        "steady": None,
        "daily": None,
        "weekly": None,
        "fault": None,
        "churn1": None,
        "churn2": None,
    }

    fault_active = False
    try:
        # Start always-on workloads
        for role, comm, mode, ctrl in [
            ("steady", "soak-steady", "steady", None),
            ("fault", "soak-fault", "fault", fault_ctrl),
            ("churn", "soak-ch-dup", "steady", None),
        ]:
            proc = spawn_child(comm, mode=mode, control_file=ctrl)
            key = "churn1" if role == "churn" else role
            children[key] = proc
            log.emit(role, comm, "started", pid=proc.pid)

        now = time.monotonic()
        daily_state = "up"
        children["daily"] = spawn_child("soak-daily")
        log.emit("daily", "soak-daily", "started", pid=children["daily"].pid)
        daily_next = now + cfg["daily_up_s"]

        weekly_state = "up"
        children["weekly"] = spawn_child("soak-wk-batch")
        log.emit("weekly", "soak-wk-batch", "started", pid=children["weekly"].pid)
        weekly_next = now + cfg["weekly_up_s"]

        # First fault after a short warm-up (min 35s or half period)
        fault_next = now + min(35, cfg["fault_period_s"] / 2)

        churn_active = False
        churn_next = now + min(45, cfg["churn_period_s"] / 2)

        while not stop.is_set():
            now = time.monotonic()

            # Daily scheduled down/up (process_names exact match)
            if now >= daily_next:
                if daily_state == "up":
                    pid = children["daily"].pid if children["daily"] else None
                    stop_child(children["daily"])
                    children["daily"] = None
                    log.emit("daily", "soak-daily", "stopped", pid=pid, intentional=True)
                    daily_state = "down"
                    daily_next = now + cfg["daily_down_s"]
                else:
                    children["daily"] = spawn_child("soak-daily")
                    log.emit("daily", "soak-daily", "started", pid=children["daily"].pid, intentional=True)
                    daily_state = "up"
                    daily_next = now + cfg["daily_up_s"]

            # Weekly scheduled down/up (process_patterns match -> archived while down)
            if now >= weekly_next:
                if weekly_state == "up":
                    pid = children["weekly"].pid if children["weekly"] else None
                    stop_child(children["weekly"])
                    children["weekly"] = None
                    log.emit("weekly", "soak-wk-batch", "stopped", pid=pid, intentional=True)
                    weekly_state = "down"
                    weekly_next = now + cfg["weekly_down_s"]
                else:
                    children["weekly"] = spawn_child("soak-wk-batch")
                    log.emit("weekly", "soak-wk-batch", "started", pid=children["weekly"].pid, intentional=True)
                    weekly_state = "up"
                    weekly_next = now + cfg["weekly_up_s"]

            # Controlled CPU fault injection (tests false negatives & clean resolution)
            if now >= fault_next:
                fpid = children["fault"].pid if children["fault"] else None
                if not fault_active:
                    fault_ctrl.write_text("cpu", encoding="utf-8")
                    log.emit("fault", "soak-fault", "fault_start", pid=fpid, fault_type="cpu_critical")
                    fault_active = True
                    fault_next = now + cfg["fault_duration_s"]
                else:
                    fault_ctrl.write_text("idle", encoding="utf-8")
                    log.emit("fault", "soak-fault", "fault_end", pid=fpid, fault_type="cpu_critical")
                    fault_active = False
                    fault_next = now + cfg["fault_period_s"]

            # Multi-instance overlap churn (spawns 2nd soak-ch-dup briefly)
            if now >= churn_next:
                if not churn_active:
                    children["churn2"] = spawn_child("soak-ch-dup")
                    log.emit("churn", "soak-ch-dup", "dup_started", pid=children["churn2"].pid)
                    churn_active = True
                    churn_next = now + cfg["churn_duration_s"]
                else:
                    pid2 = children["churn2"].pid if children["churn2"] else None
                    stop_child(children["churn2"])
                    children["churn2"] = None
                    log.emit("churn", "soak-ch-dup", "dup_stopped", pid=pid2)
                    churn_active = False
                    churn_next = now + cfg["churn_period_s"]

            stop.wait(0.5)
    finally:
        if fault_active:
            log.emit("fault", "soak-fault", "fault_end", fault_type="cpu_critical", interrupted=True)
        for proc in children.values():
            stop_child(proc)
        try:
            fault_ctrl.unlink(missing_ok=True)
            control_dir.rmdir()
        except OSError:
            pass
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", help=argparse.SUPPRESS)
    parser.add_argument("--mode", default="steady", help=argparse.SUPPRESS)
    parser.add_argument("--control-file", help=argparse.SUPPRESS)
    parser.add_argument("--manifest", type=Path, help="Path to ground-truth manifest.jsonl")
    parser.add_argument("--profile", choices=sorted(PROFILES), default="fast")
    parser.add_argument("--daily-up-s", type=float)
    parser.add_argument("--daily-down-s", type=float)
    parser.add_argument("--weekly-up-s", type=float)
    parser.add_argument("--weekly-down-s", type=float)
    parser.add_argument("--fault-period-s", type=float)
    parser.add_argument("--fault-duration-s", type=float)
    args = parser.parse_args()

    if args.worker:
        return run_worker(args.worker, args.mode, args.control_file)
    if not args.manifest:
        parser.error("--manifest is required")
    return run_controller(
        args.manifest,
        args.profile,
        {
            "daily_up_s": args.daily_up_s,
            "daily_down_s": args.daily_down_s,
            "weekly_up_s": args.weekly_up_s,
            "weekly_down_s": args.weekly_down_s,
            "fault_period_s": args.fault_period_s,
            "fault_duration_s": args.fault_duration_s,
        },
    )


if __name__ == "__main__":
    raise SystemExit(main())
