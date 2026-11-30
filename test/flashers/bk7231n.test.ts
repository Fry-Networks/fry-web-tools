import { describe, expect, it } from "vitest";
import { FakeBk7231n } from "../fakes/fake-bk7231n.js";
import {
  Bk7231n,
  BK7231N_CHIP_ID,
  BkError,
  encodeCommand,
} from "../../src/flashers/bk7231n.js";
import { crc32 } from "../../src/flashers/crc32.js";

const mk = (size = 2 * 1024 * 1024) => {
  const dev = new FakeBk7231n(size);
  const bk = new Bk7231n(dev, { sleep: async () => {}, cmdTimeoutMs: 5 });
  return { dev, bk };
};
const image = (n: number, seed = 1) =>
  new Uint8Array(n).map((_, i) => (i * seed + 3) & 0xff);

describe("BK7231N framing", () => {
  it("encodes the link-check as 01 E0 FC 01 00", () => {
    expect(Array.from(encodeCommand(0x00, new Uint8Array(0), false))).toEqual([
      0x01, 0xe0, 0xfc, 0x01, 0x00,
    ]);
  });
  it("encodes long commands as 01 E0 FC FF F4 <len16> <code> <payload>", () => {
    const f = encodeCommand(0x09, Uint8Array.of(1, 2, 3, 4), true);
    expect(Array.from(f)).toEqual([
      0x01, 0xe0, 0xfc, 0xff, 0xf4, 5, 0, 0x09, 1, 2, 3, 4,
    ]);
  });
});

