# C++ coding standards

General C++ rules come from the shared `cpp-*` skills in
[ai-assets at bd5294b](https://github.com/breakbadsp/ai-assets/tree/bd5294bd18bac75898dd1ac60c63f16e25b1ca49),
pinned here as the reviewed baseline (note that `scripts/setup-ai.sh` tracks
`origin/main` when syncing `~/ai`).

## Triangulator constraints

- Build with `-std=c++23 -Wall -Wextra -Werror -Wconversion -Wshadow` and keep
  formatting clean under `make format-check` (`.clang-format`, `clang-format`
  22.1.8 in CI). `sdk/pipemon.hpp` and `common/pipemon_shm.hpp` must also
  compile under C++17 (verified by `build/pipemon-producer`).
- Enforced by `tests/test_architecture.py`: use `.hpp`/`.cpp` under `sampler/`,
  `collector/`, and `common/` with declarations in `namespace triangulator`;
  keep `sampler/` single-threaded (no `<thread>`, `<mutex>`, `<pthread.h>`,
  `pthread_create`, or `clone`) and unprivileged (no `ptrace`, `capset`, or
  `set*id`).
- The hot path runs for every datagram or sample: `/proc` reads, opt-in
  `--enable-pipeline` SHM drains, packet encoding and decoding, and collector
  state updates.
- Allocation contracts and exclusions:
  [sampler allocation decisions](tigerstyle-adaption.md) and
  [collector allocation decisions](collector-allocations.md).
