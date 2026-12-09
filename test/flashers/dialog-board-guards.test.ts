import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FakeBoard,
  FakeChip,
  FakePort,
  ImprovInfo,
  sha256,
} from "../fakes/fake-esp-board";

// Review C16 (C16-01, C16-08, C16-09, C16-11), the REAL install dialog + the REAL Improv client + the REAL esptool-js against a
// fake serial port and board.
//  C16-01  the dashboard, and every guard on it, is built once from the board that answered when the dialog opened. A board
//          swapped behind the same adapter used to be flashed under guards decided for another board (an ESP32 on 0.4.35 got
//          0.4.34 plus an erase, an ESP8266 on 0.4.35 got the held 0.3.3). The dialog now asks again before it writes, and
//          flash.ts refuses when the chip esptool finds is not the chip the dashboard was built for.
//  C16-08  the browser checks every downloaded part against the manifest's sha256.
//  C16-09  a funding_url that is not http(s) is not linked.
//  C16-11  the name guard ignores case and surrounding spaces, a board that names no chip is not guessed at, and a board whose
//          answers disagree is not trusted.

const BASE = "https://flash.test/flash/";
const FRY = "Fry Firmware";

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
};
// the same bytes with one flipped (a part from another deploy, a truncated or poisoned cache entry)
const FLIPPED: Record<string, Uint8Array> = {};
for (const [k, v] of Object.entries(FILES)) {
  const f = v.slice();
  f[3000] ^= 1;
  FLIPPED[k] = f;
}
let served: Record<string, Uint8Array> = FILES;

const esp = (
  chipFamily: string,
  path: string,
  version?: string,
  hash = true,
) => ({
  chipFamily,
  ...(version ? { version } : {}),
  parts: [
    { path, offset: 0, ...(hash ? { sha256: sha256(FILES[path]) } : {}) },
  ],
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
    builds: ESP_BUILDS,
  },
  "manifest-hold.json": {
    name: FRY,
    version: "0.3.3",
    allow_downgrade: true,
    new_install_prompt_erase: true,
    builds: [esp("ESP8266", "fw/hold/firmware-esp8266.bin", "0.3.3")],
  },
  "manifest-pico.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [
      ...ESP_BUILDS,
      {
        chipFamily: "RP2040",
        parts: [{ path: "boards/fry-rp2040.uf2", offset: 0 }],
      },
    ],
  },
  "manifest-nohash.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [esp("ESP32", "fw/firmware-esp32.bin", undefined, false)],
  },
  "manifest-badhash.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [
      {
        chipFamily: "ESP32",
        parts: [{ path: "fw/firmware-esp32.bin", offset: 0, sha256: "nope" }],
      },
    ],
  },
  "manifest-funding-js.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    funding_url: "javascript:alert(document.domain)",
    builds: [esp("ESP32", "fw/firmware-esp32.bin")],
  },
  "manifest-funding-data.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    funding_url: "data:text/html,<script>alert(1)</script>",
    builds: [esp("ESP32", "fw/firmware-esp32.bin")],
  },
  "manifest-funding-https.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    funding_url: "https://example.org/fund",
    builds: [esp("ESP32", "fw/firmware-esp32.bin")],
  },
  "manifest-multipart.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [
      {
        chipFamily: "ESP32",
        parts: [
          {
            path: "fw/firmware-esp32.bin",
            offset: 0,
            sha256: sha256(FILES["fw/firmware-esp32.bin"]),
          },
          {
            path: "fw/firmware-esp32c3.bin",
            offset: 0x10000,
            sha256: sha256(FILES["fw/firmware-esp32c3.bin"]),
          },
        ],
      },
    ],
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
    if (rel in served) return response(200, served[rel]);
    return response(404, new Uint8Array());
  });
  await import("../../src/install-dialog.js");
});

