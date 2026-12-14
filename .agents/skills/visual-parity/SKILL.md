---
name: visual-parity
description: Preserve an existing interface during migration with fixed screenshot baselines and repeatable image comparisons.
disable-model-invocation: true
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/99b609a72323b70204eab407c622f436e858e112/pstack/skills/poteto-mode/playbooks/visual-parity.md
  adaptation: Concise standalone parity workflow.
---

# Visual parity

Verify migration equivalence with repeatable image comparisons, not visual inspection alone.

1. Capture baselines across relevant states using identical browser version, viewport, pixel ratio, fonts, theme, fixtures, and fixed clock/animation state.
2. Freeze baseline images, fixtures, and comparison settings during migration. Do not weaken checks to hide differences; get agreement before changing a wrong baseline, and keep intentional redesigns separate from parity claims.
3. Migrate shared primitives first, then small component groups with one owner per component.
4. Compare migrated screenshots against baselines with zero changed pixels by default (state any required rendering tolerance before migration and do not raise it to pass).
5. Verify interactive behavior (keyboard access, focus, loading, empty, error, live updates) in the running app; matching pixels do not prove working behavior.
6. Never claim parity without a passing comparison. Report checked components, results, baseline/diff paths, and remaining failures; update help topics and manual QA cases when behavior changes.
