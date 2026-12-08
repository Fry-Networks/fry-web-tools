import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeBoard, FakeChip, FakePort, sha256 } from "../fakes/fake-esp-board";

// The REAL install dialog (src/install-dialog.ts) + the REAL esptool-js against a fake serial port and a fake board: what the
// confirm text offers must agree with the bytes the board actually receives.
//
// The case that needs this: a board that does not answer Improv (a blank board, an ESP8266 on 0.3.1 which has no Improv code, or a
// provisioned 0.3.2 / 0.3.3 whose Improv is off). The dialog does not know the chip when it asks "Do you want to install ...?";
// flash.ts only learns it from esptool, then picks the chip's build. The manifests below have the shape of the Fry flasher's two
// ESP buttons: the manifest's version is 0.4.34 and the ESP8266 build, held back, carries "version": "0.3.3".

const BASE = "https://flash.test/flash/";
const FRY = "Fry Firmware";

// a recognisable whole image: ESP image magic, the version string the real firmware embeds, then compressible filler
const image = (version: string, chip: string, size = 6000) => {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + version.length) & 0xff;
  b[0] = 0xe9;
  b.set(new TextEncoder().encode(`"fw":"${version}","chip":"${chip}"`), 64);
  return b;
};

const FILES: Record<string, Uint8Array> = {
  "fw/firmware-esp32.bin": image("0.4.34", "ESP32"),
  "fw/firmware-esp32c3.bin": image("0.4.34", "ESP32-C3"),
  "fw/firmware-esp32s3.bin": image("0.4.34", "ESP32-S3"),
  "fw/hold/firmware-esp8266.bin": image("0.3.3", "ESP8266"),
  "boards/fry-rp2040.uf2": new Uint8Array([1, 2, 3]),
  "boards/fry-rp2350.uf2": new Uint8Array([4, 5, 6]),
  "boards/fry-bk7231n.rbl": new Uint8Array([7, 8, 9]),
};

const esp = (chipFamily: string, path: string, version?: string) => ({
  chipFamily,
  ...(version ? { version } : {}),
  parts: [{ path, offset: 0 }],
});
const ESP_BUILDS = [
  esp("ESP32", "fw/firmware-esp32.bin"),
  esp("ESP32-C3", "fw/firmware-esp32c3.bin"),
  esp("ESP32-S3", "fw/firmware-esp32s3.bin"),
  esp("ESP8266", "fw/hold/firmware-esp8266.bin", "0.3.3"),
];
const MANIFESTS: Record<string, any> = {
  "manifest.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: ESP_BUILDS,
  },
  "manifest-fry.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [
      ...ESP_BUILDS,
      esp("RP2040", "boards/fry-rp2040.uf2"),
      esp("RP2350", "boards/fry-rp2350.uf2"),
      esp("BK7231N", "boards/fry-bk7231n.rbl"),
    ],
  },
  // the dedicated button: the previous release only, and it says on purpose that it may install an older release than a board runs
  "manifest-hold.json": {
    name: FRY,
    version: "0.3.3",
    allow_downgrade: true,
    new_install_prompt_erase: true,
    builds: [esp("ESP8266", "fw/hold/firmware-esp8266.bin", "0.3.3")],
  },
};

const flat = (s: string | null | undefined) =>
  (s ?? "").replace(/\s+/g, " ").trim();

const response = (status: number, body: Uint8Array) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => JSON.parse(new TextDecoder().decode(body)),
  blob: async () => new Blob([body as BlobPart]),
});

