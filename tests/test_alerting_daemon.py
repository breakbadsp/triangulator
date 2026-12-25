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

    def test_starved_kernel_wait_monitor_rules_and_target_archival(self):
        target = sample_target("h/svc")
        # Starved opens after sustain_windows=3 and kernel_wait opens after kernel_wait_secs=5
        bad_thread = lambda t: sample_live(
            now=t,
            packet_loss_pct=25.0,
            threads=[{
                "tid": 55, "name": "io-1", "group": "io", "generation": 1,
                "last_sample": t, "last_ran": t, "state": "kernel",
                "state_mix": {"kernel": 5}, "cpu_pct": 1.0, "run_delay_pct": 35.0,
            }],
        )
        self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(300.0)}), 300.0)
        self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(303.0)}), 303.0)
        self.assertFalse(any(e["rule"] == "starved" for e in self.events))
        self.assertFalse(any(e["rule"] == "kernel_wait" for e in self.events))
        self.evaluator.poll_once(self.fleet([target], {"h/svc": bad_thread(306.0)}), 306.0)
        opened = {e["rule"] for e in self.events if e["status"] == "opened"}
        self.assertIn("starved", opened)
        self.assertIn("kernel_wait", opened)
        self.assertIn("packet_loss", opened)

        # Access lost (>50% unreadable)
        hidden_live = sample_live(
            now=308.0,
            threads=[
                {"tid": 1, "name": "a", "group": "misc", "last_sample": 308.0, "state": "no_access"},
                {"tid": 2, "name": "b", "group": "misc", "last_sample": 308.0, "state": "no_access"},
                {"tid": 3, "name": "c", "group": "misc", "last_sample": 308.0, "state": "sleep"},
            ],
        )
        self.evaluator.poll_once(self.fleet([target], {"h/svc": hidden_live}), 308.0)
        self.assertTrue(any(e["rule"] == "access_lost" and e["status"] == "opened" for e in self.events))

        # Sampler silent opens after sampler_silent_secs=10
        silent = sample_live(now=310.0, sampler_silent=True)
        self.evaluator.poll_once(self.fleet([target], {"h/svc": silent}), 310.0)
        self.evaluator.poll_once(self.fleet([target], {"h/svc": silent}), 321.0)
        self.assertTrue(any(e["rule"] == "sampler_silent" and e["status"] == "opened" for e in self.events))

        # Archiving target retires all open alerts cleanly
        archived = sample_target("h/svc", archived=True)
        self.evaluator.poll_once(self.fleet([archived], {}), 325.0)
        self.assertEqual(self.engine.open, {})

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

                # Query status API
                status_url = f"http://127.0.0.1:{daemon.status_port}"
                with urllib.request.urlopen(f"{status_url}/api/alerts", timeout=3) as resp:
                    alerts_data = json.loads(resp.read().decode())
                self.assertEqual(len(alerts_data["open"]), 1)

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


if __name__ == "__main__":
    unittest.main()
