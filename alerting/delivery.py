import datetime as dt
import email.message
import json
import logging
import os
import queue
import smtplib
import ssl
import threading
import time
import urllib.request


class Delivery:
    def __init__(self, config, health_check=None):
        self.config = config
        self.health_check = health_check
        self.queue = queue.Queue(maxsize=1000)
        self.draining = threading.Event()
        self.stopped = threading.Event()
        self.failures = 0
        self.dropped = 0
        self.last_error = None
        self.last_success_ts = None
        self.thread = threading.Thread(target=self.run, name="alert-delivery", daemon=True)
        self.thread.start()

    def submit(self, event):
        try:
            self.queue.put_nowait(dict(event))
        except queue.Full:
            self.dropped += 1
            logging.error("Alert delivery queue full; event retained in SQLite")

    def post(self, url, event=None):
        body = json.dumps(event).encode() if event is not None else None
        request = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=5) as response:
            response.read(1024)

    def email(self, config, event):
        message = email.message.EmailMessage()
        message["From"] = config["from"]
        recipients = config["to"]
        message["To"] = ", ".join(recipients) if isinstance(recipients, list) else recipients
        message["Subject"] = (
            f"[Triangulator {event['severity'].upper()}] "
            f"{event['status']}: {event['rule']} ({event['name']})"
        )
        when = dt.datetime.fromtimestamp(event["ts"], dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        lines = [
            f"Status:   {event['status']}",
            f"Severity: {event['severity']}",
            f"Rule:     {event['rule']}",
            f"Target:   {event.get('target', event['group'])}",
            f"Subject:  {event['name']} (TID {event['tid']})",
            f"Time:     {when}",
            "",
            event["detail"],
        ]
        if event.get("dashboard_url"):
            lines.extend(["", f"Dashboard: {event['dashboard_url']}"])
        message.set_content("\n".join(lines) + "\n")
        with smtplib.SMTP(config["host"], config.get("port", 587), timeout=5) as client:
            if config.get("starttls", True):
                client.starttls(context=ssl.create_default_context())
            if config.get("username"):
                client.login(config["username"], os.environ[config.get("password_env", "TRIANGULATOR_SMTP_PASSWORD")])
            client.send_message(message)

    def run(self):
        next_ping = 0.0
        while not self.stopped.is_set():
            if not self.draining.is_set() and self.config.get("deadman_url") and time.monotonic() >= next_ping:
                healthy = True
                if self.health_check is not None:
                    try:
                        healthy = bool(self.health_check())
                    except Exception:
                        healthy = False
                if healthy:
                    try:
                        self.post(self.config["deadman_url"])
                        self.last_success_ts = time.time()
                    except Exception as exc:
                        self.failures += 1
                        self.last_error = str(exc)
                        logging.exception("Dead-man heartbeat failed")
                next_ping = time.monotonic() + 60
            try:
                event = self.queue.get(timeout=0.1 if self.draining.is_set() else 0.5)
            except queue.Empty:
                if self.draining.is_set():
                    break
                continue
            alerts = self.config["alerts"]
            channels = []
            if alerts.get("webhook_url"):
                channels.append(lambda: self.post(alerts["webhook_url"], event))
            if alerts.get("smtp"):
                channels.append(lambda: self.email(alerts["smtp"], event))
            for send in channels:
                for attempt in range(3):
                    try:
                        send()
                        self.last_success_ts = time.time()
                        break
                    except Exception as exc:
                        self.failures += 1
                        self.last_error = str(exc)
                        logging.exception("Alert delivery failed (attempt %d/3)", attempt + 1)
                        if self.stopped.wait(min(2 ** attempt, 4)):
                            break
            self.queue.task_done()

    def close(self, drain_timeout=5.0):
        # Allow queued events to finish draining up to drain_timeout before forcing stop.
        self.draining.set()
        deadline = time.monotonic() + max(0.0, float(drain_timeout))
        while self.thread.is_alive() and time.monotonic() < deadline:
            if self.queue.unfinished_tasks == 0:
                break
            time.sleep(0.02)
        self.stopped.set()
        self.thread.join(timeout=6)
