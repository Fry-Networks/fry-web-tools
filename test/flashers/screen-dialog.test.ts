import { render } from "lit";
import { describe, expect, it, vi } from "vitest";
import { defaultChoice } from "../../src/flashers/display-preset.js";

// The screen step of the real install dialog (src/install-dialog.ts), rendered in happy-dom with a fake serial port: what the user
// sees, and what is written to the board when they press Skip or Apply.

const MANIFEST = {
  name: "Fry",
  version: "1",
  builds: [],
  screen_presets: {
    ESP32: ["none", "oled", "cyd"],
    "ESP32-S3": ["none", "oled", "s3tft", "s3cap"],
  },
};

const fakePort = () => {
  const writes: string[] = [];
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const port = {
    readable: new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        const text = new TextDecoder().decode(chunk);
        writes.push(text);
        const m = /^FRY\+DISPLAY=(\w+)\r\n$/.exec(text);
        if (m)
          ctl.enqueue(new TextEncoder().encode(`FRY+OK DISPLAY=${m[1]}\r\n`));
      },
    }),
  };
  return { port, writes };
};

// happy-dom has no ElementInternals; the Material buttons only need something that accepts their calls
if (!("attachInternals" in HTMLElement.prototype)) {
  (HTMLElement.prototype as any).attachInternals = function () {
    return new Proxy(
      {},
      {
        get: (_t, key) =>
          key === "form"
            ? null
            : key === "states"
              ? new Set()
              : () => undefined,
      },
    );
  };
}

/** The dialog as the FINISHED handler leaves it when it shows the screen step for `chip`. */
const open = async (chip: string) => {
  await import("../../src/install-dialog.js");
  const el: any = document.createElement("ewt-install-dialog");
  el._manifest = MANIFEST;
  el._screenChip = chip;
  el._screenChoice = defaultChoice();
  el._state = "SCREEN";
  const initialize = vi.fn(async () => {});
  el._initialize = initialize;
  const { port, writes } = fakePort();
  el.port = port;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const draw = () => {
    const [heading, tpl] = el._renderScreen();
    render(tpl, host);
    return heading as string;
  };
  return { el, host, draw, initialize, writes };
};

const radios = (host: HTMLElement) => [
  ...host.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
];
const labelOf = (r: HTMLInputElement) =>
  r.closest("label")!.textContent!.replace(/\s+/g, " ").trim();
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("ew-text-button")].find(
    (b) => b.textContent!.trim() === text,
  ) as HTMLElement;

describe("the screen step of the install dialog", () => {
  it("offers 'Keep current screen setting' first and preselected, then the manifest's presets with their labels", async () => {
    const d = await open("ESP32-S3");
    expect(d.draw()).toBe("Select your screen");
    expect(radios(d.host).map(labelOf)).toEqual([
      "Keep current screen setting",
      "No screen (OLED auto-detect only)",
      "OLED",
      "ESP32-S3 TFT",
      "ESP32-S3 capacitive touch",
    ]);
    expect(radios(d.host).map((r) => r.checked)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(d.host.textContent).toContain("The first option sends nothing");
  });

  it("on the ESP32 the list is keep, none, OLED, CYD", async () => {
    const d = await open("ESP32");
    d.draw();
    expect(radios(d.host).map(labelOf)).toEqual([
      "Keep current screen setting",
      "No screen (OLED auto-detect only)",
      "OLED",
      'CYD 2.8" touch',
    ]);
  });

  it("Apply on the preselected option sends no FRY+DISPLAY line and continues like Skip", async () => {
    const d = await open("ESP32");
    d.draw();
    button(d.host, "Apply").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1));
    expect(d.writes).toEqual([]);
    expect(d.el._screenMsg).toBeUndefined();
  });

  it("Skip sends nothing either", async () => {
    const d = await open("ESP32");
    d.draw();
    button(d.host, "Skip").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1));
    expect(d.writes).toEqual([]);
  });

  it.each([
    ["ESP32", 'CYD 2.8" touch', "cyd"],
    ["ESP32", "OLED", "oled"],
    ["ESP32", "No screen (OLED auto-detect only)", "none"],
    ["ESP32-S3", "ESP32-S3 TFT", "s3tft"],
    ["ESP32-S3", "ESP32-S3 capacitive touch", "s3cap"],
  ])(
    "picking %s / %s and pressing Apply sends exactly FRY+DISPLAY=%s",
    async (chip, label, preset) => {
      const d = await open(chip);
      d.draw();
      const radio = radios(d.host).find((r) => labelOf(r) === label)!;
      radio.checked = true;
      radio.dispatchEvent(new Event("change"));
      expect(d.el._screenChoice).toBe(preset);
      d.draw();
      button(d.host, "Apply").click();
      await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1), {
        timeout: 5000,
      });
      expect(d.writes).toEqual([`FRY+DISPLAY=${preset}\r\n`]);
    },
  );
});
