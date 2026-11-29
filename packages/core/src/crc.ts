/**
 * DUML frame CRCs — parameters VERIFIED against DJI's own tables shipped in the
 * OTA package (byte-identical, 256/256 entries; see dji_robomaster_re
 * NOTES/14_raw_protocol_spec.md §2 and tools/duml_crc_tables.py).
 *
 *  CRC-8  : poly 0x31, reflected 0x8c, init 0x77, over header bytes 0..2
 *  CRC-16 : poly 0x1021, reflected 0x8408, init 0x3692, over all bytes before
 *           the trailer, appended low byte first
 */

function buildTable(reflectedPoly: number): Uint8Array {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ reflectedPoly : c >>> 1;
    t[i] = c;
  }
  return t;
}

const CRC8_TABLE = buildTable(0x8c);
const CRC16_LO = new Uint8Array(256);
const CRC16_HI = new Uint8Array(256);
{
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
    CRC16_LO[i] = c & 0xff;
    CRC16_HI[i] = (c >>> 8) & 0xff;
  }
}

export function crc8(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0x77;
  for (let i = start; i < end; i++) crc = CRC8_TABLE[crc ^ bytes[i]!]!;
  return crc;
}

export function crc16(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let lo = 0x92; // init 0x3692, reflected byte order
  let hi = 0x36;
  for (let i = start; i < end; i++) {
    const next = lo ^ bytes[i]!;
    lo = hi ^ CRC16_LO[next]!;
    hi = CRC16_HI[next]!;
  }
  return ((hi << 8) | lo) >>> 0;
}
