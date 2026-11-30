// UF2 (microsoft/uf2, MIT) block parser/builder for RP2040/RP2350 targets.
// Constants follow pico-sdk boot/uf2.h (BSD-3).
export const UF2_MAGIC0 = 0x0a324655;
export const UF2_MAGIC1 = 0x9e5d5157;
export const UF2_MAGIC_END = 0x0ab16f30;
export const UF2_FLAG_FAMILY = 0x00002000;
export const FLASH_BASE = 0x10000000;
export const FLASH_MAX = 0x11000000;

export const UF2_FAMILY = {
  RP2040: 0xe48bff56,
  ABSOLUTE: 0xe48bff57,
  DATA: 0xe48bff58,
  RP2350_ARM_S: 0xe48bff59,
  RP2350_RISCV: 0xe48bff5a,
  RP2350_ARM_NS: 0xe48bff5b,
} as const;

export type RpChip = "RP2040" | "RP2350";

export class Uf2Error extends Error {}

export const UF2_FLAG_NOT_MAIN_FLASH = 0x00000001;

export interface Uf2Block {
  addr: number;
  data: Uint8Array;
  familyId: number | undefined;
  blockNo: number;
  numBlocks: number;
}

const view = (b: Uint8Array) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);

export const isUf2 = (buf: Uint8Array): boolean => {
  if (buf.length < 512 || buf.length % 512) return false;
  const dv = view(buf);
  return (
    dv.getUint32(0, true) === UF2_MAGIC0 && dv.getUint32(4, true) === UF2_MAGIC1
  );
};

export const parseUf2 = (buf: Uint8Array): Uf2Block[] => {
  if (buf.length === 0) throw new Uf2Error("UF2 file is empty");
  if (buf.length % 512)
    throw new Uf2Error("UF2 size is not a multiple of 512 bytes");
  const blocks: Uf2Block[] = [];
  for (let o = 0; o < buf.length; o += 512) {
    const dv = view(buf.subarray(o, o + 512));
    if (
      dv.getUint32(0, true) !== UF2_MAGIC0 ||
      dv.getUint32(4, true) !== UF2_MAGIC1
    ) {
      throw new Uf2Error(`Bad UF2 start magic in block ${o / 512}`);
    }
    if (dv.getUint32(508, true) !== UF2_MAGIC_END) {
      throw new Uf2Error(`Bad UF2 end magic in block ${o / 512}`);
    }
    const size = dv.getUint32(16, true);
    if (size !== 256) {
      throw new Uf2Error(
        `UF2 block ${o / 512} has a ${size}-byte payload, expected 256`,
      );
    }
    const flags = dv.getUint32(8, true);
    if (flags & UF2_FLAG_NOT_MAIN_FLASH) {
      throw new Uf2Error(
        `UF2 block ${o / 512} has the NOT_MAIN_FLASH flag, it is not a flash image`,
      );
    }
    blocks.push({
      addr: dv.getUint32(12, true),
      data: buf.slice(o + 32, o + 32 + size),
      familyId: flags & UF2_FLAG_FAMILY ? dv.getUint32(28, true) : undefined,
      blockNo: dv.getUint32(20, true),
      numBlocks: dv.getUint32(24, true),
    });
  }
  checkUf2Complete(blocks);
  return blocks;
};

/**
 * A block set is accepted when EITHER numbering scheme is self-consistent:
 * (a) whole file: every block has the same numBlocks == the total count and
 *     blockNo 0..N-1 each appear exactly once in the file;
 * (b) per family: inside each family numBlocks == that family's count and
 *     blockNo 0..n-1 each appear exactly once (concatenated UF2s, picotool
 *     absolute blocks next to the image).
 * Truncated, duplicated or mixed numbering is refused before any erase.
 */
const numberingOk = (g: Uf2Block[]): string | undefined => {
  const n = g[0].numBlocks;
  if (g.some((b) => b.numBlocks !== n)) {
    return "UF2 blocks disagree about numBlocks";
  }
  if (n !== g.length) {
    return `UF2 is incomplete or has extra blocks: numBlocks is ${n} but ${g.length} blocks are present`;
  }
  const seen = new Set<number>();
  for (const b of g) {
    if (b.blockNo >= n || seen.has(b.blockNo)) {
      return `UF2 block number ${b.blockNo} is out of range or duplicated`;
    }
    seen.add(b.blockNo);
  }
  return undefined;
};

const checkUf2Complete = (blocks: Uf2Block[]): void => {
  const whole = numberingOk(blocks);
  if (whole === undefined) return;
  const byFamily = new Map<number | undefined, Uf2Block[]>();
  for (const b of blocks) {
    const g = byFamily.get(b.familyId) ?? [];
    g.push(b);
    byFamily.set(b.familyId, g);
  }
  for (const g of byFamily.values()) {
    const err = numberingOk(g);
    if (err !== undefined) throw new Uf2Error(err);
  }
};

