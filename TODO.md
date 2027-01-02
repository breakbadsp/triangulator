# TODO

Open items, in priority order. Details, status, and the ID rules are in
[Requirements and pending work](docs/requirements.md).

## Highest priority

- [REQ-0001](docs/requirements.md#req-0001-agent-access-to-incident-history): Agent access to incident history (four-step scope implemented; runbook, long-term tier, read-only SQL, list_sessions, and correlate remain open)

## Process performance

The first profile uses existing recordings. The remaining work follows the dependencies below.

1. [REQ-0025](docs/requirements.md#req-0025-give-agents-access-to-performance-measurements) — Close gaps in the live and recorded performance profile, including coverage of short-lived workers.
2. [REQ-0026](docs/requirements.md#req-0026-rank-performance-problems) — Rank problems by impact and explain the evidence, uncertainty and next check.
3. [REQ-0027](docs/requirements.md#req-0027-select-runs-and-save-baselines) — Select a scenario within a process lifetime and preserve it across restarts.
4. [REQ-0028](docs/requirements.md#req-0028-compare-equivalent-work) — Compare equivalent work and separate changes in cost from changes in load.
5. [REQ-0029](docs/requirements.md#req-0029-compare-runs-in-the-dashboard-and-through-scout) — Make the same comparison available in the dashboard and through Scout.
6. [REQ-0030](docs/requirements.md#req-0030-evaluate-gaps-that-need-profiling) — Deferred deep profiling. Evaluate optional higher-resolution collection, call stacks and hardware counters separately.
