# QA run 20261225T060000Z-v031-sanity

- Time: 2026-12-25 06:07 UTC
- Version: v0.3.1 el9 x86_64

| Case | Revision | Status | Observation |
| --- | ---: | --- | --- |
| QA-001 | 1 | PASSED | Both checksums passed. Isolated package startup required no compiler. Browser showed fresh qa-fixture-0 PID 42 and one sleeping thread without blocking errors. |
| QA-002 | 1 | PASSED | Added qa-fixture-1 through the dialog and confirmation. Both targets remained live. Opened second target and reloaded its URL. PID 43 and thread remained selected. |
| QA-003 | 1 | PASSED | Empty input remained in dialog. Space and 16-byte names produced validation errors. Duplicate produced already-in-process_names error. Reload retained exactly two configured targets. |
| QA-005 | 1 | BLOCKED | Partial replay checks passed, including recorded clock and restored custom live range. Pointer preview, automatic drawer closing and visible Settings availability were not established. The later Bugbench run confirmed the read-only Settings state. |

## Package and environment

- Source URLs are https://github.com/breakbadsp/triangulator/releases/download/v0.3.1/triangulator-sampler-0.3.1-el9-x86_64.tar.gz and https://github.com/breakbadsp/triangulator/releases/download/v0.3.1/triangulator-collector-0.3.1-el9-x86_64.tar.gz.
- Both published SHA-256 files verified in qa_setup. Sampler SHA-256 `590c249a2234289c38f4f96cab97d934f6708d283dfa5be07c4b957fe196ce7b`. Collector SHA-256 `848ceecf6451f990b12700ecc375a42a4a53aeb794367fe65ba051e1ebcd5a47`.
- Release tag object `6ffd0264e76b69a315ffbf627d3c3c14801e069a` points to commit `f47f5fdaa619f73f9b9819ef3f31043ec776af6e`. No product build or fixture compilation was needed. Shared qa_setup Python sleep fixtures were used from source `267caa7c`.
- Linux 7.3.10-6-omarchy x86_64. Separate user/PID namespace with mounted proc. Isolated home `/tmp/tri-sanity-20261225/run/triangulator`, HTTP 59249, UDP 45543. User installation was preserved.
- T3 preview Chrome 158.0.0.0, 1280×800, default profile. Browser actions and read-only DOM observations ran approximately 06:00–06:06 UTC.
- Shared qa_setup installed and started the packages. Owned processes stopped and owned preview tab closed after the run.

## Observations

QA-001 showed `PID 42 · Live`, one thread sleeping in `hrtimer_nanosleep`, fresh assessment timestamps, healthy resources, and recorded bounds progressing. Browser snapshot showed no console errors and successful data requests. QA-002 used the Add target dialog and browser confirmation. Reload selected qa-fixture-1 with PID 43, while both fixture targets stayed live. QA-003 rejected invalid names before confirmation, and duplicate input displayed `qa-fixture-1 is already in process_names`.

For QA-005, selected the 1-minute map window, opened TID 43, set custom history 11:32–11:34, closed the drawer, and selected Previous from Live. The first recording opened at 11:34:59. Previous and Next changed recordings. A later Previous from Live opened 11:36:09. The recorded thread showed Last sample 11:36:09 and history ending 11:36:09. Recent live CPU was absent. Return to Live restored the custom 11:32–11:34 inputs.

This run did not establish whether Add rule was visible during replay. The [Bugbench run](../20261225T060003Z-v031-bugbench/index.md) later confirmed the read-only notice and hidden Add rule button.

Clicking the centre of Timeline's summary left it collapsed. Clicking its heading opened it successfully. Earlier summary clicks and selectors were automation targeting failures and do not establish a product defect. Pointer preview without release and automatic drawer closing on return were not completed, so QA-005 is BLOCKED by incomplete observation and is not a complete regression pass. No other cases were executed. Remaining cases were excluded from this Sanity phase.
