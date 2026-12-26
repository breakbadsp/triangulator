import http.server
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from alerting.engine import AlertEngine
from alerting.log import AlertLog
from alerting.settings import DEFAULT_ALERTS, validate_alerts


def make_alerts(**changes):
    values = {**DEFAULT_ALERTS, **changes}
    validate_alerts(values)
    return values


def sample_target(key="host/app", status="live", archived=False, **extra):
    host, _, tid = key.partition("/")
    return {
        "key": key,
        "host": host,
        "id": tid or key,
        "status": status,
        "archived": archived,
        **extra,
    }


def sample_live(
    now=1700000000.0,
    session="s1",
    pid=100,
    threads=None,
    resources=None,
    exit_info=None,
    **health_extra,
):
    health = {
        "session": session,
        "pid": pid,
        "last_seen": now,
        "sampler_silent": False,
        "target_absent": False,
        "packet_loss_pct": 0.0,
        "sample_interval_ms": 1000,
        **health_extra,
    }
    if threads is None:
        threads = [
            {
                "tid": pid,
                "name": "worker-1",
                "group": "worker",
                "generation": 1,
                "last_sample": now,
                "last_ran": now,
                "state": "sleep",
                "state_mix": {"sleep": 5},
                "cpu_pct": 5.0,
                "run_delay_pct": 0.0,
                "stale": False,
            }
        ]
    payload = {"health": health, "threads": threads}
    if resources is not None:
        payload["resources"] = resources
    if exit_info is not None:
        payload["exit"] = exit_info
    return payload


class AlertEngineLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.log = AlertLog(self.tmpdir.name)
        self.events = []
        self.config = make_alerts()
        self.engine = AlertEngine(self.config, self.log, self.events.append, 1700000000)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_severity_escalation_notifies_once_without_spam(self):
        key = ("fd_exhaustion", "host/app", 0)
        meta = {"name": "host/app", "session": "s1"}
        self.engine.evaluate(*key, True, 1700000010, meta, "78% FDs in use",
                             severity="warning", immediate=True)
        self.engine.evaluate(*key, True, 1700000015, meta, "82% FDs in use",
                             severity="warning", immediate=True)
        self.engine.evaluate(*key, True, 1700000020, meta, "94% FDs in use",
                             severity="critical", immediate=True)
        self.engine.evaluate(*key, True, 1700000025, meta, "98% FDs in use",
                             severity="critical", immediate=True)
        self.engine.evaluate(*key, False, 1700000030, meta, "40% FDs in use",
                             severity="warning", immediate=True)
        self.assertEqual([e["status"] for e in self.events], ["opened", "escalated", "resolved"])
        self.assertEqual(self.events[0]["severity"], "warning")
        self.assertEqual(self.events[1]["severity"], "critical")
        self.assertEqual(self.events[2]["severity"], "critical")

    def test_acknowledge_suppresses_reminders_until_resolved(self):
        key = ("fd_exhaustion", "host/app", 0)
        meta = {"name": "host/app", "session": "s1"}
        self.engine.evaluate(*key, True, 1700000000, meta, "95% FDs", severity="critical", immediate=True)
        self.assertTrue(self.engine.acknowledge(key, 1700000100, by="oncall", note="investigating"))
        self.engine.reminders(1700000000 + 3600)
        self.assertEqual([e["status"] for e in self.events], ["opened"])
        # Recovery still fires and clears ack so a future alert reminds normally.
        self.engine.evaluate(*key, False, 1700004000, meta, "recovered", severity="critical", immediate=True)
        self.assertEqual([e["status"] for e in self.events], ["opened", "resolved"])
        self.engine.evaluate(*key, True, 1700005000, meta, "96% FDs", severity="critical", immediate=True)
        self.engine.reminders(1700005000 + 1800)
        self.assertEqual([e["status"] for e in self.events], ["opened", "resolved", "opened", "reminder"])

    def test_maintenance_silence_suppresses_delivery_while_logging(self):
        silence_id = self.engine.add_silence("host/app", "*", 1700000000, 1700000600, reason="deploy")
        key = ("cpu_critical", "host/app:worker", 42)
        meta = {"name": "worker-1", "session": "s1"}
        self.engine.evaluate(*key, True, 1700000010, meta, "99% CPU", severity="critical", immediate=True)
        # Recorded open in engine and SQLite log, but suppressed from delivery.
        self.assertIn(key, self.engine.open)
        self.assertEqual(self.events, [])
        # Removing silence allows reminders / new alerts to deliver again.
        self.assertTrue(self.engine.remove_silence(silence_id))
        self.engine.reminders(1700000010 + 1800)
        self.assertEqual([e["status"] for e in self.events], ["reminder"])


