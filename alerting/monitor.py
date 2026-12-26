"""Multi-target fleet alert evaluator reading collector /api/fleet snapshots."""
from urllib.parse import urlencode

# Monitor/terminal failure rules that must NOT auto-resolve merely because a
# target became idle-archived or temporarily disappeared on collector restart.
PERSISTENT_FAILURE_RULES = (
    "sampler_silent",
    "target_absent",
    "process_exited",
    "cgroup_oom",
    "collector_unreachable",
)


# After a collector restart, a target that still runs is listed from disk as archived
# until its sampler registers it again.
RESTORED_GRACE_SECS = 60
# The sampler looks for names every 10 s (kDiscoveryInterval in sampler/discovery.hpp), so a
# process that runs can be reported absent for that long, plus its first tick.
DISCOVERY_SECS = 15


def _is_clean_exit(exit_info):
    """True only for a known exit code 0; a kill or an unknown status is not clean."""
    return (isinstance(exit_info, dict) and exit_info.get("reason") == "exited"
            and exit_info.get("exit_code") == 0)


class FleetAlertEvaluator:
    """Evaluates thread, resource, watched, and monitor alert rules from /api/fleet."""

    def __init__(self, engine, alerts_config, dashboard_url=""):
        self.engine = engine
        self.alerts = alerts_config
        self.dashboard_url = dashboard_url.rstrip("/")
        self._collector_down_since = None
        self._clean_exits = {}  # Target key -> the absent session that a planned stop began.
        self._restored_since = {}
        self._target_sessions = {}
        self._target_tids = {}
        self._silent_since = {}
        self._absent_since = {}
        self._sustained = {}
        self._thread_last_sample = {}
        self._cum_totals = {}
        self._reconciled_targets = set()

    def _target_url(self, target_key):
        if not self.dashboard_url:
            return ""
        return f"{self.dashboard_url}/?{urlencode({'target': target_key})}"

    def _resolve_secs(self):
        return float(self.alerts["window_s"]) * float(self.alerts["resolve_windows"])

    def _sustain_secs(self):
        return float(self.alerts["window_s"]) * float(self.alerts["sustain_windows"])

    def on_collector_error(self, error_msg, now):
        if self._collector_down_since is None:
            self._collector_down_since = now
        elapsed = now - self._collector_down_since
        meta = {"name": "collector", "session": "", "target": "monitor"}
        if elapsed >= self.alerts["collector_silent_secs"]:
            self.engine.evaluate(
                "collector_unreachable", "monitor", 0, True, now, meta,
                f"Collector HTTP API unreachable for {elapsed:.0f}s: {error_msg}",
                severity="critical", immediate=True,
            )
        self._remind(now)

    def poll_once(self, fleet_payload, now):
        if not isinstance(fleet_payload, dict):
            raise ValueError("Invalid /api/fleet payload: expected JSON object")
        self._collector_down_since = None
        self.engine.evaluate(
            "collector_unreachable", "monitor", 0, False, now,
            {"name": "collector", "session": "", "target": "monitor"},
            "Collector HTTP API is reachable again.",
            severity="critical", immediate=True,
        )

        targets = (fleet_payload.get("list") or {}).get("targets") or []
        live_map = fleet_payload.get("live") or {}
        if not isinstance(targets, list) or not isinstance(live_map, dict):
            raise ValueError("Invalid /api/fleet payload shape")

        for target in targets:
            if not isinstance(target, dict):
                continue
            key = target.get("key")
            if not key:
                continue
            if target.get("archived"):
                # Do NOT auto-resolve failure/monitor alerts (sampler_silent, process_exited,
                # target_absent, cgroup_oom) on idle archival; only retire per-thread/live rules.
                if target.get("restored"):
                    since = self._restored_since.setdefault(key, now)
                    if now - since < RESTORED_GRACE_SECS:
                        continue
                # A planned stop (exit code 0) is not a failure that waits for someone.
                archived_view = live_map.get(key)
                archived_exit = archived_view.get("exit") if isinstance(archived_view, dict) else None
                if _is_clean_exit(archived_exit):
                    self.engine.evaluate(
                        "process_exited", key, 0, False, now,
                        {"name": key, "session": str(target.get("session") or ""), "target": key},
                        f"Target {key} archived after clean exit (code 0).",
                        severity="critical", immediate=True,
                    )
                self._clean_exits.pop(key, None)
                self._retire_live_rules(key, now, "Target archived")
                continue
            self._restored_since.pop(key, None)
            view = live_map.get(key)
            if not isinstance(view, dict) or not isinstance(view.get("health"), dict):
                continue
            self._evaluate_target(key, target, view, now)

        # Do NOT auto-resolve open alerts simply because the collector returned an empty
        # or partial target list (e.g. immediately after a collector restart).
        self._remind(now)

    def _remind(self, now):
        # A clean exit is reported once. Reminders all night about a job that stopped as
        # planned would hide the failures.
        self.engine.reminders(now, skip={("process_exited", key, 0) for key in self._clean_exits})

    def _clear_target_timers(self, key):
        self._target_tids.pop(key, None)
        self._silent_since.pop(key, None)
        self._absent_since.pop(key, None)
        for state in (self._sustained, self._thread_last_sample, self._cum_totals):
            for sk in [sk for sk in state if sk[0] == key]:
                del state[sk]

    def _retire_live_rules(self, key, now, detail):
        self.engine.retire_group_prefix(key, now, detail, exclude_rules=PERSISTENT_FAILURE_RULES)
        self._clear_target_timers(key)

    def _reconcile_restored_target(self, key, session, current_tids, now):
        """On the first live snapshot after restart, close stale restored thread/session alerts."""
        prefix = f"{key}:"
        for open_key, event in list(self.engine.open.items()):
            rule, group, tid = open_key
            if not (group == key or group.startswith(prefix)):
                continue
            if rule in PERSISTENT_FAILURE_RULES:
                continue
            stale_session = bool(event.get("session")) and event.get("session") != session
            gone_tid = tid != 0 and tid not in current_tids
            if stale_session or gone_tid:
                reason = "Target session changed during restart" if stale_session else "Thread exited during restart"
                self.engine.evaluate(
                    rule, group, tid, False, now,
                    {"name": event["name"], "session": event["session"], "target": key},
                    reason, severity=event["severity"], immediate=True,
                )

    def _counter_increased(self, target_key, metric, total, delta):
        """Track cumulative totals when present so slow/jittery polls never miss events."""
        if isinstance(total, (int, float)):
            total = int(total)
            ckey = (target_key, metric)
            prev = self._cum_totals.get(ckey)
            self._cum_totals[ckey] = total
            if prev is None:
                return int(delta or 0)
            if total >= prev:
                return total - prev
            # Counter reset (e.g. new namespace/process)
            return max(total, int(delta or 0))
        return int(delta or 0)

    def _evaluate_target(self, key, target, view, now):
        health = view["health"]
        session = str(health.get("session") or "")
        threads = view.get("threads") or []
        exit_info = view.get("exit")
        resources = view.get("resources")
        url = self._target_url(key)
        base_meta = {"name": key, "session": session, "target": key}
        if url:
            base_meta["dashboard_url"] = url

        prev_session = self._target_sessions.get(key)
        if prev_session is not None and prev_session != session:
            self.engine.retire_group_prefix(
                key, now, "Sampler session or target process changed",
                exclude_rules=PERSISTENT_FAILURE_RULES,
            )
            self._clear_target_timers(key)
        self._target_sessions[key] = session

        # 1. Monitor rules: sampler_silent (measured from health.last_seen), process_exited,
        # target_absent, packet_loss.
        last_seen = health.get("last_seen")
        sampler_silent_flag = bool(health.get("sampler_silent"))
        if isinstance(last_seen, (int, float)) and last_seen > 0:
            silent_for = max(0.0, now - float(last_seen))
            is_silent = silent_for >= self.alerts["sampler_silent_secs"]
            if not is_silent and sampler_silent_flag:
                # Collector marked silent despite fresh last_seen clock skew; honor flag with timer.
                self._silent_since.setdefault(key, now)
                silent_for = now - self._silent_since[key]
                is_silent = silent_for >= self.alerts["sampler_silent_secs"]
            else:
                self._silent_since.pop(key, None)
        elif sampler_silent_flag:
            self._silent_since.setdefault(key, now)
            silent_for = now - self._silent_since[key]
            is_silent = silent_for >= self.alerts["sampler_silent_secs"]
        else:
            self._silent_since.pop(key, None)
            silent_for = 0.0
            is_silent = False

        if is_silent:
            self.engine.evaluate(
                "sampler_silent", key, 0, True, now, base_meta,
                f"Sampler silent for {silent_for:.0f}s on {key}.",
                severity="critical", immediate=True,
            )
        else:
            self.engine.evaluate(
                "sampler_silent", key, 0, False, now, base_meta,
                f"Sampler reporting again on {key}.",
                severity="critical", immediate=True,
            )

        # None until the first tick of a session is processed. That is not "present": to resolve
        # or open an alert on it reports a return that did not happen.
        presence_known = isinstance(health.get("target_absent"), bool)
        target_absent = health.get("target_absent") is True
        matched_exit = (
            isinstance(exit_info, dict)
            and exit_info.get("next_session") == session
            and target_absent
        )
        # After a restart of the sampler or the collector, a target that is still down can
        # have no matching exit report. It is not running, so its exit alert stands.
        still_down = target_absent and not matched_exit and ("process_exited", key, 0) in self.engine.open
        if matched_exit and _is_clean_exit(exit_info):
            self._clean_exits[key] = session
        elif still_down and self._clean_exits.get(key, session) != session:
            # A new session without an exit report: the sampler restarted, or the target ran
            # and ended while nobody listened. The two look the same, so say so once.
            self._clean_exits[key] = session
            self.engine.remind(
                ("process_exited", key, 0), now,
                f"Target {key} is still down, but contact with it was lost for a time. "
                "How it last ended is unknown.",
            )
        elif presence_known and not still_down:
            self._clean_exits.pop(key, None)
        if not presence_known:
            pass
        elif matched_exit:
            reason = exit_info.get("reason") or "exited"
            pid = exit_info.get("pid")
            self.engine.evaluate(
                "process_exited", key, 0, True, now, base_meta,
                f"Target {key} (PID {pid}) ended: {reason}.",
                severity="critical", immediate=True,
            )
            self._absent_since.pop(key, None)
            self.engine.evaluate(
                "target_absent", key, 0, False, now, base_meta,
                "Replaced by exit notification.", severity="warning", immediate=True,
            )
        elif not still_down:
            self.engine.evaluate(
                "process_exited", key, 0, False, now, base_meta,
                f"Target {key} is running.", severity="critical", immediate=True,
            )
            if target_absent and not is_silent and not sampler_silent_flag:
                self._absent_since.setdefault(key, now)
                absent_for = now - self._absent_since[key]
                limit = self.alerts["target_absent_secs"]
                # Ticks can come before the announcement that names their target. Until then
                # the target has the temporary name "<peer>/default".
                if target.get("name_selected") or key.endswith("/default"):
                    limit = max(limit, DISCOVERY_SECS)
                if absent_for >= limit:
                    self.engine.evaluate(
                        "target_absent", key, 0, True, now, base_meta,
                        f"Target {key} has been absent for {absent_for:.0f}s.",
                        severity="critical", immediate=True,
                    )
            else:
                self._absent_since.pop(key, None)
                self.engine.evaluate(
                    "target_absent", key, 0, False, now, base_meta,
                    f"Target {key} is present.", severity="critical", immediate=True,
                )

        loss = float(health.get("packet_loss_pct") or 0.0)
        self.engine.evaluate(
            "packet_loss", key, 0, loss > self.alerts["packet_loss_pct"], now, base_meta,
            f"Packet loss {loss:.1f}% exceeds {self.alerts['packet_loss_pct']}% on {key}.",
            severity="warning", immediate=True,
        )

        if not presence_known:
            return  # No thread of this session has reported yet.

        # If sampler is silent or target is absent, retire active per-thread alerts and stop.
        if is_silent or sampler_silent_flag or target_absent:
            for tid in list(self._target_tids.get(key, set())):
                self.engine.retire(tid, now, "Target absent or sampler silent", group_prefix=f"{key}:")
            self._target_tids[key] = set()
            return

        current = [t for t in threads if isinstance(t, dict) and not t.get("stale")]
        current_tids = {int(t.get("tid") or 0) for t in current if int(t.get("tid") or 0) > 0}
        if key not in self._reconciled_targets:
            self._reconcile_restored_target(key, session, current_tids, now)
            self._reconciled_targets.add(key)

        resolve_s = self._resolve_secs()
        sustain_s = self._sustain_secs()

        # 2. Target-wide thread rules: access_lost, process_frozen, watched_stuck
        hidden = [t for t in current if t.get("state") == "no_access"]
        access_lost = len(current) > 0 and len(hidden) * 2 > len(current)
        self.engine.evaluate(
            "access_lost", key, 0, access_lost, now, base_meta,
            f"{len(hidden)} of {len(current)} threads unreadable on {key}; run sampler as target user.",
            severity="warning", immediate=True,
        )

        stopped = [t for t in current if t.get("state") == "stopped"]
        frozen = len(current) > 0 and len(stopped) == len(current)
        self.engine.evaluate(
            "process_frozen", key, 0, frozen, now, base_meta,
            f"All {len(stopped)} active threads on {key} are stopped; application is frozen.",
            severity="critical", immediate=True,
        )

        interval_ms = health.get("sample_interval_ms")
        interval_ms = float(interval_ms) if isinstance(interval_ms, (int, float)) and interval_ms > 0 else 1000.0
        bad_watched = []
        for t in current:
            wake_ms = t.get("wake_ms")
            last_sample = t.get("last_sample")
            last_ran = t.get("last_ran")
            if not (isinstance(wake_ms, (int, float)) and wake_ms > 0):
                continue
            cpu_pct = float(t.get("cpu_pct") or 0.0)
            if cpu_pct >= 90.0:
                bad_watched.append(f"{t.get('name')} spinning at {cpu_pct:.1f}% CPU")
            elif isinstance(last_sample, (int, float)) and isinstance(last_ran, (int, float)):
                quiet_s = max(0.0, float(last_sample) - float(last_ran))
                overdue_s = (2.0 * float(wake_ms) + 2.0 * interval_ms) / 1000.0
                if quiet_s > overdue_s:
                    bad_watched.append(f"{t.get('name')} quiet for {quiet_s:.1f}s (wake {wake_ms:.0f}ms)")
        self._eval_sustained(
            "watched_stuck", key, key, 0, bool(bad_watched),
            sustain_secs=0.0, resolve_secs=resolve_s, now=now, meta=base_meta,
            detail=(f"Watched thread issue on {key}: {'; '.join(bad_watched[:3])}"
                    if bad_watched else f"Watched threads healthy on {key}."),
            severity="serious",
        )

        # 3. Resource rules: fd_exhaustion, cgroup_oom, socket_drops (sustained resolve + cumulative totals)
        if isinstance(resources, dict) and resources.get("available") and not resources.get("stale"):
            fds = resources.get("fds") or {}
            fd_open = fds.get("open")
            fd_soft = fds.get("soft_limit")
            if isinstance(fd_open, (int, float)) and isinstance(fd_soft, (int, float)) and fd_soft > 0:
                fd_pct = 100.0 * float(fd_open) / float(fd_soft)
                fd_bad = fd_pct >= self.alerts["fd_warn_pct"]
                fd_sev = "critical" if fd_pct >= self.alerts["fd_crit_pct"] else "warning"
                self._eval_sustained(
                    "fd_exhaustion", key, key, 0, fd_bad,
                    sustain_secs=0.0, resolve_secs=resolve_s, now=now, meta=base_meta,
                    detail=f"{fd_pct:.1f}% of file descriptors in use ({int(fd_open)}/{int(fd_soft)}) on {key}.",
                    severity=fd_sev,
                )

            cg_mem = ((resources.get("cgroup_limits") or {}).get("memory")) or {}
            oom_inc = self._counter_increased(
                key, "oom_kill", cg_mem.get("oom_kill"), cg_mem.get("oom_kill_delta"),
            )
            self._eval_sustained(
                "cgroup_oom", key, key, 0, oom_inc > 0,
                sustain_secs=0.0, resolve_secs=resolve_s, now=now, meta=base_meta,
                detail=f"{oom_inc} OOM kill(s) in cgroup of {key}.",
                severity="critical",
            )

            net = resources.get("network") or {}
            ld = net.get("listen_drops") or {}
            lo = net.get("listen_overflows") or {}
            ud = net.get("udp_rcvbuf_errors") or {}
            listen_drops = (
                self._counter_increased(key, "listen_drops", ld.get("total"), ld.get("delta"))
                + self._counter_increased(key, "listen_overflows", lo.get("total"), lo.get("delta"))
            )
            udp_drops = self._counter_increased(key, "udp_rcvbuf_errors", ud.get("total"), ud.get("delta"))
            drops = listen_drops + udp_drops
            self._eval_sustained(
                "socket_drops", key, key, 0, drops > 0,
                sustain_secs=0.0, resolve_secs=resolve_s, now=now, meta=base_meta,
                detail=f"Socket drops on {key}: listen_drops={listen_drops}, udp_rcvbuf_errors={udp_drops}.",
                severity="serious",
            )

        # 4. Per-thread rules: cpu_warn, cpu_critical, starved (time-based windows), kernel_wait
        for t in current:
            tid = int(t.get("tid") or 0)
            if tid <= 0:
                continue
            tname = str(t.get("name") or f"tid-{tid}")
            tgroup = f"{key}:{t.get('group') or 'misc'}"
            tmeta = {"name": tname, "session": session, "target": key}
            if url:
                tmeta["dashboard_url"] = f"{url}#thread={tid}"

            sample_ts = t.get("last_sample")
            prev_sample = self._thread_last_sample.get((key, tid))
            if isinstance(sample_ts, (int, float)):
                sample_ts = float(sample_ts)
                gap_limit = max(2.0 * float(self.alerts["window_s"]), 10.0)
                if prev_sample is not None and (sample_ts < prev_sample or sample_ts - prev_sample > gap_limit):
                    for rname in ("cpu_warn", "cpu_critical", "starved", "kernel_wait"):
                        self._sustained.pop((key, rname, tid), None)
                self._thread_last_sample[(key, tid)] = sample_ts

            cpu = float(t.get("cpu_pct") or 0.0)
            cpu_sustain = float(self.alerts["cpu_sustain_secs"])
            self._eval_sustained(
                "cpu_warn", key, tgroup, tid, cpu >= self.alerts["cpu_warn_pct"],
                sustain_secs=cpu_sustain, resolve_secs=cpu_sustain, now=now, meta=tmeta,
                detail=f"{tname} CPU {cpu:.1f}% >= {self.alerts['cpu_warn_pct']}% on {key}.",
                severity="warning",
            )
            self._eval_sustained(
                "cpu_critical", key, tgroup, tid, cpu >= self.alerts["cpu_crit_pct"],
                sustain_secs=cpu_sustain, resolve_secs=cpu_sustain, now=now, meta=tmeta,
                detail=f"{tname} CPU {cpu:.1f}% >= {self.alerts['cpu_crit_pct']}% on {key}.",
                severity="critical",
            )

            run_delay = float(t.get("run_delay_pct") or 0.0)
            self._eval_sustained(
                "starved", key, tgroup, tid, run_delay >= self.alerts["starve_run_delay_pct"],
                sustain_secs=sustain_s, resolve_secs=resolve_s, now=now, meta=tmeta,
                detail=f"{tname} run delay {run_delay:.1f}% >= {self.alerts['starve_run_delay_pct']}% on {key}.",
                severity="warning",
            )

            mix = t.get("state_mix") or {}
            all_kernel = t.get("state") == "kernel" and (not mix or all(k == "kernel" for k in mix))
            self._eval_sustained(
                "kernel_wait", key, tgroup, tid, all_kernel,
                sustain_secs=float(self.alerts["kernel_wait_secs"]), resolve_secs=resolve_s,
                now=now, meta=tmeta,
                detail=f"{tname} stuck in uninterruptible kernel wait (D) on {key}.",
                severity="serious",
            )

        prev_tids = self._target_tids.get(key, set())
        for gone in prev_tids - current_tids:
            self.engine.retire(gone, now, "Thread exited", group_prefix=f"{key}:")
            self._thread_last_sample.pop((key, gone), None)
            for sk in [sk for sk in self._sustained if sk[0] == key and sk[2] == gone]:
                del self._sustained[sk]
        self._target_tids[key] = current_tids

    def _eval_sustained(self, rule, target_key, group, tid, is_bad, sustain_secs, resolve_secs, now, meta, detail, severity):
        skey = (target_key, rule, tid)
        state = self._sustained.get(skey)
        if state is None or state[0] != is_bad:
            self._sustained[skey] = (is_bad, now)
            elapsed = 0.0
        else:
            elapsed = now - state[1]
        if is_bad:
            if elapsed >= sustain_secs:
                self.engine.evaluate(rule, group, tid, True, now, meta, detail, severity=severity, immediate=True)
        else:
            if elapsed >= resolve_secs:
                self.engine.evaluate(
                    rule, group, tid, False, now, meta, f"{rule} cleared on {target_key}.",
                    severity=severity, immediate=True,
                )