afterEach(async () => {
  served = FILES;
  // an install that was started finishes by reopening the port a moment later: let it, before the next test
  await new Promise((r) => setTimeout(r, 400));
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
const waitFor = async (fn: () => unknown, what: string, timeout = 20000) => {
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

const improv = (
  version: string,
  chipFamily: string | undefined,
  extra: Partial<ImprovInfo> = {},
): ImprovInfo => ({
  firmware: FRY,
  version,
  chipFamily,
  name: "FRY-TEST",
  state: 2,
  ...extra,
});

/** Open the dialog on `board` and wait for its first dashboard. */
const open = async (board: FakeBoard, manifest = "manifest.json") => {
  const port = new FakePort(board);
  await port.open();
  const el = document.createElement("ewt-install-dialog") as any;
  el.port = port;
  el.manifestPath = `${BASE}${manifest}`;
  document.body.appendChild(el);
  await waitFor(() => items().length > 0, "the dashboard");
  return port;
};
/** Swap the target behind the same adapter, as the user would. */
const swap = (port: FakePort, to: FakeBoard) => {
  port.board = to;
  to.attach(port);
};
/** From the dashboard to the confirm page of `action`, leaving "Erase device" unticked. */
const toConfirm = async (action: string) => {
  click("ew-list-item", action);
  await sleep(60);
  if (/Erase device/.test(heading())) {
    click("ew-text-button", "Next");
    await sleep(60);
  }
  await waitFor(
    () => /Confirm Installation|Erase User Data/.test(heading()),
    "the confirm page",
    5000,
  );
};
const confirmLabel = () =>
  /Erase User Data/.test(heading()) ? "Erase User Data" : "Install";
const nothingWritten = (b: FakeBoard) => {
  expect(b.flashWrites).toEqual([]);
  expect(b.flashed).toBe(false);
};
const BOARD_CHANGED = "The board changed";

describe("C16-01: a board swapped behind the same port is not flashed under the old board's guards", () => {
  it("main button: ESP32 on 0.4.34 (Erase User Data), swapped for an ESP32 on 0.4.35 -> back to the dashboard, nothing written, no erase", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.34", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.35", "ESP32"),
    });
    const port = await open(a);
    expect(items()[0]).toContain("0.4.34");
    await toConfirm("Erase User Data");
    swap(port, b);
    click("ew-text-button", confirmLabel());
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    const line = items().find((i) => i.startsWith(BOARD_CHANGED))!;
    expect(line).toContain("0.4.35");
    expect(line).toContain("0.4.34");
    expect(line).toContain("Nothing was written");
    // the dashboard is now the board that answers: a board newer than the page is offered nothing
    expect(items()[0]).toContain("0.4.35");
    expect(
      items().some((i) =>
        /^(Install|Update|Downgrade|Erase User Data)/.test(i),
      ),
    ).toBe(false);
    nothingWritten(b);
    nothingWritten(a);
    expect(b.erased ?? false).toBe(false);
  });

  it("main button: ESP32 on 0.4.33 (Update), swapped for an ESP8266 on 0.4.35 -> nothing written", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP8266",
      improv: improv("0.4.35", "ESP8266"),
    });
    const port = await open(a);
    await toConfirm("Update");
    swap(port, b);
    click("ew-text-button", "Install");
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    expect(items()[0]).toContain("ESP8266");
    nothingWritten(b);
  });

  it("all-boards button: ESP32 on 0.4.33 (Update), swapped for an ESP32-S3 on 0.4.35 -> nothing written", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP32-S3",
      improv: improv("0.4.35", "ESP32-S3"),
    });
    const port = await open(a, "manifest-fry.json");
    await toConfirm("Update");
    swap(port, b);
    click("ew-text-button", "Install");
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    nothingWritten(b);
  });

  it("control: no swap, the same board is updated (the re-read does not get in the way)", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    await open(a);
    await toConfirm("Update");
    click("ew-text-button", "Install");
    await waitFor(
      () =>
        a.flashed &&
        /Installation complete|Select your screen/.test(
          `${heading()} ${text()}`,
        ),
      "the flash to finish",
      40000,
    );
    expect(a.flashWrites.length).toBe(1);
    expect(a.flashWrites[0].sha256).toBe(
      sha256(FILES["fw/firmware-esp32.bin"]),
    );
    expect(items().some((i) => i.startsWith(BOARD_CHANGED))).toBe(false);
  });

  it("the board stops answering after the dashboard: the dialog does not write to a board it can no longer identify", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    await open(a);
    await toConfirm("Update");
    a.improv = null; // the app no longer answers Improv
    click("ew-text-button", "Install");
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
      15000,
    );
    expect(items().find((i) => i.startsWith(BOARD_CHANGED))).toContain(
      "did not answer",
    );
    expect(text()).not.toContain("timeout");
    nothingWritten(a);
  });

  it("the Improv answer names an ESP32 but the port is a Raspberry Pi RP2: flash.ts aborts before the Pico flow, nothing is written", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    const port = new FakePort(a, { usbVendorId: 0x2e8a, usbProductId: 0x000a });
    await port.open();
    const el = document.createElement("ewt-install-dialog") as any;
    el.port = port;
    el.manifestPath = `${BASE}manifest-pico.json`;
    document.body.appendChild(el);
    await waitFor(() => items().length > 0, "the dashboard");
    await toConfirm("Update");
    click("ew-text-button", "Install");
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail",
      30000,
    );
    expect(text()).toContain("The board changed");
    expect(text()).toContain("a Raspberry Pi RP2");
    nothingWritten(a);
  });

  it("the Improv answer is the same but the chip esptool finds is another one: flash.ts aborts, nothing is written", async () => {
    // an ESP8266 whose firmware reports "ESP32" over Improv (C14-F7); the dashboard offers the ESP32 build
    const a = new FakeBoard({
      chip: "ESP8266",
      improv: improv("0.4.33", "ESP32"),
    });
    await open(a);
    await toConfirm("Update");
    click("ew-text-button", "Install");
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail",
      30000,
    );
    expect(text()).toContain("The board changed");
    expect(text()).toContain("ESP32");
    expect(text()).toContain("ESP8266");
    expect(text()).toContain("Nothing was written");
    nothingWritten(a);
  });
});

