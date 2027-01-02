# TODO

Open items, in priority order. Details, status, and the ID rules are in
[Requirements and pending work](docs/requirements.md).

## Highest priority

- [REQ-0001](docs/requirements.md#req-0001-agent-access-to-incident-history): Agent access to incident history (four-step scope plus `list_sessions` implemented; runbook, long-term tier, read-only SQL, and `correlate` remain open)

## Process performance

REQ-0025 through REQ-0029 are implemented (rollup-backed profiles, ranked diagnosis, saved baselines, equivalent-work comparison, and dashboard/Scout parity). Remaining deferred item:

1. [REQ-0030](docs/requirements.md#req-0030-evaluate-gaps-that-need-profiling) — Deferred deep profiling. Evaluate optional higher-resolution collection, call stacks and hardware counters separately.