const acceptedFamilies: Record<RpChip, number[]> = {
  RP2040: [UF2_FAMILY.RP2040, UF2_FAMILY.ABSOLUTE],
  RP2350: [UF2_FAMILY.RP2350_ARM_S, UF2_FAMILY.ABSOLUTE],
};

const familyName = (id: number | undefined): string => {
  switch (id) {
    case UF2_FAMILY.RP2040:
      return "RP2040";
    case UF2_FAMILY.RP2350_ARM_S:
      return "RP2350 (ARM secure)";
    case UF2_FAMILY.RP2350_ARM_NS:
      return "RP2350 (ARM non-secure)";
    case UF2_FAMILY.RP2350_RISCV:
      return "RP2350 (RISC-V)";
    case UF2_FAMILY.ABSOLUTE:
      return "absolute";
    case undefined:
      return "none";
    default:
      return "0x" + id.toString(16);
  }
};

/** Throws unless every block carries a family the detected chip can run. */
export const checkUf2Family = (blocks: Uf2Block[], chip: RpChip): void => {
  for (const b of blocks) {
    if (b.familyId === undefined) {
      throw new Uf2Error("UF2 has no family id; refusing to flash it blind");
    }
    if (b.familyId === UF2_FAMILY.RP2350_RISCV && chip === "RP2350") {
      throw new Uf2Error(
        "This UF2 is for RISC-V cores, the installer only supports ARM-S builds",
      );
    }
    if (!acceptedFamilies[chip].includes(b.familyId)) {
      throw new Uf2Error(
        `UF2 family ${familyName(b.familyId)} does not match the detected ${chip}`,
      );
    }
  }
};

export interface Segment {
  addr: number;
  data: Uint8Array;
}

/** Group blocks into contiguous flash segments, 4 KiB aligned and 0xFF padded. */
export const uf2ToSegments = (
  blocks: Uf2Block[],
  flashSize = FLASH_MAX - FLASH_BASE,
): Segment[] => {
  const sorted = [...blocks].sort((a, b) => a.addr - b.addr);
  for (const b of sorted) {
    if (b.addr < FLASH_BASE || b.addr + 256 > FLASH_BASE + flashSize) {
      throw new Uf2Error(
        `UF2 block at 0x${b.addr.toString(16)} is outside the flash window 0x${FLASH_BASE.toString(16)}+0x${flashSize.toString(16)} (RAM images are not supported)`,
      );
    }
  }
  const groups: Uf2Block[][] = [];
  for (const b of sorted) {
    const g = groups[groups.length - 1];
    const last = g?.[g.length - 1];
    if (g && last && b.addr - last.addr <= 256 && b.addr !== last.addr)
      g.push(b);
    else if (g && last && b.addr === last.addr) g[g.length - 1] = b;
    else groups.push([b]);
  }
  // merge groups that share a 4 KiB sector
  const segs: Segment[] = [];
  for (const g of groups) {
    const start = g[0].addr & ~0xfff;
    const end = (g[g.length - 1].addr + 256 + 0xfff) & ~0xfff;
    const prev = segs[segs.length - 1];
    if (prev && prev.addr + prev.data.length > start) {
      const need = end - prev.addr;
      if (need > prev.data.length) {
        const n = new Uint8Array(need).fill(0xff);
        n.set(prev.data);
        prev.data = n;
      }
      for (const b of g) prev.data.set(b.data, b.addr - prev.addr);
      continue;
    }
    const data = new Uint8Array(end - start).fill(0xff);
    for (const b of g) data.set(b.data, b.addr - start);
    segs.push({ addr: start, data });
  }
  return segs;
};

/** Wrap a flat binary into UF2 blocks (used for restore images). */
export const buildUf2 = (
  bin: Uint8Array,
  base: number,
  familyId: number,
): Uint8Array => {
  const n = Math.ceil(bin.length / 256);
  const out = new Uint8Array(n * 512);
  for (let i = 0; i < n; i++) {
    const dv = view(out.subarray(i * 512, i * 512 + 512));
    dv.setUint32(0, UF2_MAGIC0, true);
    dv.setUint32(4, UF2_MAGIC1, true);
    dv.setUint32(8, UF2_FLAG_FAMILY, true);
    dv.setUint32(12, base + i * 256, true);
    dv.setUint32(16, 256, true);
    dv.setUint32(20, i, true);
    dv.setUint32(24, n, true);
    dv.setUint32(28, familyId, true);
    out.set(bin.subarray(i * 256, i * 256 + 256), i * 512 + 32);
    dv.setUint32(508, UF2_MAGIC_END, true);
  }
  return out;
};
