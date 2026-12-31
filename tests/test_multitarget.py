"""Check target routing and API isolation with real UDP and HTTP sockets."""

import itertools
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

from wire import (HEADER, RECORD, EXIT_HEADER, EXIT_LINES, EXIT_LINE_SIZE, RESOURCE_HEADER,
                  RESOURCE_SUMMARY, SUMMARY_FIELDS, UNAVAILABLE)

ROOT = Path(__file__).resolve().parents[1]
ANNOUNCE = struct.Struct("<4sBB2xQIIQQQII32s64s")


def announce(session, target, host="host-a", pid=123):
    return ANNOUNCE.pack(b"TTGT", 1, 0, session, pid, 5000,
                         1 if pid else 0, 1_000_000, 1_000_000_000,
                         5000, 0, target.encode(), host.encode())


def tick(session, pid=123, sequence=0, interval=200):
    now = time.time_ns()
    header = HEADER.pack(b"TMON", 2, 0 if pid else 1, 0, 1, session,
                         sequence, 1 if pid else 0, time.monotonic_ns(), now, interval, pid)
    record = RECORD.pack(pid, ord("S"), 0, 0, sequence, 0, 0, sequence,
                         0, 0, 0, f"target-{pid}".encode(), b"nanosleep") if pid else b""
    return header + record


RESOURCE_SOCKETS = 2
ESTABLISHED = 1
PEER_PROCESS_FLAG = 16
# resource_wire.hpp Socket (176 bytes): ports, queues, and optional peer_pid/peer_comm.
SOCKET = struct.Struct("<BBHIQ16s16sHHII92xI16s4x")
# process_wire.hpp Packet: the fields up to cap_effective, then the zeroed text.
PROCESS = struct.Struct("<4sBBBBQQQQQIIIIIIQiB3x384s160s160s48s")


def tcp_sample(session, pid, local, remote, sequence=0, peer_process=None):
    """The two datagrams of a resource sample with one TCP connection."""
    clocks = time.monotonic_ns(), time.time_ns()

    def header(kind, part, count):
        return RESOURCE_HEADER.pack(b"TRES", 2, kind, part, 2, session, sequence, count,
                                    *clocks, 2000, pid, 1_000_000, 0)

    summary = struct.pack(f"<{len(SUMMARY_FIELDS)}Q", *[UNAVAILABLE] * len(SUMMARY_FIELDS))
    flags = PEER_PROCESS_FLAG if peer_process else 0
    peer_pid, peer_comm = (peer_process[0], peer_process[1].encode()[:15]) if peer_process else (0, b"")
    row = SOCKET.pack(1, ESTABLISHED, flags, 5, 7000 + pid, socket.inet_aton(local[0]),
                      socket.inet_aton(remote[0]), local[1], remote[1], 0, 0,
                      peer_pid, peer_comm)
    return (header(RESOURCE_SUMMARY, 0, len(SUMMARY_FIELDS)) + summary + bytes(128),
            header(RESOURCE_SOCKETS, 1, 1) + row)


def process_info(session, pid, parent):
    unknown = 2**32 - 1
    return PROCESS.pack(b"TPIN", 1, 0, 0, 0, session, time.monotonic_ns(), time.time_ns(),
                        1_000_000, 0, pid, parent, unknown, unknown, unknown, unknown,
                        0, 0, 0, b"app", b"/app", b"/", b"0")


class CollectorCase(unittest.TestCase):
    # Settings the subclasses below change.
    SAMPLER_IPS = 'sampler_ips=["127.0.0.1","127.0.0.2"]\n'
    MAX_TARGETS = 4
    EXTRA_CONFIG = ""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        with socket.socket() as http, socket.socket(type=socket.SOCK_DGRAM) as udp:
            http.bind(("127.0.0.1", 0))
            udp.bind(("127.0.0.1", 0))
            self.port = http.getsockname()[1]
            self.udp_port = udp.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        config = self.directory / "collector.toml"
        self.config = config
        config.write_text(f'udp_host="127.0.0.1"\nudp_port={self.udp_port}\n'
                          f'http_port={self.port}\ndata_dir="{self.directory}/data"\n'
                          f'max_targets={self.MAX_TARGETS}\nmax_live_samples=10000\n'
                          'replay_interval_s=0.5\n' + self.SAMPLER_IPS + self.EXTRA_CONFIG)
        self.config = config
        self.addCleanup(self.stop)
        self.sender = socket.socket(type=socket.SOCK_DGRAM)
        self.addCleanup(self.sender.close)
        self.start()

    def start(self):
        self.process = subprocess.Popen([ROOT / "build/triangulator-collector", self.config],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(lambda: self.fetch("/api/targets")["targets"] == [])

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
        _, stderr = self.process.communicate(timeout=10)
        self.assertEqual(self.process.returncode, 0, stderr.decode())

    def restart(self):
        self.stop()
        self.start()

    def replay_targets(self, directory):
        """The target key of every frame recorded in a replay directory."""
        keys = set()
        for path in directory.glob("*.sqlite3"):
            with sqlite3.connect(path) as database:
                rows = database.execute("SELECT snapshot FROM process_snapshot").fetchall()
            keys.update(json.loads(row[0])["target"] for row in rows)
        return keys

    def replay_bounds(self, target):
        """The replay bounds of a target once it has a recorded frame.

        The recording file exists before its first frame is committed."""
        path = f"/api/replay?target={target}"
        self.wait_for(lambda: self.fetch(path)["last"] is not None)
        return self.fetch(path)

    def fetch(self, path):
        with urllib.request.urlopen(self.base + path, timeout=2) as response:
            return json.load(response)

    def send(self, data):
        self.sender.sendto(data, ("127.0.0.1", self.udp_port))

    def wait_for(self, condition):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                if condition():
                    return
            except (OSError, KeyError, sqlite3.Error):
                pass
            self.assertIsNone(self.process.poll(), "collector exited")
            time.sleep(0.03)
        self.fail("collector condition did not become true")

    def post(self, path, body, revision):
        request = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
            headers={"X-Triangulator": "1", "Content-Type": "application/json", "If-Match": '"' + revision + '"'})
        try:
            response = urllib.request.urlopen(request, timeout=3)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def targets(self):
        return {target["key"] for target in self.fetch("/api/targets")["targets"]}