describe("C16-11: guards that failed open", () => {
  it.each([
    ["different case", "fry firmware"],
    ["trailing space", "Fry Firmware "],
    ["leading space and other case", " FRY FIRMWARE"],
  ])(
    "the name %s is still Fry firmware: a board on 0.4.35 is not offered an Install over it",
    async (_label, firmware) => {
      const a = new FakeBoard({
        chip: "ESP32",
        improv: improv("0.4.35", "ESP32", { firmware }),
      });
      await open(a);
      expect(
        items().some((i) => /which is newer, so nothing is offered/.test(i)),
      ).toBe(true);
      expect(items().some((i) => /^(Install|Update|Downgrade)/.test(i))).toBe(
        false,
      );
    },
  );

  it("a really different firmware name is another firmware: the plain Install is offered", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.35", "ESP32", { firmware: "Other Firmware" }),
    });
    await open(a);
    expect(items()).toContain("Install");
  });

  it.each([
    ["no chip string (two strings)", [FRY, "0.4.0"]],
    ["an empty chip string", [FRY, "0.4.0", "", "X"]],
  ])(
    "%s: nothing is offered, and the dashboard says so",
    async (_label, strings) => {
      const a = new FakeBoard({
        chip: "ESP8266",
        improv: improv("0.4.0", undefined, { strings }),
      });
      await open(a);
      expect(items().some((i) => /did not say which chip it is/.test(i))).toBe(
        true,
      );
      expect(items().some((i) => /^(Install|Update|Downgrade)/.test(i))).toBe(
        false,
      );
      expect(items().some((i) => /Erase User Data/.test(i))).toBe(false);
      nothingWritten(a);
    },
  );

  it("a board on the page's own version that names no chip is not offered 'Erase User Data' either (the chip decides which build)", async () => {
    const a = new FakeBoard({
      chip: "ESP8266",
      improv: improv("0.4.34", undefined, { strings: [FRY, "0.4.34"] }),
    });
    await open(a);
    expect(items().some((i) => /Erase User Data/.test(i))).toBe(false);
    expect(items().some((i) => /did not say which chip it is/.test(i))).toBe(
      true,
    );
  });

  it.each([
    ["0.4.40 then 0.4.30", "0.4.40", "0.4.30"],
    ["0.4.30 then 0.4.40", "0.4.30", "0.4.40"],
  ])(
    "two answers that disagree (%s): the page cannot tell what the board runs, nothing is offered, nothing is written",
    async (_label, first, second) => {
      const a = new FakeBoard({
        chip: "ESP32",
        improv: improv(first, "ESP32", {
          duplicate: [FRY, second, "ESP32", "FRY-TEST"],
        }),
      });
      await open(a);
      await sleep(150);
      expect(items().some((i) => /answered more than once/.test(i))).toBe(true);
      expect(items().some((i) => /^(Install|Update|Downgrade)/.test(i))).toBe(
        false,
      );
      nothingWritten(a);
    },
  );

  it("a duplicate that agrees is harmless: the board is offered what it would be offered anyway", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32", {
        duplicate: [FRY, "0.4.33", "ESP32", "FRY-TEST"],
      }),
    });
    await open(a);
    await sleep(150);
    expect(items()).toContain("Update");
  });
});

