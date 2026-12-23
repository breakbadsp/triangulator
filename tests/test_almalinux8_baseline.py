"""Sampler code must compile on AlmaLinux 8 (glibc 2.28, Linux 4.18 headers).

Three calls that exist on newer toolchains broke that build:

- getdents64() wrapper, commit 583f284f
- SYS_pidfd_open with no fallback, commit 6a7530ce
- gettid() wrapper, commit 2c15c7d5

Call the kernel through syscall(). When the headers do not define
SYS_pidfd_open, keep the numeric fallback in sampler/exit_status.hpp.
"""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ROOTS = ("sampler", "common", "tests", "examples")
SUFFIXES = {".hpp", ".cpp", ".h", ".c"}

CALLS = (
    (
        re.compile(r"\bgettid\s*\("),
        "gettid() is a glibc 2.30 wrapper. AlmaLinux 8 has glibc 2.28 "
        "(2c15c7d5). Use syscall(SYS_gettid).",
    ),
    (
        re.compile(r"(?<!SYS_)getdents64\s*\("),
        "getdents64() is a glibc 2.30 wrapper. AlmaLinux 8 has glibc 2.28 "
        "(583f284f). Use syscall(SYS_getdents64).",
    ),
    (
        re.compile(r"(?<!SYS_)pidfd_open\s*\("),
        "pidfd_open() is a glibc 2.36 wrapper (6a7530ce). Use syscall() "
        "and the SYS_pidfd_open fallback in sampler/exit_status.hpp.",
    ),
)

# The only place that may name SYS_pidfd_open: the guarded definition with its
# numeric fallback. An #else elsewhere in the file does not excuse a bare use.
GUARDED_PIDFD_OPEN = re.compile(
    r"#ifdef SYS_pidfd_open\n"
    r"inline constexpr long kSysPidfdOpen = SYS_pidfd_open;\n"
    r"#else\n"
    r"inline constexpr long kSysPidfdOpen = 434;\n"
    r"#endif\n"
)
COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.S)


def violations(text):
    code = COMMENT.sub("", text)
    found = [message for pattern, message in CALLS if pattern.search(code)]
    if re.search(r"\bSYS_pidfd_open\b", GUARDED_PIDFD_OPEN.sub("", code)):
        found.append(
            "SYS_pidfd_open is missing on Linux 4.18 headers (6a7530ce). "
            "Use kSysPidfdOpen from sampler/exit_status.hpp, and keep its "
            "#else fallback of 434."
        )
    return found


class AlmaLinux8BaselineTests(unittest.TestCase):
    def test_bare_pidfd_open_number_is_rejected_beside_the_fallback(self):
        text = (ROOT / "sampler" / "exit_status.hpp").read_text()
        self.assertEqual(violations(text), [])
        old_call = text.replace("::syscall(kSysPidfdOpen,", "::syscall(SYS_pidfd_open,")
        self.assertNotEqual(old_call, text)
        self.assertEqual(len(violations(old_call)), 1)
        no_fallback = text.replace(
            "#else\ninline constexpr long kSysPidfdOpen = 434;\n", ""
        )
        self.assertNotEqual(no_fallback, text)
        self.assertEqual(len(violations(no_fallback)), 1)

    def test_no_wrapper_newer_than_the_almalinux_8_toolchain(self):
        failures = []
        for root_name in ROOTS:
            root = ROOT / root_name
            if not root.is_dir():
                continue
            for path in root.rglob("*"):
                if path.suffix not in SUFFIXES or not path.is_file():
                    continue
                text = path.read_text(errors="replace")
                relative = path.relative_to(ROOT)
                failures.extend(f"{relative}: {found}" for found in violations(text))
        self.assertEqual(failures, [], "\n".join(failures))


if __name__ == "__main__":
    unittest.main()