describe("BK7231N protocol replay", () => {
  it("link-check sync, with noise before the response", async () => {
    const { dev, bk } = mk();
    dev.noiseBeforeResponse = true;
    expect(await bk.linkCheck(3)).toBe(true);
    expect(dev.txFrames[0]).toMatchObject({ code: 0x00, long: false });
  });
  it("link-check fails on a silent (non-Beken) port", async () => {
    const { dev, bk } = mk();
    dev.silent = true;
    expect(await bk.linkCheck(3)).toBe(false);
    expect(dev.txFrames).toHaveLength(3);
  });
  it("reads the chip id register 0x800000", async () => {
    const { dev, bk } = mk();
    expect(await bk.readChipId()).toBe(BK7231N_CHIP_ID);
    expect(BK7231N_CHIP_ID).toBe(0x7231c);
    expect(dev.txFrames[0].code).toBe(0x03);
    expect(Array.from(dev.txFrames[0].payload)).toEqual([0, 0, 0x80, 0]);
  });
  it("reads the flash id and derives size", async () => {
    const { bk } = mk(4 * 1024 * 1024);
    const f = await bk.readFlashId();
    expect(f.size).toBe(4 * 1024 * 1024);
  });
  it("switches baud: command, then host port, then device answers at the new speed", async () => {
    const { dev, bk } = mk();
    await bk.setBaudRate(921600);
    expect(dev.baudHistory).toEqual([921600]);
    const f = dev.txFrames[0];
    expect(f.code).toBe(0x0f);
    expect(f.long).toBe(false);
    expect(f.payload).toHaveLength(5);
    expect(new DataView(f.payload.buffer).getUint32(0, true)).toBe(921600);
    expect(f.payload[4]).toBe(20); // delay ms
    expect(await bk.linkCheck(1)).toBe(true); // still talking
  });
  it("connect(): link, chip id check, flash size, baud", async () => {
    const { dev, bk } = mk();
    const info = await bk.connect({ baud: 921600 });
    expect(info).toEqual({ chipId: 0x7231c, flashSize: 2 * 1024 * 1024 });
    expect(dev.baudHistory).toEqual([921600]);
  });
  it("connect() refuses an unknown chip id", async () => {
    const { dev, bk } = mk();
    dev.chipId = 0x7238;
    await expect(bk.connect()).rejects.toThrow(/chip id/i);
  });
  it("connect() fails when nothing answers", async () => {
    const { dev, bk } = mk();
    dev.silent = true;
    await expect(bk.connect({ tries: 2 })).rejects.toBeInstanceOf(BkError);
  });

  it("erases a 4 KiB sector (code 0x0F long, size 0x20) with the mirrored wire address", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    dev.flash.fill(0, 0x11000, 0x13000);
    dev.txFrames.length = 0;
    await bk.eraseSector(0x11000);
    const f = dev.txFrames.find((x) => x.code === 0x0f)!;
    expect(f.long).toBe(true);
    expect(f.payload[0]).toBe(0x20);
    expect(new DataView(f.payload.buffer).getUint32(1, true)).toBe(
      0x11000 + 2 * 1024 * 1024,
    );
    expect(dev.flash[0x11000]).toBe(0xff);
    expect(dev.flash[0x12000]).toBe(0);
    await expect(bk.eraseSector(0x11010)).rejects.toThrow(/4096|align/i);
  });
  it("writes 4 KiB and checks the CRC against the device CRC command", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    const d = image(4096);
    await bk.write4k(0x11000, d);
    expect(dev.flash.slice(0x11000, 0x12000)).toEqual(d);
    const crcFrame = dev.txFrames.find((x) => x.code === 0x10)!;
    const dv = new DataView(crcFrame.payload.buffer);
    expect(dv.getUint32(4, true) - dv.getUint32(0, true)).toBe(4095); // end inclusive
    expect(await bk.crcRange(0x11000, 0x12000)).toBe(crc32(d));
    await expect(bk.write4k(0x11000, new Uint8Array(100))).rejects.toThrow(
      /4096/,
    );
  });
  it("write4k retries after a corrupted write and then fails if it stays bad", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    dev.corruptNextWrite = true;
    const d = image(4096, 5);
    await bk.write4k(0x20000, d); // second attempt succeeds
    expect(dev.flash.slice(0x20000, 0x21000)).toEqual(d);
    const dev2 = new FakeBk7231n();
    const orig = dev2.write.bind(dev2);
    dev2.write = async (x: Uint8Array) => {
      dev2.corruptNextWrite = true;
      return orig(x);
    };
    const bk2 = new Bk7231n(dev2, {
      sleep: async () => {},
      cmdTimeoutMs: 5,
      retries: 1,
    });
    await bk2.connect();
    await expect(bk2.write4k(0x20000, d)).rejects.toThrow(/crc/i);
  });
  it("writeImage pads to 4 KiB sectors and reports progress; readFlash round-trips", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    const d = image(10000, 9);
    const pct: number[] = [];
    await bk.writeImage(0x11000, d, (done, total) =>
      pct.push(Math.round((done / total) * 100)),
    );
    expect(dev.flash.slice(0x11000, 0x11000 + 10000)).toEqual(d);
    expect(dev.flash[0x11000 + 10000]).toBe(0xff);
    expect(pct.at(-1)).toBe(100);
    const back = await bk.readFlash(0x11000, 10000);
    expect(back).toEqual(d);
    expect(await bk.verifyImage(0x11000, d)).toBe(true);
    dev.flash[0x11005] ^= 0xff;
    expect(await bk.verifyImage(0x11000, d)).toBe(false);
  });
  it("reads the protected bootloader area for backups via bypass", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    dev.flash.set(image(4096, 3), 0);
    const b = await bk.readFlash(0, 4096);
    expect(b).toEqual(image(4096, 3));
  });
  it("every flash address is mirrored on the wire (+flashSize), like bk7231tools fix_addr", async () => {
    const SIZE = 2 * 1024 * 1024;
    const { dev, bk } = mk();
    await bk.connect();
    const u32 = (f: { payload: Uint8Array }, o: number) =>
      new DataView(f.payload.buffer, f.payload.byteOffset).getUint32(o, true);
    for (const logical of [0x11000, 0x12a000 - 0x1000]) {
      dev.txFrames.length = 0;
      await bk.write4k(logical, image(4096, 3));
      const w = dev.txFrames.find((f) => f.code === 0x07)!;
      expect(u32(w, 0)).toBe(logical + SIZE);
      const crc = dev.txFrames.find((f) => f.code === 0x10)!;
      expect(u32(crc, 0)).toBe(logical + SIZE);
      expect(u32(crc, 4)).toBe(logical + SIZE + 4095); // inclusive end, mirrored
      expect(dev.flash.slice(logical, logical + 4096)).toEqual(image(4096, 3));
    }
    dev.txFrames.length = 0;
    await bk.eraseSector(0x11000);
    expect(
      u32(
        dev.txFrames.find((f) => f.code === 0x0f)!,
        1,
      ),
    ).toBe(0x11000 + SIZE);
    dev.txFrames.length = 0;
    await bk.read4k(0x11000);
    expect(
      u32(
        dev.txFrames.find((f) => f.code === 0x09)!,
        0,
      ),
    ).toBe(0x11000 + SIZE);
    dev.txFrames.length = 0;
    await bk.read4k(0x1000);
    expect(
      u32(
        dev.txFrames.find((f) => f.code === 0x09)!,
        0,
      ),
    ).toBe(0x1000 + SIZE);
  });
  it("register reads are not flash offsets and are not mirrored", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    expect(
      Array.from(dev.txFrames.find((f) => f.code === 0x03)!.payload),
    ).toEqual([0, 0, 0x80, 0]);
  });
  it("a write at 0x0 is refused by default and nothing is sent", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    dev.txFrames.length = 0;
    await expect(bk.writeImage(0, image(4096))).rejects.toThrow(/bootloader/);
    await expect(bk.write4k(0, image(4096))).rejects.toThrow(/bootloader/);
    expect(dev.txFrames).toHaveLength(0);
    expect(dev.flash.slice(0, 16)).toEqual(new Uint8Array(16).fill(0xff));
  });
  it("reboots with command 0x0E and value 0xA5", async () => {
    const { dev, bk } = mk();
    await bk.connect();
    await bk.reboot();
    const f = dev.txFrames.at(-1)!;
    expect(f).toMatchObject({ code: 0x0e, long: false });
    expect(Array.from(f.payload)).toEqual([0xa5]);
    expect(dev.rebooted).toBe(true);
  });
});

