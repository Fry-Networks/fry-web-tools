import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  UF2_FAMILY,
  Uf2Error,
  buildUf2,
  checkUf2Family,
  isUf2,
  parseUf2,
  uf2ToSegments,
} from "../../src/flashers/uf2.js";

const block = (
  addr: number,
  fill: number,
  family: number | undefined,
  n: number,
  total: number,
  payload = 256,
) => {
  const b = new Uint8Array(512);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x0a324655, true);
  dv.setUint32(4, 0x9e5d5157, true);
  dv.setUint32(8, family === undefined ? 0 : 0x2000, true);
  dv.setUint32(12, addr, true);
  dv.setUint32(16, payload, true);
  dv.setUint32(20, n, true);
  dv.setUint32(24, total, true);
  dv.setUint32(28, family ?? 0, true);
  b.fill(fill, 32, 32 + payload);
  dv.setUint32(508, 0x0ab16f30, true);
  return b;
};
const cat = (...p: Uint8Array[]) => {
  const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0));
  let i = 0;
  for (const x of p) {
    o.set(x, i);
    i += x.length;
  }
  return o;
};

describe("uf2 constants (pico-sdk boot/uf2.h)", () => {
  it("has the documented family ids", () => {
    expect(UF2_FAMILY.RP2040).toBe(0xe48bff56);
    expect(UF2_FAMILY.ABSOLUTE).toBe(0xe48bff57);
    expect(UF2_FAMILY.RP2350_ARM_S).toBe(0xe48bff59);
    expect(UF2_FAMILY.RP2350_RISCV).toBe(0xe48bff5a);
    expect(UF2_FAMILY.RP2350_ARM_NS).toBe(0xe48bff5b);
  });
});

describe("parseUf2", () => {
  const f = cat(
    block(0x10000000, 0xaa, UF2_FAMILY.RP2040, 0, 2),
    block(0x10000100, 0xbb, UF2_FAMILY.RP2040, 1, 2),
  );
  it("parses addresses, 256-byte payloads and family", () => {
    expect(isUf2(f)).toBe(true);
    const blocks = parseUf2(f);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].addr).toBe(0x10000000);
    expect(blocks[1].addr).toBe(0x10000100);
    expect(blocks[0].data).toHaveLength(256);
    expect(blocks[1].data[0]).toBe(0xbb);
    expect(blocks[0].familyId).toBe(UF2_FAMILY.RP2040);
  });
  it("rejects bad magic, bad end magic and wrong length", () => {
    const bad = f.slice();
    bad[0] = 0;
    expect(isUf2(bad)).toBe(false);
    expect(() => parseUf2(bad)).toThrow(Uf2Error);
    const bad2 = f.slice();
    bad2[511] = 0;
    expect(() => parseUf2(bad2)).toThrow(/end magic/i);
    expect(() => parseUf2(f.slice(0, 700))).toThrow(/multiple of 512/);
    expect(() => parseUf2(new Uint8Array(0))).toThrow(/empty/i);
  });
  it("rejects payloads that are not 256 bytes", () => {
    expect(() =>
      parseUf2(block(0x10000000, 1, UF2_FAMILY.RP2040, 0, 1, 128)),
    ).toThrow(/256/);
  });
});

describe("checkUf2Family", () => {
  const mk = (fam: number | undefined) =>
    parseUf2(block(0x10000000, 1, fam, 0, 1));
  it("accepts matching families", () => {
    expect(() => checkUf2Family(mk(UF2_FAMILY.RP2040), "RP2040")).not.toThrow();
    expect(() =>
      checkUf2Family(mk(UF2_FAMILY.RP2350_ARM_S), "RP2350"),
    ).not.toThrow();
    expect(() =>
      checkUf2Family(mk(UF2_FAMILY.ABSOLUTE), "RP2040"),
    ).not.toThrow();
    expect(() =>
      checkUf2Family(mk(UF2_FAMILY.ABSOLUTE), "RP2350"),
    ).not.toThrow();
  });
  it("rejects a wrong family for the detected chip", () => {
    expect(() => checkUf2Family(mk(UF2_FAMILY.RP2040), "RP2350")).toThrow(
      /RP2040.*RP2350|RP2350/,
    );
    expect(() => checkUf2Family(mk(UF2_FAMILY.RP2350_ARM_S), "RP2040")).toThrow(
      Uf2Error,
    );
    expect(() => checkUf2Family(mk(UF2_FAMILY.RP2350_RISCV), "RP2350")).toThrow(
      /RISC-V/i,
    );
    expect(() => checkUf2Family(mk(undefined), "RP2040")).toThrow(/family/i);
    expect(() => checkUf2Family(mk(0x1234), "RP2040")).toThrow(/family/i);
  });
});

