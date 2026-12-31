import { expect, test } from "vitest";
import { parseLive, parseView } from "./replay";

const live = (overrides: Record<string, unknown> = {}) => ({
  health: {
    session: "7",
    pid: 42,
    last_seen: 1000,
    sampler_silent: false,
    target_absent: false,
  },
  threads: [
    {
      tid: 42,
      name: "main",
      state: "running",
      cpu_pct: 12.5,
      last_sample: 1000,
    },
  ],
  ...overrides,
});

test("a live reply is read like a recording", () => {
  expect(parseLive(live()).threads).toHaveLength(1);
});

test("a live reply before the first sampler packet has no session", () => {
  const waiting = live({
    health: {
      session: null,
      pid: 0,
      last_seen: null,
      sampler_silent: true,
      target_absent: null,
    },
    threads: [],
  });
  expect(parseLive(waiting).health.session).toBeNull();
  // A recording always names its session.
  expect(() => parseView(waiting)).toThrow();
});

test.each([
  [
    "a thread with a text CPU value",
    { threads: [{ tid: 1, name: "a", cpu_pct: "12" }] },
  ],
  ["a thread without a tid", { threads: [{ name: "a" }] }],
  ["threads that are not a list", { threads: {} }],
  [
    "a memory sample with a text value",
    { memory: { available: true, values: { rss: "1" } } },
  ],
  ["a health block without a pid", { health: { session: "7", last_seen: 1 } }],
  [
    "an unknown TCP congestion state",
    {
      resources: {
        available: true,
        sockets: {
          top: [
            {
              kind: "tcp4",
              state: "ESTAB",
              listener: false,
              tcp_ca_state: "Bogus",
            },
          ],
        },
      },
    },
  ],
  [
    "a malformed socket counterparty",
    {
      resources: {
        available: true,
        sockets: {
          top: [
            {
              kind: "tcp4",
              state: "ESTAB",
              listener: false,
              counterparty: { kind: "target", key: "" },
            },
          ],
        },
      },
    },
  ],
  [
    "a malformed socket peer process",
    {
      resources: {
        available: true,
        sockets: {
          top: [
            {
              kind: "tcp4",
              state: "ESTAB",
              listener: false,
              peer_process: { pid: 0, name: "postgres" },
            },
          ],
        },
      },
    },
  ],
  [
    "a malformed parent target",
    {
      process: {
        session: "7",
        command: "app",
        parent_target: { key: "h/p", host: "h", id: "p", pid: -1 },
      },
    },
  ],
  [
    "an unknown seccomp mode",
    {
      process: {
        session: "7",
        command: "app",
        seccomp: "bogus",
      },
    },
  ],
])(
  "a live reply with %s fails with a message that names the live reply",
  (_name, change) => {
    expect(() => parseLive(live(change))).toThrow(/live reply/);
  },
);

test("a live reply accepts counterparty, TCP diagnostics, process security, and user_pct", () => {
  const parsed = parseLive(
    live({
      threads: [
        {
          tid: 42,
          name: "main",
          state: "running",
          cpu_pct: 20,
          user_pct: 15,
          system_pct: 5,
          last_sample: 1000,
        },
      ],
      process: {
        session: "7",
        command: "/usr/bin/app",
        parent_pid: 10,
        parent_target: { key: "h/sup", host: "h", id: "sup", pid: 10 },
        oom_score_adj: -500,
        seccomp: "filter",
        no_new_privs: true,
        cap_effective: "400",
      },
      resources: {
        available: true,
        sockets: {
          top: [
            {
              kind: "tcp4",
              state: "ESTAB",
              listener: false,
              local: "127.0.0.1:50000",
              remote: "127.0.0.1:8080",
              counterparty: {
                kind: "target",
                key: "h/api",
                host: "h",
                id: "api",
                pid: 88,
                match: "connection",
              },
              tcp_ca_state: "Recovery",
              tcp: {
                busy_pct: 40,
                last_send_ms: 100,
                last_recv_ms: 200,
              },
            },
            {
              kind: "tcp4",
              state: "ESTAB",
              listener: false,
              local: "10.0.0.1:50001",
              remote: "10.0.0.5:5432",
              counterparty: { kind: "label", label: "orders-db" },
              peer_process: { pid: 5678, name: "postgres" },
              tcp_ca_state: null,
              tcp: { busy_pct: null },
            },
          ],
        },
      },
    }),
  );
  expect(parsed.resources?.sockets?.top?.[0]?.counterparty?.kind).toBe(
    "target",
  );
  expect(parsed.resources?.sockets?.top?.[0]?.tcp_ca_state).toBe("Recovery");
  expect(parsed.resources?.sockets?.top?.[1]?.peer_process).toEqual({
    pid: 5678,
    name: "postgres",
  });
  expect(parsed.process?.parent_target?.key).toBe("h/sup");
});
