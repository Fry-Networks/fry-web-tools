// PICOBOOT client for RP2040 / RP2350 in BOOTSEL mode.
// Written from the pico-sdk boot/picoboot.h description (BSD-3): 32-byte
// command on the bulk OUT endpoint, optional data stage, zero-length ACK in
// the opposite direction, 16-byte status through vendor control request 0x42.
import type { ProgressFn, UsbLike, UsbSetup } from "./types.js";
import {
  FLASH_BASE,
  FLASH_MAX,
  RpChip,
  Segment,
  Uf2Error,
  checkUf2Family,
  isUf2,
  parseUf2,
  uf2ToSegments,
} from "./uf2.js";

export const PICOBOOT_MAGIC = 0x431fd10b;
export const PC_EXCLUSIVE_ACCESS = 0x01;
export const PC_REBOOT = 0x02;
export const PC_FLASH_ERASE = 0x03;
export const PC_WRITE = 0x05;
export const PC_EXIT_XIP = 0x06;
export const PC_REBOOT2 = 0x0a;
export const PC_READ = 0x84;
const IF_RESET = 0x41;
const IF_CMD_STATUS = 0x42;

export const FLASH_SECTOR = 4096;
export const FLASH_PAGE = 256;

export class PicobootError extends Error {
  constructor(
    message: string,
    public code?: number,
  ) {
    super(message);
  }
}

const STATUS_NAMES: Record<number, string> = {
  1: "unknown command",
  2: "invalid command length",
  3: "invalid transfer length",
  4: "invalid address",
  5: "bad alignment",
  6: "interleaved write",
  7: "rebooting",
  8: "unknown error",
  9: "invalid state",
  10: "not permitted",
  11: "invalid argument",
};

export class Picoboot {
  private token = 1;
  private constructor(
    private dev: UsbLike,
    public readonly chip: RpChip,
    private iface: number,
    private epOut: number,
    private epIn: number,
  ) {}

  static chipFromProductId(pid: number): RpChip | undefined {
    return pid === 0x0003 ? "RP2040" : pid === 0x000f ? "RP2350" : undefined;
  }

  static async open(dev: UsbLike): Promise<Picoboot> {
    const chip = Picoboot.chipFromProductId(dev.productId);
    if (dev.vendorId !== 0x2e8a || !chip) {
      throw new PicobootError("Not an RP2040/RP2350 in BOOTSEL mode");
    }
    await dev.open();
    if (!dev.configuration) await dev.selectConfiguration(1);
    let found: { n: number; out: number; in: number } | undefined;
    for (const i of dev.configuration?.interfaces ?? []) {
      for (const alt of i.alternates) {
        if (alt.interfaceClass !== 0xff) continue;
        const o = alt.endpoints.find(
          (e) => e.direction === "out" && e.type === "bulk",
        );
        const x = alt.endpoints.find(
          (e) => e.direction === "in" && e.type === "bulk",
        );
        if (o && x)
          found = {
            n: i.interfaceNumber,
            out: o.endpointNumber,
            in: x.endpointNumber,
          };
      }
    }
    if (!found)
      throw new PicobootError("PICOBOOT interface not found on the device");
    await dev.claimInterface(found.n);
    const pb = new Picoboot(dev, chip, found.n, found.out, found.in);
    await pb.resetInterface();
    return pb;
  }

  async close() {
    try {
      await this.dev.releaseInterface(this.iface);
    } catch {
      /* device may be gone after a reboot */
    }
    try {
      await this.dev.close();
    } catch {
      /* ditto */
    }
  }

  private setup(request: number): UsbSetup {
    return {
      requestType: "vendor",
      recipient: "interface",
      request,
      value: 0,
      index: this.iface,
    };
  }

  private async resetInterface() {
    await this.dev.controlTransferOut(this.setup(IF_RESET));
  }

  private async status(): Promise<{ code: number; token: number }> {
    const r = await this.dev.controlTransferIn(this.setup(IF_CMD_STATUS), 16);
    if (!r.data || r.data.byteLength < 8)
      throw new PicobootError("No status from device");
    return {
      token: r.data.getUint32(0, true),
      code: r.data.getUint32(4, true),
    };
  }