class MultiTargetCollectorTests(CollectorCase):
    def test_release_cannot_remove_a_new_session_or_reappear_from_delayed_data(self):
        def release(session):
            packet = bytearray(announce(session, "worker"))
            packet[6] = 1 | 4
            return packet
        self.send(announce(101, "worker"))
        self.send(tick(101))
        self.wait_for(lambda: "host-a/worker" in self.targets())
        self.send(announce(202, "worker"))
        self.send(tick(202))
        self.wait_for(lambda: self.fetch("/api/targets")["targets"][0]["session"] == "202")
        self.send(release(101))
        self.send(tick(101))
        time.sleep(0.2)
        self.assertEqual(self.fetch("/api/targets")["targets"][0]["session"], "202")
        self.send(release(202))
        self.wait_for(lambda: self.targets() == set())
        self.send(announce(202, "worker"))
        self.send(tick(202))
        time.sleep(0.2)
        self.assertEqual(self.targets(), set())

    def test_released_target_keeps_final_view_without_holding_capacity(self):
        # The overview and a fresh dashboard can inspect a released process.
        self.send(announce(101, "crashed"))
        self.send(tick(101))
        self.wait_for(lambda: "host-a/crashed" in self.targets())
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/crashed")["threads"])
        self.send(announce(102, "crashed", pid=0))
        self.send(tick(102, pid=0))
        self.send(EXIT_HEADER.pack(b"TEND", 2, 2, 0, 0, 123, 2, 1,
                                  time.time_ns(), 101, 102, b"crashed", 11, 1)
                  + bytes(EXIT_LINES * EXIT_LINE_SIZE))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/crashed").get("exit"))
        final = self.fetch("/api/live?target=host-a/crashed")
        self.assertEqual(final["exit"]["pid"], 123)
        packet = bytearray(announce(102, "crashed", pid=0))
        packet[6] = 1 | 4
        self.send(packet)
        self.wait_for(lambda: self.targets() == set())
        fleet = self.fetch("/api/fleet")
        retained = fleet["list"]["targets"][0]
        self.assertEqual(retained["key"], "host-a/crashed")
        self.assertTrue(retained["archived"])
        self.assertFalse(retained["local"])
        self.assertEqual(fleet["live"][retained["key"]], final)
        self.assertEqual(self.fetch("/api/live?target=host-a/crashed"), final)
        self.assertEqual(self.fetch("/api/last-target?target=host-a/crashed")["health"]["pid"], 123)
        for index in range(self.MAX_TARGETS):
            self.send(announce(200 + index, f"replacement-{index}"))
        self.wait_for(lambda: len(self.targets()) == self.MAX_TARGETS)
        self.assertEqual(self.fetch("/api/targets")["capacity_drops"], 0)
        self.send(packet)
        self.assertNotIn("host-a/crashed", self.targets())

    def test_remove_retained_target_preserves_storage_and_live_targets(self):
        # Removal is session-specific and leaves stored rows and live slots intact.
        path = "/api/targets/retained/remove"
        body = {"key": "host-a/crashed", "session": "102"}
        self.send(announce(101, "crashed"))
        self.send(tick(101))
        self.wait_for(lambda: "host-a/crashed" in self.targets())
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/crashed")["threads"])
        self.assertEqual(self.post(path, {**body, "session": "101"}, "")[0], 409)
        self.send(announce(102, "crashed", pid=0))
        self.send(tick(102, pid=0))
        self.send(EXIT_HEADER.pack(b"TEND", 2, 2, 0, 0, 123, 2, 1,
                                  time.time_ns(), 101, 102, b"crashed", 11, 1)
                  + bytes(EXIT_LINES * EXIT_LINE_SIZE))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/crashed").get("exit"))
        packet = bytearray(announce(102, "crashed", pid=0))
        packet[6] = 1 | 4
        self.send(packet)
        self.wait_for(lambda: not self.targets())
        self.send(announce(303, "live"))
        self.send(tick(303))
        self.wait_for(lambda: "host-a/live" in self.targets())
        request = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                         headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as denied:
            urllib.request.urlopen(request)
        with denied.exception as response:
            self.assertEqual(response.code, 403)
        for invalid in ({}, {**body, "session": "not-a-session"},
                        {**body, "session": "18446744073709551616"}):
            self.assertEqual(self.post(path, invalid, "")[0], 400)
        self.assertEqual(self.post(path, {**body, "session": "101"}, "")[0], 409)
        files = list((self.directory / "data").rglob("*.sqlite3"))
        self.assertTrue(files)
        self.assertEqual(self.post(path, body, "")[0], 200)
        self.assertEqual([t["key"] for t in self.fetch("/api/fleet")["list"]["targets"]],
                         ["host-a/live"])
        self.assertEqual(self.fetch("/api/live?target=host-a/live")["health"]["pid"], 123)
        time.sleep(0.7)
        self.assertEqual(len(self.fetch("/api/fleet")["list"]["targets"]), 1)
        self.assertEqual(self.post(path, body, "")[0], 409)
        self.assertTrue(all(file.exists() for file in files))
        rows = 0
        for file in files:
            with closing(sqlite3.connect(f"file:{file}?mode=ro", uri=True)) as database:
                if database.execute("SELECT name FROM sqlite_master WHERE name='process_exit'").fetchone():
                    rows += database.execute("SELECT count(*) FROM process_exit").fetchone()[0]
        self.assertGreater(rows, 0)
        self.fetch("/api/history?target=host-a/crashed&session=101&tid=123")

    def test_returning_key_replaces_retained_view(self):
        # A returning key has one tile, with its new process data.
        self.send(announce(101, "worker"))
        self.send(tick(101))
        self.wait_for(lambda: "host-a/worker" in self.targets())
        packet = bytearray(announce(101, "worker"))
        packet[6] = 1 | 4
        self.send(packet)
        self.wait_for(lambda: not self.targets())
        self.send(announce(202, "worker", pid=456))
        self.send(tick(202, pid=456))
        self.wait_for(lambda: "host-a/worker" in self.targets())
        fleet = self.fetch("/api/fleet")
        self.assertEqual(len(fleet["list"]["targets"]), 1)
        self.assertFalse(fleet["list"]["targets"][0].get("archived", False))
        self.assertEqual(fleet["live"]["host-a/worker"]["health"]["pid"], 456)
        stale = {"key": "host-a/worker", "session": "101"}
        self.assertEqual(self.post("/api/targets/retained/remove", stale, "")[0], 409)
        self.assertEqual(self.fetch("/api/live?target=host-a/worker")["health"]["pid"], 456)

    def test_remote_target_remove_refuses_claimed_local_hostname_and_mismatched_id(self):
        # Both peers are loopback here. A key/ID mismatch must fail before helper writes.
        self.send(announce(101, "worker"))
        self.wait_for(lambda: "host-a/worker" in self.targets())
        status, _ = self.post("/api/targets", {"action": "remove", "key": "host-a/worker", "id": "other"}, "")
        self.assertEqual(status, 409)
        status, _ = self.post("/api/targets", {"action": "remove", "key": "remote/worker", "id": "worker"}, "")
        self.assertEqual(status, 403)

    def test_interleaved_targets_reordered_announce_and_session_replacement(self):
        self.send(announce(101, "orders", pid=123))
        self.send(tick(101))
        self.send(tick(202, pid=456))  # Data arrives before its announcement.
        self.send(announce(202, "billing", pid=456))
        self.wait_for(lambda: len(self.fetch("/api/targets")["targets"]) == 2)
        for sequence in range(1, 8):
            self.send(tick(101, sequence=sequence))
            self.send(tick(202, pid=456, sequence=sequence))
            time.sleep(0.04)
        self.wait_for(lambda: len(self.fetch("/api/live?target=host-a/orders")["threads"]) == 1)
        with ThreadPoolExecutor(max_workers=8) as clients:
            paths = ["/api/live?target=host-a/" + target for target in ("orders", "billing") * 10]
            for path, view in zip(paths, clients.map(self.fetch, paths)):
                expected = 123 if path.endswith("orders") else 456
                self.assertEqual(view["health"]["pid"], expected)
                self.assertEqual([thread["tid"] for thread in view["threads"]], [expected])
        self.assertEqual(self.fetch("/api/live")["health"]["pid"], 456,
                         "the first key by host and id is the default")
        fleet = self.fetch("/api/fleet")
        self.assertEqual({target["key"] for target in fleet["list"]["targets"]},
                         set(fleet["live"]), "one live view for each listed target")
        self.assertEqual(fleet["live"]["host-a/orders"]["health"]["pid"], 123)
        self.assertEqual(fleet["live"]["host-a/billing"]["health"]["pid"], 456)
        for path in ("/api/live", "/api/last-target", "/api/memory-map",
                     "/api/history?start=0&end=1", "/api/resources",
                     "/api/replay"):
            with self.subTest(path=path):
                joiner = "&" if "?" in path else "?"
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.fetch(path + joiner + "target=host-a/missing")
                self.assertEqual(error.exception.code, 404)
                error.exception.close()
        # The dashboard page itself loads for a missing target, so the user
        # keeps the controls needed to leave it.
        with urllib.request.urlopen(self.base + "/?target=host-a/missing", timeout=2) as page:
            self.assertEqual(page.status, 200)
            self.assertIn(b"<html", page.read(2000).lower())
        # That page also shows the version, which make wrote to this file.
        self.assertEqual(self.fetch("/api/version?target=host-a/missing"),
                         {"version": (ROOT / "build/version").read_text().strip()})
        self.assertIn("targets", self.fetch("/api/targets?target=host-a/missing"))
        self.send(announce(303, "orders", pid=789))
        self.send(tick(303, pid=789))
        self.send(announce(101, "orders"))  # A delayed announce must not restore the old session.
        self.send(tick(101, sequence=99))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["health"]["pid"] == 789)
        self.assertEqual(self.fetch("/api/live?target=host-a/billing")["health"]["pid"], 456)
        self.wait_for(lambda: self.fetch("/api/replay?target=host-a/orders")["last"] is not None)
        bounds = self.fetch("/api/replay?target=host-a/orders")
        frame = self.fetch(f'/api/replay?target=host-a/orders&at={bounds["last"]}')["snapshot"]
        self.assertEqual(frame["target"], "host-a/orders")
        for path in (self.directory / "data").glob("*.sqlite3"):
            with sqlite3.connect(path) as database:
                rows = database.execute("SELECT session,host,target,pid FROM session_target").fetchall()
            self.assertIn(("202", "host-a", "billing", 456), rows)
            self.assertIn(("303", "host-a", "orders", 789), rows)

    def test_legacy_sampler_uses_default_and_sender_list_is_enforced(self):
        self.send(tick(111))
        self.wait_for(lambda: len(self.fetch("/api/targets")["targets"]) == 1)
        self.assertEqual(self.fetch("/api/targets")["targets"][0]["key"], "127.0.0.1/default")
        with socket.socket(type=socket.SOCK_DGRAM) as stranger:
            stranger.bind(("127.0.0.3", 0))
            stranger.sendto(announce(222, "unwanted"), ("127.0.0.1", self.udp_port))
        with socket.socket(type=socket.SOCK_DGRAM) as second:
            second.bind(("127.0.0.2", 0))
            second.sendto(announce(333, "gateway", host="host-b", pid=789),
                          ("127.0.0.1", self.udp_port))
            second.sendto(tick(333, pid=789), ("127.0.0.1", self.udp_port))
        self.wait_for(lambda: len(self.fetch("/api/targets")["targets"]) == 2)
        self.assertEqual(self.fetch("/api/live")["health"]["pid"], 123)
        self.assertEqual({target["host"] for target in self.fetch("/api/targets")["targets"]},
                         {"127.0.0.1", "host-b"})

    def test_lost_initial_announce_preserves_the_default_last_view(self):
        self.send(tick(111))
        self.wait_for(lambda: bool(self.fetch("/api/live").get("threads")))
        self.send(announce(222, "default", pid=0))
        self.send(tick(222, pid=0))
        self.wait_for(lambda: self.fetch("/api/live")["health"].get("target_absent"))
        self.assertEqual(self.fetch("/api/live")["health"]["last_target"]["session"], "111")
        self.assertEqual(len(self.fetch("/api/targets")["targets"]), 1)

    def restart(self, extra=""):
        self.stop()
        if extra:
            self.config.write_text(self.config.read_text() + extra)
        self.process = subprocess.Popen([ROOT / "build/triangulator-collector", self.config],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.wait_for(lambda: self.fetch("/api/targets")["targets"] == [])

    def send_pair(self):
        for session, name, pid in [(1001, "orders", 123), (1002, "billing", 456)]:
            self.send(announce(session, name, pid=pid))
            self.send(tick(session, pid=pid))
        self.wait_for(lambda: len(self.fetch("/api/targets")["targets"]) == 2)

    def test_watch_rules_are_isolated_and_survive_restart(self):
        self.send_pair()
        for name, prefix, wake in [("orders", "target-1", 1000), ("billing", "target-4", 2000)]:
            path = "/api/watches?target=host-a/" + name
            before = self.fetch(path)
            status, saved = self.post(path, {"rules": [{"prefix": prefix, "wake_ms": wake}]}, before["revision"])
            self.assertEqual(status, 200, saved)
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["threads"][0]["wake_ms"] == 1000)
        self.assertEqual(self.fetch("/api/live?target=host-a/billing")["threads"][0]["wake_ms"], 2000)
        self.assertEqual(len(list((self.directory / "data/watch-rules").glob("*.json"))), 2)
        self.restart()
        self.send_pair()
        orders = self.fetch("/api/watches?target=host-a/orders")
        billing = self.fetch("/api/watches?target=host-a/billing")
        self.assertEqual(orders["rules"], [{"prefix": "target-1", "wake_ms": 1000}])
        self.assertEqual(billing["rules"], [{"prefix": "target-4", "wake_ms": 2000}])
        self.assertEqual(self.post("/api/watches?target=host-a/orders", {"rules": []}, billing["revision"])[0], 409)
        self.assertEqual(self.post("/api/watches/reset?target=host-a/orders", {}, orders["revision"])[0], 200)
        self.assertEqual(self.fetch("/api/watches?target=host-a/billing")["rules"], billing["rules"])

    def test_replay_interval_can_be_disabled_for_one_target(self):
        self.restart('[[target]]\nhost="host-a"\nid="orders"\nreplay_interval_s=0\n')
        self.send_pair()
        self.wait_for(lambda: self.fetch("/api/replay?target=host-a/billing")["last"] is not None)
        self.assertEqual(self.fetch("/api/replay?target=host-a/orders")["interval_s"], 0)
        self.assertIsNone(self.fetch("/api/replay?target=host-a/orders")["last"])
        self.assertEqual(self.fetch("/api/live?target=host-a/orders")["recording_interval_s"], 0)
        self.assertEqual(self.fetch("/api/replay?target=host-a/billing")["interval_s"], 0.5)

    def test_lost_announce_applies_the_renamed_targets_replay_interval(self):
        # The first TTGT is lost, so a provisional 127.0.0.1/default slot
        # starts recording at the global interval. The next TTGT names it
        # host-a/orders, whose override disables recording: no frame of the
        # renamed target may be recorded anywhere.
        self.restart('[[target]]\nhost="host-a"\nid="orders"\nreplay_interval_s=0\n')
        replay = self.directory / "data" / "replay"
        self.send(tick(101))
        self.wait_for(lambda: any(replay.glob("*.sqlite3")))
        self.send(announce(101, "orders"))
        for sequence in range(1, 6):
            self.send(tick(101, sequence=sequence))
            time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"host-a/orders"})
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["recording_interval_s"] == 0)
        bounds = self.fetch("/api/replay?target=host-a/orders")
        self.assertEqual(bounds["interval_s"], 0)
        self.assertIsNone(bounds["last"])
        orders = self.directory / "data" / "targets" / b"host-a/orders".hex() / "replay"
        self.assertEqual(self.replay_targets(orders), set())
        self.assertNotIn("host-a/orders", self.replay_targets(replay))

    def test_reordered_slot_reuse_keeps_the_last_view_identity(self):
        self.send(announce(111, "orders", pid=123))
        self.send(tick(111))
        self.wait_for(lambda: bool(self.fetch("/api/live?target=host-a/orders").get("threads")))
        self.send(tick(333, pid=0))
        self.send(announce(333, "orders", pid=0))
        self.send(tick(999, pid=789))
        self.send(announce(999, "gateway", pid=789))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["health"].get("target_absent"))
        final = self.fetch("/api/last-target?target=host-a/orders")
        self.assertEqual(final["health"]["pid"], 123)
        self.assertEqual(final["health"]["session"], "111")
        self.assertEqual(self.fetch("/api/live?target=host-a/orders")["health"]["last_target"]["session"], "111")

    def test_zero_legacy_session_and_allowed_sender_address_change(self):
        self.send(tick(0))
        self.wait_for(lambda: self.fetch("/api/live").get("health", {}).get("session") == "0")
        self.send(announce(111, "orders"))
        self.send(tick(111))
        self.wait_for(lambda: any(target["id"] == "orders" for target in self.fetch("/api/targets")["targets"]))
        with socket.socket(type=socket.SOCK_DGRAM) as second:
            second.bind(("127.0.0.2", 0))
            second.sendto(announce(222, "orders", pid=456), ("127.0.0.1", self.udp_port))
            second.sendto(tick(222, pid=456), ("127.0.0.1", self.udp_port))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["health"]["pid"] == 456)

    def test_capacity_and_bad_announcements_are_counted(self):
        for session in range(1, 6):
            self.send(announce(session, f"target-{session}"))
        self.send(announce(9, "../invalid"))
        self.wait_for(lambda: self.fetch("/api/targets").get("capacity_drops", 0) == 1)
        description = self.fetch("/api/targets")
        self.assertEqual(len(description["targets"]), 4)
        self.assertEqual(description["bad_packets"], 1)

    def test_sessions_heard_before_announcements_both_recover(self):
        # A restarted collector hears both ticks before either announcement.
        self.send(tick(101))
        self.send(tick(202, pid=456))
        self.send(announce(101, "orders"))
        self.send(announce(202, "billing", pid=456))
        self.wait_for(lambda: self.targets() == {"host-a/orders", "host-a/billing"})
        self.send(tick(101, sequence=1))
        self.send(tick(202, pid=456, sequence=1))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/orders")["health"]["pid"] == 123)
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/billing")["health"]["pid"] == 456)

    def test_restarted_collector_rebinds_default_and_second_target(self):
        # The default announcement comes first, while the provisional default
        # slot holds the second target's session.
        self.send(tick(101))
        self.send(tick(202, pid=456))
        self.send(tick(101, sequence=1))
        self.send(announce(101, "default"))
        self.send(announce(202, "b", pid=456))
        self.wait_for(lambda: self.targets() == {"host-a/default", "host-a/b"})
        self.send(tick(101, sequence=2))
        self.send(tick(202, pid=456, sequence=2))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/default")["health"]["pid"] == 123)
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/b")["health"]["pid"] == 456)
        statuses = {target["key"]: (target["pid"], target["status"])
                    for target in self.fetch("/api/targets")["targets"]}
        self.assertEqual(statuses, {"host-a/default": (123, "live"), "host-a/b": (456, "live")})

    def test_reused_slot_forgets_its_announced_identity(self):
        self.send(announce(101, "orders"))
        self.send(tick(101))
        self.send(tick(303, pid=789))
        self.send(announce(303, "orders", pid=789))  # Deactivates the first slot.
        self.wait_for(lambda: self.targets() == {"host-a/orders"})
        with socket.socket(type=socket.SOCK_DGRAM) as legacy:
            legacy.bind(("127.0.0.2", 0))
            legacy.sendto(tick(404, pid=321), ("127.0.0.1", self.udp_port))
        self.wait_for(lambda: self.targets() == {"host-a/orders", "127.0.0.2/default"})

    def test_legacy_samplers_record_replay_separately(self):
        with socket.socket(type=socket.SOCK_DGRAM) as other:
            other.bind(("127.0.0.2", 0))
            for sequence in range(3):
                self.send(tick(111, pid=123, sequence=sequence))
                other.sendto(tick(222, pid=456, sequence=sequence), ("127.0.0.1", self.udp_port))
                time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"127.0.0.1/default", "127.0.0.2/default"})
        for key, pid in (("127.0.0.1/default", 123), ("127.0.0.2/default", 456)):
            self.wait_for(lambda: self.fetch(f"/api/replay?target={key}")["last"] is not None)
            bounds = self.fetch(f"/api/replay?target={key}")
            frame = self.fetch(f'/api/replay?target={key}&at={bounds["last"]}')["snapshot"]
            self.assertEqual(frame["health"]["pid"], pid)

    def test_legacy_recording_owner_ignores_arrival_order(self):
        # 127.0.0.1 is the smallest allowed address, so its recordings stay in
        # data_dir/replay whichever sender arrives first.
        with socket.socket(type=socket.SOCK_DGRAM) as other:
            other.bind(("127.0.0.2", 0))
            for sequence in range(3):
                other.sendto(tick(222, pid=456, sequence=sequence), ("127.0.0.1", self.udp_port))
                time.sleep(0.2)
                self.send(tick(111, pid=123, sequence=sequence))
                time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"127.0.0.1/default", "127.0.0.2/default"})
        replay = self.directory / "data" / "replay"
        self.wait_for(lambda: replay.is_dir() and any(replay.iterdir()))
        key = b"127.0.0.2/default".hex()
        self.wait_for(lambda: (self.directory / "data" / "targets" / key / "replay").is_dir())
        self.assertFalse((self.directory / "data" / "targets" / b"127.0.0.1/default".hex()).exists())
        bounds = self.replay_bounds("127.0.0.1/default")
        frame = self.fetch(f'/api/replay?target=127.0.0.1/default&at={bounds["last"]}')["snapshot"]
        self.assertEqual(frame["health"]["pid"], 123)

    def test_upgraded_legacy_sampler_keeps_its_replay_directory(self):
        # An upgraded sampler with an unchanged config announces "default"
        # under its host name instead of its address. Its recordings stay in
        # data_dir/replay, and a sender that is not the legacy owner does not
        # take them over.
        with socket.socket(type=socket.SOCK_DGRAM) as other:
            other.bind(("127.0.0.2", 0))
            other.sendto(announce(222, "default", host="host-b", pid=456),
                         ("127.0.0.1", self.udp_port))
            self.send(announce(111, "default", host="host-a"))
            for sequence in range(3):
                self.send(tick(111, sequence=sequence))
                other.sendto(tick(222, pid=456, sequence=sequence),
                             ("127.0.0.1", self.udp_port))
                time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"host-a/default", "host-b/default"})
        replay = self.directory / "data" / "replay"
        self.wait_for(lambda: replay.is_dir() and any(replay.iterdir()))
        self.wait_for(lambda: (self.directory / "data" / "targets" /
                               b"host-b/default".hex() / "replay").is_dir())
        self.assertFalse((self.directory / "data" / "targets" / b"host-a/default".hex()).exists())
        bounds = self.replay_bounds("host-a/default")
        frame = self.fetch(f'/api/replay?target=host-a/default&at={bounds["last"]}')["snapshot"]
        self.assertEqual(frame["health"]["pid"], 123)

    def test_delayed_announce_moves_the_provisional_owner_out_of_the_legacy_directory(self):
        # A tick arrives before its TTGT and a refresh starts a recorder for
        # "127.0.0.1/default" in data_dir/replay. The TTGT then names it
        # "billing", and another session announces "default". Only the
        # default target may record into data_dir/replay from then on.
        replay = self.directory / "data" / "replay"
        self.send(tick(101))
        self.wait_for(lambda: any(replay.glob("*.sqlite3")))
        self.send(announce(101, "billing"))
        self.send(announce(202, "default", pid=456))
        for sequence in range(1, 6):
            self.send(tick(101, sequence=sequence))
            self.send(tick(202, pid=456, sequence=sequence))
            time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"host-a/billing", "host-a/default"})
        billing = self.directory / "data" / "targets" / b"host-a/billing".hex() / "replay"
        self.wait_for(lambda: self.replay_targets(billing) == {"host-a/billing"})
        self.wait_for(lambda: "host-a/default" in self.replay_targets(replay))
        self.assertEqual(self.replay_targets(replay) - {"127.0.0.1/default"}, {"host-a/default"})

    def test_restart_with_reversed_arrival_keeps_the_legacy_owner(self):
        replay = self.directory / "data" / "replay"
        other = self.directory / "data" / "targets" / b"host-b/default".hex() / "replay"
        with socket.socket(type=socket.SOCK_DGRAM) as second:
            second.bind(("127.0.0.2", 0))
            for order in ("ab", "ba"):
                for name in order:
                    if name == "a":
                        self.send(announce(101, "default", host="host-a"))
                        self.send(tick(101))
                    else:
                        second.sendto(announce(202, "default", host="host-b", pid=456),
                                      ("127.0.0.1", self.udp_port))
                        second.sendto(tick(202, pid=456), ("127.0.0.1", self.udp_port))
                    time.sleep(0.7)
                self.wait_for(lambda: self.targets() == {"host-a/default", "host-b/default"})
                self.wait_for(lambda: self.replay_targets(other) == {"host-b/default"})
                self.wait_for(lambda: self.replay_targets(replay) == {"host-a/default"})
                if order == "ab":
                    self.restart()
        self.assertEqual(self.replay_targets(replay), {"host-a/default"})

    def test_restarted_collector_serves_history_of_a_target_not_yet_registered(self):
        # host-b/default first owns data_dir/replay. host-a/default then
        # arrives from the same sender and takes it over, so host-b records
        # into its target directory. After a restart no sampler registers,
        # but host-b's history before and after the change stays readable.
        replay = self.directory / "data" / "replay"
        own = self.directory / "data" / "targets" / b"host-b/default".hex() / "replay"
        self.send(announce(202, "default", host="host-b", pid=456))
        for sequence in range(4):
            self.send(tick(202, pid=456, sequence=sequence))
            time.sleep(0.2)
        self.wait_for(lambda: self.replay_targets(replay) == {"host-b/default"})
        self.send(announce(101, "default", host="host-a"))
        for sequence in range(4, 8):
            self.send(tick(101, sequence=sequence))
            self.send(tick(202, pid=456, sequence=sequence))
            time.sleep(0.2)
        for sequence in range(8, 12):  # Only host-b records for a while.
            self.send(tick(202, pid=456, sequence=sequence))
            time.sleep(0.2)
        self.wait_for(lambda: self.replay_targets(own) == {"host-b/default"})
        # host-a keeps running after host-b stops, so its frames are the newest.
        for sequence in range(8, 28):
            self.send(tick(101, sequence=sequence))
            time.sleep(0.2)
        self.restart()
        self.assertEqual(self.targets(), set())

        def all_frames(directory):
            frames = []
            for path in directory.glob("*.sqlite3"):
                with sqlite3.connect(path) as database:
                    frames += [(ts, json.loads(snapshot)) for ts, snapshot in
                               database.execute("SELECT ts,snapshot FROM process_snapshot")]
            return frames

        def recorded(directory):
            return [ts for ts, snapshot in all_frames(directory)
                    if snapshot["target"] == "host-b/default"]
        after = self.fetch("/api/replay?target=host-b/default")
        self.assertEqual(after["first"], min(recorded(replay)), "the earlier part is kept")
        self.assertEqual(after["last"], max(recorded(own)), "the later part is kept")
        newest_a = max(ts for ts, snapshot in all_frames(replay)
                       if snapshot["target"] == "host-a/default")
        self.assertGreater(newest_a, after["last"], "host-a recorded the newest frame")
        for at in (after["first"], after["last"], newest_a):
            frame = self.fetch(f"/api/replay?target=host-b/default&at={at}")["snapshot"]
            self.assertEqual(frame["target"], "host-b/default")
        nxt = self.fetch(f"/api/replay?target=host-b/default&at={after['last']}&direction=next")
        self.assertIsNone(nxt["snapshot"], "host-a frames are not host-b's next frame")
        rows = self.fetch("/api/history?target=host-b/default&session=202&tid=456"
                          f"&start={time.time() - 600}&end={time.time()}")["rows"]
        self.assertIsInstance(rows, list)
        self.assertIn("rows", self.fetch("/api/resources?target=host-b/default"))
        for key in ("host-x/default", "host-b/other", "no-slash"):
            with self.subTest(key=key), self.assertRaises(urllib.error.HTTPError) as error:
                self.fetch(f"/api/replay?target={key}")
            self.assertEqual(error.exception.code, 404)
            error.exception.close()

    def test_replaced_session_keeps_its_target_mapping(self):
        self.send(announce(101, "orders"))
        self.send(tick(101))
        self.send(announce(202, "orders", pid=456))  # Replaces 101 before a refresh.
        self.send(tick(202, pid=456))

        def mapped():
            for path in (self.directory / "data").glob("*.sqlite3"):
                with sqlite3.connect(path) as database:
                    rows = database.execute("SELECT session,target FROM session_target").fetchall()
                if ("101", "orders") in rows:
                    return True
            return False
        self.wait_for(mapped)

