// BK7231N BootROM UART protocol client (clean-room TypeScript).
// Wire format and command set follow the public protocol description in
// tuya-cloudcutter/bk7231tools (MIT) bk7231tools/serial/base/packets.py and
// protocol.py. No code is copied.
//
//   short command : 01 E0 FC <len> <code> <payload>            (len = payload+1)
//   long command  : 01 E0 FC FF F4 <len16 LE> <code> <payload> (len = payload+1)
//   short reply   : 04 0E <len> 01 E0 FC <code> <payload>      (len = payload+4)
//   long reply    : 04 0E FF 01 E0 FC F4 <len16 LE> <code> <payload>
import { crc32 } from "./crc32.js";
import type { ByteLink } from "./types.js";

export const BK7231N_CHIP_ID = 0x7231c;
/** First flash offset of the app partition; everything below is the bootloader. */
export const BK7231N_APP_BASE = 0x11000;
const SECTOR = 4096;
const CRC32_FF_4K = 0xf154670a;

const CMD_LINK_CHECK = 0x00;
const CMD_READ_REG = 0x03;
const CMD_REBOOT = 0x0e;
const CMD_SET_BAUD = 0x0f;
const CMD_CHECK_CRC = 0x10;
const CMD_WRITE_4K = 0x07;
const CMD_READ_4K = 0x09;
const CMD_GET_MID = 0x0e; // long
const CMD_ERASE = 0x0f; // long
const ERASE_4K = 0x20;

export class BkError extends Error {}

export const encodeCommand = (
  code: number,
  payload: Uint8Array,
  long: boolean,
): Uint8Array => {
  const len = payload.length + 1;
  const head =
    long || len >= 0xff
      ? [0x01, 0xe0, 0xfc, 0xff, 0xf4, len & 0xff, len >> 8, code]
      : [0x01, 0xe0, 0xfc, len, code];
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
};

const u32le = (...v: number[]) => {
  const b = new Uint8Array(v.length * 4);
  const dv = new DataView(b.buffer);
  v.forEach((x, i) => dv.setUint32(i * 4, x >>> 0, true));
  return b;
};
const rd32 = (b: Uint8Array, o: number) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o, true);
const eq = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

