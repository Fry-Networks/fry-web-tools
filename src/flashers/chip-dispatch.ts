import type { Build, Manifest } from "../const.js";
import { BK7231N_CHIP_ID, Bk7231n } from "./bk7231n.js";
import type { ByteLink } from "./types.js";

export class UnsupportedChipError extends Error {}

export type Flasher = "esptool" | "picoboot" | "bk7231n";

const FAMILY_FLASHER: Record<string, Flasher> = {
  ESP32: "esptool",
  "ESP32-C2": "esptool",
  "ESP32-C3": "esptool",
  "ESP32-C5": "esptool",
  "ESP32-C6": "esptool",
  "ESP32-C61": "esptool",
  "ESP32-H2": "esptool",
  "ESP32-P4": "esptool",
  "ESP32-S2": "esptool",
  "ESP32-S3": "esptool",
  ESP8266: "esptool",
  RP2040: "picoboot",
  RP2350: "picoboot",
  BK7231N: "bk7231n",
};

export const dispatchFamily = (family: string): Flasher => {
  const f = FAMILY_FLASHER[family];
  if (!f) throw new UnsupportedChipError(`Unsupported chip family "${family}"`);
  return f;
};

/** Same matching rules as upstream flash.ts: serialType match first, then untyped. */
export const selectBuild = (
  manifest: Pick<Manifest, "builds">,
  family: Build["chipFamily"],
  serialType?: "cdc" | "uart",
): Build => {
  dispatchFamily(family);
  const build =
    manifest.builds.find(
      (b) => b.chipFamily === family && b.serialType === serialType,
    ) ||
    manifest.builds.find(
      (b) => b.chipFamily === family && b.serialType === undefined,
    );
  if (!build)
    throw new UnsupportedChipError(`Your ${family} board is not supported.`);
  return build;
};

export const familyFromUsb = (
  vid: number,
  pid: number,
): "RP2040" | "RP2350" | undefined =>
  vid !== 0x2e8a
    ? undefined
    : pid === 0x0003
      ? "RP2040"
      : pid === 0x000f
        ? "RP2350"
        : undefined;

export interface DetectOptions {
  /** Runs the esptool-js ROM sync; resolves with the chip name or throws. */
  tryEspressif: () => Promise<string>;
  /** Gives a raw byte link on the same port (called only after the ROM sync failed). */
  bekenLink: () => Promise<ByteLink>;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each Beken link-check (used to pulse the reset lines). */
  onTry?: (i: number) => Promise<void>;
  tries?: number;
}

export const detectSerialChip = async (
  o: DetectOptions,
): Promise<{ family: Build["chipFamily"]; via: "espressif" | "beken" }> => {
  let espErr: unknown;
  try {
    return {
      family: (await o.tryEspressif()) as Build["chipFamily"],
      via: "espressif",
    };
  } catch (e) {
    espErr = e;
  }
  try {
    const bk = new Bk7231n(await o.bekenLink(), {
      cmdTimeoutMs: 300,
      sleep: o.sleep,
    });
    if (
      (await bk.linkCheck(o.tries ?? 10, o.onTry)) &&
      (await bk.readChipId()) === BK7231N_CHIP_ID
    ) {
      return { family: "BK7231N", via: "beken" };
    }
  } catch {
    /* not a Beken either */
  }
  throw espErr;
};
