import { render } from "lit";
import { describe, expect, it, vi } from "vitest";

// What the dialog's flash() calls back with: the test drives it, so the dialog's own FINISHED handler runs (the real handler, not a copy).
const flashDriver = vi.hoisted(() => ({
  run: undefined as undefined | ((report: (state: unknown) => void) => void),
}));
vi.mock("../../src/flash", () => ({
  flash: async (report: (state: unknown) => void) => flashDriver.run?.(report),
}));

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
    close: async () => {},
    open: async () => {},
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

/**
 * The real dialog on its screen step for `chip`. Only the inputs the install flow would have set are set here (the manifest, the chip,
 * the state); the chooser's own state (_screenChoice) is NOT seeded: it is whatever the dialog starts with.
 */
const open = async (chip: string) => {
  await import("../../src/install-dialog.js");
  const el: any = document.createElement("ewt-install-dialog");
  el._manifest = MANIFEST;
  el._screenChip = chip;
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
  it("a freshly created dialog starts on 'keep' (nothing seeded by the test), and Apply on it writes nothing", async () => {
    const d = await open("ESP32-S3");
    expect(d.el._screenChoice).toBe("keep");
    d.draw();
    const checked = radios(d.host).filter((r) => r.checked);
    expect(checked.map(labelOf)).toEqual(["Keep current screen setting"]);
    button(d.host, "Apply").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1));
    expect(d.writes).toEqual([]);
  });

  it("after an install FINISHES the chooser is back on 'keep', even if a previous install left another pick behind", async () => {
    const d = await open("ESP32");
    d.el._screenChoice = "cyd"; // what the user picked (and applied) in an earlier install in this dialog
    d.el._state = "DASHBOARD";
    d.el._installErase = false;
    flashDriver.run = (report) =>
      report({ state: "finished", message: "done", chipFamily: "ESP32" });
    await d.el._confirmInstall();
    await vi.waitFor(() => expect(d.el._state).toBe("SCREEN"));
    expect(d.el._screenChip).toBe("ESP32");
    expect(d.el._screenChoice).toBe("keep");
    d.draw();
    expect(
      radios(d.host)
        .filter((r) => r.checked)
        .map(labelOf),
    ).toEqual(["Keep current screen setting"]);
    flashDriver.run = undefined;
  });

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
    // C10 F3: the step after the chooser is the dashboard, never the confirm page of an install that is already done
    expect(d.el._state).toBe("DASHBOARD");
  });

  it("Skip sends nothing either", async () => {
    const d = await open("ESP32");
    d.draw();
    button(d.host, "Skip").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1));
    expect(d.writes).toEqual([]);
    expect(d.el._state).toBe("DASHBOARD");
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
      expect(d.el._state).toBe("DASHBOARD");
    },
  );
});

// C12-F6: after an install that ERASED the board (the "Erase device" tick, or Erase User Data) the stored screen is gone, so a
// first option called "Keep current screen setting" would keep nothing: the chooser then offers only the real choices.
describe("the screen step after an install that erased the board", () => {
  const openErased = async (chip: string) => {
    const d = await open(chip);
    d.el._installErase = true;
    return d;
  };
  const applyDisabled = (d: Awaited<ReturnType<typeof open>>) =>
    button(d.host, "Apply").hasAttribute("disabled");

  it("does not offer 'Keep current screen setting': only the manifest's presets, none of them selected", async () => {
    const d = await openErased("ESP32");
    expect(d.draw()).toBe("Select your screen");
    expect(radios(d.host).map(labelOf)).toEqual([
      "No screen (OLED auto-detect only)",
      "OLED",
      'CYD 2.8" touch',
    ]);
    expect(radios(d.host).some((r) => r.checked)).toBe(false);
    expect(d.host.textContent).not.toContain("Keep current");
    expect(d.host.textContent).not.toContain("The first option sends nothing");
    expect(d.host.textContent).toContain(
      "The board was erased, so it has no stored screen.",
    );
  });

  it("lists the ESP32-S3 choices without 'keep' too", async () => {
    const d = await openErased("ESP32-S3");
    d.draw();
    expect(radios(d.host).map(labelOf)).toEqual([
      "No screen (OLED auto-detect only)",
      "OLED",
      "ESP32-S3 TFT",
      "ESP32-S3 capacitive touch",
    ]);
  });

  it("Apply stays disabled until a real pick is made, and Skip sends nothing", async () => {
    const d = await openErased("ESP32");
    d.draw();
    expect(applyDisabled(d)).toBe(true);
    button(d.host, "Skip").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1));
    expect(d.writes).toEqual([]);
    expect(d.el._state).toBe("DASHBOARD");
  });

  it("a pick enables Apply, and Apply sends exactly that one FRY+DISPLAY line", async () => {
    const d = await openErased("ESP32");
    d.draw();
    const radio = radios(d.host).find((r) => labelOf(r) === 'CYD 2.8" touch')!;
    radio.checked = true;
    radio.dispatchEvent(new Event("change"));
    d.draw();
    expect(applyDisabled(d)).toBe(false);
    button(d.host, "Apply").click();
    await vi.waitFor(() => expect(d.initialize).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    });
    expect(d.writes).toEqual(["FRY+DISPLAY=cyd\r\n"]);
  });

  it("an install that did not erase keeps the first option, and Apply is enabled on it", async () => {
    const d = await open("ESP32");
    d.draw();
    expect(radios(d.host).map(labelOf)[0]).toBe("Keep current screen setting");
    expect(applyDisabled(d)).toBe(false);
  });
});
