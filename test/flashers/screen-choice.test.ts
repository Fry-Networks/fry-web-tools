import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  KEEP_CURRENT,
  KEEP_LABEL,
  PRESET_LABELS,
  applyScreenChoice,
  choiceLabel,
  choicesForChip,
  defaultChoice,
  type DisplayPreset,
  type ScreenChoice,
} from "../../src/flashers/display-preset.js";

// What the screen chooser after an install does. A board that already runs Fry firmware may have a stored screen (the firmware keeps
// it in NVS, which an install without Erase never touches), and every FRY+DISPLAY=<name> replaces it, "none" included (it stores
// "no screen, probe an I2C OLED only"): so the chooser must start on an entry that sends nothing.

const MANIFEST = {
  ESP32: ["none", "oled", "cyd"],
  "ESP32-S3": ["none", "oled", "s3tft", "s3cap"],
};

/** A port whose streams record every byte written and answer `FRY+OK DISPLAY=<name>`; `touched` is true once anything asks for a lock. */
const fakePort = () => {
  const writes: string[] = [];
  const state = { touched: false };
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({
    start: (c) => void (ctl = c),
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const text = new TextDecoder().decode(chunk);
      writes.push(text);
      const m = /^FRY\+DISPLAY=(\w+)\r\n$/.exec(text);
      if (m)
        ctl.enqueue(new TextEncoder().encode(`FRY+OK DISPLAY=${m[1]}\r\n`));
    },
  });
  const port = {
    get readable() {
      state.touched = true;
      return readable;
    },
    get writable() {
      state.touched = true;
      return writable;
    },
  } as unknown as SerialPort;
  return { port, writes, state };
};

describe("the chooser's entries", () => {
  it("start with 'keep', then the manifest's presets in the manifest's order", () => {
    expect(choicesForChip("ESP32", MANIFEST)).toEqual([
      "keep",
      "none",
      "oled",
      "cyd",
    ]);
    expect(choicesForChip("ESP32-S3", MANIFEST)).toEqual([
      "keep",
      "none",
      "oled",
      "s3tft",
      "s3cap",
    ]);
    expect(choicesForChip("ESP32", { ESP32: ["cyd", "none"] })).toEqual([
      "keep",
      "cyd",
      "none",
    ]);
  });

  it("after an erase (nothing is stored any more) 'keep' is not an entry: only the manifest's presets, in its order (C12 F6)", () => {
    expect(choicesForChip("ESP32", MANIFEST, true)).toEqual([
      "none",
      "oled",
      "cyd",
    ]);
    expect(choicesForChip("ESP32-S3", MANIFEST, true)).toEqual([
      "none",
      "oled",
      "s3tft",
      "s3cap",
    ]);
    expect(choicesForChip("ESP32", MANIFEST, false)).toEqual(
      choicesForChip("ESP32", MANIFEST),
    );
    // still no chooser at all for a chip without presets, erased or not
    expect(choicesForChip("ESP32-C3", MANIFEST, true)).toEqual([]);
    expect(choicesForChip("ESP32", { ESP32: [] }, true)).toEqual([]);
  });

  it("a chip without a manifest entry still has no chooser at all (no lone 'keep')", () => {
    for (const chip of ["ESP32-C3", "RP2040", "BK7231N", undefined]) {
      expect(choicesForChip(chip, MANIFEST)).toEqual([]);
    }
    expect(choicesForChip("ESP32")).toEqual([]);
    expect(choicesForChip("ESP32", { ESP32: [] })).toEqual([]);
    expect(choicesForChip("ESP32", { ESP32: ["weird"] })).toEqual([]);
  });

  it("is preselected: the default is 'keep' for every chip, whatever order the manifest lists the presets in", () => {
    expect(defaultChoice()).toBe(KEEP_CURRENT);
    expect(KEEP_CURRENT).toBe("keep");
    for (const list of [
      ["none", "oled"],
      ["oled", "none"],
      ["s3tft", "none", "s3cap"],
    ]) {
      expect(choicesForChip("ESP32-S3", { "ESP32-S3": list })[0]).toBe(
        defaultChoice(),
      );
    }
  });
});