class SocketPeerTests(CollectorCase):
    EXTRA_CONFIG = '[endpoints]\n"10.0.0.9:5432" = "orders-db"\n'

    def test_live_view_names_the_peer_and_the_parent_target(self):
        """The refresh loop joins sockets and parents across targets."""
        orders, billing = ("10.0.0.1", 41000), ("10.0.0.2", 8080)
        self.send(announce(101, "orders", pid=123))
        self.send(announce(202, "billing", pid=456))
        self.send(announce(303, "report", pid=789))
        ticks = itertools.count()

        def tick_all():
            # A view is rebuilt on new data, so tick like a real sampler does.
            sequence = next(ticks)
            for session, pid in ((101, 123), (202, 456), (303, 789)):
                self.send(tick(session, pid=pid, sequence=sequence))

        tick_all()
        for packet in (*tcp_sample(101, 123, orders, billing),
                       *tcp_sample(202, 456, billing, orders),
                       *tcp_sample(303, 789, ("10.0.0.3", 41001), ("10.0.0.9", 5432),
                                   peer_process=(9001, "postgres")),
                       process_info(202, 456, parent=123)):
            self.send(packet)

        def view(target):
            return self.fetch(f"/api/live?target=host-a/{target}")

        def peer(target):
            tick_all()
            top = view(target)["resources"]["sockets"]["top"]
            return top[0].get("counterparty") if top else None

        self.wait_for(lambda: peer("orders") and peer("billing") and peer("report"))
        self.assertEqual(peer("orders"), {"kind": "target", "key": "host-a/billing", "host": "host-a",
                                          "id": "billing", "pid": 456, "match": "connection"})
        self.assertEqual(peer("billing")["key"], "host-a/orders")
        self.assertEqual(peer("report"), {"kind": "label", "label": "orders-db"})
        self.assertEqual(view("report")["resources"]["sockets"]["top"][0].get("peer_process"),
                         {"pid": 9001, "name": "postgres"})
        self.wait_for(lambda: tick_all() or view("billing")["process"]["parent_target"])
        self.assertEqual(view("billing")["process"]["parent_target"],
                         {"key": "host-a/orders", "host": "host-a", "id": "orders", "pid": 123})


