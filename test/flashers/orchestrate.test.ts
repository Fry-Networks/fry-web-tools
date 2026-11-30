import { describe, expect, it } from "vitest";
import { FakePicoboot, FLASH_BASE } from "../fakes/fake-picoboot.js";
import { FakeBk7231n } from "../fakes/fake-bk7231n.js";
import {
  flashPico,
  flashBeken,
  validateBekenParts,
} from "../../src/flashers/orchestrate.js";
import { UF2_FAMILY, buildUf2 } from "../../src/flashers/uf2.js";

describe("orchestrated installs through fake devices", () => {
  it("Pico: UF2 part is written, verified, device rebooted", async () => {
    const dev = new FakePicoboot("RP2040", 16384);
    const bin = new Uint8Array(5000).map((_, i) => (i * 3) & 0xff);
    const uf2 = buildUf2(bin, FLASH_BASE, UF2_FAMILY.RP2040);
    const msgs: string[] = [];
    await flashPico(dev as any, [{ data: uf2, offset: 0 }], (m) =>
      msgs.push(m),
    );
    expect(dev.flash.slice(0, 5000)).toEqual(bin);
    expect(dev.rebooted).toBe(true);
    expect(msgs.join("|")).toMatch(/Erasing|Writing/);
  });
  it("Pico: raw .bin part at flash base", async () => {
    const dev = new FakePicoboot("RP2350", 16384);
    const bin = new Uint8Array(300).fill(9);
    await flashPico(dev as any, [{ data: bin, offset: 0x10000000 }], () => {});
    expect(dev.flash[0]).toBe(9);
    expect(dev.log.at(-1)!.cmdId).toBe(0x0a);
  });
  it("Pico: wrong-family UF2 aborts before erase or reboot", async () => {
    const dev = new FakePicoboot("RP2350", 16384);
    const uf2 = buildUf2(new Uint8Array(256), FLASH_BASE, UF2_FAMILY.RP2040);
    await expect(
      flashPico(dev as any, [{ data: uf2, offset: 0 }], () => {}),
    ).rejects.toThrow(/family/i);
    expect(dev.log.some((l) => l.cmdId === 0x03)).toBe(false);
    expect(dev.rebooted).toBe(false);
  });
  it("BK7231N: connect, erase, write, verify by CRC, reboot", async () => {
    const dev = new FakeBk7231n();
    const img = new Uint8Array(9000).map((_, i) => (i * 11) & 0xff);
    const msgs: string[] = [];
    await flashBeken(
      dev,
      [{ data: img, offset: 0x11000 }],
      (m) => msgs.push(m),
      {
        sleep: async () => {},
        cmdTimeoutMs: 5,
        baud: 921600,
      },
    );
    expect(dev.flash.slice(0x11000, 0x11000 + 9000)).toEqual(img);
    expect(dev.rebooted).toBe(true);
    expect(dev.baudHistory).toEqual([921600]);
  });
});

describe("BK7231N install safety", () => {
  it("refuses a .uf2 part (LibreTiny container, addresses are not flash offsets)", async () => {
    const dev = new FakeBk7231n();
    const uf2 = buildUf2(new Uint8Array(256), 0x11000, 0x7b3ef230);
    await expect(
      flashBeken(dev, [{ data: uf2, offset: 0x11000 }], () => {}, {
        sleep: async () => {},
        cmdTimeoutMs: 5,
      }),
    ).rejects.toThrow(/uf2/i);
    expect(dev.txFrames).toHaveLength(0);
  });
  it("refuses a part whose offset is inside the bootloader", async () => {
    const dev = new FakeBk7231n();
    await expect(
      flashBeken(dev, [{ data: new Uint8Array(100), offset: 0 }], () => {}, {
        sleep: async () => {},
        cmdTimeoutMs: 5,
      }),
    ).rejects.toThrow(/bootloader/);
    expect(dev.flash.slice(0, 100)).toEqual(new Uint8Array(100).fill(0xff));
    expect(dev.txFrames).toHaveLength(0); // rejected before any I/O
  });
  it("writes a 0x11000 app image (non-sector-sized) and covers the last partial sector", async () => {
    const dev = new FakeBk7231n();
    const img = new Uint8Array(0x1000 * 3 + 0xf70).map(
      (_, i) => (i * 13) & 0xff,
    );
    await flashBeken(dev, [{ data: img, offset: 0x11000 }], () => {}, {
      sleep: async () => {},
      cmdTimeoutMs: 5,
    });
    expect(dev.flash.slice(0x11000, 0x11000 + img.length)).toEqual(img);
    expect(dev.flash[0x11000 + img.length]).toBe(0xff);
  });
});

