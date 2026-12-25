"""CLI entry point: python3 -m alerting --config <collector.toml>."""
import argparse
import logging
import signal
import sys
import threading

from .daemon import AlertDaemon
from .settings import load_collector_config


def main(argv=None):
    parser = argparse.ArgumentParser(description="Standalone Triangulator alerting daemon.")
    parser.add_argument("--config", required=True, help="Path to collector.toml")
    parser.add_argument("--poll-secs", type=float, default=2.0, help="Seconds between /api/fleet polls")
    parser.add_argument("--status-port", type=int, default=None,
                        help="Optional loopback HTTP port for /api/alerts and /api/alert-settings")
    parser.add_argument("--check-config", action="store_true",
                        help="Validate configuration and exit")
    parser.add_argument("--once", action="store_true",
                        help="Run a single poll pass and exit")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        config = load_collector_config(args.config)
    except Exception as exc:
        print(f"alerting config error: {exc}", file=sys.stderr)
        return 1

    if args.check_config:
        return 0

    daemon = AlertDaemon(config, poll_secs=args.poll_secs, status_port=args.status_port)
    if args.once:
        ok = daemon.poll_once()
        daemon.delivery.close(drain_timeout=5.0)
        return 0 if ok else 1

    done = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    signal.signal(signal.SIGINT, lambda *_: done.set())
    daemon.start()
    try:
        while not done.is_set():
            done.wait(1.0)
    finally:
        daemon.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
