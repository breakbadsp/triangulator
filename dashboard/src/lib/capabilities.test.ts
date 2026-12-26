import { describe, expect, it } from "vitest";
import { describeCapabilities } from "./capabilities";

describe("describeCapabilities", () => {
  it("decodes zero, small sets, full root sets, and unknown high bits", () => {
    expect(describeCapabilities("0")).toEqual({
      names: [],
      unknownBits: 0,
      hex: "0x0",
      text: "None",
      detail: "None (0x0)",
    });

    // CAP_NET_BIND_SERVICE (bit 10 = 0x400) + CAP_SYS_NICE (bit 23 = 0x800000)
    const small = describeCapabilities("800400");
    expect(small?.names).toEqual(["CAP_NET_BIND_SERVICE", "CAP_SYS_NICE"]);
    expect(small?.text).toBe("CAP_NET_BIND_SERVICE, CAP_SYS_NICE (0x800400)");

    // Full 41 Linux capabilities (bits 0..40)
    const all = describeCapabilities("1ffffffffff");
    expect(all?.names).toHaveLength(41);
    expect(all?.text).toBe("All (41) · 0x1ffffffffff");

    // High unknown bit (bit 45)
    const high = describeCapabilities("200000000000");
    expect(high?.unknownBits).toBe(1);
    expect(high?.detail).toContain("+1 unknown bit");
  });

  it("returns null for missing or non-hex input", () => {
    expect(describeCapabilities(null)).toBeNull();
    expect(describeCapabilities(undefined)).toBeNull();
    expect(describeCapabilities("")).toBeNull();
    expect(describeCapabilities("not-hex")).toBeNull();
  });
});
