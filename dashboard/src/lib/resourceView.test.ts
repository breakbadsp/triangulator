import { describe, expect, it } from "vitest";
import type { Resources, ResourceSocket } from "../api/types";
import {
  fullestSockets,
  networkRows,
  processIoFacts,
  resourceTiles,
  sampleInterval,
  scopeOf,
  socketCells,
  socketNotes,
} from "./resourceView";
import { asResourcePoints } from "./assess/memory";
const socket = (extra: Partial<ResourceSocket>): ResourceSocket => ({
  kind: "tcp4",
  state: "ESTAB",
  listener: false,
  rx_queue: 0,
  tx_queue: 0,
  ...extra,
});
describe("resource views", () => {
  it("shows the measured interval next to the configured one only when longer (#225)", () => {
    const at = (elapsed_s: number | null): Resources => ({
      available: true,
      interval_s: 2,
      elapsed_s,
    });
    expect(sampleInterval(at(null))).toBe("every 2 s");
    expect(sampleInterval(at(2.004))).toBe("every 2 s");
    expect(sampleInterval(at(2.2))).toBe("every 2 s");
    expect(sampleInterval(at(3.4))).toBe("every 3.4 s (configured 2 s)");
  });
  it("explains slow readers, full listeners and zero-window peers (old 444)", () => {
    expect(
      socketNotes(socket({ listener: true, accept_fill_pct: 125 })),
    ).toContainEqual(["Accept queue full: new connections are dropped", "bad"]);
    expect(socketNotes(socket({ rx_fill_pct: 95 }))).toContainEqual([
      "Receive buffer nearly full: the app is not reading fast enough",
      "bad",
    ]);
    const notes = socketNotes(
      socket({ tx_queue: 500000, tcp: { peer_window: 0, probes: 2 } }),
    );
    expect(notes).toContainEqual([
      "Peer window is zero: the peer is not reading",
      "bad",
    ]);
    expect(notes).toContainEqual(["Zero-window probing (2)", "bad"]);
  });
  it("does not call handshake or unknown windows zero-window peers (old 485)", () => {
    for (const state of ["SYN-SENT", "SYN-RECV"]) {
      const notes = socketNotes(
        socket({
          state,
          tx_queue: 1,
          tcp: { peer_window: 0, rwnd_limited_pct: 50 },
        }),
      )
        .flat()
        .join(" ");
      expect(notes).toMatch(
        state === "SYN-SENT" ? /Connect unanswered/ : /Handshake not finished/,
      );
      expect(notes).not.toMatch(/window/i);
    }
    expect(
      socketNotes(socket({ tx_queue: 1, tcp: { peer_window: null } })),
    ).toEqual([]);
    for (const state of ["ESTAB", "CLOSE-WAIT"])
      expect(
        socketNotes(socket({ state, tx_queue: 1, tcp: { peer_window: 0 } })),
      ).toContainEqual(["Peer window is zero: the peer is not reading", "bad"]);
  });
  it("preserves unknown, partial and measured-zero socket queues (old 534)", () => {
    const queued = (rx_queue: number | null, tx_queue: number | null) => ({
      rx_queue,
      tx_queue,
    });
    const tile = (sockets: Resources["sockets"]) =>
      resourceTiles({ available: true, sockets }, [], "cgroup")
        .find((t) => t[0] === "Queued in sockets")
        ?.slice(1, 3);
    for (const sockets of [
      {},
      {
        tcp: queued(null, null),
        udp: queued(null, null),
        unix: queued(null, null),
      },
      { tcp: queued(10, 20), udp: queued(null, null), unix: queued(0, 0) },
    ])
      expect(tile(sockets)).toEqual(["—", "unread — · unsent —"]);
    expect(
      tile({ tcp: queued(0, 0), udp: queued(0, 0), unix: queued(0, 0) }),
    ).toEqual(["0 B", "unread 0 B · unsent 0 B"]);
    expect(
      tile({ tcp: queued(10, null), udp: queued(0, 0), unix: queued(0, 0) }),
    ).toEqual(["—", "unread 10 B · unsent —"]);
    expect(
      tile({ tcp: queued(10, 20), udp: queued(30, 40), unix: queued(50, 60) }),
    ).toEqual(["210 B", "unread 90 B · unsent 120 B"]);
  });
  it("uses stored deltas in the chosen range and falls back to host PSI", () => {
    const r: Resources = {
      available: true,
      network: { listen_drops: { delta: 0, total: 90, per_s: 0 } },
    };
    expect(networkRows(r, []).rows[0]?.range).toBeNull();
    expect(
      networkRows(
        r,
        asResourcePoints([
          {
            ts: 1,
            pid: 4,
            elapsed_s: 2,
            rss_bytes: null,
            listen_drops_delta: 3,
          },
          {
            ts: 2,
            pid: 5,
            elapsed_s: 2,
            rss_bytes: null,
            listen_drops_delta: 4,
          },
        ]),
      ).rows[0]?.range,
    ).toBe(7);
    expect(scopeOf(r, "cgroup")).toBe("host");
    expect(
      scopeOf(
        { ...r, pressure: { cgroup: { cpu: { some: { avg10: 0 } } } } },
        "cgroup",
      ),
    ).toBe("cgroup");
  });

  it("surfaces TCP congestion state, stall timers, busy share, and counterparty names", () => {
    const stalled = socket({
      local: "10.0.0.1:41000",
      remote: "10.0.0.5:5432",
      counterparty: { kind: "label", label: "orders-db" },
      rx_queue: 2048,
      tx_queue: 8192,
      tcp_ca_state: "Recovery",
      tcp: {
        rtt_ms: 4.5,
        retrans: 3,
        busy_pct: 75,
        last_send_ms: 12000,
        last_recv_ms: 8000,
        peer_window: 0,
      },
    });
    const notes = socketNotes(stalled);
    expect(notes).toContainEqual([
      "orders-db window is zero: the peer is not reading",
      "bad",
    ]);
    expect(notes).toContainEqual([
      "TCP congestion: Recovery (packet loss)",
      "bad",
    ]);
    expect(notes).toContainEqual([
      "Send stalled: no data sent for 12 s",
      "bad",
    ]);
    expect(notes).toContainEqual(["Unread data idle: last received 8 s ago"]);
    expect(notes).toContainEqual(["TCP busy sending 75.0% of the time"]);

    const cells = socketCells(stalled);
    expect(cells.tcpHint).toContain("CA state Recovery");
    expect(cells.tcpHint).toContain("busy 75.0%");
    expect(cells.tcpHint).toContain("last send 12 s ago");

    const lossOnly = socket({ tcp_ca_state: "Loss" });
    expect(
      fullestSockets({ available: true, sockets: { top: [lossOnly] } }, true)
        .rows,
    ).toHaveLength(1);
  });

  it("uses local target and peer_process names in socket notes and cells", () => {
    const localPeer = socket({
      local: "127.0.0.1:41000",
      remote: "127.0.0.1:6379",
      peer_process: { pid: 4321, name: "redis-server" },
      rx_fill_pct: 90,
      tx_queue: 4096,
      tx_fill_pct: 88,
    });
    const notes = socketNotes(localPeer, "orders-api");
    expect(notes).toContainEqual([
      "Receive buffer nearly full: orders-api is not reading fast enough",
      "bad",
    ]);
    expect(notes).toContainEqual([
      "Send buffer nearly full: redis-server or network is behind",
      "bad",
    ]);
    const cells = socketCells(localPeer, "orders-api");
    expect(cells.peer).toBe("127.0.0.1:41000 → redis-server (127.0.0.1:6379)");
    expect(cells.peerHint).toBe("Local process redis-server (PID 4321)");
  });

  it("builds process syscall and block I/O facts when extended rates exist", () => {
    expect(processIoFacts({ available: true, io: { read_bps: 100 } })).toEqual(
      [],
    );
    const facts = processIoFacts({
      available: true,
      io: {
        syscr_per_s: 1250,
        syscw_per_s: 4.5,
        rchar_bps: 10240,
        wchar_bps: 20480,
        read_bps: 0,
        write_bps: 4096,
        cancelled_write_bps: 2048,
      },
    });
    expect(facts.find((f) => f.label === "Read syscalls (syscr)")?.value).toBe(
      "1250/s",
    );
    expect(facts.find((f) => f.label === "Write syscalls (syscw)")?.value).toBe(
      "4.5/s",
    );
    expect(facts.find((f) => f.label === "Cancelled writes")).toEqual({
      label: "Cancelled writes",
      value: "2.0 KB/s",
      highlight: true,
    });
  });
});
