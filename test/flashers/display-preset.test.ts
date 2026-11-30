import { describe, expect, it } from "vitest";
import {
  buildDisplayCommand,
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
  it("offers only presets valid for the chip", () => {
    expect(presetsForChip("ESP32")).toEqual(["none", "oled", "cyd"]);
    expect(presetsForChip("ESP32-S3")).toEqual(["none", "s3tft", "s3cap"]);
    expect(presetsForChip("ESP32-C3")).toEqual([]);
    expect(presetsForChip("RP2040")).toEqual([]);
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
  it("falls back to the built-in defaults when the chip is not listed", () => {
    expect(presetsForChip("ESP32", { "ESP32-S3": ["none"] })).toEqual([
      "none",
      "oled",
      "cyd",
    ]);
    expect(presetsForChip("ESP32-C3", { ESP32: ["none"] })).toEqual([]);
  });
});
