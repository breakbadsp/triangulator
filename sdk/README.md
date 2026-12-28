# Pipeline hooks for a C++ process

[pipemon.hpp](pipemon.hpp) works with C++17, C++20 and C++23. It needs no
library, only [pipemon_shm.hpp](../common/pipemon_shm.hpp) in `../common`.
[pipemon_producer.cpp](../tests/pipemon_producer.cpp) is a complete C++17
example, and the build tests it.

- Call `Init` once, after a `fork()` and before the first hook. If the parent
  already called `Init`, a forked child must not call hooks because it shares
  the parent's rings. Until `Init` runs, each hook reads one flag and returns,
  so an environment variable can decide.
- Call `PIPE_REGISTER_THREAD` on worker threads if you want to avoid first-hook
  thread-local setup on the hot path.
- Call `PIPE_ENQUEUE` before the push. The other thread can start before the
  push returns, and the wait would then be negative.
- Use the same message ID in the enqueue and in the guard. It must be unique
  among the messages that are in the stage. `PIPE_ALIAS` links two IDs.
- The dashboard calls a message slow when its wait or service time in a `main`
  stage exceeds the sum of `sla_ns` limits across all `main` stages (excluding
  `part` substages and `background` stages). Without limits it cannot say what
  is slow.
- With the default `InitConfig` (16 threads, 65,536-slot rings), the process
  maps about 33.6 MB (32 MiB) in `/dev/shm/pipemon_<pid>`. Hard ABI bounds are
  at most 32 stages, 32 threads, 23-byte names, and a power-of-2 ring capacity
  of at least 2. The producer never waits for the sampler: when nothing reads
  the data, it drops events.
- Main hooks and stage helpers: `PIPE_INIT`, `PIPE_SHUTDOWN`, `PIPE_SET_MODE`,
  `PIPE_REGISTER_THREAD`, `PIPE_NEXT_CORR_ID`, `PIPE_ENQUEUE`,
  `PIPE_STAGE_GUARD`, `PIPE_DROP`, `PIPE_ALIAS`, and `MakeStage`, `MakePart`,
  `MakeBackground`.
- Add the folder with `-isystem` when you build with `-Wpedantic -Werror`. The
  time conversion uses `__int128`.
- `-DPIPEMON_DISABLED` removes the hooks.

[The sampler README](../sampler/README.md#pipeline-stages-of-an-instrumented-process)
has the limits of the reader.
