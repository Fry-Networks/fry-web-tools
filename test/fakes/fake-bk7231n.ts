// Scripted BK7231N BootROM UART protocol device ("protocol replay").
// Framing and command set follow the bk7231tools packet tables (MIT):
//   short cmd  : 01 E0 FC <len> <code> <payload>      len = payload+1
//   long cmd   : 01 E0 FC FF F4 <len16 LE> <code> <payload>
//   short resp : 04 0E <len> 01 E0 FC <code> <payload>   len = payload+4
//   long resp  : 04 0E FF 01 E0 FC F4 <len16 LE> <code> <payload>
import type { ByteLink } from "../../src/flashers/types.js";
import { crc32 } from "../../src/flashers/crc32.js";

export class FakeBk7231n implements ByteLink {
  flashSize: number;
  flash: Uint8Array;
  chipId = 0x7231c;
  flashId = [0xc8, 0x40, 0x15]; // GigaDevice, 2 MiB (1<<0x15)
  linkBaud = 115200; // what the host side is set to
  devBaud = 115200;
  baudHistory: number[] = [];
  txFrames: { code: number; long: boolean; payload: Uint8Array }[] = [];
  rebooted = false;
  noiseBeforeResponse = false;
  silent = false; // acts like a non-Beken board
  corruptNextWrite = false;
  private rx: number[] = [];
  private tx: number[] = [];

  constructor(flashSize = 2 * 1024 * 1024) {
    this.flashSize = flashSize;
    this.flash = new Uint8Array(flashSize).fill(0xff);
    this.flashId[2] = Math.log2(flashSize);
  }

  async setBaudRate(b: number) {
    this.linkBaud = b;
    this.baudHistory.push(b);
  }

  async write(data: Uint8Array) {
    this.tx.push(...data);
    this.parse();
  }

  async read(n: number, _timeoutMs: number): Promise<Uint8Array> {
    if (this.silent || this.linkBaud !== this.devBaud) return new Uint8Array(0);
    const out = this.rx.splice(0, n);
    return Uint8Array.from(out);
  }

  // protected region (bootloader) is write/erase-locked unless the address is
  // given in the bypass window (addr + flashSize).
  private map(addr: number): { off: number; protectedRegion: boolean } {
    if (addr >= this.flashSize)
      return { off: addr - this.flashSize, protectedRegion: false };
    return { off: addr, protectedRegion: addr < 0x11000 };
  }

  private parse() {
    for (;;) {
      const t = this.tx;
      if (t.length < 4) return;
      if (t[0] !== 0x01 || t[1] !== 0xe0 || t[2] !== 0xfc) {
        throw new Error("bad command preamble " + t.slice(0, 4).join(","));
      }
      let code: number,
        payload: number[],
        consumed: number,
        long = false;
      if (t[3] === 0xff) {
        if (t.length < 7) return;
        if (t[4] !== 0xf4) throw new Error("bad long marker");
        const len = t[5] | (t[6] << 8);
        if (t.length < 7 + len) return;
        code = t[7];
        payload = t.slice(8, 7 + len);
        consumed = 7 + len;
        long = true;
      } else {
        const len = t[3];
        if (t.length < 4 + len) return;
        code = t[4];
        payload = t.slice(5, 4 + len);
        consumed = 4 + len;
      }
      this.tx = t.slice(consumed);
      this.txFrames.push({ code, long, payload: Uint8Array.from(payload) });
      this.handle(code, long, Uint8Array.from(payload));
    }
  }

  private respShort(code: number, payload: number[]) {
    if (this.noiseBeforeResponse) this.rx.push(0x00, 0x55, 0x04);
    this.rx.push(
      0x04,
      0x0e,
      payload.length + 4,
      0x01,
      0xe0,
      0xfc,
      code,
      ...payload,
    );
  }
  private respLong(code: number, payload: number[]) {
    const len = payload.length + 1;
    this.rx.push(
      0x04,
      0x0e,
      0xff,
      0x01,
      0xe0,
      0xfc,
      0xf4,
      len & 0xff,
      len >> 8,
      code,
      ...payload,
    );
  }
  private u32(v: number) {
    return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  }

  private handle(code: number, long: boolean, p: Uint8Array) {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    if (!long) {
      switch (code) {
        case 0x00:
          return this.respShort(0x01, [0x00]);
        case 0x03: {
          const addr = dv.getUint32(0, true);
          const val = addr === 0x800000 ? this.chipId : 0;
          return this.respShort(0x03, [...this.u32(addr), ...this.u32(val)]);
        }
        case 0x0f: {
          // set baud: device switches, echo of first 5 bytes at new speed
          this.devBaud = dv.getUint32(0, true);
          return this.respShort(0x0f, [...p.slice(0, 5)]);
        }
        case 0x10: {
          const start = dv.getUint32(0, true);
          const end = dv.getUint32(4, true); // inclusive (BK7231N BootROM)
          const a = this.map(start).off;
          const b = this.map(end).off;
          const prot = this.map(start).protectedRegion;
          const data =
            prot && start < 0x11000
              ? this.flash.slice(a, b + 1)
              : this.flash.slice(a, b + 1);
          return this.respShort(
            0x10,
            this.u32((crc32(data) ^ 0xffffffff) >>> 0),
          );
        }
        case 0x0e:
          this.rebooted = true;
          return;
      }
      throw new Error("unhandled short cmd " + code);
    }
    switch (code) {
      case 0x0f: {
        // erase: size code 0x20 = 4K sector, 0xD8 = 64K block
        const kind = p[0];
        const m = this.map(dv.getUint32(1, true));
        const size = kind === 0x20 ? 4096 : kind === 0xd8 ? 65536 : 0;
        if (!m.protectedRegion && size)
          this.flash.fill(0xff, m.off, m.off + size);
        return this.respLong(0x0f, [0x00, ...p.slice(0, 5)]);
      }
      case 0x07: {
        const m = this.map(dv.getUint32(0, true));
        const data = p.slice(4);
        if (data.length !== 4096) throw new Error("write4k needs 4096 bytes");
        if (!m.protectedRegion) {
          for (let i = 0; i < 4096; i++) this.flash[m.off + i] &= data[i];
          if (this.corruptNextWrite) {
            this.flash[m.off] ^= 0x01;
            this.corruptNextWrite = false;
          }
        }
        return this.respLong(0x07, [0x00, ...p.slice(0, 4)]);
      }
      case 0x09: {
        const m = this.map(dv.getUint32(0, true));
        return this.respLong(0x09, [
          0x00,
          ...p.slice(0, 4),
          ...this.flash.slice(m.off, m.off + 4096),
        ]);
      }
      case 0x0e: {
        // FlashGetMID: response FORMAT <BxBBB
        return this.respLong(0x0e, [0x00, 0x00, ...this.flashId]);
      }
    }
    throw new Error("unhandled long cmd " + code);
  }
}
