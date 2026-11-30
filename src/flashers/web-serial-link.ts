import type { ByteLink } from "./types.js";

/** ByteLink over an already-open WebSerial port. */
export class WebSerialLink implements ByteLink {
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private pending?: Promise<ReadableStreamReadResult<Uint8Array>>;

  constructor(
    private port: SerialPort,
    private bufferSize = 8192,
  ) {
    this.acquire();
  }

  private acquire() {
    this.writer = this.port.writable!.getWriter();
    this.reader = this.port.readable!.getReader();
    this.pending = undefined;
  }

  async write(data: Uint8Array) {
    await this.writer.write(data);
  }

  async read(n: number, timeoutMs: number): Promise<Uint8Array> {
    if (this.buf.length === 0) {
      this.pending ??= this.reader.read();
      const r = await Promise.race([
        this.pending,
        new Promise<null>((res) => setTimeout(() => res(null), timeoutMs)),
      ]);
      if (r === null || r.done) return new Uint8Array(0);
      this.pending = undefined;
      this.buf = r.value;
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  async setBaudRate(baud: number) {
    await this.release();
    await this.port.close();
    await this.port.open({ baudRate: baud, bufferSize: this.bufferSize });
    this.buf = new Uint8Array(0);
    this.acquire();
  }

  async setSignals(s: {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
  }) {
    await this.port.setSignals(s);
  }

  async release() {
    try {
      await this.reader.cancel();
    } catch {
      /* ignore */
    }
    this.reader.releaseLock();
    this.writer.releaseLock();
  }
}