describe("C16-08: every part is checked against the manifest's sha256 before anything is written", () => {
  const installOn = async (
    manifest: string,
    chip: FakeChip,
    chipImprov: string,
  ) => {
    const a = new FakeBoard({ chip, improv: improv("0.4.33", chipImprov) });
    await open(a, manifest);
    await toConfirm("Update");
    click("ew-text-button", "Install");
    return a;
  };

  it("control: the right bytes are written", async () => {
    const a = await installOn("manifest.json", "ESP32", "ESP32");
    await waitFor(() => a.flashed, "the flash", 40000);
    expect(a.flashWrites[0].sha256).toBe(
      sha256(FILES["fw/firmware-esp32.bin"]),
    );
  });

  it("one flipped byte in the downloaded part: the install fails and nothing is written", async () => {
    served = FLIPPED;
    const a = await installOn("manifest.json", "ESP32", "ESP32");
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail",
      30000,
    );
    expect(text()).toContain("does not match the sha256 in the manifest");
    expect(text()).toContain("nothing was written");
    nothingWritten(a);
  });

  it("a part whose sha256 is not a digest fails closed", async () => {
    const a = await installOn("manifest-badhash.json", "ESP32", "ESP32");
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail",
      30000,
    );
    expect(text()).toContain("is not a SHA-256 digest");
    nothingWritten(a);
  });

  it("an upstream-style manifest with no sha256 is written as before", async () => {
    served = FLIPPED;
    const a = await installOn("manifest-nohash.json", "ESP32", "ESP32");
    await waitFor(() => a.flashed, "the flash", 40000);
    expect(a.flashWrites.length).toBe(1);
  });

  it("no SubtleCrypto: a hashed part is refused (a check that cannot run fails closed)", async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    vi.stubGlobal("crypto", {});
    try {
      const a = await installOn("manifest.json", "ESP32", "ESP32");
      await waitFor(
        () => /Installation failed/.test(heading()),
        "the install to fail",
        30000,
      );
      expect(text()).toContain("cannot check");
      nothingWritten(a);
    } finally {
      vi.unstubAllGlobals();
      if (real) Object.defineProperty(globalThis, "crypto", real);
      // the stubs of beforeAll are restored by hand: unstubAllGlobals removed them
      vi.stubGlobal("fetch", async (input: unknown) => {
        const rel = new URL(String(input)).pathname.replace(/^\/flash\//, "");
        if (rel in MANIFESTS)
          return response(
            200,
            new TextEncoder().encode(JSON.stringify(MANIFESTS[rel])),
          );
        if (rel in served) return response(200, served[rel]);
        return response(404, new Uint8Array());
      });
    }
  });
});

