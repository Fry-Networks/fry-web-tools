import { describe, expect, it } from "vitest";
import {
  applyDisplayPreset,
  buildDisplayCommand,
  defaultPreset,
  presetsForChip,
  setDisplayPreset,
} from "../../src/flashers/display-preset.js";

const io = (lines: (string | null)[]) => {
  const sent: Uint8Array[] = [];
  const q = [...lines];
  return {
    sent,
    io: {
      write: async (d: Uint8Array) => void sent.push(d),
      readLine: async (_t: number) => (q.length ? q.shift()! : null),
    },
  };
};

describe("screen preset chooser protocol", () => {
  it("sends exactly FRY+DISPLAY=cyd\\r\\n", async () => {
    expect(Array.from(buildDisplayCommand("cyd"))).toEqual(
      Array.from(new TextEncoder().encode("FRY+DISPLAY=cyd\r\n")),
    );
    const { sent, io: x } = io(["FRY+OK DISPLAY=cyd"]);
    await setDisplayPreset(x, "cyd");
    expect(new TextDecoder().decode(sent[0])).toBe("FRY+DISPLAY=cyd\r\n");
    expect(sent[0]).toHaveLength(17);
  });
  it("OK path", async () => {
    const { io: x } = io(["FRY+OK DISPLAY=s3cap"]);
    expect(await setDisplayPreset(x, "s3cap")).toEqual({
      ok: true,
      name: "s3cap",
    });
  });
  it("ERR path surfaces the reason", async () => {
    const { io: x } = io(["FRY+ERR unsupported"]);
    expect(await setDisplayPreset(x, "cyd")).toEqual({
      ok: false,
      reason: "unsupported",
      timeout: false,
    });
  });
  it("timeout path says the board may run older firmware", async () => {
    const { io: x } = io([null]);
    const r = await setDisplayPreset(x, "none", { timeoutMs: 10 });
    expect(r).toMatchObject({ ok: false, timeout: true });
    expect((r as any).reason).toMatch(/older firmware/i);
  });
  it("ignores log lines and IMPROV frames, only consumes FRY+ lines", async () => {
    const { io: x } = io([
      "I (123) boot: something",
      "IMPROV\x01\x01\x00",
      "",
      "FRY+OK DISPLAY=oled",
    ]);
    expect(await setDisplayPreset(x, "oled")).toEqual({
      ok: true,
      name: "oled",
    });
  });
  it("a reply for a different preset is not accepted as OK", async () => {
    const { io: x } = io(["FRY+OK DISPLAY=none"]);
    const r = await setDisplayPreset(x, "cyd", { timeoutMs: 10 });
    expect(r.ok).toBe(false);
  });
  it("rejects unknown names without writing", async () => {
    const { sent, io: x } = io([]);
    await expect(setDisplayPreset(x, "bogus" as any)).rejects.toThrow(
      /preset/i,
    );
    expect(sent).toHaveLength(0);
  });
  it("without a manifest screen_presets entry there is no chooser", () => {
    for (const c of ["ESP32", "ESP32-S3", "ESP32-C3", "RP2040", undefined]) {
      expect(presetsForChip(c)).toEqual([]);
      expect(presetsForChip(c, {})).toEqual([]);
    }
  });
});

describe("manifest-driven presets", () => {
  it("uses the manifest screen_presets for the chip, dropping unknown names", () => {
    const m = {
      ESP32: ["none", "oled", "cyd"],
      "ESP32-S3": ["none", "oled", "s3tft", "s3cap", "weird"],
    };
    expect(presetsForChip("ESP32-S3", m)).toEqual([
      "none",
      "oled",
      "s3tft",
      "s3cap",
    ]);
    expect(presetsForChip("ESP32", m)).toEqual(["none", "oled", "cyd"]);
  });
  it("a chip without an entry gets no chooser (no built-in fallback)", () => {
    expect(presetsForChip("ESP32", { "ESP32-S3": ["none"] })).toEqual([]);
    expect(presetsForChip("ESP32-C3", { ESP32: ["none"] })).toEqual([]);
    expect(presetsForChip("ESP32", { ESP32: [] })).toEqual([]);
  });
});

describe("default preset", () => {
  it("is the first manifest entry, not a hardcoded none", () => {
    expect(
      defaultPreset("ESP32-S3", { "ESP32-S3": ["s3tft", "none", "s3cap"] }),
    ).toBe("s3tft");
    expect(defaultPreset("ESP32", { ESP32: ["oled", "none"] })).toBe("oled");
  });
  it("falls back to none when there is nothing to choose", () => {
    expect(defaultPreset("ESP32", {})).toBe("none");
    expect(defaultPreset(undefined)).toBe("none");
  });
});

describe("applyDisplayPreset releases the serial locks before Improv starts", () => {
  const fakePort = (reply: string | null) => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const writes: Uint8Array[] = [];
    const port: any = {
      readable: new ReadableStream<Uint8Array>({
        start: (c) => void (ctl = c),
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          writes.push(chunk);
          if (reply !== null) ctl.enqueue(new TextEncoder().encode(reply));
        },
      }),
    };
    return { port, writes };
  };
  it("after a successful apply, both streams are unlocked and a new Improv reader gets data", async () => {
    const { port, writes } = fakePort("FRY+OK DISPLAY=cyd\r\n");
    const res = await applyDisplayPreset(port, "cyd");
    expect(res).toEqual({ ok: true, name: "cyd" });
    expect(new TextDecoder().decode(writes[0])).toBe("FRY+DISPLAY=cyd\r\n");
    expect(port.readable.locked).toBe(false);
    expect(port.writable.locked).toBe(false);
    // what the Improv init does next: take both streams
    expect(() => port.readable.getReader()).not.toThrow();
    expect(() => port.writable.getWriter()).not.toThrow();
  });
  it("locks are released after a timeout and after a refusal too", async () => {
    const t = fakePort(null);
    const r = await applyDisplayPreset(t.port, "none", { timeoutMs: 20 });
    expect(r.ok).toBe(false);
    expect(t.port.readable.locked).toBe(false);
    expect(t.port.writable.locked).toBe(false);
    const e = fakePort("FRY+ERR unsupported\r\n");
    const r2 = await applyDisplayPreset(e.port, "oled");
    expect(r2).toMatchObject({ ok: false, reason: "unsupported" });
    expect(e.port.readable.locked).toBe(false);
  });
});
