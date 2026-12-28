# Collector HTTP server

The collector vendors [cpp-httplib](https://github.com/yhirose/cpp-httplib)
v0.64.0 in `third_party/cpp-httplib/` with a worker-start hook for thread names.
`collector/http_server.hpp` enforces the limits the library lacks (verified by
`tests/http_server_test.cpp`).

## Why cpp-httplib

civetweb imposes its own thread and configuration model. llhttp parses only,
leaving sockets, framing, and deadlines in-house. cpp-httplib is a single
header with no runtime dependency, keeping the release collector static. TLS
and compression stay disabled at compile time.

## Upgrade warning

Because cpp-httplib does not bound total request-head bytes or combined
header+body read time, `HttpServer` overrides `process_and_close_socket` using
`detail::` internals and `LimitedStream` (see constants and checks in
`collector/http_server.hpp`). The version is pinned with `static_assert`;
upgrade only with `tests/http_server_test.cpp`.

## Protocol differences from the old server

Responses are HTTP/1.1 with `Connection: close`. Library-written errors have
empty bodies. Requests without `Host` get 400; oversized targets get 414;
invalid `Range` gets 416; handler exceptions get 500 (except `std::bad_alloc`,
which calls `std::terminate`).

## Open decisions

- Authentication and permissions for write routes (`X-Triangulator` and
  `Origin` only block browser cross-site writes).
- TLS termination and trusted proxy/forwarded-header policy (the loopback rule
  for target control cannot identify the client behind a local proxy).
- Watch updates return 428 and 409 for missing or stale `If-Match` instead of
  standard 412. Change clients, tests, and
  [watch revision instructions](../collector/README.md#multiple-viewers)
  together.
