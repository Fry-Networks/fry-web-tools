// A fake serial port plus a fake Espressif board behind it, for tests that drive the REAL install dialog and the REAL esptool-js
// without hardware. The board has two modes:
//  - "app": speaks Improv Serial (device info) when `improv` is set, and stays silent when it is null (a blank board, or
//    firmware without Improv, e.g. a provisioned or pre-Improv ESP8266);
//  - "rom": speaks enough of the Espressif ROM / stub SLIP protocol (SYNC, READ_REG, stub upload, FLASH_DEFL_*, SPI flash id)
//    for esptool-js to identify the chip and flash it. RTS asserted by the host enters this mode; releasing RTS after a
//    finished flash (or closing the port) boots the app again.
// Every flash write is captured (offset, length, sha256 of the inflated data) so a test can compare what the board received with
// what the dialog offered.
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { ReadableStream, WritableStream } from "node:stream/web";

export const sha256 = (b: Uint8Array) =>
  createHash("sha256").update(b).digest("hex");
const u32 = (b: Uint8Array, o: number) =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---- Improv Serial packets ---------------------------------------------------------------------------------------
const improvPacket = (type: number, data: number[]) => {
  const head = [
    0x49,
    0x4d,
    0x50,
    0x52,
    0x4f,
    0x56,
    1,
    type,
    data.length,
    ...data,
  ];
  const sum = head.reduce((a, b) => a + b, 0) & 0xff;
  return Uint8Array.from([...head, sum, 10]);
};
const strings = (arr: string[]) =>
  arr.flatMap((s) => {
    const b = enc.encode(s);
    return [b.length, ...b];
  });
const rpcResult = (cmd: number, arr: string[]) => {
  const body = strings(arr);
  return improvPacket(4, [cmd, body.length, ...body]);
};

// ---- SLIP --------------------------------------------------------------------------------------------------------
const slipEncode = (d: ArrayLike<number>) => {
  const out = [0xc0];
  for (const x of Array.from(d)) {
    if (x === 0xdb) out.push(0xdb, 0xdd);
    else if (x === 0xc0) out.push(0xdb, 0xdc);
    else out.push(x);
  }
  out.push(0xc0);
  return Uint8Array.from(out);
};

export type FakeChip = "ESP8266" | "ESP32" | "ESP32-C3" | "ESP32-S3";
const MAGIC: Record<string, number> = {
  ESP8266: 0xfff0c101,
  ESP32: 0x00f01d83,
};
// SPI "user command" emulation: writing SPI_CMD_USR (bit 18) to SPI_CMD_REG completes at once and leaves the flash id in W0
const SPI: Record<string, [number, number]> = {
  ESP8266: [0x60000200, 0x40],
  ESP32: [0x3ff42000, 0x80],
  "ESP32-C3": [0x60002000, 0x58],
  "ESP32-S3": [0x60002000, 0x58],
};
const FLASH_ID = 0x001640ef; // Winbond, 4 MiB
const SEC_CHIP_ID: Record<string, number> = { "ESP32-C3": 5, "ESP32-S3": 9 };

export interface ImprovInfo {
  firmware: string;
  version: string;
  chipFamily?: string;
  name?: string;
  state?: number;
  /** Answer the device-info request with exactly these strings (a malformed answer: fewer than the four Improv defines). */
  strings?: string[];
  /** Answer the current-state request (the first Improv exchange) this many ms late: a busy board. The dialog waits 1.5 s for it. */
  answerDelayMs?: number;
  /** After the device-info answer, send a SECOND device-info answer with these strings (a duplicate, or another board on the line). */
  duplicate?: string[];
}

export interface FakeFlashWrite {
  offset: number;
  length: number;
  sha256: string;
}

export class FakeBoard {
  chip: FakeChip;
  improv: ImprovInfo | null;
  mode: "app" | "rom" = "app";
  flashMem: Uint8Array;
  flashWrites: FakeFlashWrite[] = [];
  flashed = false;
  log: string[] = [];
  hostLines: string[] = [];
  port: FakePort | null = null;
  private regs = new Map<number, number>();
  private cur: {
    compressed: boolean;
    size: number;
    offset: number;
    chunks: Buffer[];
  } | null = null;
  private rx: number[] = [];

  /** `improv: null` = the app never answers Improv. */
  constructor(o: { chip: FakeChip; improv: ImprovInfo | null }) {
    this.chip = o.chip;
    this.improv = o.improv;
    this.flashMem = new Uint8Array(4 * 1024 * 1024).fill(0xff);
  }