class FleetEvaluatorTests(unittest.TestCase):
    def setUp(self):
        from alerting.monitor import FleetAlertEvaluator

        self.tmpdir = tempfile.TemporaryDirectory()
        self.log = AlertLog(self.tmpdir.name)
        self.events = []
        self.config = make_alerts(
            cpu_sustain_secs=5,
            kernel_wait_secs=5,
            sampler_silent_secs=10,
            target_absent_secs=5,
            sustain_windows=3,
            resolve_windows=2,
        )
        self.engine = AlertEngine(self.config, self.log, self.events.append, 1700000000)
        self.evaluator = FleetAlertEvaluator(
            self.engine, self.config, dashboard_url="http://127.0.0.1:9401"
        )

    def tearDown(self):
        self.tmpdir.cleanup()

    def fleet(self, targets, live):
        return {"list": {"targets": targets}, "live": live}

    def test_cpu_sustain_opens_and_resolves_and_resets_on_gap(self):
        target = sample_target("h/api")
        hot = lambda t: sample_live(
            now=t,
            threads=[{
                "tid": 7, "name": "worker-1", "group": "worker", "generation": 1,
                "last_sample": t, "last_ran": t, "state": "running",
                "state_mix": {"running": 5}, "cpu_pct": 96.0, "run_delay_pct": 0.0,
            }],
        )
        cool = lambda t: sample_live(now=t)

        # First 4s below cpu_sustain_secs=5 -> not yet open
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(100.0)}), 100.0)
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(103.0)}), 103.0)
        self.assertEqual(self.events, [])
        # Reaches 5s sustained -> opens both cpu_warn and cpu_critical
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(105.0)}), 105.0)
        rules = {(e["rule"], e["status"]) for e in self.events}
        self.assertIn(("cpu_critical", "opened"), rules)
        self.assertIn(("cpu_warn", "opened"), rules)
        # Cool for 5s -> resolves
        self.evaluator.poll_once(self.fleet([target], {"h/api": cool(107.0)}), 107.0)
        self.evaluator.poll_once(self.fleet([target], {"h/api": cool(112.0)}), 112.0)
        # Sampling gap (> 10s) resets sustained CPU streak before cpu_sustain_secs
        self.events.clear()
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(200.0)}), 200.0)
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(203.0)}), 203.0)
        # 20s gap triggers reset so t=223 starts a fresh streak (elapsed=0, not 23s)
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(223.0)}), 223.0)
        self.assertEqual(self.events, [])
        self.evaluator.poll_once(self.fleet([target], {"h/api": hot(228.0)}), 228.0)
        self.assertTrue(any(e["rule"] == "cpu_critical" and e["status"] == "opened" for e in self.events))

    def test_starved_uses_time_windows_not_poll_count_and_sampler_silent_uses_last_seen(self):
        target = sample_target("h/svc")
        # window_s=5, sustain_windows=3 -> requires 15s sustained, NOT 3 fast polls!
        bad_thread = lambda t: sample_live(
            now=t,
            packet_loss_pct=25.0,
            threads=[{
                "tid": 55, "name": "io-1", "group": "io", "generation": 1,
                "last_sample": t, "last_ran": t, "state": "kernel",
                "state_mix": {"kernel": 5}, "cpu_pct": 1.0, "run_delay_pct": 35.0,
            }],
        )
        # 4 polls over 4 seconds must NOT open starved (needs 15s), though packet_loss opens
        for t in (300.0, 301.0, 302.0, 304.0):
            self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(t)}), t)
        self.assertFalse(any(e["rule"] == "starved" for e in self.events))
        self.assertFalse(any(e["rule"] == "kernel_wait" for e in self.events))
        # At t=306 (6s >= kernel_wait_secs=5), kernel_wait opens, starved still waits
        self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(306.0)}), 306.0)
        self.assertTrue(any(e["rule"] == "kernel_wait" and e["status"] == "opened" for e in self.events))
        self.assertFalse(any(e["rule"] == "starved" for e in self.events))
        # At t=315 (15s >= 5*3), starved opens
        self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(315.0)}), 315.0)
        opened = {e["rule"] for e in self.events if e["status"] == "opened"}
        self.assertIn("starved", opened)
        self.assertIn("packet_loss", opened)

        # Access lost (>50% unreadable)
        hidden_live = sample_live(
            now=318.0,
            threads=[
                {"tid": 1, "name": "a", "group": "misc", "last_sample": 318.0, "state": "no_access"},
                {"tid": 2, "name": "b", "group": "misc", "last_sample": 318.0, "state": "no_access"},
                {"tid": 3, "name": "c", "group": "misc", "last_sample": 318.0, "state": "sleep"},
            ],
        )
        self.evaluator.poll_once(self.fleet([target], {"h/svc": hidden_live}), 318.0)
        self.assertTrue(any(e["rule"] == "access_lost" and e["status"] == "opened" for e in self.events))

        # R1-7: sampler_silent measured from health.last_seen (fires at last_seen + 10s, not double-counted!)
        silent = sample_live(now=320.0, last_seen=320.0, sampler_silent=True)
        self.evaluator.poll_once(self.fleet([target], {"h/svc": silent}), 330.0)
        self.assertTrue(any(e["rule"] == "sampler_silent" and e["status"] == "opened" for e in self.events))

        # R1-2 Scenario A: archiving a silent target MUST NOT auto-resolve sampler_silent!
        self.events.clear()
        archived = sample_target("h/svc", archived=True)
        self.evaluator.poll_once(self.fleet([archived], {}), 335.0)
        self.assertIn(("sampler_silent", "h/svc", 0), self.engine.open)
        self.assertFalse(any(e["rule"] == "sampler_silent" and e["status"] == "resolved" for e in self.events))

        # R1-2 Scenario B: empty target list (collector restart) MUST NOT resolve open alerts!
        self.evaluator.poll_once(self.fleet([], {}), 340.0)
        self.assertIn(("sampler_silent", "h/svc", 0), self.engine.open)

    def test_sustained_resolve_and_cumulative_counters_prevent_flapping(self):
        target = sample_target("h/net")
        t = 500.0
        # Cumulative oom_kill / udp_rcvbuf_errors total increases even when delta=0
        live = sample_live(
            now=t,
            resources={
                "available": True, "stale": False, "updated": t,
                "cgroup_limits": {"memory": {"oom_kill": 1, "oom_kill_delta": 1}},
                "network": {"udp_rcvbuf_errors": {"total": 10, "delta": 10}},
            },
        )
        self.evaluator.poll_once(self.fleet([target], {"h/net": live}), t)
        self.assertIn(("cgroup_oom", "h/net", 0), self.engine.open)
        self.assertIn(("socket_drops", "h/net", 0), self.engine.open)

        # Next poll at t+2 with no new drops/OOM MUST NOT immediately resolve (resolve_secs = 5*2 = 10s)
        clean = sample_live(
            now=t + 2,
            resources={
                "available": True, "stale": False, "updated": t + 2,
                "cgroup_limits": {"memory": {"oom_kill": 1, "oom_kill_delta": 0}},
                "network": {"udp_rcvbuf_errors": {"total": 10, "delta": 0}},
            },
        )
        self.evaluator.poll_once(self.fleet([target], {"h/net": clean}), t + 2)
        self.assertIn(("cgroup_oom", "h/net", 0), self.engine.open)
        self.assertIn(("socket_drops", "h/net", 0), self.engine.open)

        # Cumulative counter advances with delta=0 -> still detected!
        clean["health"]["last_seen"] = t + 6
        clean["resources"]["network"]["udp_rcvbuf_errors"] = {"total": 25, "delta": 0}
        self.evaluator.poll_once(self.fleet([target], {"h/net": clean}), t + 6)
        self.assertIn(("socket_drops", "h/net", 0), self.engine.open)

        # After sustained clean period (10s since first clean poll at t+2 for oom_kill)
        clean["health"]["last_seen"] = t + 12
        clean["resources"]["network"]["udp_rcvbuf_errors"] = {"total": 25, "delta": 0}
        self.evaluator.poll_once(self.fleet([target], {"h/net": clean}), t + 12)
        self.assertNotIn(("cgroup_oom", "h/net", 0), self.engine.open)
        # socket_drops was still bad at t+6, so clean started at t+12 -> still open at t+12, resolves at t+22
        self.assertIn(("socket_drops", "h/net", 0), self.engine.open)
        clean["health"]["last_seen"] = t + 22
        self.evaluator.poll_once(self.fleet([target], {"h/net": clean}), t + 22)
        self.assertNotIn(("socket_drops", "h/net", 0), self.engine.open)

    def test_restart_reconciles_exited_threads_and_persists_acks_and_silences(self):
        from alerting.monitor import FleetAlertEvaluator

        # Open a thread alert, ack it, add a silence, then restart engine + evaluator
        key = ("cpu_critical", "h/app:worker", 42)
        self.engine.evaluate(*key, True, 1700000000, {"name": "worker-1", "session": "s1"}, "99% CPU",
                             severity="critical", immediate=True)
        self.assertTrue(self.engine.acknowledge(key, 1700000010, by="oncall", note="checking"))
        sid = self.engine.add_silence("h/app", "fd_*", 1700000000, 1700003600, reason="maint")

        events2 = []
        engine2 = AlertEngine(self.config, self.log, events2.append, 1700000020)
        # Both ack and silence survive restart!
        self.assertIn(key, engine2.acks)
        self.assertTrue(any(s["id"] == sid for s in engine2.active_silences(1700000020)))

        # First poll after restart sees tid 42 is gone -> reconciles and closes restored alert!
        eval2 = FleetAlertEvaluator(engine2, self.config)
        eval2.poll_once(self.fleet([sample_target("h/app")], {"h/app": sample_live(now=1700000030, session="s1", pid=100)}), 1700000030)
        self.assertNotIn(key, engine2.open)
        self.assertTrue(any(e["rule"] == "cpu_critical" and e["status"] == "resolved" for e in events2))

    def test_frozen_process_access_lost_fd_escalation_oom_and_watched_stuck(self):
        target = sample_target("h/oms")
        t = 1700000100.0
        live = sample_live(
            now=t,
            threads=[
                {
                    "tid": 10, "name": "ord-1", "group": "worker", "generation": 1,
                    "last_sample": t, "last_ran": t - 12, "wake_ms": 500,
                    "state": "stopped", "state_mix": {"stopped": 5}, "cpu_pct": 0.0, "run_delay_pct": 0.0,
                },
                {
                    "tid": 11, "name": "ord-2", "group": "worker", "generation": 1,
                    "last_sample": t, "last_ran": t,
                    "state": "stopped", "state_mix": {"stopped": 5}, "cpu_pct": 0.0, "run_delay_pct": 0.0,
                },
            ],
            resources={
                "available": True, "stale": False, "updated": t,
                "fds": {"open": 240, "soft_limit": 300},
                "cgroup_limits": {"memory": {"oom_kill_delta": 1, "max": 256 * 1024 * 1024}},
                "network": {"udp_rcvbuf_errors": {"delta": 50}},
            },
        )
        self.evaluator.poll_once(self.fleet([target], {"h/oms": live}), t)
        opened = {e["rule"]: e for e in self.events if e["status"] == "opened"}
        self.assertIn("process_frozen", opened)
        self.assertEqual(opened["process_frozen"]["severity"], "critical")
        self.assertIn("watched_stuck", opened)
        self.assertIn("fd_exhaustion", opened)
        self.assertEqual(opened["fd_exhaustion"]["severity"], "warning")
        self.assertIn("cgroup_oom", opened)
        self.assertIn("socket_drops", opened)

        # FD climbs to 95% -> escalates to critical
        live["resources"]["fds"]["open"] = 285
        self.evaluator.poll_once(self.fleet([target], {"h/oms": live}), t + 2)
        escalated = [e for e in self.events if e["rule"] == "fd_exhaustion" and e["status"] == "escalated"]
        self.assertEqual(len(escalated), 1)
        self.assertEqual(escalated[0]["severity"], "critical")

    def test_process_exited_and_collector_unreachable_self_health(self):
        target = sample_target("h/pay")
        t = 1700000200.0
        exited_live = sample_live(
            now=t, session="s2", pid=0, target_absent=True, threads=[],
            exit_info={"pid": 99, "name": "pay", "ended_at": t - 1, "reason": "oom_kill", "next_session": "s2"},
        )
        self.evaluator.poll_once(self.fleet([target], {"h/pay": exited_live}), t)
        self.assertTrue(any(e["rule"] == "process_exited" and e["status"] == "opened" for e in self.events))

        # Collector becomes unreachable for >= collector_silent_secs (15s default)
        self.evaluator.on_collector_error("Connection refused", t + 2)
        self.assertFalse(any(e["rule"] == "collector_unreachable" for e in self.events))
        self.evaluator.on_collector_error("Connection refused", t + 18)
        self.assertTrue(any(e["rule"] == "collector_unreachable" and e["status"] == "opened" for e in self.events))
        # Collector recovers
        self.evaluator.poll_once(self.fleet([target], {"h/pay": sample_live(now=t + 20, session="s3")}), t + 20)
        self.assertTrue(any(e["rule"] == "collector_unreachable" and e["status"] == "resolved" for e in self.events))

    def test_archived_clean_exit_resolves_but_archived_crash_persists(self):
        t = 1700001000.0
        clean_target = sample_target("h/batch")
        crash_target = sample_target("h/crasher")
        clean_exit = sample_live(
            now=t, session="s2", pid=0, target_absent=True, threads=[],
            exit_info={"pid": 50, "name": "batch", "ended_at": t - 1, "reason": "exited", "exit_code": 0, "next_session": "s2"},
        )
        crash_exit = sample_live(
            now=t, session="c2", pid=0, target_absent=True, threads=[],
            exit_info={"pid": 60, "name": "crasher", "ended_at": t - 1, "reason": "oom_kill", "next_session": "c2"},
        )
        self.evaluator.poll_once(
            self.fleet([clean_target, crash_target], {"h/batch": clean_exit, "h/crasher": crash_exit}),
            t,
        )
        self.assertIn(("process_exited", "h/batch", 0), self.engine.open)
        self.assertIn(("process_exited", "h/crasher", 0), self.engine.open)

        # Both targets are archived after release: clean exit resolves, crash stays open.
        self.evaluator.poll_once(
            self.fleet(
                [sample_target("h/batch", archived=True), sample_target("h/crasher", archived=True)],
                {"h/batch": clean_exit, "h/crasher": crash_exit},
            ),
            t + 10.0,
        )
        self.assertNotIn(("process_exited", "h/batch", 0), self.engine.open)
        self.assertIn(("process_exited", "h/crasher", 0), self.engine.open)

    def test_waiting_target_reports_clean_exit_once_but_reminds_about_a_crash(self):
        # Both targets stay listed while they are down, as exact-name targets do.
        t = 1700002000.0
        targets = [sample_target("h/nightly"), sample_target("h/crasher")]

        def down(at):
            exits = {
                "h/nightly": {"pid": 50, "ended_at": t - 1, "reason": "exited", "exit_code": 0, "next_session": "s2"},
                "h/crasher": {"pid": 60, "ended_at": t - 1, "reason": "exited", "exit_code": 3, "next_session": "s2"},
            }
            return self.fleet(targets, {
                key: sample_live(now=at, session="s2", pid=0, target_absent=True, threads=[], exit_info=info)
                for key, info in exits.items()
            })

        for minute in range(0, 12 * 60, 5):
            self.evaluator.poll_once(down(t + minute * 60), t + minute * 60)
        sent = lambda key, status: [e for e in self.events if e["rule"] == "process_exited"
                                    and e["group"] == key and e["status"] == status]
        self.assertEqual(len(sent("h/nightly", "opened")), 1)
        self.assertEqual(sent("h/nightly", "reminder"), [])
        self.assertGreater(len(sent("h/crasher", "reminder")), 5)

    def test_restart_during_a_planned_stop_sends_nothing_until_the_process_returns(self):
        t = 1700005000.0
        waiting = sample_target("h/nightly", status="absent", name_selected=True)
        gone = {"pid": 50, "ended_at": t - 1, "reason": "exited", "exit_code": 0, "next_session": "s2"}

        def down(at, target=waiting, session="s2", exit_info=None, absent=True):
            return self.fleet([target], {"h/nightly": sample_live(
                now=at, session=session, pid=0, target_absent=absent, threads=[], exit_info=exit_info)})

        self.evaluator.poll_once(down(t, exit_info=gone), t)
        restored = dict(waiting, archived=True, restored=True)
        self.evaluator.poll_once(down(t + 6, target=restored, exit_info=gone), t + 6)
        # The collector does not know yet whether the target runs. The sampler no longer
        # repeats the exit report.
        self.evaluator.poll_once(down(t + 8, absent=None), t + 8)
        for second in range(10, 2 * 3600, 60):
            self.evaluator.poll_once(down(t + second), t + second)
        self.assertEqual([(e["rule"], e["status"]) for e in self.events], [("process_exited", "opened")])
        self.evaluator.poll_once(self.fleet([waiting], {"h/nightly": sample_live(now=t + 7300, session="s4")}), t + 7300)
        self.assertEqual([(e["rule"], e["status"]) for e in self.events][1:], [("process_exited", "resolved")])

    def test_new_absent_session_without_an_exit_report_is_told_once_as_unknown(self):
        # The sampler restarted during a planned stop, or the target returned and crashed while
        # the collector was down. Both give these views, so neither silence nor "ended: exited"
        # is right.
        t = 1700006000.0
        waiting = sample_target("h/nightly", status="absent", name_selected=True)
        gone = {"pid": 50, "ended_at": t - 1, "reason": "exited", "exit_code": 0, "next_session": "s2"}

        def poll(at, session, absent=True, exit_info=None):
            self.evaluator.poll_once(self.fleet([waiting], {"h/nightly": sample_live(
                now=at, session=session, pid=0, target_absent=absent, threads=[], exit_info=exit_info)}), at)

        poll(t, "s2", exit_info=gone)
        poll(t + 60, "s4", absent=None)
        for second in range(62, 6 * 3600, 60):
            poll(t + second, "s4")
        self.assertEqual([(e["rule"], e["status"]) for e in self.events],
                         [("process_exited", "opened"), ("process_exited", "reminder")])
        self.assertIn("unknown", self.events[-1]["detail"])
        # A crash that is reported is not a planned stop, so its reminders continue.
        crash = {"pid": 70, "ended_at": t, "reason": "signal", "next_session": "s6"}
        self.events.clear()
        for second in range(6 * 3600, 8 * 3600, 60):
            poll(t + second, "s6", exit_info=crash)
        self.assertGreater(len([e for e in self.events if e["status"] == "reminder"]), 2)

    def test_unknown_presence_neither_resolves_nor_opens_an_alert(self):
        t = 1700007000.0
        target = sample_target("h/crasher")
        crash = {"pid": 60, "ended_at": t, "reason": "oom_kill", "next_session": "s2"}
        view = lambda at, **kw: self.fleet([target], {"h/crasher": sample_live(now=at, pid=0, threads=[], **kw)})
        self.evaluator.poll_once(view(t, session="s2", target_absent=True, exit_info=crash), t)
        for second in range(2, 20, 2):
            self.evaluator.poll_once(view(t + second, session="s3", target_absent=None), t + second)
        self.assertEqual([(e["rule"], e["status"]) for e in self.events], [("process_exited", "opened")])

    def test_temporary_name_is_not_reported_absent_before_the_announcement(self):
        t = 1700008000.0
        target = sample_target("10.0.0.2/default")
        for second in range(0, 11):  # The sampler announces its targets every 10 s.
            self.evaluator.poll_once(self.fleet([target], {"10.0.0.2/default": sample_live(
                now=t + second, pid=0, target_absent=True, threads=[])}), t + second)
        self.assertEqual(self.events, [])
        # An old sampler never announces: its absent target must still be reported.
        self.evaluator.poll_once(self.fleet([target], {"10.0.0.2/default": sample_live(
            now=t + 16, pid=0, target_absent=True, threads=[])}), t + 16)
        self.assertEqual([(e["rule"], e["status"]) for e in self.events], [("target_absent", "opened")])

    def test_absence_of_a_name_is_not_reported_before_the_sampler_looked_for_it(self):
        t = 1700004000.0
        targets = [sample_target("h/named", name_selected=True), sample_target("h/pid")]
        absent = lambda at: self.fleet(targets, {
            key: sample_live(now=at, pid=0, target_absent=True, threads=[]) for key in ("h/named", "h/pid")})
        for second in range(0, 13, 2):
            self.evaluator.poll_once(absent(t + second), t + second)
        self.assertIn(("target_absent", "h/pid", 0), self.engine.open)
        self.assertNotIn(("target_absent", "h/named", 0), self.engine.open)
        self.evaluator.poll_once(absent(t + 16), t + 16)
        self.assertIn(("target_absent", "h/named", 0), self.engine.open)

    def test_collector_restart_does_not_resolve_alerts_of_targets_that_still_run(self):
        t = 1700003000.0
        self.engine.evaluate("cpu_critical", "h/pay:worker", 7, True, t,
                             {"name": "worker", "session": "s1"}, "busy", severity="critical", immediate=True)
        key = ("cpu_critical", "h/pay:worker", 7)
        self.assertIn(key, self.engine.open)
        restored = self.fleet([sample_target("h/pay", archived=True, restored=True)], {"h/pay": sample_live(now=t)})
        self.evaluator.poll_once(restored, t + 1)
        self.evaluator.poll_once(restored, t + 50)
        self.assertIn(key, self.engine.open)
        # A target that never registers again is retired.
        self.evaluator.poll_once(restored, t + 62)
        self.assertNotIn(key, self.engine.open)


