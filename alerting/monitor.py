"""Multi-target fleet alert evaluator reading collector /api/fleet snapshots."""
from urllib.parse import urlencode


class FleetAlertEvaluator:
    """Evaluates thread, resource, watched, and monitor alert rules from /api/fleet."""

    def __init__(self, engine, alerts_config, dashboard_url=""):
        self.engine = engine
        self.alerts = alerts_config
        self.dashboard_url = dashboard_url.rstrip("/")
        self._collector_down_since = None
        self._target_sessions = {}
        self._target_tids = {}
        self._silent_since = {}
        self._absent_since = {}
        self._cpu_since = {}
        self._kernel_since = {}
        self._thread_last_sample = {}

    def _target_url(self, target_key):
        if not self.dashboard_url:
            return ""
        return f"{self.dashboard_url}/?{urlencode({'target': target_key})}"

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
        self.engine.reminders(now)

    def poll_once(self, fleet_payload, now):
        self._collector_down_since = None
        self.engine.evaluate(
            "collector_unreachable", "monitor", 0, False, now,
            {"name": "collector", "session": "", "target": "monitor"},
            "Collector HTTP API is reachable again.",
            severity="critical", immediate=True,
        )

        targets = (fleet_payload.get("list") or {}).get("targets") or []
        live_map = fleet_payload.get("live") or {}
        seen_keys = set()

        for target in targets:
            key = target.get("key")
            if not key:
                continue
            if target.get("archived"):
                self._retire_target(key, now, "Target archived")
                continue
            seen_keys.add(key)
            view = live_map.get(key)
            if not isinstance(view, dict) or not isinstance(view.get("health"), dict):
                continue
            self._evaluate_target(key, target, view, now)

        for stale_key in list(self._target_sessions):
            if stale_key not in seen_keys:
                self._retire_target(stale_key, now, "Target removed from collector")

        self.engine.reminders(now)

    def _retire_target(self, key, now, detail):
        self.engine.retire_group_prefix(key, now, detail)
        self._target_sessions.pop(key, None)
        self._target_tids.pop(key, None)
        self._silent_since.pop(key, None)
        self._absent_since.pop(key, None)
        for state in (self._cpu_since, self._kernel_since, self._thread_last_sample):
            for sk in [sk for sk in state if sk[0] == key]:
                del state[sk]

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
                exclude_rules=("sampler_silent", "target_absent", "process_exited"),
            )
            self._target_tids.pop(key, None)
            for state in (self._cpu_since, self._kernel_since):
                for sk in [sk for sk in state if sk[0] == key]:
                    del state[sk]
        self._target_sessions[key] = session

        # 1. Monitor rules: sampler_silent, process_exited, target_absent, packet_loss
        sampler_silent = bool(health.get("sampler_silent"))
        if sampler_silent:
            self._silent_since.setdefault(key, now)
            silent_for = now - self._silent_since[key]
            if silent_for >= self.alerts["sampler_silent_secs"]:
                self.engine.evaluate(
                    "sampler_silent", key, 0, True, now, base_meta,
                    f"Sampler silent for {silent_for:.0f}s on {key}.",
                    severity="critical", immediate=True,
                )
        else:
            self._silent_since.pop(key, None)
            self.engine.evaluate(
                "sampler_silent", key, 0, False, now, base_meta,
                f"Sampler reporting again on {key}.",
                severity="critical", immediate=True,
            )

        target_absent = bool(health.get("target_absent"))
        matched_exit = (
            isinstance(exit_info, dict)
            and exit_info.get("next_session") == session
            and target_absent
        )
        if matched_exit:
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
        else:
            self.engine.evaluate(
                "process_exited", key, 0, False, now, base_meta,
                f"Target {key} is running.", severity="critical", immediate=True,
            )
            if target_absent and not sampler_silent:
                self._absent_since.setdefault(key, now)
                absent_for = now - self._absent_since[key]
                if absent_for >= self.alerts["target_absent_secs"]:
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

        # If sampler is silent or target is absent, retire stale per-thread alerts and stop.
        if sampler_silent or target_absent:
            for tid in list(self._target_tids.get(key, set())):
                self.engine.retire(tid, now, "Target absent or sampler silent", group_prefix=f"{key}:")
            self._target_tids[key] = set()
            return

        current = [t for t in threads if not t.get("stale")]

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
        self.engine.evaluate(
            "watched_stuck", key, 0, bool(bad_watched), now, base_meta,
            f"Watched thread issue on {key}: {'; '.join(bad_watched[:3])}" if bad_watched else f"Watched threads healthy on {key}.",
            severity="serious", immediate=True,
        )

        # 3. Resource rules: fd_exhaustion, cgroup_oom, socket_drops
        if isinstance(resources, dict) and resources.get("available") and not resources.get("stale"):
            fds = resources.get("fds") or {}
            fd_open = fds.get("open")
            fd_soft = fds.get("soft_limit")
            if isinstance(fd_open, (int, float)) and isinstance(fd_soft, (int, float)) and fd_soft > 0:
                fd_pct = 100.0 * float(fd_open) / float(fd_soft)
                fd_bad = fd_pct >= self.alerts["fd_warn_pct"]
                fd_sev = "critical" if fd_pct >= self.alerts["fd_crit_pct"] else "warning"
                self.engine.evaluate(
                    "fd_exhaustion", key, 0, fd_bad, now, base_meta,
                    f"{fd_pct:.1f}% of file descriptors in use ({int(fd_open)}/{int(fd_soft)}) on {key}.",
                    severity=fd_sev, immediate=True,
                )

            cg_mem = ((resources.get("cgroup_limits") or {}).get("memory")) or {}
            oom_delta = int(cg_mem.get("oom_kill_delta") or 0)
            self.engine.evaluate(
                "cgroup_oom", key, 0, oom_delta > 0, now, base_meta,
                f"{oom_delta} OOM kill(s) in cgroup of {key}.",
                severity="critical", immediate=True,
            )

            net = resources.get("network") or {}
            listen_drops = int(((net.get("listen_drops") or {}).get("delta")) or 0) + int(((net.get("listen_overflows") or {}).get("delta")) or 0)
            udp_drops = int(((net.get("udp_rcvbuf_errors") or {}).get("delta")) or 0)
            drops = listen_drops + udp_drops
            self.engine.evaluate(
                "socket_drops", key, 0, drops > 0, now, base_meta,
                f"Socket drops on {key}: listen_drops={listen_drops}, udp_rcvbuf_errors={udp_drops}.",
                severity="serious", immediate=True,
            )

        # 4. Per-thread rules: cpu_warn, cpu_critical, starved, kernel_wait
        current_tids = set()
        for t in current:
            tid = int(t.get("tid") or 0)
            if tid <= 0:
                continue
            current_tids.add(tid)
            tname = str(t.get("name") or f"tid-{tid}")
            tgroup = f"{key}:{t.get('group') or 'misc'}"
            tmeta = {"name": tname, "session": session, "target": key}
            if url:
                tmeta["dashboard_url"] = f"{url}#thread={tid}"

            sample_ts = t.get("last_sample")
            prev_sample = self._thread_last_sample.get((key, tid))
            if isinstance(sample_ts, (int, float)):
                sample_ts = float(sample_ts)
                # Sampling gap (> 2x alert window) resets sustained streaks.
                gap_limit = max(2.0 * float(self.alerts["window_s"]), 10.0)
                if prev_sample is not None and (sample_ts < prev_sample or sample_ts - prev_sample > gap_limit):
                    self._cpu_since.pop((key, "cpu_warn", tid), None)
                    self._cpu_since.pop((key, "cpu_critical", tid), None)
                    self._kernel_since.pop((key, "kernel_wait", tid), None)
                    self.engine.evaluate("starved", tgroup, tid, None, now, tmeta, "Sampling gap", severity="warning")
                self._thread_last_sample[(key, tid)] = sample_ts

            cpu = float(t.get("cpu_pct") or 0.0)
            self._eval_sustained(
                "cpu_warn", key, tgroup, tid, cpu >= self.alerts["cpu_warn_pct"],
                self.alerts["cpu_sustain_secs"], now, tmeta,
                f"{tname} CPU {cpu:.1f}% >= {self.alerts['cpu_warn_pct']}% on {key}.",
                severity="warning", store=self._cpu_since,
            )
            self._eval_sustained(
                "cpu_critical", key, tgroup, tid, cpu >= self.alerts["cpu_crit_pct"],
                self.alerts["cpu_sustain_secs"], now, tmeta,
                f"{tname} CPU {cpu:.1f}% >= {self.alerts['cpu_crit_pct']}% on {key}.",
                severity="critical", store=self._cpu_since,
            )

            run_delay = float(t.get("run_delay_pct") or 0.0)
            self.engine.evaluate(
                "starved", tgroup, tid, run_delay >= self.alerts["starve_run_delay_pct"],
                now, tmeta,
                f"{tname} run delay {run_delay:.1f}% >= {self.alerts['starve_run_delay_pct']}% on {key}.",
                severity="warning", immediate=False,
            )

            mix = t.get("state_mix") or {}
            all_kernel = t.get("state") == "kernel" and (not mix or all(k == "kernel" for k in mix))
            self._eval_sustained(
                "kernel_wait", key, tgroup, tid, all_kernel,
                self.alerts["kernel_wait_secs"], now, tmeta,
                f"{tname} stuck in uninterruptible kernel wait (D) on {key}.",
                severity="serious", store=self._kernel_since,
            )

        prev_tids = self._target_tids.get(key, set())
        for gone in prev_tids - current_tids:
            self.engine.retire(gone, now, "Thread exited", group_prefix=f"{key}:")
            self._thread_last_sample.pop((key, gone), None)
            for state in (self._cpu_since, self._kernel_since):
                for sk in [sk for sk in state if sk[0] == key and sk[2] == gone]:
                    del state[sk]
        self._target_tids[key] = current_tids

    def _eval_sustained(self, rule, target_key, group, tid, is_bad, sustain_secs, now, meta, detail, severity, store):
        skey = (target_key, rule, tid)
        state = store.get(skey)
        if state is None or state[0] != is_bad:
            store[skey] = (is_bad, now)
            elapsed = 0.0
        else:
            elapsed = now - state[1]
        if is_bad:
            if elapsed >= sustain_secs:
                self.engine.evaluate(rule, group, tid, True, now, meta, detail, severity=severity, immediate=True)
        else:
            if elapsed >= sustain_secs:
                self.engine.evaluate(rule, group, tid, False, now, meta, f"{rule} cleared on {target_key}.",
                                     severity=severity, immediate=True)