  attach(port: FakePort) {
    this.port = port;
  }
  send(bytes: Uint8Array) {
    this.port?.deliver(bytes);
  }
  onClose() {
    // closing the port after a finished flash boots the new firmware
    if (this.mode === "rom" && this.flashed) this.bootApp();
  }
  onSignals(s: { requestToSend?: boolean }) {
    if (this.mode === "app") {
      if (s.requestToSend === true) {
        this.mode = "rom";
        this.rx = [];
        this.log.push("RTS asserted -> ROM download mode");
      }
      return;
    }
    if (this.flashed && s.requestToSend === false) this.bootApp();
  }
  private bootApp() {
    this.mode = "app";
    this.rx = [];
    this.log.push("boot app");
    // The freshly written firmware answers Improv and reports the version it carries: the image embeds
    // `"fw":"<version>","chip":"<chip>"` like the real Fry firmware does, so a test can see what the user ends up running.
    const w = [...this.flashWrites].sort((x, y) => y.length - x.length)[0];
    const m = w
      ? /"fw":"([0-9.]+)","chip":"([A-Za-z0-9-]+)"/.exec(
          Buffer.from(
            this.flashMem.subarray(w.offset, w.offset + w.length),
          ).toString("latin1"),
        )
      : null;
    if (m)
      this.improv = {
        firmware: "Fry Firmware",
        version: m[1],
        chipFamily: m[2],
        name: "FRY-TEST",
        state: 2,
      };
  }

  // ---- host -> device ----------------------------------------------------------------------------------------------
  onHostWrite(chunk: Uint8Array) {
    if (this.mode === "app") return this.onAppBytes(chunk);
    for (const b of chunk) this.rx.push(b);
    for (;;) {
      const s = this.rx.indexOf(0xc0);
      if (s < 0) {
        this.rx = [];
        return;
      }
      const e = this.rx.indexOf(0xc0, s + 1);
      if (e < 0) {
        this.rx = this.rx.slice(s);
        return;
      }
      const raw = this.rx.slice(s + 1, e);
      this.rx = this.rx.slice(e + 1);
      if (!raw.length) continue;
      const f: number[] = [];
      let esc = false;
      for (const x of raw) {
        if (esc) {
          f.push(x === 0xdc ? 0xc0 : x === 0xdd ? 0xdb : x);
          esc = false;
        } else if (x === 0xdb) esc = true;
        else f.push(x);
      }
      this.onFrame(Uint8Array.from(f));
    }
  }

  private onAppBytes(chunk: Uint8Array) {
    const text = dec.decode(chunk);
    const i = text.indexOf("IMPROV");
    if (i >= 0) {
      const type = chunk[i + 7];
      if (type === 3 && this.improv) {
        const cmd = chunk[i + 9];
        const a = this.improv;
        if (cmd === 2) {
          const state = () => this.send(improvPacket(1, [a.state ?? 2]));
          if (a.answerDelayMs) setTimeout(state, a.answerDelayMs);
          else state();
        } else if (cmd === 3) {
          this.send(
            rpcResult(
              3,
              a.strings ?? [
                a.firmware,
                a.version,
                a.chipFamily ?? this.chip,
                a.name ?? "FRY-TEST",
              ],
            ),
          );
          if (a.duplicate) this.send(rpcResult(3, a.duplicate));
        } else {
          this.send(improvPacket(2, [0x02]));
        }
      }
      return;
    }
    for (const line of text.split(/\r?\n/)) if (line) this.hostLines.push(line);
  }