class AlertDaemonIntegrationTests(unittest.TestCase):
    def test_daemon_polls_collector_delivers_webhook_exposes_api_and_survives_restart(self):
        from alerting.daemon import AlertDaemon
        from alerting.settings import load_collector_config

        state = {"frozen": True}
        webhooks = []

        class CollectorHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/api/fleet":
                    now = time.time()
                    t_state = "stopped" if state["frozen"] else "sleep"
                    body = {
                        "list": {"targets": [sample_target("h/app")]},
                        "live": {
                            "h/app": sample_live(
                                now=now,
                                threads=[{
                                    "tid": 10, "name": "main", "group": "misc", "generation": 1,
                                    "last_sample": now, "last_ran": now, "state": t_state,
                                    "state_mix": {t_state: 5}, "cpu_pct": 0.0, "run_delay_pct": 0.0,
                                }],
                            )
                        },
                    }
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def log_message(self, *_):
                pass

        class WebhookHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                webhooks.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *_):
                pass

        col_srv = http.server.HTTPServer(("127.0.0.1", 0), CollectorHandler)
        wh_srv = http.server.HTTPServer(("127.0.0.1", 0), WebhookHandler)
        col_t = threading.Thread(target=col_srv.serve_forever, daemon=True)
        wh_t = threading.Thread(target=wh_srv.serve_forever, daemon=True)
        col_t.start()
        wh_t.start()

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "collector.toml"
            cfg_path.write_text(f"""
http_host = "127.0.0.1"
http_port = {col_srv.server_port}
data_dir = "./data"

[alerts]
window_s = 5
sustain_windows = 3
resolve_windows = 2
webhook_url = "http://127.0.0.1:{wh_srv.server_port}/hook"
""")
            # Check --check-config CLI succeeds
            chk = subprocess.run(
                [sys.executable, "-m", "alerting", "--config", str(cfg_path), "--check-config"],
                capture_output=True, text=True,
            )
            self.assertEqual(chk.returncode, 0, chk.stderr)

            config = load_collector_config(cfg_path)
            daemon = AlertDaemon(config, poll_secs=0.2, status_port=0)
            daemon.start()
            try:
                # Wait for process_frozen webhook
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not webhooks:
                    time.sleep(0.05)
                self.assertTrue(any(w["rule"] == "process_frozen" and w["status"] == "opened" for w in webhooks))

                # Query status API (valid Host)
                status_url = f"http://127.0.0.1:{daemon.status_port}"
                with urllib.request.urlopen(f"{status_url}/api/alerts", timeout=3) as resp:
                    alerts_data = json.loads(resp.read().decode())
                self.assertEqual(len(alerts_data["open"]), 1)
                self.assertTrue(alerts_data["healthy"])

                # R1-9: DNS-rebound Host header and foreign Origin header must be rejected on GET and POST
                bad_host = urllib.request.Request(
                    f"{status_url}/api/alerts",
                    headers={"Host": f"evil.example:{daemon.status_port}"},
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx_host:
                    urllib.request.urlopen(bad_host, timeout=3)
                self.assertEqual(ctx_host.exception.code, 403)
                ctx_host.exception.close()

                bad_origin = urllib.request.Request(
                    f"{status_url}/api/alerts/ack",
                    data=json.dumps({"rule": "process_frozen", "group": "h/app", "tid": 0}).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "X-Triangulator": "1",
                        "Origin": "http://evil.example",
                    },
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx_orig:
                    urllib.request.urlopen(bad_origin, timeout=3)
                self.assertEqual(ctx_orig.exception.code, 403)
                ctx_orig.exception.close()

                # POST without X-Triangulator header must be rejected
                req = urllib.request.Request(
                    f"{status_url}/api/alerts/ack",
                    data=json.dumps({"rule": "process_frozen", "group": "h/app", "tid": 0}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req, timeout=3)
                self.assertEqual(ctx.exception.code, 403)
                ctx.exception.close()

                # POST with X-Triangulator: 1 succeeds for ack, silences, and settings
                req2 = urllib.request.Request(
                    f"{status_url}/api/alerts/ack",
                    data=json.dumps({"rule": "process_frozen", "group": "h/app", "tid": 0, "by": "sre"}).encode(),
                    headers={"Content-Type": "application/json", "X-Triangulator": "1"},
                    method="POST",
                )
                with urllib.request.urlopen(req2, timeout=3) as resp:
                    self.assertEqual(resp.status, 200)

                # Create and remove a silence window via HTTP API
                sil_req = urllib.request.Request(
                    f"{status_url}/api/alerts/silences",
                    data=json.dumps({"target": "h/app", "rule": "*", "ends_at": time.time() + 300, "reason": "maint"}).encode(),
                    headers={"Content-Type": "application/json", "X-Triangulator": "1"},
                    method="POST",
                )
                with urllib.request.urlopen(sil_req, timeout=3) as resp:
                    sid = json.loads(resp.read().decode())["id"]
                del_req = urllib.request.Request(
                    f"{status_url}/api/alerts/silences/{sid}",
                    headers={"X-Triangulator": "1"},
                    method="DELETE",
                )
                with urllib.request.urlopen(del_req, timeout=3) as resp:
                    self.assertEqual(resp.status, 200)

                # Update alert settings via HTTP API
                set_req = urllib.request.Request(
                    f"{status_url}/api/alert-settings",
                    data=json.dumps({"fd_warn_pct": 80}).encode(),
                    headers={"Content-Type": "application/json", "X-Triangulator": "1"},
                    method="POST",
                )
                with urllib.request.urlopen(set_req, timeout=3) as resp:
                    updated = json.loads(resp.read().decode())
                self.assertEqual(updated["values"]["fd_warn_pct"], 80)
                self.assertTrue(updated["saved"])
            finally:
                daemon.stop()

            # Restart daemon while still frozen: MUST NOT re-send opened webhook!
            before_restart = len(webhooks)
            daemon2 = AlertDaemon(load_collector_config(cfg_path), poll_secs=0.2)
            daemon2.start()
            try:
                time.sleep(0.6)
                self.assertEqual(len(webhooks), before_restart)
                # Now recover -> resolves and delivers recovery webhook
                state["frozen"] = False
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not any(w["status"] == "resolved" for w in webhooks):
                    time.sleep(0.05)
                self.assertTrue(any(w["rule"] == "process_frozen" and w["status"] == "resolved" for w in webhooks))
            finally:
                daemon2.stop()
                col_srv.shutdown()
                wh_srv.shutdown()
                col_srv.server_close()
                wh_srv.server_close()

    def test_email_delivery_formats_readable_summary(self):
        from unittest import mock
        from alerting.delivery import Delivery

        sent = []

        class FakeSMTP:
            def __init__(self, host, port, timeout=5):
                self.host = host
                self.port = port

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def starttls(self, context=None):
                pass

            def send_message(self, message):
                sent.append(message)

        delivery = Delivery({"alerts": {}})
        try:
            with mock.patch("alerting.delivery.smtplib.SMTP", FakeSMTP):
                delivery.email(
                    {"host": "smtp.example", "from": "mon@example", "to": ["oncall@example"]},
                    {
                        "ts": 1700000000,
                        "rule": "fd_exhaustion",
                        "group": "h/oms",
                        "target": "h/oms",
                        "tid": 0,
                        "name": "h/oms",
                        "status": "opened",
                        "severity": "critical",
                        "detail": "95.0% of file descriptors in use (285/300) on h/oms.",
                        "dashboard_url": "http://127.0.0.1:9401/?target=h%2Foms",
                    },
                )
            self.assertEqual(len(sent), 1)
            self.assertIn("CRITICAL", sent[0]["Subject"])
            self.assertIn("fd_exhaustion", sent[0]["Subject"])
            body = sent[0].get_content()
            self.assertIn("95.0% of file descriptors in use", body)
            self.assertIn("http://127.0.0.1:9401/?target=h%2Foms", body)
        finally:
            delivery.close()

    def test_ipv6_host_config_dir_resolution_eval_error_and_queue_drain(self):
        from alerting.daemon import AlertDaemon
        from alerting.delivery import Delivery
        from alerting.settings import load_collector_config

        # R1-10 & R1-11: IPv6 http_host brackets and config/collector.toml data_dir resolution
        with tempfile.TemporaryDirectory() as tmp:
            cfg_dir = Path(tmp) / "config"
            cfg_dir.mkdir()
            cfg_path = cfg_dir / "collector.toml"
            cfg_path.write_text('http_host = "::1"\nhttp_port = 9401\ndata_dir = "./data"\n')
            old_env = sys.modules["os"].environ.pop("TRIANGULATOR_HOME", None)
            try:
                cfg = load_collector_config(cfg_path)
            finally:
                if old_env is not None:
                    sys.modules["os"].environ["TRIANGULATOR_HOME"] = old_env
            self.assertEqual(cfg["collector_url"], "http://[::1]:9401")
            self.assertEqual(Path(cfg["data_dir"]), (Path(tmp) / "data" / "alerts").resolve())

            # R1-1: Evaluation failure does not kill poller, marks unhealthy, stops deadman
            daemon = AlertDaemon(cfg, poll_secs=0.2)
            try:
                daemon.fetch_fleet = lambda: "not-a-dict"
                self.assertFalse(daemon.poll_once(now=1700000000))
                self.assertFalse(daemon.is_healthy())
                self.assertIsNotNone(daemon.last_eval_error)
            finally:
                daemon.stop()

        # R1-6: Delivery.close() drains multiple queued events before exiting
        received = []

        class SlowHook(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                time.sleep(0.05)
                received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *_):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), SlowHook)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            d = Delivery({"alerts": {"webhook_url": f"http://127.0.0.1:{srv.server_port}/"}})
            for i in range(4):
                d.submit({"id": i})
            d.close(drain_timeout=5.0)
            self.assertEqual(len(received), 4)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