describe("BK7231N bootloader protection (nothing below 0x11000)", () => {
  const boot = async (opts: any = {}) => {
    const dev = new FakeBk7231n();
    const bk = new Bk7231n(dev, {
      sleep: async () => {},
      cmdTimeoutMs: 5,
      ...opts,
    });
    await bk.connect();
    dev.txFrames.length = 0;
    return { dev, bk };
  };
  it("refuses erase, 4K write and image writes below 0x11000 without touching the wire", async () => {
    const { dev, bk } = await boot();
    await expect(bk.eraseSector(0x10000)).rejects.toThrow(/bootloader/);
    await expect(bk.eraseSector(0)).rejects.toThrow(/bootloader/);
    await expect(bk.write4k(0x10000, new Uint8Array(4096))).rejects.toThrow(
      /bootloader/,
    );
    await expect(bk.writeImage(0, new Uint8Array(10))).rejects.toThrow(
      /bootloader/,
    );
    await expect(bk.writeImage(0x10000, new Uint8Array(10))).rejects.toThrow(
      /bootloader/,
    );
    expect(dev.txFrames).toHaveLength(0);
  });
  it("allows exactly 0x11000 and above", async () => {
    const { bk } = await boot();
    await bk.writeImage(0x11000, new Uint8Array(10).fill(7));
    expect(await bk.readFlash(0x11000, 10)).toEqual(new Uint8Array(10).fill(7));
  });
  it("full-flash read for backup (0..2 MiB) is still allowed", async () => {
    const { dev, bk } = await boot();
    dev.flash.set(image(4096, 5), 0);
    const all = await bk.readFlash(0, 0x20000);
    expect(all.slice(0, 4096)).toEqual(image(4096, 5));
  });
  it("allowBootloader (harness only) lifts the guard and uses the mirror", async () => {
    const { dev, bk } = await boot({ allowBootloader: true });
    await bk.eraseSector(0x10000); // not rejected
    const f = dev.txFrames.find((x) => x.code === 0x0f)!;
    expect(new DataView(f.payload.buffer).getUint32(1, true)).toBe(
      0x10000 + 2 * 1024 * 1024,
    );
  });
  it("a CRC range across 0x11000 is fine because every address is mirrored", async () => {
    const { dev, bk } = await boot();
    dev.flash.fill(0x5a, 0x10000, 0x12000);
    expect(await bk.crcRange(0x10000, 0x12000)).toBe(
      crc32(new Uint8Array(0x2000).fill(0x5a)),
    );
  });
});