describe("uf2ToSegments / buildUf2", () => {
  it("builds 4 KiB aligned segments padded with 0xFF and rejects non-flash targets", () => {
    const blocks = parseUf2(
      cat(
        block(0x10000000, 0x11, UF2_FAMILY.RP2040, 0, 3),
        block(0x10000100, 0x22, UF2_FAMILY.RP2040, 1, 3),
        block(0x10002000, 0x33, UF2_FAMILY.RP2040, 2, 3),
      ),
    );
    const segs = uf2ToSegments(blocks);
    expect(segs).toHaveLength(2);
    expect(segs[0].addr).toBe(0x10000000);
    expect(segs[0].data).toHaveLength(4096);
    expect(segs[0].data[0]).toBe(0x11);
    expect(segs[0].data[0x100]).toBe(0x22);
    expect(segs[0].data[0x200]).toBe(0xff);
    expect(segs[1].addr).toBe(0x10002000);
    expect(() =>
      uf2ToSegments(parseUf2(block(0x20000000, 1, UF2_FAMILY.RP2040, 0, 1))),
    ).toThrow(/flash/i);
  });
  it("round-trips a binary through buildUf2", () => {
    const bin = new Uint8Array(600).map((_, i) => i & 0xff);
    const u = buildUf2(bin, 0x10000000, UF2_FAMILY.RP2350_ARM_S);
    expect(u.length % 512).toBe(0);
    const blocks = parseUf2(u);
    expect(blocks).toHaveLength(3);
    expect(blocks[2].numBlocks).toBe(3);
    expect(blocks[0].familyId).toBe(UF2_FAMILY.RP2350_ARM_S);
    expect(blocks[1].addr).toBe(0x10000100);
    expect(blocks[0].data.slice(0, 5)).toEqual(bin.slice(0, 5));
    expect(blocks[2].data[87]).toBe(bin[599]);
    expect(blocks[2].data[88]).toBe(0);
  });
});

describe("UF2 completeness", () => {
  const set = (buf: Uint8Array, blk: number, off: number, v: number) =>
    new DataView(buf.buffer).setUint32(blk * 512 + off, v, true);
  const good = () =>
    buildUf2(new Uint8Array(1024).fill(5), 0x10000000, UF2_FAMILY.RP2040);
  it("accepts a complete set", () => {
    expect(parseUf2(good())).toHaveLength(4);
  });
  it("refuses a truncated set (fewer blocks than numBlocks)", () => {
    expect(() => parseUf2(good().slice(0, 3 * 512))).toThrow(
      /block|incomplete|missing/i,
    );
  });
  it("refuses duplicated and missing block numbers", () => {
    const d = good();
    set(d, 2, 20, 1); // block 1 twice, block 2 missing
    expect(() => parseUf2(d)).toThrow(/block|duplicate|missing/i);
  });
  it("refuses inconsistent numBlocks and out-of-range block numbers", () => {
    const a = good();
    set(a, 3, 24, 5);
    expect(() => parseUf2(a)).toThrow(/numBlocks|block/i);
    const b = good();
    set(b, 3, 20, 9);
    expect(() => parseUf2(b)).toThrow(/block/i);
    const z = good();
    for (let i = 0; i < 4; i++) set(z, i, 24, 0);
    expect(() => parseUf2(z)).toThrow(/block/i);
  });
  it("checks each family separately", () => {
    const a = buildUf2(
      new Uint8Array(512).fill(1),
      0x10000000,
      UF2_FAMILY.RP2040,
    );
    const b = buildUf2(
      new Uint8Array(512).fill(2),
      0x10001000,
      UF2_FAMILY.ABSOLUTE,
    );
    const both = new Uint8Array(a.length + b.length);
    both.set(a);
    both.set(b, a.length);
    expect(parseUf2(both)).toHaveLength(4);
    // drop the last block of the second family: that family is now incomplete
    expect(() => parseUf2(both.slice(0, both.length - 512))).toThrow(
      /block|incomplete|missing/i,
    );
  });
});