describe("validateBekenParts (manifest pre-flight)", () => {
  it("accepts the final app part at 0x11000 with an .rbl name", () => {
    expect(() =>
      validateBekenParts([
        { path: "boards/fry-bk7231n-app.0x011000.rbl", offset: 0x11000 },
      ]),
    ).not.toThrow();
  });
  it("rejects offsets below 0x11000 with a clear error", () => {
    for (const offset of [0, 0x10000, 0x10fff]) {
      expect(() => validateBekenParts([{ path: "x.bin", offset }])).toThrow(
        /inside the bootloader/,
      );
    }
  });
  it("rejects .uf2 paths and UF2 content", () => {
    expect(() =>
      validateBekenParts([{ path: "boards/x.uf2", offset: 0x11000 }]),
    ).toThrow(/\.uf2 is not a flash image/);
    expect(() =>
      validateBekenParts([
        { offset: 0x11000, data: buildUf2(new Uint8Array(256), 0x11000, 1) },
      ]),
    ).toThrow(/\.uf2/);
  });
  it("allowBootloader (harness only) permits low offsets but still not UF2", () => {
    expect(() => validateBekenParts([{ offset: 0 }], true)).not.toThrow();
    expect(() =>
      validateBekenParts([{ path: "a.uf2", offset: 0 }], true),
    ).toThrow();
  });
});

describe("validateBekenParts bounds", () => {
  it("rejects wrapped, negative, fractional and NaN offsets and oversize parts", () => {
    for (const offset of [0xffe01000, -1, 1.5, NaN, Infinity, 2 ** 40]) {
      expect(() =>
        validateBekenParts([{ path: "a.rbl", offset }], true),
      ).toThrow();
      expect(() => validateBekenParts([{ path: "a.rbl", offset }])).toThrow();
    }
    expect(() =>
      validateBekenParts([{ offset: 0xff0000, data: new Uint8Array(0x20000) }]),
    ).toThrow(/16 MiB|beyond/i);
    expect(() =>
      validateBekenParts([{ offset: 0x11000, data: new Uint8Array(0x119000) }]),
    ).not.toThrow();
  });
  it("flashBeken refuses a wrapped manifest offset before any wire traffic", async () => {
    const dev = new FakeBk7231n();
    await expect(
      flashBeken(
        dev,
        [{ data: new Uint8Array(100), offset: 0xffe01000 }],
        () => {},
        {
          sleep: async () => {},
          cmdTimeoutMs: 5,
        },
      ),
    ).rejects.toThrow();
    expect(dev.txFrames).toHaveLength(0);
  });
});

describe("Pico flash window and UF2 flags", () => {
  const set = (blk: Uint8Array, flags: number) => {
    const c = blk.slice();
    new DataView(c.buffer).setUint32(8, flags, true);
    return c;
  };
  it("refuses a NOT_MAIN_FLASH UF2 block before erase", async () => {
    const dev = new FakePicoboot("RP2040", 16384);
    const u = set(
      buildUf2(new Uint8Array(256), FLASH_BASE, UF2_FAMILY.RP2040),
      0x2001,
    );
    await expect(
      flashPico(dev as any, [{ data: u, offset: 0 }], () => {}),
    ).rejects.toThrow(/NOT_MAIN_FLASH/);
    expect(dev.log.some((l) => l.cmdId === 0x03)).toBe(false);
  });
  it("refuses UF2 targets outside 0x10000000 + flash size (2 MiB RP2040, 4 MiB RP2350)", async () => {
    const a = new FakePicoboot("RP2040", 16384);
    const u = buildUf2(
      new Uint8Array(256),
      FLASH_BASE + 2 * 1024 * 1024,
      UF2_FAMILY.RP2040,
    );
    await expect(
      flashPico(a as any, [{ data: u, offset: 0 }], () => {}),
    ).rejects.toThrow(/window|outside/i);
    expect(a.log.some((l) => l.cmdId === 0x03)).toBe(false);
    const b = new FakePicoboot("RP2350", 16384);
    const ok = buildUf2(
      new Uint8Array(256),
      FLASH_BASE + 4 * 1024 * 1024 - 256,
      UF2_FAMILY.RP2350_ARM_S,
    );
    // inside the 4 MiB window: passes the host check (erase happens on the fake)
    // (the fake only has 16 KiB, so the device side fails later, but never
    // with a window error and only after the erase was issued)
    const err = await flashPico(
      b as any,
      [{ data: ok, offset: 0 }],
      () => {},
    ).then(
      () => null,
      (e: Error) => e,
    );
    expect(String(err?.message ?? "")).not.toMatch(/window|outside/i);
    expect(b.log.some((l) => l.cmdId === 0x03)).toBe(true);
    const c = buildUf2(
      new Uint8Array(256),
      FLASH_BASE + 4 * 1024 * 1024,
      UF2_FAMILY.RP2350_ARM_S,
    );
    const d = new FakePicoboot("RP2350", 16384);
    await expect(
      flashPico(d as any, [{ data: c, offset: 0 }], () => {}),
    ).rejects.toThrow(/window|outside/i);
  });
  it("range-checks raw .bin parts on the host", async () => {
    for (const offset of [0xffe01000, -1, 1.5, NaN, 0x20000000, 0x11000000]) {
      const dev = new FakePicoboot("RP2040", 16384);
      await expect(
        flashPico(
          dev as any,
          [{ data: new Uint8Array(256), offset }],
          () => {},
        ),
      ).rejects.toThrow();
      expect(dev.log.some((l) => l.cmdId === 0x03)).toBe(false);
    }
    const dev = new FakePicoboot("RP2040", 16384);
    await expect(
      flashPico(
        dev as any,
        [
          {
            data: new Uint8Array(4096),
            offset: 0x10000000 + 2 * 1024 * 1024 - 256,
          },
        ],
        () => {},
      ),
    ).rejects.toThrow(/window|outside/i);
  });
});

