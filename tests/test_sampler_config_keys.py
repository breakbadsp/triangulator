"""Every key ParseConfig accepts must fit in the seen-key array.

The array used to be a hand-counted literal, and a missed bump rejected a valid
file. ParseConfig now rejects a key that kConfigKeys does not list, so the list
cannot fall behind the parser.
"""

import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "build" / "triangulator-sampler"
HEADER = ROOT / "sampler" / "config.hpp"

SAMPLES = {
    "process_names": '["app"]',
    "process_patterns": '["app-*"]',
    "critical_names": '["app"]',
    "rate_hz": "5",
    "cpu_budget_pct": "10",
    "critical_extra_budget_pct": "5",
    "collector": '"127.0.0.1:9"',
    "status_fallback": "false",
    "resource_interval_s": "2",
    "max_targets": "8",
    "memory_interval_s": "30",
}


def accepted_keys():
    text = HEADER.read_text()
    match = re.search(
        r"kConfigKeys = std::to_array<std::string_view>\(\{(.*?)\}\);",
        text,
        re.S,
    )
    if match is None:
        raise AssertionError("kConfigKeys not found in sampler/config.hpp")
    return re.findall(r'"([A-Za-z0-9_]+)"', match.group(1))


def config_text(keys, extra=""):
    lines = [f"{key} = {SAMPLES[key]}" for key in keys]
    if extra:
        lines.append(extra)
    return "\n".join(lines) + "\n"


class SamplerConfigKeyTests(unittest.TestCase):
    def setUp(self):
        if not BINARY.is_file():
            self.fail("build triangulator-sampler first: make CXX=g++ build/triangulator-sampler")

    def test_every_accepted_key_fits(self):
        keys = accepted_keys()
        missing = [key for key in keys if key not in SAMPLES]
        self.assertEqual(missing, [], "add a valid sample for " + ", ".join(missing))
        self.assertGreaterEqual(len(keys), 11)
        with tempfile.NamedTemporaryFile("w", suffix=".toml") as handle:
            handle.write(config_text(keys))
            handle.flush()
            result = subprocess.run(
                [str(BINARY), "--check-config", handle.name],
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("Sampler configuration is valid", result.stdout)

    def test_removed_key_keeps_its_error_on_a_full_file(self):
        with tempfile.NamedTemporaryFile("w", suffix=".toml") as handle:
            handle.write(config_text(accepted_keys(), extra="target_pid = 1"))
            handle.flush()
            result = subprocess.run(
                [str(BINARY), "--check-config", handle.name],
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("target_pid was removed", result.stderr)
        self.assertNotIn("too many configuration keys", result.stderr)


if __name__ == "__main__":
    unittest.main()
