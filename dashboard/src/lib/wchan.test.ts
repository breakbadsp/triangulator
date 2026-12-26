import { describe, expect, it } from "vitest";
import { wchanHint } from "./wchan";

describe("wchanHint", () => {
  it("explains known Linux 6.x/7.x kernel wait-channel symbols", () => {
    expect(wchanHint("__futex_wait")).toMatch(/futex/i);
    expect(wchanHint("futex_wait_queue")).toMatch(/futex/i);
    expect(wchanHint("ep_poll")).toMatch(/epoll_wait/i);
    expect(wchanHint("anon_pipe_read")).toMatch(/pipe/i);
    expect(wchanHint("anon_pipe_write")).toMatch(/pipe/i);
    expect(wchanHint("pipe_wait_readable")).toMatch(/pipe/i);
    expect(wchanHint("__skb_wait_for_more_packets")).toMatch(/socket/i);
    expect(wchanHint("rq_qos_wait")).toMatch(/block I\/O/i);
    expect(wchanHint("folio_wait_bit_common")).toMatch(/folio/i);
    expect(wchanHint("balance_dirty_pages")).toMatch(/dirty page/i);
    expect(wchanHint("blk_mq_get_tag")).toMatch(/block device/i);
    expect(wchanHint("sk_wait_data")).toMatch(/socket/i);
    expect(wchanHint("hrtimer_nanosleep")).toMatch(/nanosleep/i);
  });

  it("returns null for empty, untimed-ambiguous, or unfamiliar symbols", () => {
    expect(wchanHint(undefined)).toBeNull();
    expect(wchanHint("")).toBeNull();
    expect(wchanHint("schedule_timeout")).toBeNull();
    expect(wchanHint("my_custom_vendor_wait_fn")).toBeNull();
    expect(wchanHint("toString")).toBeNull();
  });
});