describe("BK7231N bounds (wraparound defence)", () => {
  const SIZE = 2 * 1024 * 1024;
  const boot = async (opts: any = {}) => {
    const dev = new FakeBk7231n(SIZE);
    const bk = new Bk7231n(dev, {
      sleep: async () => {},
      cmdTimeoutMs: 5,
      ...opts,
    });
    await bk.connect();
    dev.txFrames.length = 0;
    return { dev, bk };
  };
  const bad = [
    0xffe01000,
    0xfffff000,
    -4096,
    1.5,
    NaN,
    Infinity,
    2 ** 53,
    SIZE,
  ];
  it("refuses wrapped, negative, fractional, NaN and out-of-flash offsets before any wire traffic", async () => {
    const { dev, bk } = await boot();
    for (const off of bad) {
      await expect(bk.eraseSector(off)).rejects.toThrow();
      await expect(bk.write4k(off, image(4096))).rejects.toThrow();
      await expect(bk.writeImage(off, image(10))).rejects.toThrow();
      await expect(bk.read4k(off)).rejects.toThrow();
      await expect(bk.readFlash(off, 4096)).rejects.toThrow();
      await expect(bk.crcRange(off, off + 4096)).rejects.toThrow();
    }
    expect(dev.txFrames).toHaveLength(0);
    expect(dev.flash.slice(0, 16)).toEqual(new Uint8Array(16).fill(0xff));
  });
  it("the wrap example 0xFFE01000 stays refused even with allowBootloader", async () => {
    const { dev, bk } = await boot({ allowBootloader: true });
    await expect(bk.eraseSector(0xffe01000)).rejects.toThrow(
      /outside|range|flash/i,
    );
    await expect(bk.writeImage(0xffe01000, image(4096))).rejects.toThrow();
    expect(dev.txFrames).toHaveLength(0);
  });
  it("start+length may not run past the end of flash; non-integer lengths are refused", async () => {
    const { dev, bk } = await boot();
    await expect(bk.writeImage(SIZE - 4096, image(8192))).rejects.toThrow(
      /range|flash/i,
    );
    await expect(bk.readFlash(SIZE - 4096, 8192)).rejects.toThrow(
      /range|flash/i,
    );
    await expect(bk.crcRange(SIZE - 4096, SIZE + 1)).rejects.toThrow();
    await expect(bk.readFlash(0, NaN)).rejects.toThrow();
    await expect(bk.readFlash(0, 4096.5)).rejects.toThrow();
    expect(dev.txFrames).toHaveLength(0);
  });
  it("the legal edges work: 0x129000 (end 0x12A000) and the last sector", async () => {
    const { dev, bk } = await boot();
    await bk.write4k(0x12a000 - 0x1000, image(4096, 7));
    expect(dev.flash.slice(0x129000, 0x12a000)).toEqual(image(4096, 7));
    await bk.writeImage(SIZE - 4096, image(4096, 9));
    expect(dev.flash.slice(SIZE - 4096)).toEqual(image(4096, 9));
    const all = await bk.readFlash(SIZE - 8192, 8192);
    expect(all).toHaveLength(8192);
  });
  it("without a known flash size nothing is sent", async () => {
    const dev = new FakeBk7231n(SIZE);
    const bk = new Bk7231n(dev, { sleep: async () => {}, cmdTimeoutMs: 5 });
    await expect(bk.eraseSector(0x11000)).rejects.toThrow(/size/i);
    await expect(bk.read4k(0)).rejects.toThrow(/size/i);
    expect(dev.txFrames).toHaveLength(0);
  });
});

