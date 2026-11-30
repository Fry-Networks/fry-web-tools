import { describe, expect, it } from "vitest";
import { FakePicoboot, FLASH_BASE } from "../fakes/fake-picoboot.js";
import {
  PICOBOOT_MAGIC,
  Picoboot,
  PicobootError,
  backupFlash,
  flashUf2,
  writeSegments,
} from "../../src/flashers/picoboot.js";
import { UF2_FAMILY, buildUf2 } from "../../src/flashers/uf2.js";

const open = async (chip: "RP2040" | "RP2350", size = 64 * 1024) => {
  const dev = new FakePicoboot(chip, size);
  const pb = await Picoboot.open(dev as any);
  return { dev, pb };
};
const u32 = (b: Uint8Array, o: number) =>
  new DataView(b.buffer, b.byteOffset).getUint32(o, true);

describe("PICOBOOT", () => {
  it("detects the chip from the BOOTSEL product id", async () => {
    expect(Picoboot.chipFromProductId(0x0003)).toBe("RP2040");
    expect(Picoboot.chipFromProductId(0x000f)).toBe("RP2350");
    expect(Picoboot.chipFromProductId(0x000a)).toBeUndefined();
    expect((await open("RP2040")).pb.chip).toBe("RP2040");
    expect((await open("RP2350")).pb.chip).toBe("RP2350");
  });

  it("opens, selects the config, claims the vendor interface", async () => {
    const { dev } = await open("RP2040");
    expect(dev.opened).toBe(true);
    expect(dev.claimed).toEqual([1]);
    expect(dev.configurationSelected).toBe(0); // config already present
  });

  it("frames commands as 32 bytes: magic, token, id, size, length, args", async () => {
    const { dev, pb } = await open("RP2040");
    await pb.exclusiveAccess(1);
    const c = dev.log[0];
    expect(c.raw).toHaveLength(32);
    expect(u32(c.raw, 0)).toBe(0x431fd10b);
    expect(PICOBOOT_MAGIC).toBe(0x431fd10b);
    expect(c.cmdId).toBe(0x01);
    expect(c.cmdSize).toBe(1);
    expect(c.transferLength).toBe(0);
    expect(c.args[0]).toBe(1);
    expect(c.raw[10] | c.raw[11]).toBe(0); // reserved
    await pb.exitXip();
    expect(dev.log[1].cmdId).toBe(0x06);
    expect(dev.log[1].cmdSize).toBe(0);
    expect(dev.log[1].token).not.toBe(dev.log[0].token);
  });

  it("erases 4 KiB aligned ranges only", async () => {
    const { dev, pb } = await open("RP2040");
    dev.flash.fill(0);
    await pb.flashErase(FLASH_BASE + 4096, 8192);
    const c = dev.log[0];
    expect(c.cmdId).toBe(0x03);
    expect(c.cmdSize).toBe(8);
    expect(u32(c.args, 0)).toBe(FLASH_BASE + 4096);
    expect(u32(c.args, 4)).toBe(8192);
    expect(dev.flash[4095]).toBe(0);
    expect(dev.flash[4096]).toBe(0xff);
    expect(dev.flash[12288]).toBe(0);
    await expect(pb.flashErase(FLASH_BASE + 100, 4096)).rejects.toThrow(
      /4096|align/i,
    );
    await expect(pb.flashErase(FLASH_BASE, 100)).rejects.toThrow(/4096|align/i);
    expect(dev.log).toHaveLength(1); // rejected before hitting the wire
  });

  it("writes in 256-byte page multiples and reads back", async () => {
    const { dev, pb } = await open("RP2040");
    const data = new Uint8Array(512).map((_, i) => i & 0xff);
    await pb.flashWrite(FLASH_BASE, data);
    const w = dev.log.find((l) => l.cmdId === 0x05)!;
    expect(w.transferLength).toBe(512);
    expect(w.cmdSize).toBe(8);
    expect(u32(w.args, 4)).toBe(512);
    expect(dev.flash.slice(0, 512)).toEqual(data);
    const back = await pb.read(FLASH_BASE, 512);
    expect(back).toEqual(data);
    const r = dev.log.find((l) => l.cmdId === 0x84)!;
    expect(r.transferLength).toBe(512);
    await expect(
      pb.flashWrite(FLASH_BASE, new Uint8Array(100)),
    ).rejects.toThrow(/256/);
    await expect(
      pb.flashWrite(FLASH_BASE + 10, new Uint8Array(256)),
    ).rejects.toThrow(/256|align/i);
  });

  it("reboots with REBOOT on RP2040 and REBOOT2 on RP2350", async () => {
    const a = await open("RP2040");
    await a.pb.reboot(100);
    const r = a.dev.log[0];
    expect(r.cmdId).toBe(0x02);
    expect(r.cmdSize).toBe(12);
    expect(u32(r.args, 0)).toBe(0); // pc
    expect(u32(r.args, 4)).toBe(0); // sp
    expect(u32(r.args, 8)).toBe(100); // delay
    expect(a.dev.rebooted).toBe(true);

    const b = await open("RP2350");
    await b.pb.reboot(100);
    const r2 = b.dev.log[0];
    expect(r2.cmdId).toBe(0x0a);
    expect(r2.cmdSize).toBe(16);
    expect(u32(r2.args, 0)).toBe(0); // flags: normal boot
    expect(u32(r2.args, 4)).toBe(100); // delay
    expect(b.dev.rebooted).toBe(true);
  });

  it("surfaces a non-zero device status as PicobootError and resets", async () => {
    const { dev, pb } = await open("RP2040");
    dev.failStatusOnce = 4;
    await expect(pb.exclusiveAccess(1)).rejects.toBeInstanceOf(PicobootError);
    expect(dev.resetCalls).toBeGreaterThan(0);
  });

  it("writeSegments erases, writes and verifies; backupFlash reads everything", async () => {
    const { dev, pb } = await open("RP2040", 16384);
    dev.flash.fill(0x00);
    const seg = {
      addr: FLASH_BASE,
      data: new Uint8Array(8192).map((_, i) => (i * 7) & 0xff),
    };
    const progress: number[] = [];
    await writeSegments(pb, [seg], (d, t) =>
      progress.push(Math.floor((d / t) * 100)),
    );
    expect(dev.log.some((l) => l.cmdId === 0x06)).toBe(true); // EXIT_XIP first
    expect(dev.flash.slice(0, 8192)).toEqual(seg.data);
    expect(progress.at(-1)).toBe(100);
    const bak = await backupFlash(pb, 16384);
    expect(bak).toEqual(dev.flash);
  });

  it("writeSegments detects a verify mismatch", async () => {
    const { dev, pb } = await open("RP2040", 8192);
    const orig = dev.transferIn.bind(dev);
    let reads = 0;
    dev.transferIn = async (ep: number, len: number) => {
      const r = await orig(ep, len);
      if (r.data && r.data.byteLength > 0 && ++reads === 1) {
        new Uint8Array(r.data.buffer, r.data.byteOffset)[0] ^= 1;
      }
      return r;
    };
    await expect(
      writeSegments(pb, [
        { addr: FLASH_BASE, data: new Uint8Array(4096).fill(5) },
      ]),
    ).rejects.toThrow(/verify/i);
  });

  it("flashUf2 refuses a UF2 of the wrong family before touching flash", async () => {
    const { dev, pb } = await open("RP2350");
    const uf2 = buildUf2(
      new Uint8Array(256).fill(1),
      FLASH_BASE,
      UF2_FAMILY.RP2040,
    );
    await expect(flashUf2(pb, uf2)).rejects.toThrow(/family/i);
    expect(dev.log).toHaveLength(0);
    const ok = buildUf2(
      new Uint8Array(256).fill(1),
      FLASH_BASE,
      UF2_FAMILY.RP2350_ARM_S,
    );
    await flashUf2(pb, ok);
    expect(dev.flash[0]).toBe(1);
  });
});

describe("PICOBOOT address validation", () => {
  it("refuses non-integer, negative, wrapped and out-of-window flash addresses and sizes", async () => {
    const { dev, pb } = await open("RP2040");
    const n0 = dev.log.length;
    for (const addr of [
      0xffe01000,
      -4096,
      4096.5,
      NaN,
      Infinity,
      0,
      0x20000000,
      0x11000000,
    ]) {
      await expect(pb.flashErase(addr, 4096)).rejects.toThrow(
        /address|window|range/i,
      );
      await expect(pb.flashWrite(addr, new Uint8Array(256))).rejects.toThrow(
        /address|window|range/i,
      );
    }
    for (const size of [NaN, 4096.5, -4096, 2 ** 53]) {
      await expect(pb.flashErase(FLASH_BASE, size)).rejects.toThrow();
    }
    await expect(pb.flashErase(FLASH_BASE + 0x00fff000, 8192)).rejects.toThrow(
      /window|range/i,
    );
    await expect(
      pb.flashWrite(FLASH_BASE + 0x00ffff00, new Uint8Array(512)),
    ).rejects.toThrow(/window|range/i);
    expect(dev.log.length).toBe(n0);
    await pb.flashErase(FLASH_BASE + 0x00fff000, 4096);
  });
});