describe("flashBeken validates every part before the first erase", () => {
  it("a second part out of range leaves the flash untouched", async () => {
    const dev = new FakeBk7231n();
    const before = dev.flash.slice();
    await expect(
      flashBeken(
        dev,
        [
          { data: new Uint8Array(8192).fill(1), offset: 0x11000 },
          {
            data: new Uint8Array(8192).fill(2),
            offset: 2 * 1024 * 1024 - 4096,
          },
        ],
        () => {},
        { sleep: async () => {}, cmdTimeoutMs: 5 },
      ),
    ).rejects.toThrow(/range|flash/i);
    expect(dev.flash).toEqual(before);
    expect(dev.txFrames.some((f) => f.code === 0x0f || f.code === 0x07)).toBe(
      false,
    );
  });
  it("an unaligned second part is refused up front", async () => {
    const dev = new FakeBk7231n();
    await expect(
      flashBeken(
        dev,
        [
          { data: new Uint8Array(4096).fill(1), offset: 0x11000 },
          { data: new Uint8Array(4096).fill(2), offset: 0x20001 },
        ],
        () => {},
        { sleep: async () => {}, cmdTimeoutMs: 5 },
      ),
    ).rejects.toThrow(/aligned/);
    expect(dev.txFrames.some((f) => f.code === 0x0f || f.code === 0x07)).toBe(
      false,
    );
  });
});

describe("empty and overlapping parts", () => {
  it("BK: zero-length and overlapping parts are refused (sector-rounded)", () => {
    expect(() =>
      validateBekenParts([{ offset: 0x11000, data: new Uint8Array(0) }]),
    ).toThrow(/empty|zero/i);
    expect(() =>
      validateBekenParts([
        { offset: 0x11000, data: new Uint8Array(8192) },
        { offset: 0x12000, data: new Uint8Array(100) },
      ]),
    ).toThrow(/overlap/i);
    // same 4 KiB sector counts as overlap: the erase would clobber the first part
    expect(() =>
      validateBekenParts([
        { offset: 0x11000, data: new Uint8Array(100) },
        { offset: 0x11800, data: new Uint8Array(100) },
      ]),
    ).toThrow(/overlap/i);
    expect(() =>
      validateBekenParts([
        { offset: 0x11000, data: new Uint8Array(4096) },
        { offset: 0x12000, data: new Uint8Array(4096) },
      ]),
    ).not.toThrow();
    // pre-download validation (no data yet) still works
    expect(() =>
      validateBekenParts([{ path: "a.rbl", offset: 0x11000 }]),
    ).not.toThrow();
  });
  it("Pico: zero-length and overlapping parts are refused before the first erase", async () => {
    const dev = new FakePicoboot("RP2040", 16384);
    await expect(
      flashPico(
        dev as any,
        [{ data: new Uint8Array(0), offset: 0x10000000 }],
        () => {},
      ),
    ).rejects.toThrow(/empty|zero/i);
    await expect(
      flashPico(
        dev as any,
        [
          { data: new Uint8Array(4096).fill(1), offset: 0x10000000 },
          { data: new Uint8Array(100).fill(2), offset: 0x10000800 },
        ],
        () => {},
      ),
    ).rejects.toThrow(/overlap/i);
    expect(dev.log.some((l) => l.cmdId === 0x03)).toBe(false);
  });
});
