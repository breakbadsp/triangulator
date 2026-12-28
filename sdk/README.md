# Pipeline hooks for a C++ process

[pipemon.hpp](pipemon.hpp) works with C++17, C++20 and C++23. It needs no
library, only [pipemon_shm.hpp](../common/pipemon_shm.hpp) in `../common`.
[pipemon_producer.cpp](../tests/pipemon_producer.cpp) is a complete C++17
example, and the build tests it.

- Call `Init` once, after a `fork()` and before the first hook. Until then each
  hook reads one flag and returns, so an environment variable can decide.
- Call `PIPE_ENQUEUE` before the push. The other thread can start before the
  push returns, and the wait would then be negative.
- Use the same message ID in the enqueue and in the guard. It must be unique
  among the messages that are in the stage. `PIPE_ALIAS` links two IDs.
- The dashboard calls a message slow when it spends more time in one stage than
  the limits of all steps together. Without limits it cannot say what is slow.
- The process keeps 34 MB in `/dev/shm` with the default 16 threads. It never
  waits for the sampler: when nothing reads the data, it drops events.
- Add the folder with `-isystem` when you build with `-Wpedantic -Werror`. The
  time conversion uses `__int128`.
- `-DPIPEMON_DISABLED` removes the hooks.

[The sampler README](../sampler/README.md#pipeline-stages-of-an-instrumented-process)
has the limits of the reader.
