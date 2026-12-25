"""Standalone Triangulator alerting daemon and local status/control HTTP API."""
import http.server
import json
import logging
import threading
import time
import urllib.request
from pathlib import Path

from .delivery import Delivery
from .engine import AlertEngine
from .log import AlertLog
from .monitor import FleetAlertEvaluator
from .settings import SETTINGS_FILE, describe_settings, merge_settings, save_settings


class AlertDaemon:
    """Polls collector /api/fleet, evaluates alerts, delivers notifications, and serves local status."""

    def __init__(self, config, poll_secs=2.0, status_port=None):
        self.config = config
        self.poll_secs = max(0.1, float(poll_secs))
        self.lock = threading.Lock()
        self.log = AlertLog(config["data_dir"])
        self.saved_overrides = (Path(config["data_dir"]) / SETTINGS_FILE).exists()
        self.last_poll_ts = None
        self.last_poll_error = None
        self.last_eval_error = None
        self._stop = threading.Event()
        self._thread = None
        self._server = None
        self._http_thread = None
        self.status_port = status_port
        self.delivery = Delivery(config, health_check=self.is_healthy)
        self.engine = AlertEngine(config["alerts"], self.log, self.delivery.submit, time.time())
        self.evaluator = FleetAlertEvaluator(
            self.engine, config["alerts"], dashboard_url=config["collector_url"],
        )

    def is_healthy(self):
        """True only while the poller is running and evaluating without internal errors."""
        with self.lock:
            if self.last_eval_error is not None:
                return False
            if self._thread is not None and not self._thread.is_alive():
                return False
            return True

    def fetch_fleet(self):
        url = f"{self.config['collector_url']}/api/fleet"
        with urllib.request.urlopen(url, timeout=5) as response:
            return json.loads(response.read().decode("utf-8"))

    def poll_once(self, now=None):
        now = time.time() if now is None else float(now)
        try:
            fleet = self.fetch_fleet()
        except Exception as exc:
            with self.lock:
                self.last_poll_ts = now
                self.last_poll_error = str(exc)
                try:
                    self.evaluator.on_collector_error(str(exc), now)
                    self.last_eval_error = None
                except Exception as eval_exc:
                    self.last_eval_error = str(eval_exc)
                    logging.exception("Alert evaluation failed during collector error handling")
            return False
        try:
            with self.lock:
                self.last_poll_ts = now
                self.last_poll_error = None
                self.evaluator.poll_once(fleet, now)
                self.last_eval_error = None
            return True
        except Exception as exc:
            with self.lock:
                self.last_poll_ts = now
                self.last_eval_error = str(exc)
            logging.exception("Alert poll evaluation failed")
            return False

    def _run_loop(self):
        while not self._stop.is_set():
            try:
                self.poll_once()
            except Exception as exc:
                with self.lock:
                    self.last_eval_error = str(exc)
                logging.exception("Unexpected error in alert poller loop")
            self._stop.wait(self.poll_secs)

    def _start_http(self, port):
        daemon = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def _send(self, code, payload):
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _allowed_hosts(self):
                bound = daemon.status_port
                return {f"127.0.0.1:{bound}", f"localhost:{bound}"}

            def _check_origin_and_host(self):
                host = (self.headers.get("Host") or "").strip().lower()
                if host not in self._allowed_hosts():
                    self._send(403, {"error": "Disallowed Host header"})
                    return False
                origin = (self.headers.get("Origin") or "").strip().lower()
                if origin:
                    allowed_origins = {f"http://{h}" for h in self._allowed_hosts()}
                    if origin not in allowed_origins:
                        self._send(403, {"error": "Disallowed Origin header"})
                        return False
                return True

            def _read_json(self):
                if not self._check_origin_and_host():
                    return None
                if self.headers.get("X-Triangulator") != "1":
                    self._send(403, {"error": "Missing X-Triangulator: 1 header"})
                    return None
                length = int(self.headers.get("Content-Length") or "0")
                if length <= 0 or length > 65536:
                    self._send(400, {"error": "Invalid JSON body size"})
                    return None
                try:
                    return json.loads(self.rfile.read(length).decode("utf-8"))
                except Exception:
                    self._send(400, {"error": "Invalid JSON"})
                    return None

            def do_GET(self):
                if not self._check_origin_and_host():
                    return
                if self.path == "/api/alerts":
                    now = time.time()
                    with daemon.lock:
                        open_list = [
                            {**ev, "acknowledged": key in daemon.engine.acks,
                             "ack": daemon.engine.acks.get(key)}
                            for key, ev in daemon.engine.open.items()
                        ]
                        payload = {
                            "open": open_list,
                            "recent": list(daemon.engine.recent)[-100:],
                            "silences": daemon.engine.active_silences(now),
                            "healthy": daemon.last_eval_error is None
                            and (daemon._thread is None or daemon._thread.is_alive()),
                            "collector_ok": daemon.last_poll_error is None,
                            "last_poll_ts": daemon.last_poll_ts,
                            "last_poll_error": daemon.last_poll_error,
                            "last_eval_error": daemon.last_eval_error,
                            "delivery": {
                                "failures": daemon.delivery.failures,
                                "dropped": daemon.delivery.dropped,
                                "last_error": daemon.delivery.last_error,
                                "last_success_ts": daemon.delivery.last_success_ts,
                            },
                        }
                    self._send(200, payload)
                    return
                if self.path == "/api/alert-settings":
                    with daemon.lock:
                        payload = describe_settings(
                            daemon.config["alerts"],
                            daemon.config["alert_defaults"],
                            daemon.saved_overrides,
                        )
                    self._send(200, payload)
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                body = self._read_json()
                if body is None:
                    return
                now = time.time()
                if self.path == "/api/alerts/ack":
                    try:
                        rule = body.get("rule")
                        group = body.get("group")
                        tid = int(body.get("tid", 0))
                        if not isinstance(rule, str) or not isinstance(group, str):
                            raise ValueError("rule and group must be strings")
                        key = (rule, group, tid)
                    except (TypeError, ValueError) as exc:
                        self._send(400, {"error": str(exc)})
                        return
                    with daemon.lock:
                        ok = daemon.engine.acknowledge(
                            key, now, by=str(body.get("by") or ""), note=str(body.get("note") or ""),
                        )
                    self._send(200 if ok else 404, {"acknowledged": ok})
                    return
                if self.path == "/api/alerts/silences":
                    try:
                        starts = float(body.get("starts_at", now))
                        ends = float(body["ends_at"])
                        with daemon.lock:
                            sid = daemon.engine.add_silence(
                                str(body.get("target") or "*"),
                                str(body.get("rule") or "*"),
                                starts, ends, reason=str(body.get("reason") or ""),
                            )
                    except (KeyError, TypeError, ValueError) as exc:
                        self._send(400, {"error": str(exc)})
                        return
                    self._send(200, {"id": sid})
                    return
                if self.path == "/api/alert-settings":
                    try:
                        with daemon.lock:
                            merged = merge_settings(daemon.config["alerts"], body)
                            save_settings(daemon.config["data_dir"], merged)
                            daemon.config["alerts"].clear()
                            daemon.config["alerts"].update(merged)
                            daemon.engine.close_disabled(now)
                            daemon.saved_overrides = True
                            payload = describe_settings(
                                daemon.config["alerts"],
                                daemon.config["alert_defaults"],
                                True,
                            )
                    except ValueError as exc:
                        self._send(400, {"error": str(exc)})
                        return
                    self._send(200, payload)
                    return
                self._send(404, {"error": "not found"})

            def do_DELETE(self):
                if not self._check_origin_and_host():
                    return
                if self.headers.get("X-Triangulator") != "1":
                    self._send(403, {"error": "Missing X-Triangulator: 1 header"})
                    return
                if self.path.startswith("/api/alerts/silences/"):
                    sid = self.path.split("/")[-1]
                    with daemon.lock:
                        removed = daemon.engine.remove_silence(sid)
                    self._send(200 if removed else 404, {"removed": removed})
                    return
                self._send(404, {"error": "not found"})

            def log_message(self, *_):
                pass

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.status_port = self._server.server_port
        self._http_thread = threading.Thread(
            target=self._server.serve_forever, name="alert-status-http", daemon=True,
        )
        self._http_thread.start()

    def start(self):
        if self.status_port is not None:
            self._start_http(self.status_port)
        self._thread = threading.Thread(target=self._run_loop, name="alert-poller", daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            if self._http_thread is not None:
                self._http_thread.join(timeout=2)
        self.delivery.close(drain_timeout=5.0)
        logging.info("AlertDaemon stopped cleanly")
