# C++ coding standards

General C++ rules come from the shared `cpp-*` skills in
[ai-assets at bd5294b](https://github.com/breakbadsp/ai-assets/tree/bd5294bd18bac75898dd1ac60c63f16e25b1ca49),
pinned so upstream changes do not alter repository rules without review.

## Triangulator constraints

- The hot path runs for every datagram or sample: `/proc` reads, packet
  encoding and decoding, and collector state updates.
- Allocation contracts and exclusions:
  [sampler allocation decisions](tigerstyle-adaption.md) and
  [collector allocation decisions](collector-allocations.md).