describe("C16-09: funding_url goes into an href only when it is an http(s) address", () => {
  const fundingItem = () => items().find((i) => /Fund Development/.test(i));
  const fundingHref = () =>
    [...(root()?.querySelectorAll("ew-list-item") ?? [])]
      .find((n) => /Fund Development/.test(n.textContent ?? ""))
      ?.getAttribute("href");

  it.each(["manifest-funding-js.json", "manifest-funding-data.json"])(
    "%s: no Fund Development item",
    async (manifest) => {
      const a = new FakeBoard({
        chip: "ESP32",
        improv: improv("0.4.34", "ESP32"),
      });
      await open(a, manifest);
      expect(fundingItem()).toBeUndefined();
    },
  );

  it("an https funding_url is linked", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.34", "ESP32"),
    });
    await open(a, "manifest-funding-https.json");
    expect(fundingItem()).toBeDefined();
    expect(fundingHref()).toBe("https://example.org/fund");
  });
});

describe("C18-01 / C18-06 / NIT-2: confirm re-entrancy, dashboard conflict/chip clarity, multi-part rejection hygiene", () => {
  it("C18-01: double-clicking Confirm Install while _boardChange is in flight still aborts on chip mismatch with 0 writes", async () => {
    const a = new FakeBoard({
      chip: "ESP8266",
      improv: improv("0.4.33", "ESP32"),
    });
    await open(a);
    await toConfirm("Update");
    const btn = [...(root()?.querySelectorAll("ew-text-button") ?? [])].find(
      (n) => flat(n.textContent) === "Install",
    ) as HTMLElement;
    expect(btn).toBeTruthy();
    // Rapid double-click before _boardChange() settles
    btn.click();
    btn.click();
    await dialog().updateComplete;
    expect(btn.hasAttribute("disabled")).toBe(true);
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail on chip mismatch",
      30000,
    );
    expect(text()).toContain("The board changed");
    expect(text()).toContain("ESP32");
    expect(text()).toContain("ESP8266");
    expect(text()).toContain("Nothing was written");
    nothingWritten(a);
  });

  it("C18-01: double-clicking Erase User Data on a swapped board returns to dashboard once with 0 writes", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.34", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.35", "ESP32"),
    });
    const port = await open(a);
    await toConfirm("Erase User Data");
    swap(port, b);
    const btn = [...(root()?.querySelectorAll("ew-text-button") ?? [])].find(
      (n) => flat(n.textContent) === "Erase User Data",
    ) as HTMLElement;
    btn.click();
    btn.click();
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    nothingWritten(a);
    nothingWritten(b);
  });

  it("C18-01: clicking Back synchronously while _confirmInstall is awaiting _boardChange does not bypass expectChip", async () => {
    const a = new FakeBoard({
      chip: "ESP8266",
      improv: improv("0.4.33", "ESP32"),
    });
    await open(a);
    await toConfirm("Update");
    const installBtn = [
      ...(root()?.querySelectorAll("ew-text-button") ?? []),
    ].find((n) => flat(n.textContent) === "Install") as HTMLElement;
    const backBtn = [
      ...(root()?.querySelectorAll("ew-text-button") ?? []),
    ].find((n) => flat(n.textContent) === "Back") as HTMLElement;
    installBtn.click();
    backBtn.click();
    await waitFor(
      () => /Installation failed/.test(heading()),
      "the install to fail on chip mismatch",
      30000,
    );
    expect(text()).toContain("The board changed");
    nothingWritten(a);
  });

  it("C18-06 (W-NEW-3a): Other Firmware + duplicate Fry Firmware shows conflict notice and hides Install", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("1.0.0", "ESP32", {
        firmware: "Other Firmware",
        duplicate: [FRY, "0.4.35", "ESP32", "FRY-TEST"],
      }),
    });
    await open(a);
    await sleep(150);
    expect(items().some((i) => /answered more than once/.test(i))).toBe(true);
    expect(
      items().some((i) =>
        /^(Install|Update|Downgrade|Erase User Data)/.test(i),
      ),
    ).toBe(false);
    nothingWritten(a);
  });

  it("C18-06 (W-NEW-3b): same version 0.4.34 + duplicate 0.4.35 hides Erase User Data and shows conflict notice", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.34", "ESP32", {
        duplicate: [FRY, "0.4.35", "ESP32", "FRY-TEST"],
      }),
    });
    await open(a);
    await sleep(150);
    expect(items().some((i) => /answered more than once/.test(i))).toBe(true);
    expect(
      items().some((i) =>
        /^(Install|Update|Downgrade|Erase User Data)/.test(i),
      ),
    ).toBe(false);
    nothingWritten(a);
  });

  it("C18-06 (W-NEW-4): newer version with missing chip renders only cannot-tell notice, not contradictory newer notice", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.35", undefined, {
        strings: [FRY, "0.4.35", "", "FRY-TEST"],
      }),
    });
    await open(a);
    expect(items().some((i) => /did not say which chip it is/.test(i))).toBe(
      true,
    );
    expect(items().some((i) => /which is newer/.test(i))).toBe(false);
    expect(
      items().some((i) =>
        /^(Install|Update|Downgrade|Erase User Data)/.test(i),
      ),
    ).toBe(false);
    nothingWritten(a);
  });

  it("C18-06 (W-NEW-5): swap from 0.4.33 to 0.4.32 rebuilds dashboard with Update and no bogus conflict", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.32", "ESP32"),
    });
    const port = await open(a);
    await toConfirm("Update");
    swap(port, b);
    click("ew-text-button", "Install");
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    expect(items()[0]).toContain("0.4.32");
    expect(items()).toContain("Update");
    expect(items().some((i) => /answered more than once/.test(i))).toBe(false);
    nothingWritten(a);
    nothingWritten(b);
  });

  it("C18-06: swap to a board that answers with two disagreeing packets stays locked in conflict", async () => {
    const a = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.33", "ESP32"),
    });
    const b = new FakeBoard({
      chip: "ESP32",
      improv: improv("0.4.32", "ESP32", {
        duplicate: [FRY, "0.4.35", "ESP32", "FRY-TEST"],
      }),
    });
    const port = await open(a);
    await toConfirm("Update");
    swap(port, b);
    click("ew-text-button", "Install");
    await waitFor(
      () => items().some((i) => i.startsWith(BOARD_CHANGED)),
      "the board-changed line",
    );
    expect(items().some((i) => /answered more than once/.test(i))).toBe(true);
    expect(
      items().some((i) =>
        /^(Install|Update|Downgrade|Erase User Data)/.test(i),
      ),
    ).toBe(false);
    nothingWritten(a);
    nothingWritten(b);
  });

  it("NIT-2: concurrent multi-part hash failures produce zero unhandled rejections and zero writes", async () => {
    served = FLIPPED;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const a = new FakeBoard({
        chip: "ESP32",
        improv: improv("0.4.33", "ESP32"),
      });
      await open(a, "manifest-multipart.json");
      await toConfirm("Update");
      click("ew-text-button", "Install");
      await waitFor(
        () => /Installation failed/.test(heading()),
        "multi-part install to fail",
        30000,
      );
      await sleep(150);
      expect(text()).toContain("does not match the sha256 in the manifest");
      nothingWritten(a);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
