"""Enforce repository architecture and sampler invariants on source files."""

from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
CPP_COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.S)
PY_COMMENT = re.compile(r"#[^\n]*")


def strip_cpp_comments(text):
    return CPP_COMMENT.sub("", text)


def strip_py_comments(text):
    return PY_COMMENT.sub("", text)


class ArchitectureTests(unittest.TestCase):
    def test_cpp_sources_use_hpp_cpp_and_triangulator_namespace(self):
        for folder in ("sampler", "collector", "common"):
            for path in sorted((ROOT / folder).iterdir()):
                if not path.is_file() or path.name == "README.md":
                    continue
                self.assertIn(
                    path.suffix,
                    {".hpp", ".cpp"},
                    f"{path.relative_to(ROOT)}: use .hpp or .cpp for C++ files under {folder}/.",
                )
                if path.suffix == ".hpp":
                    code = strip_cpp_comments(path.read_text())
                    self.assertRegex(
                        code,
                        r"(?m)^\s*namespace\s+triangulator\b",
                        f"{path.relative_to(ROOT)}: put C++ declarations in namespace triangulator.",
                    )

    def test_sampler_is_single_threaded(self):
        forbidden_headers = (
            "<thread>",
            "<future>",
            "<mutex>",
            "<shared_mutex>",
            "<condition_variable>",
            "<pthread.h>",
        )
        forbidden_calls = (
            r"\bstd::j?thread\b",
            r"\bstd::async\b",
            r"\bpthread_create\b",
            r"\bclone\s*\(",
        )
        for path in sorted((ROOT / "sampler").glob("*.[ch]pp")):
            code = strip_cpp_comments(path.read_text())
            for header in forbidden_headers:
                self.assertNotIn(
                    header,
                    code,
                    f"{path.relative_to(ROOT)} includes {header}: keep the sampler single-threaded "
                    "on one monotonic deadline loop; do not add threads, thread pools, or async runtimes.",
                )
            for pattern in forbidden_calls:
                self.assertNotRegex(
                    code,
                    pattern,
                    f"{path.relative_to(ROOT)} matches {pattern}: keep the sampler single-threaded "
                    "on one monotonic deadline loop; do not add threads, thread pools, or async runtimes.",
                )

    def test_sampler_uses_no_privilege_or_ptrace_apis(self):
        forbidden_headers = ("<sys/ptrace.h>", "<sys/capability.h>")
        forbidden_calls = (
            r"\bptrace\s*\(",
            r"\bcapset\s*\(",
            r"\bset(?:e?u|e?g)id\s*\(",
        )
        for path in sorted((ROOT / "sampler").glob("*.[ch]pp")):
            code = strip_cpp_comments(path.read_text())
            for header in forbidden_headers:
                self.assertNotIn(
                    header,
                    code,
                    f"{path.relative_to(ROOT)} includes {header}: keep the sampler unprivileged "
                    "and read only /proc files accessible to the sampler user.",
                )
            for pattern in forbidden_calls:
                self.assertNotRegex(
                    code,
                    pattern,
                    f"{path.relative_to(ROOT)} matches {pattern}: keep the sampler unprivileged "
                    "and read only /proc files accessible to the sampler user.",
                )

    def test_separate_programs_never_read_udp(self):
        targets = [
            (sorted((ROOT / "alerting").glob("*.py")), strip_py_comments, r"\bSOCK_DGRAM\b"),
            (
                [p for p in sorted((ROOT / "dashboard/src/scout").glob("*.ts"))
                 if not p.name.endswith(".test.ts")],
                strip_cpp_comments,
                r"""(?:from\s+["'](?:node:)?dgram["']|\bSOCK_DGRAM\b)""",
            ),
        ]
        for paths, stripper, pattern in targets:
            self.assertTrue(paths)
            for path in paths:
                code = stripper(path.read_text())
                self.assertNotRegex(
                    code,
                    pattern,
                    f"{path.relative_to(ROOT)} accesses UDP: separate programs must read "
                    "read-only SQLite day files or the collector HTTP API, never the UDP stream.",
                )


if __name__ == "__main__":
    unittest.main()
