// Linux capability bit numbers from include/uapi/linux/capability.h.
const LINUX_CAPABILITIES: readonly string[] = [
  "CAP_CHOWN",
  "CAP_DAC_OVERRIDE",
  "CAP_DAC_READ_SEARCH",
  "CAP_FOWNER",
  "CAP_FSETID",
  "CAP_KILL",
  "CAP_SETGID",
  "CAP_SETUID",
  "CAP_SETPCAP",
  "CAP_LINUX_IMMUTABLE",
  "CAP_NET_BIND_SERVICE",
  "CAP_NET_BROADCAST",
  "CAP_NET_ADMIN",
  "CAP_NET_RAW",
  "CAP_IPC_LOCK",
  "CAP_IPC_OWNER",
  "CAP_SYS_MODULE",
  "CAP_SYS_RAWIO",
  "CAP_SYS_CHROOT",
  "CAP_SYS_PTRACE",
  "CAP_SYS_PACCT",
  "CAP_SYS_ADMIN",
  "CAP_SYS_BOOT",
  "CAP_SYS_NICE",
  "CAP_SYS_RESOURCE",
  "CAP_SYS_TIME",
  "CAP_SYS_TTY_CONFIG",
  "CAP_MKNOD",
  "CAP_LEASE",
  "CAP_AUDIT_WRITE",
  "CAP_AUDIT_CONTROL",
  "CAP_SETFCAP",
  "CAP_MAC_OVERRIDE",
  "CAP_MAC_ADMIN",
  "CAP_SYSLOG",
  "CAP_WAKE_ALARM",
  "CAP_BLOCK_SUSPEND",
  "CAP_AUDIT_READ",
  "CAP_PERFMON",
  "CAP_BPF",
  "CAP_CHECKPOINT_RESTORE",
];

export interface CapabilitySummary {
  names: readonly string[];
  unknownBits: number;
  hex: string;
  text: string;
  detail: string;
}

/** Decodes a Linux CapEff hex string into a readable summary, or null when invalid/missing. */
export function describeCapabilities(
  rawHex: string | null | undefined,
): CapabilitySummary | null {
  if (!rawHex || !/^[0-9a-f]+$/i.test(rawHex)) return null;
  const mask = BigInt("0x" + rawHex);
  const hex = "0x" + rawHex.toLowerCase();
  if (mask === 0n) {
    return {
      names: [],
      unknownBits: 0,
      hex,
      text: "None",
      detail: `None (${hex})`,
    };
  }
  const names: string[] = [];
  for (let bit = 0; bit < LINUX_CAPABILITIES.length; bit++) {
    if ((mask & (1n << BigInt(bit))) !== 0n) {
      const cap = LINUX_CAPABILITIES[bit];
      if (cap) names.push(cap);
    }
  }
  let remaining = mask >> BigInt(LINUX_CAPABILITIES.length);
  let unknownBits = 0;
  while (remaining > 0n) {
    if ((remaining & 1n) !== 0n) unknownBits++;
    remaining >>= 1n;
  }
  const total = names.length + unknownBits;
  const fullList = [
    ...names,
    ...(unknownBits > 0
      ? [`+${String(unknownBits)} unknown bit${unknownBits > 1 ? "s" : ""}`]
      : []),
  ].join(", ");
  let text: string;
  if (unknownBits === 0 && names.length === LINUX_CAPABILITIES.length) {
    text = `All (${String(names.length)}) · ${hex}`;
  } else if (total <= 3) {
    text = `${fullList} (${hex})`;
  } else {
    text = `${String(total)} caps (${names.slice(0, 2).join(", ")}, …) · ${hex}`;
  }
  return {
    names,
    unknownBits,
    hex,
    text,
    detail: `${fullList} (${hex})`,
  };
}