beforeAll(async () => {
  // happy-dom has no ElementInternals; the Material components only need something that accepts their calls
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
  // flash.ts reads the downloaded parts with FileReader; a minimal one over Blob.arrayBuffer() keeps happy-dom's Blob out of it
  vi.stubGlobal(
    "FileReader",
    class {
      result: ArrayBuffer | null = null;
      private l: Array<() => void> = [];
      addEventListener(_t: string, f: () => void) {
        this.l.push(f);
      }
      readAsArrayBuffer(blob: Blob) {
        blob.arrayBuffer().then((ab) => {
          this.result = ab;
          this.l.forEach((f) => f());
        });
      }
    },
  );
  vi.stubGlobal("fetch", async (input: unknown) => {
    const rel = new URL(String(input)).pathname.replace(/^\/flash\//, "");
    if (rel in MANIFESTS)
      return response(
        200,
        new TextEncoder().encode(JSON.stringify(MANIFESTS[rel])),
      );
    if (rel in FILES) return response(200, FILES[rel]);
    return response(404, new Uint8Array());
  });
  await import("../../src/install-dialog.js");
});

afterEach(() => {
  document.querySelectorAll("ewt-install-dialog").forEach((e) => e.remove());
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dialog = () => document.querySelector("ewt-install-dialog") as any;
const root = () => dialog()?.shadowRoot as ShadowRoot | undefined;
const items = () =>
  [...(root()?.querySelectorAll("ew-list-item") ?? [])].map((i) =>
    flat(i.textContent),
  );
const buttons = () =>
  [...(root()?.querySelectorAll("ew-text-button") ?? [])].map((b) =>
    flat(b.textContent),
  );
const heading = () =>
  flat(root()?.querySelector('[slot="headline"]')?.textContent);
// ewt-page-message / ewt-page-progress keep their words inside their own shadow roots
const text = () =>
  flat(
    [...(root()?.querySelectorAll("ewt-page-message, ewt-page-progress") ?? [])]
      .map((n) => n.shadowRoot?.textContent ?? "")
      .concat(
        root()?.querySelector("ew-dialog")?.textContent ??
          root()?.textContent ??
          "",
      )
      .join(" "),
  );
const click = (sel: "ew-list-item" | "ew-text-button", label: string) => {
  const hit = [...(root()?.querySelectorAll(sel) ?? [])].find(
    (n) => flat(n.textContent) === label,
  );
  if (!hit)
    throw new Error(
      `no ${sel} "${label}"; items=${items().join("|")} buttons=${buttons().join("|")}`,
    );
  (hit as HTMLElement).click();
};
const waitFor = async (fn: () => unknown, what: string, timeout = 40000) => {
  const t0 = Date.now();
  for (;;) {
    let v: unknown = false;
    try {
      v = fn();
    } catch {
      /* not there yet */
    }
    if (v) return v;
    if (Date.now() - t0 > timeout)
      throw new Error(
        `timeout waiting for ${what}: [${heading()}] ${text()} items=${items().join("|")} buttons=${buttons().join("|")}`,
      );
    await sleep(25);
  }
};

/** Open the dialog on a board that is not answering Improv, walk Install -> (ask erase: Next) -> confirm text -> Install. */
const walkNoImprov = async (manifest: string, chip: "ESP8266" | "ESP32") => {
  const board = new FakeBoard({ chip, improv: null });
  const port = new FakePort(board);
  await port.open();
  const el = document.createElement("ewt-install-dialog") as any;
  el.port = port;
  el.manifestPath = `${BASE}${manifest}`;
  document.body.appendChild(el);
  // no Improv answer: after its 1.5 s wait the dialog shows the no-Improv dashboard (Install, Logs & Console)
  await waitFor(
    () => items().includes("Install"),
    "the no-Improv dashboard",
    15000,
  );
  click("ew-list-item", "Install");
  await sleep(60);
  if (/Erase device/.test(heading())) {
    click("ew-text-button", "Next"); // leave "Erase device" unticked: the plain path
    await sleep(60);
  }
  await waitFor(
    () => heading() === "Confirm Installation",
    "the confirm page",
    5000,
  );
  const offer = text();
  click("ew-text-button", "Install");
  await waitFor(
    () =>
      board.flashed &&
      /Installation complete|Select your screen/.test(`${heading()} ${text()}`),
    "the flash to finish",
  );
  // "Installation complete!" -> Next -> the board restarts into the new firmware, answers Improv and the dashboard names what it runs
  for (let i = 0; i < 3 && buttons().includes("Next"); i++) {
    click("ew-text-button", "Next");
    await sleep(200);
  }
  await waitFor(
    () => items().length > 0 && /Connected to/.test(items()[0]),
    "the post-install dashboard",
    30000,
  );
  return { offer, board, port, after: items()[0] };
};

/** the version string a written image reports about itself (what the user will end up running) */
const reported = (bytes: Uint8Array) => {
  const m = /"fw":"([0-9.]+)","chip":"([A-Za-z0-9-]+)"/.exec(
    new TextDecoder("latin1").decode(bytes),
  );
  return m ? { version: m[1], chip: m[2] } : undefined;
};

describe("a board that does not answer Improv: the offer agrees with the bytes written", () => {
  it.each(["manifest.json", "manifest-fry.json"])(
    "ESP8266 on the %s button: the text names 0.3.3 for ESP8266 and the board receives the 0.3.3 image",
    async (manifest) => {
      const { offer, board, after } = await walkNoImprov(manifest, "ESP8266");
      // what the text offers: the manifest's version AND the held chip's, never 0.4.34 alone
      expect(offer).toContain(
        "Do you want to install Fry Firmware 0.4.34 (ESP8266: 0.3.3)?",
      );
      // what the board received: exactly the ESP8266 part, and it is the 0.3.3 image
      expect(board.flashWrites).toEqual([
        {
          offset: 0,
          length: 6000,
          sha256: sha256(FILES["fw/hold/firmware-esp8266.bin"]),
        },
      ]);
      const got = reported(board.flashMem.subarray(0, 6000));
      expect(got).toEqual({ version: "0.3.3", chip: "ESP8266" });
      // agreement: the version the text pairs with ESP8266 is the one the written image reports
      const named = /ESP8266: ([0-9.]+)/.exec(offer)![1];
      expect(named).toBe(got!.version);
      // and it is what the board then says it runs
      expect(after).toContain(`Fry Firmware ${named} (ESP8266)`);
    },
    60000,
  );

  it.each(["manifest.json", "manifest-fry.json"])(
    "ESP32 on the %s button: the same text, and the board receives the 0.4.34 image the manifest version names",
    async (manifest) => {
      const { offer, board, after } = await walkNoImprov(manifest, "ESP32");
      expect(offer).toContain(
        "Do you want to install Fry Firmware 0.4.34 (ESP8266: 0.3.3)?",
      );
      expect(board.flashWrites).toEqual([
        {
          offset: 0,
          length: 6000,
          sha256: sha256(FILES["fw/firmware-esp32.bin"]),
        },
      ]);
      expect(reported(board.flashMem.subarray(0, 6000))).toEqual({
        version: "0.4.34",
        chip: "ESP32",
      });
      expect(/Fry Firmware ([0-9.]+) \(/.exec(offer)![1]).toBe("0.4.34");
      expect(after).toContain("Fry Firmware 0.4.34 (ESP32)");
    },
    60000,
  );

  it("the dedicated 0.3.3 button: the text names 0.3.3 alone and the board receives the 0.3.3 image", async () => {
    const { offer, board } = await walkNoImprov(
      "manifest-hold.json",
      "ESP8266",
    );
    expect(offer).toContain("Do you want to install Fry Firmware 0.3.3?");
    expect(offer).not.toContain("0.4.34");
    expect(board.flashWrites[0].sha256).toBe(
      sha256(FILES["fw/hold/firmware-esp8266.bin"]),
    );
  }, 60000);
});

describe("a board that does answer Improv, on the same manifests", () => {
  const withImprov = async (
    manifest: string,
    chip: FakeChip,
    version: string,
  ) => {
    const board = new FakeBoard({
      chip,
      improv: {
        firmware: FRY,
        version,
        chipFamily: chip,
        name: "FRY-TEST",
        state: 2,
      },
    });
    const port = new FakePort(board);
    await port.open();
    const el = document.createElement("ewt-install-dialog") as any;
    el.port = port;
    el.manifestPath = `${BASE}${manifest}`;
    document.body.appendChild(el);
    await waitFor(
      () => items().length > 0 && /Connected to/.test(items()[0]),
      "the dashboard",
      15000,
    );
    return { board, items: items() };
  };

  it("an ESP8266 on 0.3.2 (in setup mode, the only time 0.3.2 answers Improv) is asked to update to 0.3.3 (its build's version)", async () => {
    const { board } = await withImprov("manifest.json", "ESP8266", "0.3.2");
    click("ew-list-item", "Update");
    await waitFor(
      () => heading() === "Confirm Installation",
      "the confirm page",
      5000,
    );
    expect(text()).toContain("Do you want to update to Fry Firmware 0.3.3?");
    click("ew-text-button", "Install");
    await waitFor(() => board.flashed, "the flash", 40000);
    expect(board.flashWrites[0].sha256).toBe(
      sha256(FILES["fw/hold/firmware-esp8266.bin"]),
    );
  }, 60000);

  it.each(["0.4.33", "0.4.34"])(
    "an ESP8266 on %s is offered no downgrade: no Update or Install item",
    async (version) => {
      const { items: its } = await withImprov(
        "manifest.json",
        "ESP8266",
        version,
      );
      expect(its.join("|")).not.toMatch(/\bUpdate\b|\bInstall\b/);
      expect(its.join("|")).toContain("This page holds ESP8266 at 0.3.3");
    },
    30000,
  );

  // C12-F1: the page serves 0.4.34 and a board already runs 0.4.35 (the flasher moves only after the OTA canary): nothing is offered
  it.each(["ESP32", "ESP32-C3", "ESP32-S3"] as FakeChip[])(
    "a %s on 0.4.35 against the 0.4.34 plain and all-boards buttons is offered nothing, and nothing is written",
    async (chip) => {
      for (const manifest of ["manifest.json", "manifest-fry.json"]) {
        const { board, items: its } = await withImprov(
          manifest,
          chip,
          "0.4.35",
        );
        const all = its.join("|");
        expect(all).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
        expect(all).not.toContain("Erase User Data");
        expect(all).toContain("This page installs 0.4.34");
        expect(all).toContain(
          "Your board runs 0.4.35, which is newer, so nothing is offered.",
        );
        expect(board.flashed).toBe(false);
        expect(board.flashWrites).toEqual([]);
        document
          .querySelectorAll("ewt-install-dialog")
          .forEach((e) => e.remove());
      }
    },
    60000,
  );

  // C12-F2: the dedicated previous-release button is the way back, and says so
  it("the dedicated 0.3.3 button offers 'Downgrade to 0.3.3' to an ESP8266 on 0.4.34, never 'Update', and writes the 0.3.3 image", async () => {
    const { board, items: its } = await withImprov(
      "manifest-hold.json",
      "ESP8266",
      "0.4.34",
    );
    const all = its.join("|");
    expect(all).toContain("Downgrade to 0.3.3");
    expect(all).toContain("0.3.3 is OLDER than the 0.4.34 your board runs.");
    expect(all).not.toMatch(/\bUpdate\b|\bInstall\b/);
    const item = [...(root()?.querySelectorAll("ew-list-item") ?? [])].find(
      (n) => flat(n.textContent).startsWith("Downgrade to 0.3.3"),
    ) as HTMLElement;
    item.click();
    await waitFor(
      () => heading() === "Confirm Installation",
      "the confirm page",
      5000,
    );
    const offer = text();
    expect(offer).toContain("Your device is running Fry Firmware 0.4.34.");
    expect(offer).toContain("Do you want to downgrade to Fry Firmware 0.3.3?");
    expect(offer).toContain("0.3.3 is OLDER than the 0.4.34 your board runs.");
    expect(offer).not.toMatch(/update to|install Fry/i);
    expect(buttons()).toContain("Downgrade");
    click("ew-text-button", "Downgrade");
    await waitFor(() => board.flashed, "the flash", 40000);
    // the bytes agree with the words: exactly the held 0.3.3 image
    expect(board.flashWrites).toEqual([
      {
        offset: 0,
        length: 6000,
        sha256: sha256(FILES["fw/hold/firmware-esp8266.bin"]),
      },
    ]);
    expect(reported(board.flashMem.subarray(0, 6000))).toEqual({
      version: "0.3.3",
      chip: "ESP8266",
    });
  }, 60000);

  // C12-F3: Improv named the chip, the manifest has no build for it
  it.each([
    ["manifest-hold.json", "ESP32"],
    ["manifest-hold.json", "ESP32-S3"],
  ] as [string, FakeChip][])(
    "on %s a %s that answered Improv is offered no Install or Update, and the page says which button to use",
    async (manifest, chip) => {
      const { board, items: its } = await withImprov(manifest, chip, "0.4.33");
      const all = its.join("|");
      expect(all).toContain(`This button has no firmware for ${chip}`);
      expect(all).toContain("Try another Connect & Flash button on this page.");
      expect(all).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
      expect(board.flashed).toBe(false);
    },
    30000,
  );
});
