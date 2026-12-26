import collections
import fnmatch
import itertools
import json
import math
import os
from pathlib import Path

from .settings import RULE_NAMES

SEVERITY_RANK = {"info": 0, "warning": 1, "serious": 2, "critical": 3}
STATE_FILE = "alert-state.json"


class AlertEngine:
    """Opens, escalates, reminds, acknowledges, silences and resolves alerts.

    A rule check reports a condition for a (rule, group, tid) key: True (bad),
    False (fine) or None (unknown, which resets the streak). An alert opens
    after sustain_windows bad reports in a row and resolves after
    resolve_windows good ones; immediate=True skips the count. Every change is
    written to storage and passed to deliver (unless suppressed by a matching
    maintenance silence window). storage needs event(event) and
    recover_alerts() -> (recent, open), as AlertLog provides; open alerts are
    restored from it at startup without being sent again.
    """

    def __init__(self, config, storage, deliver, now, state_path=None):
        self.config = config
        self.storage = storage
        self.deliver = deliver
        if state_path is not None:
            self.state_path = Path(state_path)
        elif hasattr(storage, "directory"):
            self.state_path = Path(storage.directory) / STATE_FILE
        else:
            self.state_path = None
        recent, self.open = storage.recover_alerts()
        self.streaks = {}
        self.acks = {}
        self.silences = {}
        self._silence_seq = itertools.count(1)
        self.recent = collections.deque(recent, maxlen=500)
        for key in [key for key in self.open
                    if key[0] not in RULE_NAMES or not config.get("enabled", {}).get(key[0], True)]:
            # Alerts from removed or disabled rules are closed quietly, without notification.
            event = self.open.pop(key)
            detail = "Alert rule disabled" if key[0] in RULE_NAMES else "Alert rule removed"
            closed = dict(event, status="resolved", ts=now, detail=detail)
            self.storage.event(closed)
            self.recent.append(closed)
        self._load_state(now)

    def _load_state(self, now):
        if self.state_path is None or not self.state_path.exists():
            return
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
        except Exception:
            return
        max_seq = 0
        for item in raw.get("silences", []):
            if not isinstance(item, dict):
                continue
            sid = item.get("id")
            ends_at = item.get("ends_at")
            starts_at = item.get("starts_at")
            if not isinstance(sid, str) or not isinstance(starts_at, (int, float)) or not isinstance(ends_at, (int, float)):
                continue
            if ends_at <= now:
                continue
            self.silences[sid] = {
                "id": sid,
                "target": str(item.get("target") or "*"),
                "rule": str(item.get("rule") or "*"),
                "starts_at": float(starts_at),
                "ends_at": float(ends_at),
                "reason": str(item.get("reason") or ""),
            }
            if sid.startswith("sil-") and sid[4:].isdigit():
                max_seq = max(max_seq, int(sid[4:]))
        self._silence_seq = itertools.count(max_seq + 1)
        for item in raw.get("acks", []):
            if not isinstance(item, dict):
                continue
            key_raw = item.get("key")
            if not isinstance(key_raw, list) or len(key_raw) != 3:
                continue
            key = (str(key_raw[0]), str(key_raw[1]), int(key_raw[2]))
            if key in self.open:
                self.acks[key] = {
                    "at": float(item.get("at", now)),
                    "by": str(item.get("by") or ""),
                    "note": str(item.get("note") or ""),
                }

    def _save_state(self):
        if self.state_path is None:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "acks": [{"key": [k[0], k[1], k[2]], **v} for k, v in self.acks.items()],
            "silences": list(self.silences.values()),
        }
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.state_path)

    def add_silence(self, target_pattern, rule_pattern, starts_at, ends_at, reason=""):
        starts_at, ends_at = float(starts_at), float(ends_at)
        if not (math.isfinite(starts_at) and math.isfinite(ends_at)) or ends_at <= starts_at:
            raise ValueError("silence ends_at must be finite and greater than starts_at")
        sid = f"sil-{next(self._silence_seq)}"
        self.silences[sid] = {
            "id": sid,
            "target": target_pattern or "*",
            "rule": rule_pattern or "*",
            "starts_at": float(starts_at),
            "ends_at": float(ends_at),
            "reason": reason,
        }
        self._save_state()
        return sid

    def remove_silence(self, silence_id):
        removed = self.silences.pop(silence_id, None) is not None
        if removed:
            self._save_state()
        return removed

    def active_silences(self, now):
        expired = [sid for sid, item in self.silences.items() if item["ends_at"] <= now]
        if expired:
            for sid in expired:
                del self.silences[sid]
            self._save_state()
        return [dict(item) for item in self.silences.values() if item["starts_at"] <= now < item["ends_at"]]

    def is_silenced(self, key, now):
        rule, group, _tid = key
        target = group.split(":", 1)[0]
        for item in self.active_silences(now):
            if fnmatch.fnmatchcase(rule, item["rule"]) and (
                fnmatch.fnmatchcase(group, item["target"]) or fnmatch.fnmatchcase(target, item["target"])
            ):
                return True
        return False

    def acknowledge(self, key, now, by="", note=""):
        if key not in self.open:
            return False
        self.acks[key] = {"at": float(now), "by": by, "note": note}
        self._save_state()
        return True

    def event(self, key, metadata, status, now, detail, severity):
        event = dict(metadata, rule=key[0], group=key[1], tid=key[2], status=status,
                     ts=now, detail=detail, severity=severity)
        self.storage.event(event)
        self.recent.append(event)
        if not self.is_silenced(key, now):
            self.deliver(event)
        return event

    def close_disabled(self, now):
        changed = False
        for key in [key for key in self.open if not self.config.get("enabled", {}).get(key[0], True)]:
            event = self.open.pop(key)
            if self.acks.pop(key, None) is not None:
                changed = True
            self.event(key, {"name": event["name"], "session": event["session"]},
                       "resolved", now, "Alert rule disabled", event["severity"])
        for key in [key for key in self.streaks if not self.config.get("enabled", {}).get(key[0], True)]:
            del self.streaks[key]
        if changed:
            self._save_state()

    def evaluate(self, rule, group, tid, condition, now, metadata, detail,
                 severity="warning", immediate=False):
        key = rule, group, tid
        if not self.config.get("enabled", {}).get(rule, True):
            return
        if condition is None:
            self.streaks.pop(key, None)
            return
        previous, count = self.streaks.get(key, (None, 0))
        count = count + 1 if condition == previous else 1
        self.streaks[key] = condition, count
        if condition:
            if key not in self.open and (immediate or count >= self.config["sustain_windows"]):
                self.open[key] = self.event(key, metadata, "opened", now, detail, severity)
            elif key in self.open:
                current = self.open[key]
                if SEVERITY_RANK.get(severity, 0) > SEVERITY_RANK.get(current["severity"], 0):
                    self.open[key] = self.event(key, metadata, "escalated", now, detail, severity)
        elif key in self.open and (immediate or count >= self.config["resolve_windows"]):
            if self.acks.pop(key, None) is not None:
                self._save_state()
            self.event(key, metadata, "resolved", now, detail, self.open[key]["severity"])
            del self.open[key]

    def retire(self, tid, now, detail, group_prefix=None):
        changed = False
        for key in list(self.open):
            if key[2] == tid and tid != 0 and (group_prefix is None or key[1].startswith(group_prefix)):
                event = self.open.pop(key)
                if self.acks.pop(key, None) is not None:
                    changed = True
                self.event(key, {"name": event["name"], "session": event["session"]},
                           "resolved", now, detail, event["severity"])
        for key in list(self.streaks):
            if key[2] == tid and tid != 0 and (group_prefix is None or key[1].startswith(group_prefix)):
                del self.streaks[key]
        if changed:
            self._save_state()

    def retire_group_prefix(self, group_prefix, now, detail, exclude_rules=()):
        changed = False
        for key in list(self.open):
            if (key[1] == group_prefix or key[1].startswith(group_prefix + ":")) and key[0] not in exclude_rules:
                event = self.open.pop(key)
                if self.acks.pop(key, None) is not None:
                    changed = True
                self.event(key, {"name": event["name"], "session": event["session"]},
                           "resolved", now, detail, event["severity"])
        for key in list(self.streaks):
            if (key[1] == group_prefix or key[1].startswith(group_prefix + ":")) and key[0] not in exclude_rules:
                del self.streaks[key]
        if changed:
            self._save_state()

    def remind(self, key, now, detail):
        event = self.open[key]
        self.open[key] = self.event(key, {"name": event["name"], "session": event["session"]},
                                    "reminder", now, detail, event["severity"])

    def reminders(self, now, skip=()):
        for key, event in list(self.open.items()):
            if key in self.acks or key in skip:
                continue
            if now - event["ts"] >= self.config["reminder_secs"]:
                self.remind(key, now, event["detail"])