describe("the labels the user reads", () => {
  it("are pinned", () => {
    expect(KEEP_LABEL).toBe("Keep current screen setting");
    expect(PRESET_LABELS).toEqual({
      none: "No screen (OLED auto-detect only)",
      oled: "OLED",
      cyd: 'CYD 2.8" touch',
      s3tft: "ESP32-S3 TFT",
      s3cap: "ESP32-S3 capacitive touch",
    });
  });

  it("choiceLabel gives 'keep' its own label and every preset its PRESET_LABELS entry", () => {
    expect(choiceLabel(KEEP_CURRENT)).toBe("Keep current screen setting");
    for (const p of Object.keys(PRESET_LABELS) as DisplayPreset[]) {
      expect(choiceLabel(p)).toBe(PRESET_LABELS[p]);
    }
  });

  it("no label promises that the board finds a screen by itself except an I2C OLED", () => {
    expect(PRESET_LABELS.none).not.toMatch(/^No screen \/ auto-detect$/);
    expect(PRESET_LABELS.none).toMatch(/OLED auto-detect only/);
    expect(Object.values(PRESET_LABELS).join("|")).not.toContain(
      "No screen / auto-detect",
    );
  });
});

describe("applying the chooser's pick", () => {
  it("the default pick sends no FRY+DISPLAY line and does not even take the port's streams", async () => {
    const { port, writes, state } = fakePort();
    const res = await applyScreenChoice(port, defaultChoice());
    expect(res).toEqual({ ok: true, name: "keep", sent: false });
    expect(writes).toEqual([]);
    expect(state.touched).toBe(false);
  });

  it.each(["none", "oled", "cyd", "s3tft", "s3cap"] as const)(
    "picking %s sends exactly one FRY+DISPLAY line, with that name",
    async (name) => {
      const { port, writes } = fakePort();
      const res = await applyScreenChoice(port, name);
      expect(res).toEqual({ ok: true, name, sent: true });
      expect(writes).toEqual([`FRY+DISPLAY=${name}\r\n`]);
    },
  );

  it("an explicit 'none' is still sent (it is a real choice: it clears a stored screen on purpose)", async () => {
    const { port, writes } = fakePort();
    await applyScreenChoice(port, "none");
    expect(writes).toEqual(["FRY+DISPLAY=none\r\n"]);
  });

  it("a silent board is reported as before, and the streams are released", async () => {
    const silent = {
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>({ write() {} }),
    } as unknown as SerialPort;
    const late = await applyScreenChoice(silent, "cyd", { timeoutMs: 20 });
    expect(late).toMatchObject({ ok: false, timeout: true });
    expect(silent.readable.locked).toBe(false);
    expect(silent.writable.locked).toBe(false);
  });

  it("a type check on the union: 'keep' is a ScreenChoice but not a DisplayPreset", () => {
    const k: ScreenChoice = KEEP_CURRENT;
    // @ts-expect-error "keep" must not be accepted where a preset name is required
    const bad: DisplayPreset = KEEP_CURRENT;
    expect([k, bad]).toEqual(["keep", "keep"]);
  });
});

describe("the install dialog uses all of it", () => {
  // The dialog is a Lit element that needs a real browser and a serial port; its screen step is wired to the module above and this
  // pins the wiring: the step starts on defaultChoice(), lists choicesForChip(), labels with choiceLabel() and applies through
  // applyScreenChoice() (never straight through applyDisplayPreset, which would send the default).
  const src = readFileSync(
    path.resolve(__dirname, "../../src/install-dialog.ts"),
    "utf8",
  );

  it("starts every screen step on defaultChoice()", () => {
    expect(src).toMatch(/_screenChoice: ScreenChoice = defaultChoice\(\);/);
    expect(src).toMatch(/this\._screenChoice = defaultChoice\(\);/);
    expect(src).not.toMatch(/defaultPreset\(/);
  });

  it("lists, labels and applies through the choice helpers", () => {
    expect(src).toMatch(/choicesForChip\(\s*this\._screenChip,/);
    expect(src).toMatch(/choiceLabel\(p\)/);
    expect(src).toMatch(/applyScreenChoice\(this\.port, this\._screenChoice\)/);
    expect(src).not.toMatch(/applyDisplayPreset\(/);
    expect(src).not.toMatch(/PRESET_LABELS/);
  });

  it("only waits for the board to restart when something was sent", () => {
    expect(src).toMatch(
      /if \(res\.sent\) \{[\s\S]*?Saved\. The board is restarting[\s\S]*?await sleep\(1500\);[\s\S]*?\}/,
    );
  });

  it("tells the user what the first option does", () => {
    expect(src).toMatch(/The first option sends nothing:/);
  });
});