  private frame(
    cmdId: number,
    args: number[],
    argBytes: number,
    transferLength: number,
  ) {
    const b = new Uint8Array(32);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, PICOBOOT_MAGIC, true);
    dv.setUint32(4, this.token, true);
    b[8] = cmdId;
    b[9] = argBytes;
    dv.setUint32(12, transferLength, true);
    args.forEach((v, i) => dv.setUint32(16 + 4 * i, v >>> 0, true));
    return b;
  }

  private async command(
    cmdId: number,
    opts: {
      args?: number[];
      argBytes?: number;
      out?: Uint8Array;
      inLength?: number;
      byteArg?: number;
      noStatus?: boolean;
    } = {},
  ): Promise<Uint8Array | undefined> {
    const args = opts.args ?? [];
    const argBytes = opts.argBytes ?? args.length * 4;
    const transferLength = opts.out?.length ?? opts.inLength ?? 0;
    const cmd = this.frame(cmdId, args, argBytes, transferLength);
    if (opts.byteArg !== undefined) cmd[16] = opts.byteArg;
    this.token++;
    let result: Uint8Array | undefined;
    try {
      await this.dev.transferOut(this.epOut, cmd);
      if (opts.inLength) {
        const r = await this.dev.transferIn(this.epIn, opts.inLength);
        if (!r.data || r.data.byteLength !== opts.inLength) {
          throw new PicobootError("Short read from device");
        }
        result = new Uint8Array(
          r.data.buffer.slice(
            r.data.byteOffset,
            r.data.byteOffset + r.data.byteLength,
          ),
        );
        await this.dev.transferOut(this.epOut, new Uint8Array(0));
      } else if (opts.out) {
        await this.dev.transferOut(this.epOut, opts.out);
        await this.dev.transferIn(this.epIn, 1);
      } else {
        await this.dev.transferIn(this.epIn, 1);
      }
    } catch (e) {
      if (opts.noStatus) return undefined; // device is rebooting
      await this.resetInterface().catch(() => {});
      throw e instanceof PicobootError
        ? e
        : new PicobootError(`USB transfer failed: ${(e as Error).message}`);
    }
    if (!opts.noStatus) {
      const st = await this.status();
      if (st.code !== 0) {
        await this.resetInterface().catch(() => {});
        throw new PicobootError(
          `PICOBOOT command 0x${cmdId.toString(16)} failed: ${STATUS_NAMES[st.code] ?? "status " + st.code}`,
          st.code,
        );
      }
    }
    return result;
  }

  exclusiveAccess(mode = 1) {
    return this.command(PC_EXCLUSIVE_ACCESS, { argBytes: 1, byteArg: mode });
  }
  exitXip() {
    return this.command(PC_EXIT_XIP, { argBytes: 0 });
  }
  /** Flash window check: safe integers, inside 0x10000000..0x11000000. */
  private checkFlashRange(what: string, addr: number, size: number) {
    if (
      !Number.isSafeInteger(addr) ||
      !Number.isSafeInteger(size) ||
      addr < FLASH_BASE ||
      size <= 0 ||
      addr + size > FLASH_MAX
    ) {
      throw new PicobootError(
        `${what}: address 0x${addr.toString(16)} size ${size} is outside the flash window`,
      );
    }
  }
  async flashErase(addr: number, size: number) {
    this.checkFlashRange("Flash erase", addr, size);
    if (addr % FLASH_SECTOR || size % FLASH_SECTOR || size === 0) {
      throw new PicobootError("Flash erase must be 4096-byte aligned");
    }
    await this.command(PC_FLASH_ERASE, { args: [addr, size] });
  }
  async flashWrite(addr: number, data: Uint8Array) {
    this.checkFlashRange("Flash write", addr, data.length);
    if (addr % FLASH_PAGE || data.length % FLASH_PAGE || data.length === 0) {
      throw new PicobootError("Flash write must be 256-byte page aligned");
    }
    await this.command(PC_WRITE, { args: [addr, data.length], out: data });
  }
  async read(addr: number, length: number): Promise<Uint8Array> {
    return (await this.command(PC_READ, {
      args: [addr, length],
      inLength: length,
    }))!;
  }
  /** Reboot into the application. RP2040 uses REBOOT, RP2350 REBOOT2 (normal boot). */
  async reboot(delayMs = 500) {
    if (this.chip === "RP2040") {
      await this.command(PC_REBOOT, { args: [0, 0, delayMs], noStatus: true });
    } else {
      await this.command(PC_REBOOT2, {
        args: [0, delayMs, 0, 0],
        noStatus: true,
      });
    }
  }
}

const CHUNK = 4096;

/** Erase + write + read-back verify of already sector-aligned segments. */
export const writeSegments = async (
  pb: Picoboot,
  segments: Segment[],
  progress?: (
    done: number,
    total: number,
    phase: "erase" | "write" | "verify",
  ) => void,
): Promise<void> => {
  const total = segments.reduce((a, s) => a + s.data.length, 0);
  await pb.exclusiveAccess(1);
  await pb.exitXip();
  let done = 0;
  for (const s of segments) {
    await pb.flashErase(s.addr, s.data.length);
  }
  for (const s of segments) {
    for (let o = 0; o < s.data.length; o += CHUNK) {
      await pb.flashWrite(s.addr + o, s.data.subarray(o, o + CHUNK));
      done += Math.min(CHUNK, s.data.length - o);
      progress?.(done, total, "write");
    }
  }
  done = 0;
  for (const s of segments) {
    for (let o = 0; o < s.data.length; o += CHUNK) {
      const n = Math.min(CHUNK, s.data.length - o);
      const back = await pb.read(s.addr + o, n);
      for (let i = 0; i < n; i++) {
        if (back[i] !== s.data[o + i]) {
          throw new PicobootError(
            `Verify failed at 0x${(s.addr + o + i).toString(16)}`,
          );
        }
      }
      done += n;
      progress?.(done, total, "verify");
    }
  }
};

/** Read `size` bytes of flash from the start. */
export const backupFlash = async (
  pb: Picoboot,
  size: number,
  progress?: (done: number, total: number) => void,
): Promise<Uint8Array> => {
  await pb.exclusiveAccess(1);
  await pb.exitXip();
  const out = new Uint8Array(size);
  for (let o = 0; o < size; o += CHUNK) {
    const n = Math.min(CHUNK, size - o);
    out.set(await pb.read(FLASH_BASE + o, n), o);
    progress?.(o + n, size);
  }
  return out;
};

/** Check family against the detected chip, then write a UF2 image. */
export const flashUf2 = async (
  pb: Picoboot,
  uf2: Uint8Array,
  progress?: ProgressFn,
): Promise<void> => {
  if (!isUf2(uf2)) throw new Uf2Error("Not a UF2 file");
  const blocks = parseUf2(uf2);
  checkUf2Family(blocks, pb.chip);
  const segs = uf2ToSegments(blocks);
  await writeSegments(pb, segs, (d, t, phase) =>
    progress?.(phase === "write" ? "Writing" : "Verifying", d, t),
  );
};
