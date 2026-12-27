# Triangulator agent instructions

## Architecture

- Use C++ or Rust for performance-critical code: the sampler, core collector
  (`collector/`), storage, dashboard API, and high-rate sample helpers.
- Keep alerts, alert settings and delivery, reports, and extended dashboard
  data in separate programs outside the collector main loop, reading read-only
  SQLite day files or the HTTP API. Other languages are permitted unless
  performance-critical.
- Add core features only when requested.

## Sampler constraints

Every sampler change must keep these rules unless the owner approves an
exception first (see [Multi-target design](docs/multi-target-design.md)):

- Run one sampler process per host covering all targets. Never add a sampler
  per target.
- Keep the steady-state tick path free of blocking disk/network I/O and disk
  writes (non-blocking UDP and rate-limited warnings only). Existing
  exceptions pending owner review: `/dev/kmsg` exit reads (up to 50 ms) and
  netlink `sock_diag` (up to 1 s per `recv`, cap 1,000,000 sockets). Approved
  exception (PR #222): startup, reload, and per-target lifecycle log lines
  (at most 10 per 60 s per target) may write to regular-file stderr.
- Run unprivileged (`/dev/kmsg` is best-effort and may need `CAP_SYSLOG` when
  `dmesg_restrict=1`; other users' targets get limited fidelity).
- Keep interpretation on the collector: the sampler sends raw counters with no
  rates, rules, or alerts, except the approved CPU-budget overhead throttle and
  the opt-in `--enable-pipeline` path (which compacts high-rate SHM trace events
  into raw fixed-bucket latency histograms and bounded top-K tail spans before
  non-blocking UDP send, with no percentiles, rules, alerts, or disk writes).
- Bound each tick: share one `/proc` scan across targets and run at most one
  heavy scan (resources or memory maps) per tick.
- Measure sampler overhead for any change that can affect it and report the
  result in the pull request.

## C++ and validation

- Before C++ changes or review, read `docs/cpp-coding-standards.md` alongside
  the `cpp-*` skills from `$HOME/ai`. If `~/ai/skills/cpp-principles/SKILL.md`
  is missing, stop and tell the user before making C++ changes; never skip C++
  rules silently.
- Run targeted unit tests while coding; run `make format-check` and
  `make check` once before pushing.

## Frontend and dashboard

Manual-only local skill (read before editing `.ts`/`.tsx` files):
- `.agents/skills/typescript-best-practices/SKILL.md`

Follow [source help rules](docs/contextual-help-design.md) for dashboard help.
Dashboard help topics and manual QA cases are product/test material and stay
required.

## Manual QA

- For user-visible features, add or update cases in `docs/qa/test-cases.md`
  and leave unexecuted cases as `NOT_RUN`.
- For requested package or browser QA, use
  [Senior Manual QA](docs/manual-qa.md).

## Git workflow

Run `bash scripts/setup-ai.sh` from the repository root before a KaizenFlow
session when `~/ai` may be stale.

1. Use a new worktree and descriptive branch for every change (including docs).
   Never edit in the primary checkout or on `master`.
2. Follow KaizenFlow (`$HOME/ai/claude/commands/kaizenflow.md`) and merge only
   through `$HOME/ai/scripts/kaizen-merge.sh <PR> <head SHA> --log "<fields>" --cleanup`.
   Non-KaizenFlow agents stop after opening the PR and report its URL.
3. Remove the linked worktree after confirmed merge (or pass `--cleanup`).
   Never force-remove or remove the primary checkout.

## Review triage

- Sensitive paths (`deep` depth per KaizenFlow): `sampler/`, `collector/`,
  `common/`, `Makefile`, `deploy/`, `.github/`, `.claude/`, and `AGENTS.md`.
