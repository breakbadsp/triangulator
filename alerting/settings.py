"""Alert settings: rule list, defaults, validation and dashboard overrides.

The values come from the [alerts] table of collector.toml. Dashboard changes
are saved to alert-settings.json in the data directory, layered over the TOML.
"""
import json
import math
import os
import tomllib
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_ALERTS = {
    "window_s": 5, "sustain_windows": 3, "resolve_windows": 2,
    "cpu_warn_pct": 50, "cpu_crit_pct": 90, "starve_run_delay_pct": 20,
    "cpu_sustain_secs": 5, "kernel_wait_secs": 5, "sampler_silent_secs": 10,
    "target_absent_secs": 5, "packet_loss_pct": 20, "reminder_secs": 1800,
    "fd_warn_pct": 75, "fd_crit_pct": 90, "collector_silent_secs": 15,
}

# Alert rules the dashboard can switch on and off, with the settings each one
# uses.
RULES = (
    {"rule": "cpu_warn", "label": "High CPU (warning)", "settings": ("cpu_warn_pct", "cpu_sustain_secs"),
     "description": "Thread CPU above the threshold continuously for the duration."},
    {"rule": "cpu_critical", "label": "High CPU (critical)", "settings": ("cpu_crit_pct", "cpu_sustain_secs"),
     "description": "Thread CPU above the threshold continuously for the duration."},
    {"rule": "starved", "label": "Starved thread", "settings": ("starve_run_delay_pct",),
     "description": "Thread waits to run (run delay) for this share of a window, for three windows."},
    {"rule": "kernel_wait", "label": "Stuck in kernel (D)", "settings": ("kernel_wait_secs",),
     "description": "Thread in uninterruptible state D for longer than this."},
    {"rule": "sampler_silent", "label": "Sampler silent", "settings": ("sampler_silent_secs",),
     "description": "No datagrams from the sampler for this long."},
    {"rule": "target_absent", "label": "Target absent", "settings": ("target_absent_secs",),
     "description": "Sampler reports that the target process is gone for this long."},
    {"rule": "packet_loss", "label": "Packet loss", "settings": ("packet_loss_pct",),
     "description": "Estimated datagram loss over the last minute above this."},
    {"rule": "access_lost", "label": "Access lost", "settings": (),
     "description": "Most threads report a hidden wait channel."},
    {"rule": "process_frozen", "label": "Process frozen", "settings": (),
     "description": "Every active thread in the process is stopped by a signal or debugger."},
    {"rule": "process_exited", "label": "Process exited", "settings": (),
     "description": "Target process exited or was killed."},
    {"rule": "fd_exhaustion", "label": "File descriptor exhaustion", "settings": ("fd_warn_pct", "fd_crit_pct"),
     "description": "Open file descriptors approach the soft RLIMIT_NOFILE limit."},
    {"rule": "cgroup_oom", "label": "Cgroup OOM kill", "settings": (),
     "description": "Kernel OOM killer terminated a process in the target's cgroup."},
    {"rule": "socket_drops", "label": "Socket / queue drops", "settings": (),
     "description": "Listen accept queue overflows or UDP receive buffer drops detected."},
    {"rule": "watched_stuck", "label": "Watched thread stuck or spinning", "settings": (),
     "description": "A watched thread stopped waking on schedule or saturated a core."},
    {"rule": "collector_unreachable", "label": "Collector unreachable", "settings": ("collector_silent_secs",),
     "description": "Alerting daemon cannot reach the collector HTTP API."},
)
RULE_NAMES = tuple(rule["rule"] for rule in RULES)
# Editable settings: (label, unit, minimum, maximum).
SETTINGS = {
    "cpu_warn_pct": ("Warning threshold", "%", 1, 10000),
    "cpu_crit_pct": ("Critical threshold", "%", 1, 10000),
    "cpu_sustain_secs": ("Sustained for", "s", 1, 3600),
    "starve_run_delay_pct": ("Run delay", "%", 1, 100),
    "kernel_wait_secs": ("Longer than", "s", 1, 3600),
    "sampler_silent_secs": ("Silent for", "s", 2, 3600),
    "target_absent_secs": ("Absent for", "s", 1, 3600),
    "packet_loss_pct": ("Loss above", "%", 1, 100),
    "reminder_secs": ("Remind open alerts every", "s", 60, 604800),
    "fd_warn_pct": ("FD warning threshold", "%", 1, 99),
    "fd_crit_pct": ("FD critical threshold", "%", 2, 100),
    "collector_silent_secs": ("Collector unreachable for", "s", 2, 3600),
}
SETTINGS_FILE = "alert-settings.json"


