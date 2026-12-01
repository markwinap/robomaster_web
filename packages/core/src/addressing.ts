/**
 * DUML addressing — NOTES/14_raw_protocol_spec.md §3.
 *
 *   packid = (module & 0x1f) | ((instance << 5) & 0xe0)
 *   host id (label, decimal, humans only) = module*100 + instance
 */
export function host2byte(module: number, instance: number): number {
  return (module & 0x1f) | ((instance << 5) & 0xe0);
}

export function byte2host(packid: number): { module: number; instance: number } {
  return { module: packid & 0x1f, instance: (packid >>> 5) & 0x7 };
}

/** The SDK client occupies host 906 → packid 0xc9. */
export const CLIENT_PACKID = host2byte(9, 6); // 0xc9
/** hdvt / air unit — the default command receiver, host 900 → packid 0x09. */
export const TARGET_PACKID = host2byte(9, 0); // 0x09
/** The USB CDC gadget has exactly one host slot: host 1000 → packid 0x0a.
 *  VERIFIED on fw 00.06.0521 — frames sent from 0xc9 on that channel are
 *  ignored outright, and a second node (0x0b) is never answered. One cable,
 *  one client. */
export const HOST_PACKID = host2byte(10, 0); // 0x0a

/** The wireless DUML route occupies pc/3: host 1003 → packid 0x6a. VERIFIED on
 *  fw 00.06.0521 — the bus router resolves 0x6a back to host 1003 and answers
 *  frames sent from it on the patched TCP 22350 route (NOTES/16). */
export const PC3_PACKID = host2byte(10, 3); // 0x6a

export const PACKID = {
  camera: host2byte(1, 0), // 0x01
  chassis: host2byte(3, 6), // 0xc3
  gimbal: host2byte(4, 0), // 0x04
  fc: host2byte(8, 1), // 0x28
  battery: host2byte(11, 0), // 0x0b
  vision: host2byte(17, 7), // 0xf1
  gripper: host2byte(27, 1), // 0x3b
  arm: host2byte(27, 2), // 0x5b
  blaster: host2byte(23, 0), // 0x17
  servo: (id: number) => host2byte(25, id),
  sensorAdapter: (id: number) => host2byte(22, id),
} as const;

/** cmdsets — §4. */
export const CMD_SET = {
  COMMON: 0x00,
  CAMERA: 0x02,
  GIMBAL: 0x04,
  VISION: 0x0a,
  ARM_SUB: 0x33,
  RM: 0x3f,
  VBUS: 0x48,
} as const;