class UnsortedSenderListTests(CollectorCase):
    # The first entry is not the smallest address. The legacy owner is the
    # default target of 127.0.0.1, with the smallest host name behind it.
    SAMPLER_IPS = 'sampler_ips=["127.0.0.2","127.0.0.1"]\n'

    def test_legacy_watch_file_and_replay_follow_the_legacy_owner(self):
        with socket.socket(type=socket.SOCK_DGRAM) as first:
            first.bind(("127.0.0.2", 0))
            for sequence in range(3):
                first.sendto(announce(301, "default", host="host-z", pid=301), ("127.0.0.1", self.udp_port))
                first.sendto(tick(301, pid=301, sequence=sequence), ("127.0.0.1", self.udp_port))
                self.send(announce(101, "default", host="host-c", pid=101))
                self.send(tick(101, pid=101, sequence=sequence))
                self.send(announce(201, "default", host="host-b", pid=201))
                self.send(tick(201, pid=201, sequence=sequence))
                time.sleep(0.2)
        self.wait_for(lambda: self.targets() == {"host-z/default", "host-c/default", "host-b/default"})
        data = self.directory / "data"
        for host, prefix in (("host-b", "target-201"), ("host-c", "target-101"), ("host-z", "target-301")):
            path = f"/api/watches?target={host}/default"
            status, saved = self.post(path, {"rules": [{"prefix": prefix, "wake_ms": 1000}]},
                                      self.fetch(path)["revision"])
            self.assertEqual(status, 200, saved)
        legacy = json.loads((data / "watch-rules.json").read_text())
        self.assertEqual([rule["prefix"] for rule in legacy["rules"]], ["target-201"])
        for host, prefix in (("host-c", "target-101"), ("host-z", "target-301")):
            saved = json.loads((data / "watch-rules" / (f"{host}/default".encode().hex() + ".json")).read_text())
            self.assertEqual([rule["prefix"] for rule in saved["rules"]], [prefix])
            self.assertEqual(self.fetch(f"/api/watches?target={host}/default")["rules"][0]["prefix"], prefix)
        self.assertEqual(self.fetch("/api/watches?target=host-b/default")["rules"][0]["prefix"], "target-201")
        self.wait_for(lambda: self.replay_targets(data / "replay") == {"host-b/default"})


