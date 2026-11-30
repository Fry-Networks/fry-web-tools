import { describe, expect, it } from "vitest";
import {
  UnsupportedChipError,
  detectSerialChip,
  dispatchFamily,
  familyFromUsb,
  selectBuild,
} from "../../src/flashers/chip-dispatch.js";
import { FakeBk7231n } from "../fakes/fake-bk7231n.js";

const manifest: any = {
  name: "x",
  version: "1",
  builds: (
    [
      "ESP32",
      "ESP32-S3",
      "ESP32-C3",
      "ESP8266",
      "RP2040",
      "RP2350",
      "BK7231N",
    ] as const
  ).map((c) => ({ chipFamily: c, parts: [{ path: c + ".bin", offset: 0 }] })),
};

describe("manifest parsing and dispatch", () => {
  it.each([
    ["ESP32", "esptool"],
    ["ESP32-S3", "esptool"],
    ["ESP32-C3", "esptool"],
    ["ESP8266", "esptool"],
    ["RP2040", "picoboot"],
    ["RP2350", "picoboot"],
    ["BK7231N", "bk7231n"],
  ])("%s -> %s", (fam, flasher) => {
    expect(dispatchFamily(fam)).toBe(flasher);
    expect(selectBuild(manifest, fam as any).parts[0].path).toBe(fam + ".bin");
  });
  it("unknown family gives a clear error", () => {
    expect(() => dispatchFamily("STM32")).toThrow(UnsupportedChipError);
    expect(() => dispatchFamily("STM32")).toThrow(
      /Unsupported chip family "STM32"/,
    );
  });
  it("selectBuild errors clearly when the manifest has no build for the chip", () => {
    const m = {
      ...manifest,
      builds: manifest.builds.filter((b: any) => b.chipFamily !== "RP2350"),
    };
    expect(() => selectBuild(m, "RP2350")).toThrow(/RP2350.*not supported/i);
  });
  it("selectBuild honours serialType like upstream", () => {
    const m: any = {
      builds: [
        {
          chipFamily: "ESP32-S3",
          serialType: "cdc",
          parts: [{ path: "cdc", offset: 0 }],
        },
        { chipFamily: "ESP32-S3", parts: [{ path: "any", offset: 0 }] },
      ],
    };
    expect(selectBuild(m, "ESP32-S3", "cdc").parts[0].path).toBe("cdc");
    expect(selectBuild(m, "ESP32-S3", "uart").parts[0].path).toBe("any");
  });
  it("maps BOOTSEL USB ids to chip families", () => {
    expect(familyFromUsb(0x2e8a, 0x0003)).toBe("RP2040");
    expect(familyFromUsb(0x2e8a, 0x000f)).toBe("RP2350");
    expect(familyFromUsb(0x2e8a, 0xf00a)).toBeUndefined();
    expect(familyFromUsb(0x1a86, 0x0003)).toBeUndefined();
  });
});

describe("serial chip detection", () => {
  it("Espressif first: no Beken probe when ROM sync succeeds", async () => {
    let beken = 0;
    const r = await detectSerialChip({
      tryEspressif: async () => "ESP32-S3",
      bekenLink: async () => {
        beken++;
        return new FakeBk7231n();
      },
    });
    expect(r).toEqual({ family: "ESP32-S3", via: "espressif" });
    expect(beken).toBe(0);
  });
  it("ROM sync failure then Beken probe identifies BK7231N", async () => {
    const dev = new FakeBk7231n();
    const order: string[] = [];
    const r = await detectSerialChip({
      tryEspressif: async () => {
        order.push("esp");
        throw new Error("Failed to connect: no serial data received");
      },
      bekenLink: async () => {
        order.push("beken");
        return dev;
      },
      sleep: async () => {},
    });
    expect(order).toEqual(["esp", "beken"]);
    expect(r).toEqual({ family: "BK7231N", via: "beken" });
  });
  it("both failing rethrows the Espressif error with a hint", async () => {
    const dev = new FakeBk7231n();
    dev.silent = true;
    await expect(
      detectSerialChip({
        tryEspressif: async () => {
          throw new Error("sync failed");
        },
        bekenLink: async () => dev,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/sync failed/);
  });
  it("a Beken-like device with a different chip id is not BK7231N", async () => {
    const dev = new FakeBk7231n();
    dev.chipId = 0x7238;
    await expect(
      detectSerialChip({
        tryEspressif: async () => {
          throw new Error("sync failed");
        },
        bekenLink: async () => dev,
        sleep: async () => {},
      }),
    ).rejects.toThrow();
  });
});
