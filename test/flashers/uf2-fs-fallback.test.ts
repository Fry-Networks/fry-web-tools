import { describe, expect, it, vi } from "vitest";
import {
  flashUf2ViaDirectory,
  directoryPickerAvailable,
} from "../../src/flashers/uf2-fs-fallback.js";
import { UF2_FAMILY, buildUf2 } from "../../src/flashers/uf2.js";

const mkDir = (info: string | null) => {
  const written: Uint8Array[] = [];
  const names: string[] = [];
  const dir = {
    getFileHandle: vi.fn(async (name: string, opts?: any) => {
      if (name === "INFO_UF2.TXT") {
        if (info === null) throw new DOMException("nf", "NotFoundError");
        return { getFile: async () => ({ text: async () => info }) };
      }
      names.push(name);
      expect(opts?.create).toBe(true);
      return {
        createWritable: async () => ({
          write: async (d: Uint8Array) => void written.push(d),
          close: vi.fn(async () => {}),
        }),
      };
    }),
  };
  return { dir, written, names };
};
const uf2 = (fam: number) =>
  buildUf2(new Uint8Array(256).fill(3), 0x10000000, fam);

describe("showDirectoryPicker UF2 fallback", () => {
  it("writes firmware.uf2 to an RPI-RP2 drive", async () => {
    const m = mkDir(
      "UF2 Bootloader v3.0\nModel: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n",
    );
    const picker = vi.fn(async () => m.dir);
    const res = await flashUf2ViaDirectory(uf2(UF2_FAMILY.RP2040), { picker });
    expect(picker).toHaveBeenCalledWith({ mode: "readwrite" });
    expect(res.chip).toBe("RP2040");
    expect(m.names).toEqual(["firmware.uf2"]);
    expect(m.written[0]).toHaveLength(512);
  });
  it("detects RP2350 from Board-ID", async () => {
    const m = mkDir("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n");
    const res = await flashUf2ViaDirectory(uf2(UF2_FAMILY.RP2350_ARM_S), {
      picker: async () => m.dir,
    });
    expect(res.chip).toBe("RP2350");
  });
  it("refuses a UF2 of the wrong family and writes nothing", async () => {
    const m = mkDir("Board-ID: RP2350\n");
    await expect(
      flashUf2ViaDirectory(uf2(UF2_FAMILY.RP2040), {
        picker: async () => m.dir,
      }),
    ).rejects.toThrow(/family/i);
    expect(m.written).toHaveLength(0);
  });
  it("refuses a folder that is not a BOOTSEL drive", async () => {
    const m = mkDir(null);
    await expect(
      flashUf2ViaDirectory(uf2(UF2_FAMILY.RP2040), {
        picker: async () => m.dir,
      }),
    ).rejects.toThrow(/RPI-RP2|BOOTSEL/);
    const m2 = mkDir("Board-ID: ESP32\n");
    await expect(
      flashUf2ViaDirectory(uf2(UF2_FAMILY.RP2040), {
        picker: async () => m2.dir,
      }),
    ).rejects.toThrow(/RPI-RP2|BOOTSEL/);
    expect(m.written).toHaveLength(0);
  });
  it("reports picker availability", () => {
    expect(directoryPickerAvailable({} as any)).toBe(false);
    expect(directoryPickerAvailable({ showDirectoryPicker() {} } as any)).toBe(
      true,
    );
  });
});