describe("BK7231N flash size comes only from the flash id", () => {
  const MIB = 1024 * 1024;
  const frames = (dev: FakeBk7231n) =>
    dev.txFrames.filter((f) => f.code === 0x0f || f.code === 0x07);
  it("refuses a caller-asserted size that differs from the id (2 MiB id vs 0xFF0000)", async () => {
    const dev = new FakeBk7231n(2 * MIB);
    const bk = new Bk7231n(dev, {
      flashSize: 0xff0000,
      sleep: async () => {},
      cmdTimeoutMs: 5,
    });
    await expect(bk.connect()).rejects.toThrow(/flash size/i);
    await expect(bk.eraseSector(0x11000)).rejects.toThrow();
    expect(frames(dev)).toHaveLength(0);
  });
  it("accepts an assertion that matches the id", async () => {
    const dev = new FakeBk7231n(2 * MIB);
    const bk = new Bk7231n(dev, {
      flashSize: 2 * MIB,
      sleep: async () => {},
      cmdTimeoutMs: 5,
    });
    expect((await bk.connect()).flashSize).toBe(2 * MIB);
  });
  it("refuses unknown or out-of-range flash ids", async () => {
    for (const cap of [0x00, 0x12, 0x19, 0xff, 0x7f]) {
      const dev = new FakeBk7231n(2 * MIB);
      dev.flashId = [0xc8, 0x40, cap];
      const bk = new Bk7231n(dev, { sleep: async () => {}, cmdTimeoutMs: 5 });
      await expect(bk.connect()).rejects.toThrow(/flash/i);
      await expect(bk.eraseSector(0x11000)).rejects.toThrow();
      expect(frames(dev)).toHaveLength(0);
    }
  });
  it("refuses a non-power-of-two asserted size even when it is below the id size", async () => {
    const dev = new FakeBk7231n(2 * MIB);
    const bk = new Bk7231n(dev, {
      flashSize: 3 * MIB,
      sleep: async () => {},
      cmdTimeoutMs: 5,
    });
    await expect(bk.connect()).rejects.toThrow(/flash size/i);
    expect(frames(dev)).toHaveLength(0);
  });
  it("wire addresses must stay below 2^24 (16 MiB flash is refused for write/erase)", async () => {
    const dev = new FakeBk7231n(16 * MIB);
    const bk = new Bk7231n(dev, { sleep: async () => {}, cmdTimeoutMs: 5 });
    await bk.connect();
    await expect(bk.eraseSector(0x11000)).rejects.toThrow(/wire|range/i);
    expect(frames(dev)).toHaveLength(0);
  });
  it("assertRange refuses every bad part before anything is erased", async () => {
    const dev = new FakeBk7231n(2 * MIB);
    const bk = new Bk7231n(dev, { sleep: async () => {}, cmdTimeoutMs: 5 });
    await bk.connect();
    expect(() => bk.assertRange(0x11000, 4096)).not.toThrow();
    expect(() => bk.assertRange(0x11001, 4096)).toThrow(/aligned/);
    expect(() => bk.assertRange(2 * MIB, 4096)).toThrow();
    expect(() => bk.assertRange(0x10000, 4096)).toThrow(/bootloader/);
  });
});
