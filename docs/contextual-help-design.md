# Dashboard source help

Keep the section info button visible in a light color at the top-right of the
section heading, reserving space so it does not cover text or controls. Open
the Source panel (`#help-guide`) only on request (click or keyboard
activation). Separately, charts, bars, and grid tiles (`<Help readout={...}>`)
may show a hover readout card (`.help-card`) with hovered values and source
after a 3-second dwell (`HELP_DELAY = 3000`). The page footer provides
**Data sources** → **Page source** (`PageHelp`).

In `dashboard/src/help/topics.ts`, measurement topics (non-empty `source`)
keep only `title`, `source`, and `sourceDetail` (file, field, reader, and
calculation) — `meaning` is forbidden by `topics.test.ts`. UI-control topics
keep `title` and a brief `meaning` with empty `source`/`sourceDetail`. Do not
add examples, reading guides, related-topic links, or static chart data tables
to the Source panel. Group important measurement sources in the section button,
reuse existing topics, and update [manual cases](qa/test-cases.md).

The Help button in the top bar (`AppHelp`) is separate. It explains the
application in a few lines, lists the keyboard shortcuts, and shows the
collector version (`GET /api/version`). Update it when a shortcut or a main
page changes.