class MixedLocalityTests(CollectorCase):
    def test_kernel_source_controls_locality_not_claimed_host(self):
        with socket.socket(type=socket.SOCK_DGRAM) as route:
            route.connect(("192.0.2.1", 9))
            address = route.getsockname()[0]
        self.stop()
        self.config.write_text(self.config.read_text().replace(self.SAMPLER_IPS,
            f'sampler_ips=["127.0.0.1","{address}"]\n'))
        self.start()
        self.send(announce(101, "local", host="claimed-host"))
        with socket.socket(type=socket.SOCK_DGRAM) as remote:
            remote.bind((address, 0))
            remote.sendto(announce(202, "remote", host="claimed-host"), ("127.0.0.1", self.udp_port))
        self.wait_for(lambda: len(self.targets()) == 2)
        entries = {entry["id"]: entry for entry in self.fetch("/api/targets")["targets"]}
        self.assertTrue(entries["local"]["local"])
        self.assertFalse(entries["remote"]["local"])
        status, _ = self.post("/api/targets", {"action": "remove", "id": "remote", "key": "claimed-host/remote"}, "")
        self.assertEqual(status, 403)
        self.assertEqual(len(self.targets()), 2)


class UnpinnedCollectorTests(CollectorCase):
    SAMPLER_IPS = ""

    def test_second_sender_cannot_share_the_legacy_directory(self):
        # Without sampler_ips the collector pins the first sender it hears, so
        # a second sender announcing "default" is ignored and records nothing.
        self.send(announce(101, "default", host="host-a"))
        with socket.socket(type=socket.SOCK_DGRAM) as second:
            second.bind(("127.0.0.2", 0))
            for sequence in range(4):
                self.send(tick(101, sequence=sequence))
                second.sendto(announce(202, "default", host="host-b", pid=456),
                              ("127.0.0.1", self.udp_port))
                second.sendto(tick(202, pid=456, sequence=sequence),
                              ("127.0.0.1", self.udp_port))
                time.sleep(0.2)
        replay = self.directory / "data" / "replay"
        self.wait_for(lambda: "host-a/default" in self.replay_targets(replay))
        self.assertEqual(self.targets(), {"host-a/default"})
        self.assertEqual(self.replay_targets(replay), {"host-a/default"})
        self.assertFalse((self.directory / "data" / "targets").exists())


