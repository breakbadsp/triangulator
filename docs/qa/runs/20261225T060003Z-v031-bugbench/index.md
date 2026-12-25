# QA run 20261225T060003Z-v031-bugbench

- Time: 2026-12-25 06:10 UTC
- Version: v0.3.1 el9 x86_64

| Case | Revision | Status | Observation |
| --- | ---: | --- | --- |
| QA-101 | 1 | PASSED | PID 174 had five sleeping threads and no fault warning over 78 seconds. |
| QA-108 | 1 | PASSED | Memory, Summary and Scout reported steady RSS growth for PID 299. See QA-154 for the separate overview failure. |
| QA-111 | 1 | PASSED | PID 253 progressed from 60 to 300 descriptors. The warning escalated to critical before open failed. |
| QA-119 | 1 | PASSED | PID 348 reached 602 threads. Targets, Scout, Summary and replay reported sustained thread growth. |
| QA-120 | 1 | PASSED | All five threads of PID 216 stopped. The dashboard distinguished stop from absence and recovered after SIGCONT. |
| QA-154 | 1 | FAILED | The visible Targets page remained Healthy while Summary, Memory, Scout and recorded history all identified prolonged RSS growth. |

## Environment

- [v0.3.1 release](https://github.com/breakbadsp/triangulator/releases/tag/v0.3.1), commit f47f5fda. Verified EL9 x86_64 archives with their published checksums and tri-scout.mjs with its release asset digest.
- Sampler triangulator-sampler-0.3.1-el9-x86_64.tar.gz SHA-256 590c249a2234289c38f4f96cab97d934f6708d283dfa5be07c4b957fe196ce7b
- Collector triangulator-collector-0.3.1-el9-x86_64.tar.gz SHA-256 848ceecf6451f990b12700ecc375a42a4a53aeb794367fe65ba051e1ebcd5a47
- tri-scout.mjs SHA-256 c036372ecefd400ecdeede5b39c26198a89f5f2506a2383068381801d9c61475
- Linux 7.3.10-6-omarchy, six logical CPUs, 15 GiB RAM. Private user and PID namespaces, own proc mount, no kernel log access. Shared QA setup, HTTP http://127.0.0.1:56711, loopback UDP 39935. Chrome 158, 1280 × 800. Times below are UTC.
- Bugbench from 267caa7c, GCC 16.2.1 -O2 -pthread, binary SHA-256 0e5ec69b858ae08d8c87026a727f796926b056635bde7437ea480229e540ce8e. One bb-* target at a time, 2 Hz threads, resources every 2 s, memory and recordings every 5 s. 100000 live samples per slot. Scout enabled.
- Excluded all cases outside the listed scenarios. Package sanity has a [separate report](../20261225T060000Z-v031-sanity/index.md).

## Observations

The first control ran for 78 seconds. A second control started at 06:01:22. Show live switched from PID 174 to 216. SIGSTOP at 06:02:07 stopped all five threads. The dashboard showed do_signal_stop and Worth a look, as did the Scout verdict. After SIGCONT at 06:02:36, sleep and normal activity returned. Past assessments and Scout retained five observations from 06:02:12 through 06:02:33.

The descriptor leak started at 06:03:09. The process page showed 60/300, warned at 228/300, went critical at 276/300 and reached 300/300. The fixture first reported Too many open files after 74.3 seconds. The Targets tile also went critical. The incident kept the first critical reading as evidence even after usage reached 100%.

### QA-154 reproduction

Run mem-leak and open its dashboard. Keep Targets visible in a second tab. At 06:06:30 PID 299 had grown to 725728 KiB RSS. Summary and Memory reported 44 consecutive increases over 88 seconds at +448 MiB/min. Scout status_now warned and the incident store recorded the first warning at 06:05:29. The Targets link for the same process still announced Healthy. Expected a warning on Targets after sustained growth. The process ran for 105 seconds.

PID 299 exited at 06:06:41. Its last recording was at 06:06:38. At the end of the run Scout still marked this incident open, which means active at the last scan. This does not establish that the process was still leaking or that it had recovered.

## Thread growth

The thread leak ran for 193 seconds. Linux reported 39 threads after 8 seconds, 346 after 85 seconds and 602 after 154 seconds. The first stored growth warning was at 06:08:56. At 06:09:00 Scout measured +232 threads/min. Targets showed the same rate before opening the process dashboard. Stepping back to 06:09:07 reproduced the 37 to 540 thread increase and showed the spawner in a timed sleep. The recorded Settings notice was visible, and the Add rule button was hidden. This covers only the Settings part of QA-005.

Owned workloads, scanner, sampler and collector were stopped. No production installation was changed.