  private resp(op: number, val = 0, data: number[] = [], status = [0, 0]) {
    const body = [...data, ...status];
    const f = [
      1,
      op,
      body.length & 0xff,
      body.length >> 8,
      val & 0xff,
      (val >>> 8) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 24) & 0xff,
      ...body,
    ];
    this.send(slipEncode(Uint8Array.from(f)));
  }

  private onFrame(f: Uint8Array) {
    if (f[0] !== 0) return;
    const op = f[1];
    const size = f[2] | (f[3] << 8);
    const data = f.subarray(8, 8 + size);
    switch (op) {
      case 0x08: // SYNC: the ROM answers 8 times with a non-zero value
        for (let i = 0; i < 8; i++) this.resp(0x08, 0x07070a0a, [0, 0, 0, 0]);
        break;
      case 0x0a: {
        // READ_REG
        const a = u32(data, 0);
        let v = this.regs.get(a) ?? 0;
        if (a === 0x40001000) v = MAGIC[this.chip] ?? 0;
        this.resp(0x0a, v);
        break;
      }
      case 0x09: {
        // WRITE_REG
        const a = u32(data, 0);
        const v = u32(data, 4);
        const [base, w0] = SPI[this.chip];
        if (a === base && v & (1 << 18)) {
          this.regs.set(a, 0);
          this.regs.set(base + w0, FLASH_ID);
        } else this.regs.set(a, v);
        this.resp(0x09);
        break;
      }
      case 0x14: // GET_SECURITY_INFO
        if (SEC_CHIP_ID[this.chip] !== undefined) {
          const d = new Uint8Array(20);
          d[12] = SEC_CHIP_ID[this.chip] & 0xff;
          this.resp(0x14, 0, [...d]);
        } else {
          // old ROMs answer an unknown command with a different op and status 1,5
          this.resp(0xff, 0, [], [1, 5]);
        }
        break;
      case 0x05: // MEM_BEGIN
      case 0x07: // MEM_DATA
        this.resp(op);
        break;
      case 0x06: // MEM_END: running the stub
        this.resp(0x06);
        if (u32(data, 4) !== 0) this.send(slipEncode(enc.encode("OHAI")));
        break;
      case 0x0b: // SPI_SET_PARAMS
      case 0x0d: // SPI_ATTACH
      case 0x0f: // CHANGE_BAUDRATE
        this.resp(op);
        break;
      case 0x02: // FLASH_BEGIN
      case 0x10: // FLASH_DEFL_BEGIN
        this.cur = {
          compressed: op === 0x10,
          size: u32(data, 0),
          offset: u32(data, 12),
          chunks: [],
        };
        this.resp(op);
        break;
      case 0x03: // FLASH_DATA
      case 0x11: {
        // FLASH_DEFL_DATA
        const len = u32(data, 0);
        this.cur!.chunks.push(Buffer.from(data.subarray(16, 16 + len)));
        this.resp(op);
        break;
      }
      case 0x04: // FLASH_END
      case 0x12: {
        // FLASH_DEFL_END
        const raw = Buffer.concat(this.cur!.chunks);
        const img = this.cur!.compressed
          ? inflateSync(raw)
          : raw.subarray(0, this.cur!.size);
        this.flashMem.set(img, this.cur!.offset);
        this.flashWrites.push({
          offset: this.cur!.offset,
          length: img.length,
          sha256: sha256(img),
        });
        this.flashed = true;
        this.cur = null;
        this.resp(op);
        break;
      }
      case 0xd0: // ERASE_FLASH
        this.flashMem.fill(0xff);
        this.log.push("erase flash");
        this.resp(0xd0);
        break;
      case 0x13: {
        // SPI_FLASH_MD5
        const a = u32(data, 0);
        const n = u32(data, 4);
        const md5 = createHash("md5")
          .update(this.flashMem.subarray(a, a + n))
          .digest();
        this.resp(0x13, 0, [...md5]);
        break;
      }
      default:
        this.log.push(`unhandled ROM op 0x${op.toString(16)}`);
        this.resp(op, 0, [], [1, 5]);
    }
  }
}

export class FakePort {
  isOpen = false;
  private r: ReadableStream<Uint8Array> | null = null;
  private w: WritableStream<Uint8Array> | null = null;
  private ctl: ReadableStreamDefaultController<Uint8Array> | null = null;
  private rxQueue: Uint8Array[] = [];

  constructor(
    public board: FakeBoard,
    private info: { usbVendorId?: number; usbProductId?: number } = {},
  ) {
    board.attach(this);
  }
  getInfo() {
    return this.info;
  }
  get readable() {
    if (!this.isOpen) return null;
    if (!this.r) {
      this.r = new ReadableStream<Uint8Array>({
        start: (c) => {
          this.ctl = c;
          for (const q of this.rxQueue.splice(0)) c.enqueue(q);
        },
        cancel: () => {
          this.r = null;
          this.ctl = null;
        },
      });
    }
    return this.r;
  }
  get writable() {
    if (!this.isOpen) return null;
    if (!this.w) {
      this.w = new WritableStream<Uint8Array>({
        write: (chunk) => this.board.onHostWrite(chunk),
        close: () => {
          this.w = null;
        },
        abort: () => {
          this.w = null;
        },
      });
    }
    return this.w;
  }
  async open() {
    if (this.isOpen)
      throw new DOMException("The port is already open.", "InvalidStateError");
    this.isOpen = true;
    this.rxQueue = [];
    this.r = null;
    this.w = null;
  }
  async close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    try {
      this.ctl?.close();
    } catch {
      /* already closed */
    }
    this.r = this.w = this.ctl = null;
    this.rxQueue = [];
    this.board.onClose();
  }
  async setSignals(s: { requestToSend?: boolean }) {
    this.board.onSignals(s);
  }
  deliver(bytes: Uint8Array) {
    if (!this.isOpen) return;
    if (this.ctl) {
      try {
        this.ctl.enqueue(bytes);
      } catch {
        /* stream gone */
      }
    } else this.rxQueue.push(bytes);
  }
}