export interface BkOptions {
  /**
   * ASSERTION only: the real flash size always comes from the flash id. If
   * this is given and differs from the detected size, connect() refuses.
   */
  flashSize?: number;
  /** Allow erase/write below 0x11000 (bootloader). Harness only, never set by the browser UI. */
  allowBootloader?: boolean;
  cmdTimeoutMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class Bk7231n {
  /** Detected from the flash id by connect(); 0 until then. */
  flashSize = 0;
  private expectedFlashSize?: number;
  private allowBootloader: boolean;
  private timeout: number;
  private retries: number;
  private sleep: (ms: number) => Promise<void>;

  constructor(
    private link: ByteLink,
    opts: BkOptions = {},
  ) {
    this.expectedFlashSize = opts.flashSize;
    this.allowBootloader = opts.allowBootloader ?? false;
    this.timeout = opts.cmdTimeoutMs ?? 2000;
    this.retries = opts.retries ?? 2;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Bounds check on LOGICAL offsets, run before anything is sent. Everything
   * must be a safe integer inside the flash; erase/write must additionally stay
   * at or above 0x11000 (the bootloader) unless the harness set
   * allowBootloader. Without these checks start + flashSize wraps mod 2^32 in
   * setUint32 (0xFFE01000 would reach the bootloader as 0x1000).
   */
  private check(start: number, length: number, write: boolean) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length)) {
      throw new BkError("Flash offset and length must be integers");
    }
    if (start < 0 || length < 0)
      throw new BkError("Negative flash offset or length");
    if (!this.flashSize)
      throw new BkError("Flash size unknown, connect() first");
    if (start + length > this.flashSize) {
      throw new BkError(
        `Range 0x${start.toString(16)}+0x${length.toString(16)} is outside the ${this.flashSize}-byte flash`,
      );
    }
    if (write && !this.allowBootloader && start < BK7231N_APP_BASE) {
      throw new BkError(
        `Refusing to write or erase 0x${start.toString(16)}: everything below 0x${BK7231N_APP_BASE.toString(16)} is the bootloader`,
      );
    }
  }

  /** Validate a part (offset, byte length rounded up to sectors) before any erase. */
  assertRange(start: number, length: number) {
    this.check(start, Math.ceil(length / SECTOR) * SECTOR, true);
    if (start % SECTOR) {
      throw new BkError("Image offset must be 4096-byte aligned");
    }
  }

  /**
   * Wire address of a logical flash offset. Like bk7231tools, EVERY flash
   * offset field (CheckCRC start/end, FlashWrite4K/FlashRead4K start,
   * FlashErase start) is sent in the +flashSize mirror:
   *   bk7231tools/serial/protocol.py:137-143 (OFFSET_FIELDS loop in command())
   *   bk7231tools/serial/cmd_ll_chip.py:18-21 (fix_addr: addr + flash_size).
   * Defence in depth: the mirrored address must stay in [flashSize,
   * 2*flashSize) and below 2^24 (writes/erases: from flashSize + 0x11000 unless
   * allowBootloader) before it is serialised.
   */
  private addr(a: number, write = false) {
    const w = a + this.flashSize;
    const lo =
      this.flashSize + (write && !this.allowBootloader ? BK7231N_APP_BASE : 0);
    if (
      !Number.isSafeInteger(w) ||
      w >= 2 ** 24 ||
      w < lo ||
      w >= 2 * this.flashSize
    ) {
      throw new BkError(`Wire address 0x${w.toString(16)} out of range`);
    }
    return w;
  }

  private async readByte(timeoutMs: number): Promise<number> {
    const b = await this.link.read(1, timeoutMs);
    if (b.length === 0) throw new BkError("Timed out waiting for the chip");
    return b[0];
  }
  private async readN(n: number, timeoutMs: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const b = await this.link.read(n - got, timeoutMs);
      if (b.length === 0) throw new BkError("Timed out waiting for the chip");
      out.set(b, got);
      got += b.length;
    }
    return out;
  }

  private async readResponse(
    code: number,
    long: boolean,
    timeoutMs: number,
  ): Promise<Uint8Array> {
    for (;;) {
      // resync on 04 0E
      let prev = 0;
      for (;;) {
        const b = await this.readByte(timeoutMs);
        if (prev === 0x04 && b === 0x0e) break;
        prev = b;
      }
      const size = await this.readByte(timeoutMs);
      if (long !== (size === 0xff)) continue;
      const tag = await this.readN(3, timeoutMs);
      if (tag[0] !== 0x01 || tag[1] !== 0xe0 || tag[2] !== 0xfc) continue;
      let got: number;
      let len: number;
      if (long) {
        const h = await this.readN(4, timeoutMs); // F4 len16 code
        if (h[0] !== 0xf4) continue;
        len = (h[1] | (h[2] << 8)) - 1;
        got = h[3];
      } else {
        got = await this.readByte(timeoutMs);
        len = size - 4;
      }
      const payload =
        len > 0 ? await this.readN(len, timeoutMs) : new Uint8Array(0);
      if (got === code) return payload;
    }
  }

  private async exchange(
    code: number,
    payload: Uint8Array,
    long: boolean,
    timeoutMs = this.timeout,
    respCode = code,
  ) {
    await this.link.write(encodeCommand(code, payload, long));
    return this.readResponse(respCode, long, timeoutMs);
  }

  /** Send link-check frames until the BootROM answers. */
  async linkCheck(
    tries = 1,
    onTry?: (i: number) => Promise<void>,
  ): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      await onTry?.(i);
      try {
        // the reply code is LinkCheck+1, payload 0x00
        const r = await this.exchange(
          CMD_LINK_CHECK,
          new Uint8Array(0),
          false,
          100,
          CMD_LINK_CHECK + 1,
        );
        if (r[0] === 0) return true;
      } catch {
        /* retry */
      }
    }
    return false;
  }

  async readReg(address: number): Promise<number> {
    const r = await this.exchange(CMD_READ_REG, u32le(address), false);
    if (r.length < 8 || rd32(r, 0) !== address)
      throw new BkError("Bad register read reply");
    return rd32(r, 4);
  }
  readChipId() {
    return this.readReg(0x800000);
  }

  async readFlashId(): Promise<{ id: number[]; size: number }> {
    const r = await this.exchange(CMD_GET_MID, u32le(0x9f), true);
    if (r.length < 5 || r[0] !== 0) throw new BkError("Bad flash id reply");
    const id = [r[2], r[3], r[4]];
    // JEDEC capacity byte = log2(size); only 512 KiB (0x13) .. 16 MiB (0x18)
    if (id[2] < 0x13 || id[2] > 0x18) {
      throw new BkError(
        `Unknown flash id ${id.map((b) => b.toString(16)).join(" ")}: capacity byte out of range`,
      );
    }
    return { id, size: 2 ** id[2] };
  }

  async setBaudRate(baud: number) {
    const payload = new Uint8Array(5);
    new DataView(payload.buffer).setUint32(0, baud, true);
    payload[4] = 20;
    await this.link.write(encodeCommand(CMD_SET_BAUD, payload, false));
    await this.sleep(10);
    await this.link.setBaudRate(baud);
    const r = await this.readResponse(CMD_SET_BAUD, false, this.timeout);
    if (!eq(r.subarray(0, 5), payload))
      throw new BkError("Baud rate switch not acknowledged");
  }

  async connect(
    opts: {
      baud?: number;
      tries?: number;
      onTry?: (i: number) => Promise<void>;
    } = {},
  ) {
    if (!(await this.linkCheck(opts.tries ?? 20, opts.onTry))) {
      throw new BkError(
        "No answer from a BK7231N BootROM. Reset the chip (CEN low/high) while the installer is linking.",
      );
    }
    if (opts.baud && opts.baud !== 115200) await this.setBaudRate(opts.baud);
    const chipId = await this.readChipId();
    if (chipId !== BK7231N_CHIP_ID) {
      throw new BkError(
        `Unexpected chip id 0x${chipId.toString(16)} (expected BK7231N 0x7231c)`,
      );
    }
    const size = (await this.readFlashId()).size;
    const want = this.expectedFlashSize;
    if (want !== undefined && want !== size) {
      throw new BkError(
        `Flash size mismatch: the flash id says ${size} bytes, ${want} was asserted`,
      );
    }
    this.flashSize = size;
    return { chipId, flashSize: this.flashSize };
  }

  async crcRange(start: number, endExclusive: number): Promise<number> {
    this.check(start, endExclusive - start, false);
    if (endExclusive <= start) throw new BkError("Empty CRC range");
    // BK7231N BootROM counts the end address inclusively
    const t = this.timeout + Math.ceil((endExclusive - start) / 50);
    const r = await this.exchange(
      CMD_CHECK_CRC,
      u32le(this.addr(start), this.addr(endExclusive - 1)),
      false,
      t,
    );
    if (r.length < 4) throw new BkError("Bad CRC reply");
    return (rd32(r, 0) ^ 0xffffffff) >>> 0;
  }

  async eraseSector(start: number) {
    this.check(start, SECTOR, true);
    if (start % SECTOR)
      throw new BkError("Sector erase must be 4096-byte aligned");
    const p = new Uint8Array(5);
    p[0] = ERASE_4K;
    new DataView(p.buffer).setUint32(1, this.addr(start, true), true);
    const r = await this.exchange(CMD_ERASE, p, true);
    if (r.length < 6 || r[0] !== 0 || !eq(r.subarray(1, 6), p))
      throw new BkError("Erase not acknowledged");
    if ((await this.crcRange(start, start + SECTOR)) !== CRC32_FF_4K) {
      throw new BkError(
        `Erase failed at 0x${start.toString(16)}: flash is protected or not blank`,
      );
    }
  }

  async write4k(start: number, data: Uint8Array) {
    this.check(start, SECTOR, true);
    if (start % SECTOR) throw new BkError("4K write must be 4096-byte aligned");
    if (data.length !== SECTOR)
      throw new BkError("4K write needs exactly 4096 bytes");
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await this.eraseSector(start);
      const p = new Uint8Array(4 + SECTOR);
      p.set(u32le(this.addr(start, true)));
      p.set(data, 4);
      const r = await this.exchange(CMD_WRITE_4K, p, true);
      if (r.length < 5 || r[0] !== 0 || rd32(r, 1) !== this.addr(start, true)) {
        lastErr = new BkError("4K write not acknowledged");
        continue;
      }
      const c = await this.crcRange(start, start + SECTOR);
      if (c === crc32(data)) return;
      lastErr = new BkError(
        `CRC mismatch after write at 0x${start.toString(16)}`,
      );
    }
    throw lastErr!;
  }

  async read4k(start: number): Promise<Uint8Array> {
    this.check(start, SECTOR, false);
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const r = await this.exchange(CMD_READ_4K, u32le(this.addr(start)), true);
      if (r.length === 5 + SECTOR && r[0] === 0) {
        const d = r.slice(5);
        if ((await this.crcRange(start, start + SECTOR)) === crc32(d)) return d;
      }
      lastErr = new BkError(
        `CRC mismatch while reading 0x${start.toString(16)}`,
      );
    }
    throw lastErr!;
  }

  async writeImage(
    start: number,
    data: Uint8Array,
    progress?: (done: number, total: number) => void,
  ) {
    this.check(start, Math.ceil(data.length / SECTOR) * SECTOR, true);
    if (start % SECTOR)
      throw new BkError("Image offset must be 4096-byte aligned");
    for (let o = 0; o < data.length; o += SECTOR) {
      const sector = new Uint8Array(SECTOR).fill(0xff);
      sector.set(data.subarray(o, o + SECTOR));
      await this.eraseSector(start + o);
      await this.write4k(start + o, sector);
      progress?.(Math.min(o + SECTOR, data.length), data.length);
    }
  }

  async verifyImage(start: number, data: Uint8Array): Promise<boolean> {
    return (await this.crcRange(start, start + data.length)) === crc32(data);
  }

  async readFlash(
    start: number,
    length: number,
    progress?: (done: number, total: number) => void,
  ) {
    if (!Number.isSafeInteger(length)) {
      throw new BkError("Flash offset and length must be integers");
    }
    this.check(start, Math.ceil(length / SECTOR) * SECTOR, false);
    if (start % SECTOR)
      throw new BkError("Read offset must be 4096-byte aligned");
    const out = new Uint8Array(length);
    for (let o = 0; o < length; o += SECTOR) {
      const d = await this.read4k(start + o);
      out.set(d.subarray(0, Math.min(SECTOR, length - o)), o);
      progress?.(Math.min(o + SECTOR, length), length);
    }
    return out;
  }

  async reboot() {
    await this.link.write(
      encodeCommand(CMD_REBOOT, Uint8Array.of(0xa5), false),
    );
  }
}
