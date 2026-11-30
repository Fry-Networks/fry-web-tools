// Install orchestration for the non-Espressif families. Pure functions over
// device interfaces: used by the web flasher (flash.ts) and the Node harness.
import { BK7231N_APP_BASE, Bk7231n, BkError, BkOptions } from "./bk7231n.js";
import { Picoboot, writeSegments } from "./picoboot.js";
import type { FilePart, ProgressFn, UsbLike } from "./types.js";
import {
  FLASH_BASE,
  Segment,
  checkUf2Family,
  isUf2,
  Uf2Error,
  parseUf2,
  uf2ToSegments,
} from "./uf2.js";
import type { ByteLink } from "./types.js";

/** Flash window flashed by the installer: Pico W 2 MiB, Pico 2 W 4 MiB. */
export const rpFlashSize = (chip: "RP2040" | "RP2350") =>
  chip === "RP2040" ? 2 * 1024 * 1024 : 4 * 1024 * 1024;

const partToSegments = (
  p: FilePart,
  chip: "RP2040" | "RP2350",
  flashSize: number,
): Segment[] => {
  if (isUf2(p.data)) {
    const blocks = parseUf2(p.data);
    checkUf2Family(blocks, chip);
    return uf2ToSegments(blocks, flashSize);
  }
  // raw image: offset is absolute (0x10000000+) or relative to the flash base
  const rel = p.offset >= FLASH_BASE ? p.offset - FLASH_BASE : p.offset;
  if (
    !Number.isSafeInteger(p.offset) ||
    rel < 0 ||
    rel + p.data.length > flashSize
  ) {
    throw new Uf2Error(
      `Image at offset ${p.offset} (+${p.data.length} bytes) is outside the ${flashSize}-byte flash window`,
    );
  }
  const start = rel - (rel % 4096);
  const end = Math.ceil((rel + p.data.length) / 4096) * 4096;
  const data = new Uint8Array(end - start).fill(0xff);
  data.set(p.data, rel - start);
  return [{ addr: FLASH_BASE + start, data }];
};

export const flashPico = async (
  dev: UsbLike,
  parts: FilePart[],
  progress: ProgressFn,
  opts: { rebootDelayMs?: number; flashSize?: number } = {},
): Promise<{ chip: "RP2040" | "RP2350" }> => {
  const pb = await Picoboot.open(dev);
  try {
    // validate everything before the first erase
    if (parts.some((p) => p.data.length === 0)) {
      throw new Uf2Error("A firmware part is empty (zero length)");
    }
    const segs = parts.flatMap((p) =>
      partToSegments(p, pb.chip, opts.flashSize ?? rpFlashSize(pb.chip)),
    );
    const byAddr = [...segs].sort((a, b) => a.addr - b.addr);
    for (let i = 1; i < byAddr.length; i++) {
      if (byAddr[i].addr < byAddr[i - 1].addr + byAddr[i - 1].data.length) {
        throw new Uf2Error("Firmware parts overlap in flash");
      }
    }
    progress(`Erasing and writing ${pb.chip}...`);
    await writeSegments(pb, segs, (d, t, phase) =>
      progress(phase === "write" ? "Writing" : "Verifying", d, t),
    );
    await pb.reboot(opts.rebootDelayMs ?? 300);
    return { chip: pb.chip };
  } finally {
    await pb.close();
  }
};

const BK7231N_MAX_FLASH = 16 * 1024 * 1024;

/**
 * Pre-flight check for BK7231N parts, run before anything touches the wire.
 * A LibreTiny .uf2 is a container (NOT_MAIN_FLASH) whose block addresses are
 * not flash offsets, and nothing below 0x11000 (bootloader) may be written
 * unless the Node harness passes allowBootloader.
 */
export const validateBekenParts = (
  parts: { path?: string; offset: number; data?: Uint8Array }[],
  allowBootloader = false,
): void => {
  for (const p of parts) {
    const len = p.data?.length ?? 0;
    if (!Number.isSafeInteger(p.offset) || p.offset < 0) {
      throw new BkError(
        `BK7231N part offset ${p.offset} is not a valid flash offset`,
      );
    }
    if (p.offset + len > BK7231N_MAX_FLASH) {
      throw new BkError(
        `BK7231N part 0x${p.offset.toString(16)}+0x${len.toString(16)} is beyond the 16 MiB flash limit`,
      );
    }
    if ((p.path && /\.uf2$/i.test(p.path)) || (p.data && isUf2(p.data))) {
      throw new BkError(
        "A .uf2 is not a flash image for BK7231N; use the app image part (offset 0x11000)",
      );
    }
    if (!allowBootloader && p.offset < BK7231N_APP_BASE) {
      throw new BkError(
        `BK7231N part offset 0x${p.offset.toString(16)} is inside the bootloader (below 0x${BK7231N_APP_BASE.toString(16)})`,
      );
    }
    if (p.data && p.data.length === 0) {
      throw new BkError("A BK7231N part is empty (zero length)");
    }
  }
  // parts with data must not overlap, counted in whole 4 KiB sectors (each
  // sector is erased before it is written)
  const spans = parts
    .filter((p) => p.data)
    .map((p) => ({
      start: p.offset - (p.offset % 4096),
      end: Math.ceil((p.offset + p.data!.length) / 4096) * 4096,
    }))
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      throw new BkError("BK7231N parts overlap");
    }
  }
};

export const flashBeken = async (
  link: ByteLink,
  parts: FilePart[],
  progress: ProgressFn,
  opts: BkOptions & { baud?: number } = {},
): Promise<void> => {
  validateBekenParts(parts, opts.allowBootloader);
  const bk = new Bk7231n(link, opts);
  progress("Linking with BK7231N...");
  await bk.connect({ baud: opts.baud, tries: 50 });
  // every part against the detected flash before the first erase: no partial installs
  for (const p of parts) bk.assertRange(p.offset, p.data.length);
  const total = parts.reduce((a, p) => a + p.data.length, 0);
  let done = 0;
  for (const p of parts) {
    const base = done;
    await bk.writeImage(p.offset, p.data, (d) =>
      progress("Writing", base + d, total),
    );
    done += p.data.length;
  }
  progress("Verifying...");
  for (const p of parts) {
    if (!(await bk.verifyImage(p.offset, p.data))) {
      throw new BkError(
        `Verify failed for image at 0x${p.offset.toString(16)}`,
      );
    }
  }
  await bk.reboot();
};
