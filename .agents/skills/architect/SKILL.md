---
name: architect
description: Design caller usage, types, signatures, and module boundaries before a substantial implementation or redesign.
disable-model-invocation: true
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/99b609a72323b70204eab407c622f436e858e112/pstack/skills/architect/SKILL.md
  adaptation: Consolidated workflow and design red flags without duplicated reference prompts.
---

# Architect

Settle the shape of the code before implementation. Start with caller usage, then derive types and module boundaries.

1. **Ground:** read relevant callers, implementation, tests, constraints, and git history where existing boundaries matter. Trace data flow and state ownership. Skip only for greenfield code with no integration.
2. **Sketch:** compare at least two structurally different designs (not mere renames). Start each with 2–3 caller examples, choose data structures before logic, and trace retries or partial failures. Follow repository delegation rules; compare locally when not delegating. Screen every candidate against these red flags:
   - **Shallow module / pass-through method:** large public surface hiding little policy, or forwarding layers adding no abstraction.
   - **Information leakage:** public re-exports of wire, storage, or framework details instead of parsing at the boundary.
   - **Temporal decomposition:** splitting load/validate/transform/save across modules instead of grouping around owned domain knowledge.
   - **Split ownership:** multiple writers or copies of the same state.
   - **Two ways to do one task:** keep one path and delete legacy callers in the same change.
   - **Importable internals:** hide internal helpers so outside imports fail the build.
   - **Hand-synced lists:** derive repeated lists from one source or fail the build on drift.
3. **Agree:** continue to implementation unless the user asked for a design-only checkpoint. Record rationale in the PR description or a short comment; add a separate doc only for decisions code cannot show.
4. **Implement & verify:** ship no temporary stubs. If implementation repeatedly needs casts, extra flags, or caller knowledge of internal stages, return to step 1 instead of layering workarounds. Run behavior checks, follow repository PR rules (never merge without authorization), and report the chosen structure, tradeoff, and verification result.
