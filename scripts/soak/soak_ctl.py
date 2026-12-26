#!/usr/bin/env python3
"""Controls an isolated Triangulator soak that runs for days or weeks.

`start` copies the build and these scripts into --dir and runs them from there as systemd
user services, so the soak survives the end of a terminal session, a reboot, and the removal
of the worktree that it was built in. It uses its own ports and data, never ~/triangulator.

    python3 scripts/soak/soak_ctl.py start [--profile fast|daily] [--with-scout] [--interval 30m]
    python3 scripts/soak/soak_ctl.py status | audit | report | stop
    python3 scripts/soak/soak_ctl.py audit-live [--url URL] [--data-dir DIR]   # read-only
"""

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

SOAK_DIR = Path(__file__).resolve().parent
ROOT = SOAK_DIR.parents[1]
DEFAULT_DIR = Path.home() / ".local/state/triangulator-soak"
UNIT_DIR = Path.home() / ".config/systemd/user"


def free_port(kind):
    with socket.socket(type=kind) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def unit_name(work):
    """One name per directory, so a short test soak can run next to the long one."""
    if work == DEFAULT_DIR:
        return "triangulator-soak"
    return "triangulator-soak-" + re.sub(r"[^A-Za-z0-9]+", "-", work.name).strip("-")


def systemctl(*arguments, check=True):
    return subprocess.run(["systemctl", "--user", *arguments], check=check, text=True, capture_output=True)


def install_files(work, with_scout):
    build = ROOT / "build"
    names = ["triangulator-collector", "triangulator-sampler"] + (["tri-scout.mjs"] if with_scout else [])
    missing = [name for name in names if not (build / name).exists()]
    if missing:
        raise SystemExit(f"Missing in build/: {', '.join(missing)}. Run `make all scout`.")
    app = work / "app"
    for directory in ("build", "scripts/soak"):
        (app / directory).mkdir(parents=True, exist_ok=True)
    for name in names:
        shutil.copy2(build / name, app / "build" / name)
    for script in SOAK_DIR.glob("soak_*.*"):
        shutil.copy2(script, app / "scripts/soak" / script.name)
    shutil.copytree(ROOT / "alerting", app / "alerting", dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("__pycache__"))
    return app


def write_configs(work, args):
    udp_port, http_port = free_port(socket.SOCK_DGRAM), free_port(socket.SOCK_STREAM)
    alert_port = free_port(socket.SOCK_STREAM)
    (work / "collector.toml").write_text(f"""udp_host = "127.0.0.1"
udp_port = {udp_port}
http_host = "127.0.0.1"
http_port = {http_port}
data_dir = "{work / 'data'}"
retention_days = {args.retention_days}
store_raw = false
max_targets = 16
max_live_samples = 100000
replay_interval_s = {args.replay_interval}
sampler_ips = ["127.0.0.1"]

[alerts]
window_s = 5
sustain_windows = 2
resolve_windows = 2
cpu_warn_pct = 50
cpu_crit_pct = 85
cpu_sustain_secs = 5
target_absent_secs = 5
sampler_silent_secs = 10
reminder_secs = 300

[scout]
enabled = {"true" if args.with_scout else "false"}
""", encoding="utf-8")
    (work / "sampler.toml").write_text(f"""rate_hz = 1.0
collector = "127.0.0.1:{udp_port}"
resource_interval_s = 5
memory_interval_s = 30
max_targets = 16
process_names = ["soak-steady", "soak-daily", "soak-fault"]
process_patterns = ["soak-wk*", "soak-ch*"]
""", encoding="utf-8")
    return {"collector_url": f"http://127.0.0.1:{http_port}", "alert_url": f"http://127.0.0.1:{alert_port}",
            "alert_port": alert_port}


def cmd_start(args):
    work = args.dir.resolve()
    unit = unit_name(work)
    if systemctl("is-active", unit, check=False).stdout.strip() in ("active", "activating"):
        raise SystemExit(f"{unit} is already running. Run `stop` first.")
    if (work / "manifest.jsonl").exists():
        raise SystemExit(f"{work} holds the results of an earlier soak. Move it away or choose another --dir.")
    app = install_files(work, args.with_scout)
    for name in ("data", "logs"):
        (work / name).mkdir(exist_ok=True)
    state = {"created_at": time.time(), "unit": unit, "profile": args.profile, "with_scout": args.with_scout,
             "retention_days": args.retention_days, "data_dir": str(work / "data"), **write_configs(work, args)}
    (work / "state.json").write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")

    script = app / "scripts/soak/soak_ctl.py"
    # The services get no login PATH; the audit needs node and chromium from this one.
    path = f"Environment=\"PATH={os.environ.get('PATH', '')}\""
    UNIT_DIR.mkdir(parents=True, exist_ok=True)
    (UNIT_DIR / f"{unit}.service").write_text(f"""[Unit]
Description=Triangulator soak in {work}

[Service]
{path}
ExecStart={sys.executable} {script} run --dir {work}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
""", encoding="utf-8")
    # Exit status 1 means that the audit has findings, not that it could not run.
    (UNIT_DIR / f"{unit}-audit.service").write_text(f"""[Unit]
Description=Audit of the Triangulator soak in {work}

[Service]
Type=oneshot
{path}
ExecStart={sys.executable} {script} audit --dir {work}
SuccessExitStatus=1
""", encoding="utf-8")
    (UNIT_DIR / f"{unit}-audit.timer").write_text(f"""[Unit]
Description=Periodic audit of the Triangulator soak in {work}

[Timer]
OnActiveSec={args.interval}
OnUnitActiveSec={args.interval}

[Install]
WantedBy=timers.target
""", encoding="utf-8")
    systemctl("daemon-reload")
    systemctl("enable", "--now", f"{unit}.service", f"{unit}-audit.timer")
    print(f"Soak started: {unit}.service, audited every {args.interval}\n"
          f"  Dashboard: {state['collector_url']}/\n  Alerts:    {state['alert_url']}/api/alerts\n"
          f"  Results:   {work}")
    return 0