def validate_alerts(alerts):
    """Check a complete alert configuration in place; raise ValueError on problems."""
    for key in DEFAULT_ALERTS:
        value = alerts[key]
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise ValueError(f"alerts.{key} must be positive and finite")
    for key, (label, _unit, low, high) in SETTINGS.items():
        if not low <= alerts[key] <= high:
            raise ValueError(f"{label} ({key}) must be between {low} and {high}")
    if not 5 <= alerts["window_s"] <= 10:
        raise ValueError("window_s must be 5..10")
    if alerts["cpu_warn_pct"] >= alerts["cpu_crit_pct"]:
        raise ValueError("CPU warning threshold must be below the critical threshold")
    if alerts["fd_warn_pct"] >= alerts["fd_crit_pct"]:
        raise ValueError("FD warning threshold must be below the critical threshold")
    enabled = alerts.get("enabled", {})
    if not isinstance(enabled, dict) or set(enabled) - set(RULE_NAMES) or \
            any(type(value) is not bool for value in enabled.values()):
        raise ValueError(f"alerts.enabled maps rule names ({', '.join(RULE_NAMES)}) to true or false")
    alerts["enabled"] = {rule: enabled.get(rule, True) for rule in RULE_NAMES}


def editable(alerts):
    """The part of the alert configuration the dashboard shows and may change."""
    return {"enabled": dict(alerts["enabled"]), **{key: alerts[key] for key in SETTINGS}}


def merge_settings(alerts, changes):
    """Return alerts with dashboard changes applied, validated. alerts is not modified."""
    if not isinstance(changes, dict) or set(changes) - {"enabled", *SETTINGS}:
        raise ValueError("unknown alert setting")
    if not isinstance(changes.get("enabled", {}), dict):
        raise ValueError("enabled must map rule names to true or false")
    merged = {**alerts, **{key: value for key, value in changes.items() if key != "enabled"}}
    merged["enabled"] = {**alerts["enabled"], **changes.get("enabled", {})}
    validate_alerts(merged)
    return merged


def load_settings(config):
    """Apply saved dashboard changes on top of the TOML alert configuration."""
    path = Path(config["data_dir"]) / SETTINGS_FILE
    try:
        changes = json.loads(path.read_text())
    except FileNotFoundError:
        return
    config["alerts"] = merge_settings(config["alerts"], changes)


def save_settings(data_dir, alerts):
    directory = Path(data_dir)
    directory.mkdir(parents=True, exist_ok=True)
    temporary = directory / (SETTINGS_FILE + ".tmp")
    temporary.write_text(json.dumps(editable(alerts), indent=2) + "\n")
    os.replace(temporary, directory / SETTINGS_FILE)


def clear_settings(data_dir):
    (Path(data_dir) / SETTINGS_FILE).unlink(missing_ok=True)


def describe_settings(alerts, defaults, saved):
    """Settings payload for the dashboard: rule metadata, current values and defaults."""
    return {"rules": [dict(rule, settings=list(rule["settings"])) for rule in RULES],
            "settings": {key: {"label": label, "unit": unit, "min": low, "max": high}
                         for key, (label, unit, low, high) in SETTINGS.items()},
            "values": editable(alerts), "defaults": editable(defaults), "saved": saved}


def validate_delivery(alerts, deadman_url=None):
    """Check delivery destinations; raise ValueError on problems. All are optional."""
    for url in (alerts.get("webhook_url"), deadman_url):
        if url and (urlparse(url).scheme not in {"http", "https"} or not urlparse(url).netloc):
            raise ValueError("delivery URLs must be HTTP(S)")
    if smtp := alerts.get("smtp"):
        if not all(smtp.get(key) for key in ("host", "from", "to")):
            raise ValueError("SMTP requires host, from and to")


def load_collector_config(config_path):
    """Load alerting configuration from collector.toml and optional alert-settings.json."""
    path = Path(config_path).resolve()
    raw = tomllib.loads(path.read_text(encoding="utf-8"))
    http_host = str(raw.get("http_host", "127.0.0.1")).strip() or "127.0.0.1"
    if http_host == "0.0.0.0":
        http_host = "127.0.0.1"
    elif http_host == "::":
        http_host = "::1"
    url_host = f"[{http_host}]" if ":" in http_host and not http_host.startswith("[") else http_host
    http_port = int(raw.get("http_port", 9401))
    if not 1 <= http_port <= 65535:
        raise ValueError("http_port must be 1..65535")
    if env_home := os.environ.get("TRIANGULATOR_HOME"):
        base_dir = Path(env_home)
    elif path.parent.name == "config":
        base_dir = path.parent.parent
    else:
        base_dir = path.parent
    raw_data_dir = Path(raw.get("data_dir", "./data"))
    data_dir = (raw_data_dir if raw_data_dir.is_absolute() else (base_dir / raw_data_dir)).resolve()
    alert_dir = data_dir / "alerts"
    raw_alerts = raw.get("alerts") or {}
    if not isinstance(raw_alerts, dict):
        raise ValueError("[alerts] must be a table")
    merged_alerts = {**DEFAULT_ALERTS, **raw_alerts}
    validate_alerts(merged_alerts)
    deadman_url = raw.get("deadman_url")
    validate_delivery(merged_alerts, deadman_url)
    defaults = json.loads(json.dumps(merged_alerts))
    config = {
        "collector_url": f"http://{url_host}:{http_port}",
        "data_dir": str(alert_dir),
        "deadman_url": deadman_url,
        "alerts": merged_alerts,
        "alert_defaults": defaults,
        "config_path": str(path),
    }
    load_settings(config)
    return config
