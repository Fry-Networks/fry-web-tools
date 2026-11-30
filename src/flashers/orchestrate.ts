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
  parseUf2,
  uf2ToSegments,
} from "./uf2.js";
import type { ByteLink } from "./types.js";

const partToSegments = (p: FilePart, chip: "RP2040" | "RP2350"): Segment[] => {
  if (isUf2(p.data)) {
    const blocks = parseUf2(p.data);
    checkUf2Family(blocks, chip);
    return uf2ToSegments(blocks);
  }
  const addr = p.offset >= FLASH_BASE ? p.offset : FLASH_BASE + p.offset;
  const start = addr & ~0xfff;
  const end = (addr + p.data.length + 0xfff) & ~0xfff;
  const data = new Uint8Array(end - start).fill(0xff);
  data.set(p.data, addr - start);
  return [{ addr: start, data }];
};

export const flashPico = async (
  dev: UsbLike,
  parts: FilePart[],
  progress: ProgressFn,
  opts: { rebootDelayMs?: number } = {},
): Promise<{ chip: "RP2040" | "RP2350" }> => {
  const pb = await Picoboot.open(dev);
  try {
    // validate everything before the first erase
    const segs = parts.flatMap((p) => partToSegments(p, pb.chip));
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