def cmd_run(args):
    """The service: starts every process and ends when one of them does."""
    work = args.dir.resolve()
    state = json.loads((work / "state.json").read_text(encoding="utf-8"))
    app = SOAK_DIR.parents[1]
    stop = threading.Event()
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda *_: stop.set())
    environment = {**os.environ, "TRIANGULATOR_HOME": str(work)}
    collector_toml = str(work / "collector.toml")
    commands = {
        "collector": [str(app / "build/triangulator-collector"), collector_toml],
        "workload": [sys.executable, str(SOAK_DIR / "soak_workload.py"), "--manifest", str(work / "manifest.jsonl"),
                     "--profile", state["profile"]],
        "sampler": [str(app / "build/triangulator-sampler"), str(work / "sampler.toml")],
        "alerting": [sys.executable, "-m", "alerting", "--config", collector_toml, "--poll-secs", "2",
                     "--status-port", str(state["alert_port"])],
    }
    if state["with_scout"]:
        commands["scout"] = ["node", str(app / "build/tri-scout.mjs"), "scan", "--config", collector_toml]
    children = {}
    failed = None
    try:
        for name, command in commands.items():
            with (work / "logs" / f"{name}.log").open("ab") as log:
                children[name] = subprocess.Popen(command, cwd=app, env=environment, stdin=subprocess.DEVNULL,
                                                  stdout=log, stderr=subprocess.STDOUT)
            if name == "collector":
                wait_for_collector(state["collector_url"], stop)
        state.update(started_at=time.time(), pids={name: child.pid for name, child in children.items()})
        temporary = work / "state.tmp"
        temporary.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        temporary.replace(work / "state.json")
        while not stop.wait(1) and not failed:
            failed = next(((name, child.returncode) for name, child in children.items()
                           if child.poll() is not None), None)
    finally:
        for child in children.values():
            if child.poll() is None:
                child.terminate()
        for child in children.values():
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    if not failed:
        return 0
    with (work / "crashes.jsonl").open("a", encoding="utf-8") as log:
        log.write(json.dumps({"ts": time.time(), "process": failed[0], "status": failed[1]}) + "\n")
    print(f"{failed[0]} ended with status {failed[1]}", file=sys.stderr)
    return 1


def wait_for_collector(url, stop):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline and not stop.is_set():
        try:
            urllib.request.urlopen(f"{url}/api/targets", timeout=1).close()
            return
        except OSError:
            time.sleep(0.05)


def cmd_stop(args):
    work = args.dir.resolve()
    unit = json.loads((work / "state.json").read_text(encoding="utf-8"))["unit"]
    units = [f"{unit}.service", f"{unit}-audit.timer", f"{unit}-audit.service"]
    systemctl("disable", "--now", *units[:2], check=False)
    for name in units:
        (UNIT_DIR / name).unlink(missing_ok=True)
    systemctl("daemon-reload")
    print(f"Stopped {unit}. The results stay in {work}")
    return 0


def cmd_status(args):
    work = args.dir.resolve()
    state_file = work / "state.json"
    if not state_file.exists():
        print(f"No soak in {work}")
        return 1
    state = json.loads(state_file.read_text(encoding="utf-8"))
    active = systemctl("is-active", state["unit"], check=False).stdout.strip()
    days = (time.time() - state["created_at"]) / 86400
    print(f"{state['unit']}: {active}, profile {state['profile']}, created {days:.1f} days ago\n"
          f"  Dashboard: {state['collector_url']}/\n  Processes: {state.get('pids', {})}")
    return 0 if active == "active" else 1


def run_audit(arguments, args):
    command = [sys.executable, str(SOAK_DIR / "soak_audit.py"), *arguments]
    return subprocess.run(command + (["--no-browser"] if args.no_browser else []), check=False).returncode


def cmd_audit(args):
    return run_audit(["--dir", str(args.dir.resolve())], args)


def cmd_report(args):
    return subprocess.run([sys.executable, str(SOAK_DIR / "soak_audit.py"), "--report", str(args.dir.resolve())],
                          check=False).returncode


def cmd_audit_live(args):
    return run_audit(["--live-url", args.url, "--live-data-dir", str(args.data_dir.expanduser().resolve()),
                      "--retention-days", str(args.retention_days)], args)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, function in (("start", cmd_start), ("run", cmd_run), ("stop", cmd_stop), ("status", cmd_status),
                           ("audit", cmd_audit), ("report", cmd_report)):
        command = commands.add_parser(name)
        command.add_argument("--dir", type=Path, default=DEFAULT_DIR)
        command.set_defaults(function=function)
        if name == "audit":
            command.add_argument("--no-browser", action="store_true")
        if name == "start":
            command.add_argument("--profile", choices=["fast", "daily"], default="daily")
            command.add_argument("--retention-days", type=int, default=7)
            command.add_argument("--replay-interval", type=float, default=1.0)
            command.add_argument("--interval", default="30m", help="time between audits, as systemd reads it")
            command.add_argument("--with-scout", action="store_true")
    live = commands.add_parser("audit-live")
    live.add_argument("--url", default="http://127.0.0.1:9401")
    live.add_argument("--data-dir", type=Path, default=Path.home() / "triangulator/data")
    live.add_argument("--retention-days", type=int, default=7)
    live.add_argument("--no-browser", action="store_true")
    live.set_defaults(function=cmd_audit_live)
    args = parser.parse_args()
    return args.function(args)


if __name__ == "__main__":
    raise SystemExit(main())
