---
name: bugbench-session
description: Run an interactive Triangulator bugbench test session. Install the fixture, start one scenario, and handle next, previous, named scenarios, status, and stop requests.
---

# Bugbench session

Use this skill for interactive bugbench workload sessions (not package or browser QA).

Run from the repository root (or via the `bugbench-session` PATH command; see [command setup](../../../bug-lab/README.md)):

```sh
python3 .agents/skills/bugbench-session/scripts/session.py <start|next|previous|run SCENARIO|status|stop|list> [--seconds N]
```

Operational rules:

- Read saved session state through `status`; never infer the current scenario from conversation history.
- Python 3, GCC, and a working user systemd manager are required. If unavailable, report the error; never run a constrained scenario without its cgroup limit.
- After each start, report the scenario, PID (or stopped status), duration, launch command, and any warning from helper output, and tell the user to open that process on the dashboard.
- Leave dashboard navigation to the user unless asked, and do not advance to the next scenario until requested.
- Never treat a zero sampled churn count as proof that no threads started or ended.