describe("UF2 numbering schemes (pico-sdk / picotool absolute blocks)", () => {
  const A = UF2_FAMILY.RP2350_ARM_S;
  const ABS = UF2_FAMILY.ABSOLUTE;
  const ABS_ADDR = 0x10ffff00;
  const arm = (total: number, firstNo = 0) =>
    [0, 1, 2, 3].map((i) =>
      block(0x10000000 + i * 256, 1, A, firstNo + i, total),
    );
  it("accepts whole-file numbering with an absolute block next to ARM_S blocks", () => {
    const f = cat(...arm(5), block(ABS_ADDR, 9, ABS, 4, 5));
    expect(parseUf2(f)).toHaveLength(5);
  });
  it("accepts per-family numbering with the same layout", () => {
    const f = cat(...arm(4), block(ABS_ADDR, 9, ABS, 0, 1));
    expect(parseUf2(f)).toHaveLength(5);
  });
  it("still refuses a truncated whole-file set (2 of 100) and mixed numBlocks", () => {
    expect(() =>
      parseUf2(
        cat(block(0x10000000, 1, A, 0, 100), block(0x10000100, 1, A, 1, 100)),
      ),
    ).toThrow(/incomplete|block/i);
    expect(() =>
      parseUf2(cat(...arm(5), block(ABS_ADDR, 9, ABS, 4, 7))),
    ).toThrow(/block/i);
  });
  it("still refuses duplicate block numbers in either scheme", () => {
    expect(() =>
      parseUf2(
        cat(
          ...arm(5).slice(0, 3),
          block(0x10000300, 1, A, 2, 5),
          block(ABS_ADDR, 9, ABS, 4, 5),
        ),
      ),
    ).toThrow(/duplicat|block/i);
    expect(() =>
      parseUf2(
        cat(block(0x10000000, 1, A, 0, 2), block(0x10000100, 1, A, 0, 2)),
      ),
    ).toThrow(/duplicat|block/i);
  });
  it("the absolute block goes through the unchanged family and window rules", () => {
    const f = cat(...arm(5), block(ABS_ADDR, 9, ABS, 4, 5));
    const blocks = parseUf2(f);
    expect(() => checkUf2Family(blocks, "RP2350")).not.toThrow();
    expect(() => checkUf2Family(blocks, "RP2040")).toThrow(/family/i);
    // inside the 16 MiB window it is a normal flash block, outside the 4 MiB chip window it is refused
    expect(() => uf2ToSegments(blocks)).not.toThrow();
    expect(() => uf2ToSegments(blocks, 4 * 1024 * 1024)).toThrow(/window/i);
  });
  const real = [
    "/mnt/storage/cc-runs/fry/oneshot-fry-web-tools-v0433-20261130T155342Z/builds/rpipicow/firmware.uf2",
    "/mnt/storage/cc-runs/fry/oneshot-fry-web-tools-v0433-20261130T155342Z/builds/rpipico2w/firmware.uf2",
    "/mnt/storage/cc-runs/fry/oneshot-fry-web-tools-v0433-20261130T155342Z/builds/rpipicow-oled/firmware.uf2",
    "/mnt/storage/cc-runs/fry/oneshot-fry-web-tools-v0433-20261130T155342Z/backups/pico-pre-v0433-full.uf2",
  ];
  for (const f of real) {
    it.skipIf(!existsSync(f))(
      `the real file parses: ${f.split("/").slice(-2).join("/")}`,
      () => {
        expect(
          parseUf2(new Uint8Array(readFileSync(f))).length,
        ).toBeGreaterThan(0);
      },
    );
  }
});