class IdleExpiryTests(CollectorCase):
    MAX_TARGETS = 2
    EXTRA_CONFIG = "target_idle_expiry_s=1\n"

    def test_replacement_takes_over_a_released_slot_at_full_capacity(self):
        # "billing" keeps sending; "orders" goes silent and is released.
        def billing_alive(condition):
            self.send(tick(202, pid=456))
            return condition()
        self.send(announce(101, "orders"))
        self.send(announce(202, "billing", pid=456))
        self.wait_for(lambda: billing_alive(
            lambda: self.targets() == {"host-a/orders", "host-a/billing"}))
        self.send(announce(303, "gateway", pid=789))
        self.wait_for(lambda: billing_alive(
            lambda: self.fetch("/api/targets")["capacity_drops"] >= 1))

        def gateway_takes_over():
            self.send(announce(303, "gateway", pid=789))
            self.send(tick(303, pid=789))
            return self.targets() == {"host-a/billing", "host-a/gateway"}
        self.wait_for(lambda: billing_alive(gateway_takes_over))
        self.wait_for(lambda: self.fetch("/api/live?target=host-a/gateway")["health"]["pid"] == 789)
        self.assertEqual(self.fetch("/api/live?target=host-a/billing")["health"]["pid"], 456)


class MultiTargetSamplerTests(unittest.TestCase):
    def setUp(self):
        import signal
        self.signal = signal
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.config = Path(temporary.name) / "sampler.toml"
        self.receiver = socket.socket(type=socket.SOCK_DGRAM)
        self.receiver.bind(("127.0.0.1", 0))
        self.receiver.settimeout(4)
        self.addCleanup(self.receiver.close)
        # Unique comm names: the sampler selects processes by name only.
        from test_sampler_control import start_named
        self.names = [f"mt{index}-{os.getpid()}" for index in range(3)]
        self.targets = [start_named(name) for name in self.names]
        self.sampler = None
        self.addCleanup(self.stop)

    def stop(self):
        if self.sampler is not None:
            self.sampler.terminate()
            _, stderr = self.sampler.communicate(timeout=5)
            self.assertEqual(self.sampler.returncode, 0, stderr.decode())
        for target in self.targets:
            if target.poll() is None:
                target.terminate()
            target.wait(timeout=5)

    def configure(self, entries, rate=5, heavy=False, cpu_budget=None, critical=None):
        text = (f'collector="127.0.0.1:{self.receiver.getsockname()[1]}"\nrate_hz={rate}\n'
                f'resource_interval_s={1 if heavy else 0}\nmemory_interval_s={1 if heavy else 0}\n')
        if cpu_budget is not None:
            text += f"cpu_budget_pct={cpu_budget}\n"
        names = [index if isinstance(index, str) else self.names[index] for index in entries]
        text += "process_names = [" + ", ".join(f'"{name}"' for name in names) + "]\n"
        if critical is not None:
            critical = [index if isinstance(index, str) else self.names[index] for index in critical]
            text += "critical_extra_budget_pct=50\n"
            text += "critical_names = [" + ", ".join(f'"{name}"' for name in critical) + "]\n"
        self.config.write_text(text)
        if self.sampler is None:
            self.sampler = subprocess.Popen([ROOT / "build/triangulator-sampler", self.config],
                                            stderr=subprocess.PIPE)
        else:
            self.sampler.send_signal(self.signal.SIGHUP)

    def collect_sessions(self, ids, old=None, changed=False):
        from wire import decode
        seen, announcements = {}, set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            data = self.receiver.recv(1500)
            if data.startswith(b"TTGT"):
                values = ANNOUNCE.unpack(data)
                announcements.add(values[3])
            if not data.startswith(b"TMON"):
                continue
            packet = decode(data)
            index = next((index for index in ids if self.targets[index].pid == packet.pid), None)
            if index is None:
                continue
            if old and (packet.session != old[index]) != changed:
                continue
            if not old or changed or index not in old:
                self.assertIn(packet.session, announcements, "announcement precedes the first tick")
            seen[index] = packet.session
            if set(seen) == set(ids):
                return seen
        self.fail("sampler did not send all target sessions")

    def test_one_process_keeps_unmodified_sessions_on_target_reload(self):
        self.configure([0, 1])
        first = self.collect_sessions([0, 1])
        self.assertEqual(len(set(first.values())), 2)
        self.assertEqual(len(list(Path(f"/proc/{self.sampler.pid}/task").iterdir())), 1)
        self.configure([1, 0, 2])
        after = self.collect_sessions([0, 1], first)
        self.assertEqual(after, first, "adding or reordering targets retains each session")
        self.collect_sessions([2])
        self.configure([0, 1, 2], rate=2)
        changed = self.collect_sessions([0, 1], first, changed=True)
        self.assertTrue(all(changed[index] != first[index] for index in first))
        self.targets[0].terminate()
        self.targets[0].wait(timeout=5)
        from wire import decode
        deadline = time.monotonic() + 5
        present = absent = False
        while time.monotonic() < deadline and not (present and absent):
            data = self.receiver.recv(1500)
            if data.startswith(b"TMON"):
                packet = decode(data)
                absent |= bool(packet.flags & 1)
                if packet.pid == self.targets[1].pid:
                    self.assertEqual(packet.session, changed[1], "another target exit keeps this session")
                    present = True
        self.assertTrue(present and absent)

    def test_heavy_scans_rotate_with_at_most_one_scan_per_tick(self):
        self.configure([0, 1], rate=5, heavy=True)
        from wire import decode
        scans = {}
        round_id = None
        sessions = set()
        deadline = time.monotonic() + 2.5
        while time.monotonic() < deadline:
            data = self.receiver.recv(1500)
            if data.startswith(b"TMON"):
                packet = decode(data)
                sessions.add(packet.session)
                if packet.pid == self.targets[0].pid:
                    round_id = packet.sequence
            elif data.startswith((b"TRES", b"TVMA")) and data[6] == 0:
                self.assertIsNotNone(round_id)
                self.assertNotIn(round_id, scans, "one heavy scan per sampler tick")
                scans[round_id] = (data[:4], struct.unpack_from("<Q", data, 8)[0])
        self.assertEqual(len(sessions), 2)
        self.assertEqual({kind for kind, _ in scans.values()}, {b"TRES", b"TVMA"})
        self.assertEqual({session for _, session in scans.values()}, sessions)

    def test_cpu_budget_changes_wire_interval_without_changing_sessions(self):
        self.configure([0, 1], rate=10, cpu_budget=0.01)
        sessions = self.collect_sessions([0, 1])
        announced = set()
        changed = set()
        from wire import decode
        deadline = time.monotonic() + 14
        # The approved 0.2 Hz minimum permits five seconds between packets.
        self.receiver.settimeout(0.5)
        while time.monotonic() < deadline and (len(announced) < 2 or len(changed) < 2):
            try:
                data = self.receiver.recv(1500)
            except TimeoutError:
                continue
            if data.startswith(b"TTGT"):
                packet = ANNOUNCE.unpack(data)
                if packet[5] < packet[9]:
                    self.assertGreater(packet[7], 0)
                    self.assertGreater(packet[8], 0)
                    self.assertEqual(packet[10], 1)
                    self.assertGreaterEqual(packet[5], 200)
                    announced.add(packet[3])
            elif data.startswith(b"TMON"):
                packet = decode(data)
                if packet.interval_ms > 100:
                    changed.add(packet.session)
        self.assertEqual(announced, set(sessions.values()))
        self.assertEqual(changed, set(sessions.values()), "rate changes keep the target sessions")

    def watch_rates(self, critical, other, seconds=14):
        """Waits until the critical target sends every tick at the full 10 Hz
        while the other one is throttled, and its announcement says so."""
        from wire import decode
        self.receiver.settimeout(0.5)
        pids = {self.targets[critical].pid: "critical", self.targets[other].pid: "other"}
        sessions, slowed_at, announced_at = {}, None, None
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and (announced_at is None or slowed_at is None):
            try:
                data = self.receiver.recv(1500)
            except TimeoutError:
                continue
            if data.startswith(b"TMON"):
                packet = decode(data)
                role = pids.get(packet.pid)
                if role is None:
                    continue
                if sessions.get(role) != packet.session:
                    # A reload or the first tick: the new state begins here.
                    sessions[role] = packet.session
                    slowed_at = announced_at = None
                    continue
                if role == "critical" and slowed_at is not None:
                    self.assertEqual(packet.interval_ms, 100, "the critical target keeps rate_hz")
                if role == "other" and packet.interval_ms > 100 and slowed_at is None:
                    slowed_at = time.monotonic()
            elif data.startswith(b"TTGT"):
                values = ANNOUNCE.unpack(data)
                if values[3] == sessions.get("critical") and slowed_at is not None:
                    self.assertEqual(values[5], values[9], "a critical target is not throttled")
                # The announcement goes out just before the first slower tick.
                if values[3] == sessions.get("other") and values[5] < values[9] and announced_at is None:
                    announced_at = time.monotonic()
        self.assertIsNotNone(slowed_at, "the other target slows down")
        self.assertIsNotNone(announced_at, "the slower rate is announced")
        # Without a check per target, the change waits for the 10 s repeat.
        self.assertLess(abs(announced_at - slowed_at), 2, "a per-target rate change is announced at once")

    def test_critical_target_keeps_its_rate_and_reload_moves_it(self):
        self.configure([0, 1], rate=10, cpu_budget=0.01, critical=[0])
        self.watch_rates(critical=0, other=1)
        self.configure([0, 1], rate=10, cpu_budget=0.01, critical=[1])
        self.watch_rates(critical=1, other=0)

    def test_waiting_critical_name_does_not_raise_the_ceiling(self):
        missing = f"mtmiss-{os.getpid()}"[:15]
        self.configure([0, missing], rate=10, cpu_budget=0.01, critical=[missing])
        from wire import decode
        self.receiver.settimeout(0.5)
        deadline = time.monotonic() + 14
        while time.monotonic() < deadline:
            try:
                data = self.receiver.recv(1500)
            except TimeoutError:
                continue
            if data.startswith(b"TMON"):
                packet = decode(data)
                # The waiting slot is served on every loop tick: its interval
                # is the loop interval.
                if packet.flags & 1 and packet.interval_ms > 100:
                    return
        self.fail("a critical name with no process kept the loop at rate_hz")

    def test_stop_interrupts_the_minimum_rate_sleep(self):
        # Stop during a five-second wait, including with ThreadSanitizer.
        self.configure([0], rate=0.2)
        self.collect_sessions([0])
        time.sleep(0.1)
        self.sampler.terminate()
        _, stderr = self.sampler.communicate(timeout=1)
        self.assertEqual(self.sampler.returncode, 0, stderr.decode())

    def test_reload_interrupts_the_minimum_rate_sleep(self):
        # Reload during a five-second wait and receive the new session promptly.
        self.configure([0], rate=0.2)
        sessions = self.collect_sessions([0])
        time.sleep(0.1)
        self.configure([0], rate=10)
        self.receiver.settimeout(1)
        changed = self.collect_sessions([0], sessions, changed=True)
        self.assertNotEqual(changed, sessions)
        self.assertEqual(self.collect_sessions([0], changed), changed,
                         "the next tick also uses the new rate")
