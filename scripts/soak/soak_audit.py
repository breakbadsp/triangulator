#!/usr/bin/env python3
"""Periodic ground-truth auditor for Triangulator soak runs and live Omarchy installs.

Checks:
  1. Collector & sampler process health (RSS, open FDs, CPU) for leak trends.
  2. Disk usage & retention compliance (detects orphaned unpruned replay files
     and TARGET_ABSENT snapshot bloat).
  3. Live API accuracy vs manifest.jsonl ground truth (UP/DOWN state, PIDs,
     resource history continuity across restarts).
  4. Alerting daemon false positives & false negatives vs manifest.jsonl.
  5. Optional real Chromium headless UI check (soak_ui_check.mjs).

Usage:
    python3 scripts/soak/soak_audit.py --dir /path/to/soak [--no-browser]
    python3 scripts/soak/soak_audit.py --live-url http://127.0.0.1:9401 --live-data-dir /home/daksh/triangulator/data
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sqlite3
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DAY_S = 86400
# While a target is down, the collector records one frame a minute and one per change.
MAX_ABSENT_FRAMES_PER_HOUR = 90
# The alert daemon keeps its last 500 events, so older faults cannot be checked.
FAULT_LOOKBACK_S = DAY_S
SCRIPT_DIR = Path(__file__).resolve().parent


def utc_day(ts: float) -> str:
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).date().isoformat()


def fetch_json(url: str, timeout: float = 5.0) -> dict | None:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (OSError, urllib.error.URLError, json.JSONDecodeError):
        return None


def proc_stats(pid: int | None) -> dict:
    if not pid or pid <= 0:
        return {"alive": False}
    proc = Path(f"/proc/{pid}")
    if not proc.exists():
        return {"alive": False, "pid": pid}
    rss_kb = None
    threads = None
    try:
        for line in (proc / "status").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("VmRSS:"):
                rss_kb = int(line.split()[1])
            elif line.startswith("Threads:"):
                threads = int(line.split()[1])
    except OSError:
        pass
    fd_count = None
    try:
        fd_count = len(os.listdir(proc / "fd"))
    except OSError:
        pass
    return {"alive": True, "pid": pid, "rss_mb": round(rss_kb / 1024, 2) if rss_kb is not None else None, "threads": threads, "fds": fd_count}


def audit_storage(data_dir: Path, retention_days: int, now_ts: float) -> dict:
    cutoff = utc_day(now_ts - (retention_days - 1) * DAY_S)
    total_bytes = 0
    main_files = []
    expired_main = []
    expired_replay = []
    absent_replay_samples = {}
    target_sizes: list[tuple[int, str]] = []

    if not data_dir.exists():
        return {"exists": False, "data_dir": str(data_dir)}

    for p in data_dir.glob("????-??-??.sqlite3"):
        size = p.stat().st_size
        total_bytes += size
        main_files.append({"day": p.stem, "mb": round(size / (1024 * 1024), 2)})
        if p.stem < cutoff:
            expired_main.append(p.name)

    targets_root = data_dir / "targets"
    if targets_root.exists():
        for entry in sorted(targets_root.iterdir()):
            if not entry.is_dir():
                continue
            try:
                key = bytes.fromhex(entry.name).decode("utf-8", errors="replace")
            except ValueError:
                key = entry.name
            dir_bytes = 0
            replay_dir = entry / "replay"
            if replay_dir.exists():
                for rf in sorted(replay_dir.glob("????-??-??.sqlite3")):
                    sz = rf.stat().st_size
                    dir_bytes += sz
                    total_bytes += sz
                    if rf.stem < cutoff:
                        expired_replay.append({"target": key, "file": rf.name, "mb": round(sz / (1024 * 1024), 2)})
                # Sample today's replay file for TARGET_ABSENT waste (bounded query)
                today_rf = replay_dir / f"{utc_day(now_ts)}.sqlite3"
                if today_rf.exists() and today_rf.stat().st_size > 0:
                    try:
                        with sqlite3.connect(f"file:{today_rf}?mode=ro", uri=True, timeout=1.0) as db:
                            absent = db.execute(
                                "SELECT count(*) FROM process_snapshot "
                                "WHERE ts > ? AND instr(snapshot, '\"target_absent\":true') > 0",
                                (now_ts - 3600,),
                            ).fetchone()[0]
                            if absent > MAX_ABSENT_FRAMES_PER_HOUR:
                                absent_replay_samples[key] = {"absent_frames_last_hour": absent}
                    except sqlite3.Error:
                        pass
            target_sizes.append((dir_bytes, key))

    target_sizes.sort(reverse=True)
    return {
        "exists": True,
        "data_dir": str(data_dir),
        "cutoff_day": cutoff,
        "total_gb": round(total_bytes / (1024**3), 3),
        "main_day_files": main_files,
        "expired_main_files": expired_main,
        "expired_replay_count": len(expired_replay),
        "expired_replay_gb": round(sum(x["mb"] for x in expired_replay) / 1024, 3),
        "expired_replay_top": sorted(expired_replay, key=lambda x: x["mb"], reverse=True)[:10],
        "top_targets_mb": [{"target": k, "mb": round(b / (1024 * 1024), 2)} for b, k in target_sizes[:10]],
        "absent_replay_bloat": absent_replay_samples,
    }


def read_jsonl(path: Path) -> list[dict]:
    """Every complete line; a crash can leave the last one cut off."""
    records = []
    if path.exists():
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return records


def add_memory_growth(soak_dir: Path, procs: dict, now_ts: float, add_finding) -> None:
    """Compares each process with its own first audit after an hour, when its buffers are full."""
    history = read_jsonl(soak_dir / "audits/history.jsonl")
    for name, info in procs.items():
        if not info.get("alive") or not info.get("rss_mb"):
            continue
        same = [r for r in history if (r.get("procs", {}).get(name) or {}).get("pid") == info["pid"]
                and r["procs"][name].get("rss_mb")]
        settled = [r for r in same if r["ts"] - same[0]["ts"] >= 3600]
        if not settled:
            continue
        before = settled[0]["procs"][name]["rss_mb"]
        if info["rss_mb"] > before * 1.5 and info["rss_mb"] - before > 20:
            hours = (now_ts - settled[0]["ts"]) / 3600
            add_finding("fail", f"memory_growth:{name}", f"{name} RSS grew from {before} to {info['rss_mb']} MiB in {hours:.0f} h")


def parse_manifest(manifest_path: Path) -> dict:
    events = read_jsonl(manifest_path)
    latest_state: dict[str, dict] = {}
    fault_windows: list[dict] = []
    open_fault: dict | None = None
    restarts: dict[str, list[int]] = {}
    for ev in events:
        role = ev.get("role", "")
        kind = ev.get("event", "")
        if kind in ("started", "stopped"):
            latest_state[role] = ev
            if kind == "started" and ev.get("pid"):
                restarts.setdefault(role, []).append(ev["pid"])
        elif kind == "fault_start":
            if open_fault is not None:
                # The soak was killed during the fault. Its end is unknown, so it proves nothing.
                fault_windows.remove(open_fault)
            open_fault = {"start": ev["ts"], "end": None, "type": ev.get("fault_type"), "comm": ev.get("comm")}
            fault_windows.append(open_fault)
        elif kind == "fault_end" and open_fault is not None:
            open_fault["end"] = ev["ts"]
            if ev.get("interrupted"):
                fault_windows.remove(open_fault)
            open_fault = None
    return {
        "event_count": len(events),
        "latest_state": latest_state,
        "restarts": restarts,
        "fault_windows": fault_windows,
    }


def run_browser_check(url: str, switch_wait_ms: int = 5000) -> dict:
    cmd = ["node", str(SCRIPT_DIR / "soak_ui_check.mjs"), "--url", url, "--switch-wait-ms", str(switch_wait_ms)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        if proc.stdout.strip():
            return json.loads(proc.stdout)
        return {"ok": False, "error": proc.stderr.strip() or f"rc={proc.returncode}"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def audit_soak(soak_dir: Path, run_browser: bool) -> dict:
    now_ts = time.time()
    state = json.loads((soak_dir / "state.json").read_text(encoding="utf-8"))
    collector_url = state["collector_url"]
    alert_url = state.get("alert_url")
    data_dir = Path(state["data_dir"])
    retention_days = int(state.get("retention_days", 7))

    findings: list[dict] = []
    def add_finding(severity: str, code: str, message: str, detail=None):
        findings.append({"severity": severity, "code": code, "message": message, "detail": detail})

    # 1. Process health (collector, sampler, alerting, workload)
    procs = {name: proc_stats(pid) for name, pid in state.get("pids", {}).items()}
    for name, info in procs.items():
        if not info.get("alive"):
            add_finding("critical", f"proc_dead:{name}", f"Soak process {name} (PID {info.get('pid')}) is not running!")

    crashes = read_jsonl(soak_dir / "crashes.jsonl")
    if crashes:
        add_finding("critical", "proc_crashed", f"{len(crashes)} unexpected process end(s); last: {crashes[-1]}", crashes[-5:])
    add_memory_growth(soak_dir, procs, now_ts, add_finding)

    # 2. Storage & retention
    storage = audit_storage(data_dir, retention_days, now_ts)
    if storage.get("expired_main_files"):
        add_finding("fail", "retention_main", f"Expired main day files not pruned: {storage['expired_main_files']}")
    if storage.get("expired_replay_count", 0) > 0:
        add_finding("fail", "retention_replay", f"{storage['expired_replay_count']} expired replay files ({storage['expired_replay_gb']} GB) unpruned on inactive targets")
    if storage.get("absent_replay_bloat"):
        add_finding("warn", "absent_replay_bloat", f"Targets writing empty TARGET_ABSENT replay snapshots: {list(storage['absent_replay_bloat'])}", storage["absent_replay_bloat"])

    # 3. Ground truth vs Collector Fleet API
    manifest = parse_manifest(soak_dir / "manifest.jsonl")
    fleet = fetch_json(f"{collector_url}/api/fleet")
    if not fleet:
        add_finding("critical", "collector_unreachable", f"Cannot reach {collector_url}/api/fleet")
        fleet_targets = {}
    else:
        fleet_targets = {t["id"]: t for t in fleet.get("list", {}).get("targets", []) if not t.get("archived")}
        archived_targets = {t["id"]: t for t in fleet.get("list", {}).get("targets", []) if t.get("archived")}

        for role, comm in [("steady", "soak-steady"), ("daily", "soak-daily"), ("weekly", "soak-wk-batch"), ("fault", "soak-fault")]:
            truth = manifest["latest_state"].get(role)
            if not truth:
                continue
            age = now_ts - truth["ts"]
            # Allow 15s discovery settle time right after a state change
            if age < 15.0:
                continue
            expected_up = truth["event"] == "started"
            t_active = fleet_targets.get(comm)
            if expected_up:
                if not t_active or t_active.get("status") != "live" or t_active.get("pid") != truth.get("pid"):
                    add_finding(
                        "fail", f"fn_missing_live:{comm}",
                        f"Ground truth says {comm} is UP (PID {truth.get('pid')} for {age:.0f}s), but collector shows {t_active}",
                    )
            else:
                if t_active and t_active.get("status") == "live":
                    add_finding(
                        "fail", f"fp_stale_live:{comm}",
                        f"Ground truth says {comm} is DOWN (for {age:.0f}s), but collector still reports status=live",
                    )

        # Check multi-PID resource continuity for daily target once it has restarted >= 2 times
        if len(manifest["restarts"].get("daily", [])) >= 2:
            t_daily = fleet_targets.get("soak-daily") or archived_targets.get("soak-daily")
            if t_daily:
                q = urllib.parse.urlencode({"target": t_daily["key"], "start": str(now_ts - 3600), "end": str(now_ts + 5)})
                res = fetch_json(f"{collector_url}/api/resources?{q}")
                seen_pids = sorted({r["pid"] for r in (res or {}).get("rows", []) if r.get("pid")})
                if len(seen_pids) < 2:
                    add_finding(
                        "warn", "resource_restart_history",
                        f"soak-daily restarted {len(manifest['restarts']['daily'])} times, but /api/resources only shows PIDs {seen_pids}",
                    )

    # 4. Alerting Daemon FP / FN Audit
    alerts_summary = {}
    if alert_url:
        adata = fetch_json(f"{alert_url}/api/alerts")
        if not adata:
            add_finding("critical", "alerting_unreachable", f"Cannot reach {alert_url}/api/alerts")
        else:
            recent = adata.get("recent", [])
            open_alerts = adata.get("open", [])
            steady_fps = [e for e in recent if "soak-steady" in (e.get("group") or "") or "soak-steady" in (e.get("target") or "")]
            if steady_fps:
                add_finding("fail", "fp_steady_alert", f"FALSE POSITIVE: {len(steady_fps)} alert event(s) fired on healthy soak-steady!", steady_fps[:5])

            # Every fault needs its own alert, between its start and shortly after its end.
            completed_faults = [fw for fw in manifest["fault_windows"]
                                if fw["end"] and 30 < now_ts - fw["end"] < FAULT_LOOKBACK_S]
            cpu_opened = [e for e in recent if e.get("rule") in ("cpu_warn", "cpu_critical") and e.get("status") == "opened" and "soak-fault" in (e.get("group") or "")]
            missed = [fw for fw in completed_faults
                      if not any(fw["start"] <= e["ts"] <= fw["end"] + 20 for e in cpu_opened)]
            if missed:
                add_finding("fail", "fn_missed_cpu_fault", f"FALSE NEGATIVE: {len(missed)} of {len(completed_faults)} injected CPU faults on soak-fault opened no cpu alert", missed)

            # Check stuck-open alerts on soak-fault well after fault ended
            latest_fault_end = max((fw["end"] or 0 for fw in manifest["fault_windows"]), default=0)
            in_fault = any(fw["end"] is None for fw in manifest["fault_windows"])
            if not in_fault and latest_fault_end and (now_ts - latest_fault_end) > 30:
                stuck_fault = [a for a in open_alerts if "soak-fault" in (a.get("group") or "") and a.get("rule") in ("cpu_warn", "cpu_critical")]
                if stuck_fault:
                    add_finding("fail", "fp_stuck_fault_alert", f"FALSE POSITIVE: cpu alert still open {now_ts - latest_fault_end:.0f}s after fault ended", stuck_fault)

            # A planned stop is reported once: no reminder may follow it. A sampler restart gives one
            # notice that the last exit is unknown; proc_crashed reports that restart itself.
            planned = ("soak-wk-batch", "soak-daily", "soak-ch-dup")
            reminders = [e for e in recent if e.get("rule") == "process_exited" and e.get("status") == "reminder"
                         and "last ended is unknown" not in (e.get("detail") or "")
                         and any(name in (e.get("group") or "") for name in planned)]
            absent = [e for e in recent if e.get("rule") == "target_absent" and e.get("status") == "opened"
                      and any(name in (e.get("group") or "") for name in planned)]
            if absent:
                add_finding("fail", "fp_planned_stop_absent", f"{len(absent)} target_absent alert(s) for planned clean stops", absent[:5])
            if reminders:
                add_finding("fail", "fp_planned_stop_reminder", f"{len(reminders)} process_exited reminder(s) after planned clean stops", reminders[:5])

            alerts_summary = {
                "healthy": adata.get("healthy"),
                "open_count": len(open_alerts),
                "recent_count": len(recent),
                "steady_fp_count": len(steady_fps),
                "completed_faults": len(completed_faults),
                "cpu_fault_alerts_opened": len(cpu_opened),
            }

    # 5. Optional Headless Browser UI Check
    ui_report = run_browser_check(collector_url) if run_browser else {"skipped": True}
    if run_browser:
        if not ui_report.get("ok"):
            add_finding("fail", "ui_errors", "Headless Chromium UI check reported errors/exceptions", ui_report.get("exceptions") or ui_report.get("error"))
        sg = ui_report.get("switchGapCheck", {})
        if not sg.get("skipped") and sg.get("gapDetected"):
            add_finding(
                "fail", "ui_switch_graph_gap",
                f"Process switch A->Fleet->B->Fleet->A produced graph gap (polylines={sg.get('polylines')}, maxGap={sg.get('maxGapSec')}s)",
                sg,
            )

    report = {
        "ts": round(now_ts, 3),
        "iso_time": datetime.datetime.fromtimestamp(now_ts, datetime.timezone.utc).isoformat(),
        "mode": "soak",
        "soak_dir": str(soak_dir),
        "procs": procs,
        "storage": storage,
        "manifest_summary": {
            "events": manifest["event_count"],
            "restarts": {k: len(v) for k, v in manifest["restarts"].items()},
            "fault_windows": len(manifest["fault_windows"]),
        },
        "alerts": alerts_summary,
        "ui": ui_report,
        "findings": findings,
    }

    audits_dir = soak_dir / "audits"
    audits_dir.mkdir(parents=True, exist_ok=True)
    with (audits_dir / "history.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(report) + "\n")
    return report


def audit_live(url: str, data_dir: Path, retention_days: int, run_browser: bool) -> dict:
    now_ts = time.time()
    findings: list[dict] = []
    def add_finding(severity: str, code: str, message: str, detail=None):
        findings.append({"severity": severity, "code": code, "message": message, "detail": detail})

    storage = audit_storage(data_dir, retention_days, now_ts)
    if storage.get("expired_replay_count", 0) > 0:
        add_finding(
            "fail", "retention_replay_leak",
            f"{storage['expired_replay_count']} expired replay day files ({storage['expired_replay_gb']} GB) past {retention_days}d retention on inactive targets!",
            storage["expired_replay_top"][:5],
        )
    if storage.get("absent_replay_bloat"):
        add_finding(
            "warn", "absent_replay_bloat",
            f"{len(storage['absent_replay_bloat'])} absent target(s) writing empty TARGET_ABSENT replay snapshots",
            storage["absent_replay_bloat"],
        )

    fleet = fetch_json(f"{url.rstrip('/')}/api/fleet")
    fleet_stats = {}
    if not fleet:
        add_finding("critical", "collector_unreachable", f"Cannot reach {url}/api/fleet")
    else:
        tlist = fleet.get("list", {}).get("targets", [])
        active = [t for t in tlist if not t.get("archived")]
        archived = [t for t in tlist if t.get("archived")]
        absent_active = [t["key"] for t in active if t.get("status") == "absent"]
        fleet_stats = {
            "active": len(active),
            "live": sum(1 for t in active if t.get("status") == "live"),
            "absent_waiting": absent_active,
            "archived": len(archived),
        }
        if len(archived) >= 10:
            add_finding("warn", "archived_clutter", f"{len(archived)} archived targets accumulated in memory on FleetPage")

    ui_report = run_browser_check(url) if run_browser else {"skipped": True}
    if run_browser:
        if not ui_report.get("ok"):
            add_finding("fail", "ui_errors", "Headless Chromium UI check reported errors", ui_report.get("exceptions") or ui_report.get("error"))
        sg = ui_report.get("switchGapCheck", {})
        if not sg.get("skipped") and sg.get("gapDetected"):
            add_finding(
                "fail", "ui_switch_graph_gap",
                f"Live UI switch check reproduced graph gap (polylines={sg.get('polylines')}, maxGap={sg.get('maxGapSec')}s)",
                sg,
            )

    return {
        "ts": round(now_ts, 3),
        "iso_time": datetime.datetime.fromtimestamp(now_ts, datetime.timezone.utc).isoformat(),
        "mode": "live-readonly",
        "url": url,
        "storage": storage,
        "fleet": fleet_stats,
        "ui": ui_report,
        "findings": findings,
    }


def print_summary(report: dict) -> None:
    print(f"\n=== Triangulator Periodic Audit ({report['mode']} @ {report['iso_time']}) ===")
    if "procs" in report:
        print("Processes:")
        for name, info in report["procs"].items():
            if info.get("alive"):
                print(f"  - {name:10s} PID={info['pid']} RSS={info['rss_mb']} MiB FDs={info['fds']} threads={info['threads']}")
            else:
                print(f"  - {name:10s} DEAD (PID={info.get('pid')})")
    st = report.get("storage", {})
    if st.get("exists"):
        print(f"Storage: {st['total_gb']} GB total | cutoff={st['cutoff_day']} | expired_replay={st['expired_replay_count']} ({st['expired_replay_gb']} GB)")
    if "alerts" in report and report["alerts"]:
        a = report["alerts"]
        print(f"Alerts: healthy={a['healthy']} open={a['open_count']} recent={a['recent_count']} steady_FP={a['steady_fp_count']} faults={a['completed_faults']} detected={a['cpu_fault_alerts_opened']}")
    ui = report.get("ui", {})
    if not ui.get("skipped"):
        sg = ui.get("switchGapCheck", {})
        print(f"UI: ok={ui.get('ok')} active_tiles={ui.get('fleet', {}).get('activeCount')} inactive_tiles={ui.get('fleet', {}).get('inactiveCount')} switch_gap={sg.get('gapDetected')} (maxGap={sg.get('maxGapSec')}s)")
    print(f"Findings ({len(report['findings'])}):")
    if not report["findings"]:
        print("  [PASS] All checks clean.")
    for f in report["findings"]:
        print(f"  [{f['severity'].upper():8s}] {f['code']}: {f['message']}")


def print_history(soak_dir: Path) -> int:
    """All audits so far: the range of each process's memory and how often each finding came up."""
    history = read_jsonl(soak_dir / "audits/history.jsonl")
    if not history:
        print(f"No audits in {soak_dir} yet")
        return 1
    clean = sum(1 for r in history if not r["findings"])
    print(f"{len(history)} audits, {history[0]['iso_time']} to {history[-1]['iso_time']}; {clean} without findings")
    for name in history[-1].get("procs", {}):
        rss = [r["procs"][name]["rss_mb"] for r in history if (r.get("procs", {}).get(name) or {}).get("rss_mb")]
        if rss:
            print(f"  {name:10s} RSS MiB: first {rss[0]}, highest {max(rss)}, last {rss[-1]}")
    findings: dict[str, list] = {}
    for record in history:
        for finding in record["findings"]:
            findings.setdefault(finding["code"], []).append((record["iso_time"], finding))
    for code, seen in sorted(findings.items(), key=lambda item: -len(item[1])):
        print(f"  [{seen[-1][1]['severity']}] {code}: {len(seen)}x, last {seen[-1][0]}: {seen[-1][1]['message']}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, help="Soak workspace directory (with state.json)")
    parser.add_argument("--report", type=Path, metavar="DIR", help="Summarize all audits of a soak")
    parser.add_argument("--live-url", help="Read-only audit of an existing collector URL")
    parser.add_argument("--live-data-dir", type=Path, help="Data directory of existing collector")
    parser.add_argument("--retention-days", type=int, default=7)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--json-out", type=Path)
    args = parser.parse_args()

    if args.report:
        return print_history(args.report)
    if args.dir:
        report = audit_soak(args.dir, run_browser=not args.no_browser)
    elif args.live_url and args.live_data_dir:
        report = audit_live(args.live_url, args.live_data_dir, args.retention_days, run_browser=not args.no_browser)
    else:
        parser.error("Provide either --dir DIR or both --live-url and --live-data-dir")

    print_summary(report)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 1 if any(f["severity"] in ("fail", "critical") for f in report["findings"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
