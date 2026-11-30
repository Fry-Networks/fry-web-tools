// Scripted fake of an RP2040/RP2350 BOOTSEL PICOBOOT USB device. Layout follows
// the pico-sdk boot/picoboot.h description (32-byte command, 16-byte status).
import type { UsbLike } from "../../src/flashers/types.js";

export const FLASH_BASE = 0x10000000;

export interface LoggedCmd {
  cmdId: number;
  token: number;
  cmdSize: number;
  transferLength: number;
  args: Uint8Array;
  raw: Uint8Array;
}

export class FakePicoboot implements UsbLike {
  vendorId = 0x2e8a;
  productId: number;
  opened = false;
  claimed: number[] = [];
  configurationSelected = 0;
  flash: Uint8Array;
  log: LoggedCmd[] = [];
  rebooted = false;
  failStatusOnce = 0; // next status request returns this code
  private phase: "idle" | "wait-data" = "idle";
  private pending?: LoggedCmd;
  private collected: number[] = [];
  private inData: Uint8Array | undefined;
  private lastToken = 0;
  private lastCmd = 0;
  private lastStatus = 0;

  configuration = {
    interfaces: [
      {
        interfaceNumber: 1,
        alternates: [
          {
            interfaceClass: 0xff,
            endpoints: [
              { endpointNumber: 4, direction: "out", type: "bulk" },
              { endpointNumber: 5, direction: "in", type: "bulk" },
            ],
          },
        ],
      },
    ],
  };

  constructor(chip: "RP2040" | "RP2350", flashSize = 2 * 1024 * 1024) {
    this.productId = chip === "RP2040" ? 0x0003 : 0x000f;
    this.flash = new Uint8Array(flashSize).fill(0xff);
  }

  get chip() {
    return this.productId === 0x0003 ? "RP2040" : "RP2350";
  }

  async open() {
    this.opened = true;
  }
  async close() {
    this.opened = false;
  }
  async selectConfiguration(n: number) {
    this.configurationSelected = n;
  }
  async claimInterface(n: number) {
    this.claimed.push(n);
  }
  async releaseInterface(n: number) {
    this.claimed = this.claimed.filter((x) => x !== n);
  }

  async controlTransferIn(setup: any, length: number) {
    if (setup.request !== 0x42) {
      return { status: "stall" as const };
    }
    const b = new Uint8Array(16);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, this.lastToken, true);
    dv.setUint32(4, this.failStatusOnce || this.lastStatus, true);
    b[8] = this.lastCmd;
    this.failStatusOnce = 0;
    return {
      status: "ok" as const,
      data: new DataView(b.buffer, 0, Math.min(length, 16)),
    };
  }
  resetCalls = 0;
  async controlTransferOut(setup: any) {
    if (setup.request === 0x41) this.resetCalls++;
    return { status: "ok" as const };
  }

  async transferOut(ep: number, data: BufferSource) {
    if (ep !== 4) throw new Error("wrong OUT endpoint " + ep);
    const u = new Uint8Array(
      (data as any).buffer ?? data,
      (data as any).byteOffset ?? 0,
      (data as any).byteLength,
    );
    if (this.phase === "wait-data") {
      this.collected.push(...u);
      if (this.collected.length >= this.pending!.transferLength) {
        this.finishWrite();
      }
      return { status: "ok" as const, bytesWritten: u.length };
    }
    if (u.length === 0) {
      // zero-length ACK of an IN transfer
      return { status: "ok" as const, bytesWritten: 0 };
    }
    if (u.length !== 32) throw new Error("command is not 32 bytes");
    this.beginCommand(u.slice());
    return { status: "ok" as const, bytesWritten: u.length };
  }

  async transferIn(ep: number, length: number) {
    if (ep !== 5) throw new Error("wrong IN endpoint " + ep);
    if (this.inData) {
      const d = this.inData;
      this.inData = undefined;
      return {
        status: "ok" as const,
        data: new DataView(d.buffer, d.byteOffset, Math.min(d.length, length)),
      };
    }
    return { status: "ok" as const, data: new DataView(new ArrayBuffer(0)) };
  }

  private beginCommand(raw: Uint8Array) {
    const dv = new DataView(raw.buffer);
    const magic = dv.getUint32(0, true);
    const cmd: LoggedCmd = {
      cmdId: raw[8],
      token: dv.getUint32(4, true),
      cmdSize: raw[9],
      transferLength: dv.getUint32(12, true),
      args: raw.slice(16, 32),
      raw,
    };
    this.log.push(cmd);
    this.lastToken = cmd.token;
    this.lastCmd = cmd.cmdId;
    this.lastStatus = 0;
    if (magic !== 0x431fd10b) {
      this.lastStatus = 1;
      return;
    }
    const a = new DataView(cmd.args.buffer, cmd.args.byteOffset, 16);
    const rp2350 = this.productId === 0x000f;
    switch (cmd.cmdId) {
      case 0x01:
      case 0x06:
        return;
      case 0x02: // REBOOT: RP2040 only
        if (rp2350) this.lastStatus = 1;
        else this.rebooted = true;
        return;
      case 0x0a: // REBOOT2: RP2350 only
        if (!rp2350) this.lastStatus = 1;
        else this.rebooted = true;
        return;
      case 0x03: {
        const addr = a.getUint32(0, true);
        const size = a.getUint32(4, true);
        if (addr % 4096 || size % 4096) {
          this.lastStatus = 5; // BAD_ALIGNMENT
          return;
        }
        this.flash.fill(0xff, addr - FLASH_BASE, addr - FLASH_BASE + size);
        return;
      }
      case 0x84: {
        const addr = a.getUint32(0, true);
        const size = a.getUint32(4, true);
        if (addr < FLASH_BASE || addr - FLASH_BASE + size > this.flash.length) {
          this.lastStatus = 4;
          return;
        }
        this.inData = this.flash.slice(
          addr - FLASH_BASE,
          addr - FLASH_BASE + size,
        );
        return;
      }
      case 0x05: {
        const addr = a.getUint32(0, true);
        if (addr % 256 || cmd.transferLength % 256) {
          this.lastStatus = 5;
          return;
        }
        this.pending = cmd;
        this.collected = [];
        this.phase = "wait-data";
        return;
      }
      default:
        this.lastStatus = 1;
    }
  }

  private finishWrite() {
    const a = new DataView(
      this.pending!.args.buffer,
      this.pending!.args.byteOffset,
      16,
    );
    const addr = a.getUint32(0, true) - FLASH_BASE;
    for (let i = 0; i < this.collected.length; i++) {
      // flash programming can only clear bits
      this.flash[addr + i] &= this.collected[i];
    }
    this.phase = "idle";
  }
}
