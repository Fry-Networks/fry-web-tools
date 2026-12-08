import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FakeBoard,
  FakeChip,
  FakePort,
  ImprovInfo,
} from "../fakes/fake-esp-board";

// Review C14 (F2-F5), the REAL install dialog (src/install-dialog.ts) + the REAL Improv client against a fake serial port and board:
//  F2  an Improv answer with no version (fewer than the four strings) used to throw during render and leave the dialog on
//      "Connecting" for good (a regression against upstream, which printed it and offered Install). It must not throw.
//  F3  the no-downgrade guard read versions as dotted numbers and treated what it could not read as "never newer", so a board that
//      sent "garbage" or "fry-0.4.36" was offered an Update that may install an older image over a newer one. Unreadable fails
//      closed: nothing is offered, and the dashboard says why.
//  F4  an Improv answer later than the dialog's 1.5 s window is ignored, and the board gets the plain Install a blank board gets.
//      That Install now says, on the dashboard and on the confirm page, that the page does not know what the board runs.
//  F5  a board-reported next URL goes into an href only when it is http(s).

const BASE = "https://flash.test/flash/";
const FRY = "Fry Firmware";
const esp = (chipFamily: string, path: string, version?: string) => ({
  chipFamily,
  ...(version ? { version } : {}),
  parts: [{ path, offset: 0 }],
});
const MANIFESTS: Record<string, any> = {
  // the shape of the Fry flasher's plain button: 0.4.34 for every ESP, the ESP8266 held at 0.3.3
  "manifest.json": {
    name: FRY,
    version: "0.4.34",
    new_install_prompt_erase: true,
    builds: [
      esp("ESP32", "fw/firmware-esp32.bin"),
      esp("ESP8266", "fw/hold/firmware-esp8266.bin", "0.3.3"),
    ],
  },
  // a manifest whose own version is not a semantic version (a nightly build)
  "manifest-nightly.json": {
    name: FRY,
    version: "nightly",
    new_install_prompt_erase: true,
    builds: [esp("ESP32", "fw/firmware-esp32.bin")],
  },
  // a manifest that advertises a prerelease
  "manifest-rc.json": {
    name: FRY,
    version: "0.4.35-rc1",
    new_install_prompt_erase: true,
    builds: [esp("ESP32", "fw/firmware-esp32.bin")],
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
  vi.stubGlobal("fetch", async (input: unknown) => {
    const rel = new URL(String(input)).pathname.replace(/^\/flash\//, "");
    return rel in MANIFESTS
      ? response(200, new TextEncoder().encode(JSON.stringify(MANIFESTS[rel])))
      : response(404, new Uint8Array());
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
const text = () => flat(root()?.querySelector("ew-dialog")?.textContent);
const click = (label: string) => {
  const hit = [
    ...(root()?.querySelectorAll("ew-list-item, ew-text-button") ?? []),
  ].find((n) => flat(n.textContent) === label);
  if (!hit) throw new Error(`no "${label}"; items=${items().join("|")}`);
  (hit as HTMLElement).click();
};
const waitFor = async (fn: () => unknown, what: string, timeout = 8000) => {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - t0 > timeout)
      throw new Error(`timeout waiting for ${what}: ${text()}`);
    await sleep(25);
  }
};

/** Open the dialog on a board whose Improv answer is `improv`, and wait for its first dashboard. */
const open = async (
  improv: ImprovInfo | null,
  chip: FakeChip = "ESP32",
  manifest = "manifest.json",
) => {
  const board = new FakeBoard({ chip, improv });
  const port = new FakePort(board);
  await port.open();
  const el = document.createElement("ewt-install-dialog") as any;
  el.port = port;
  el.manifestPath = `${BASE}${manifest}`;
  document.body.appendChild(el);
  await waitFor(() => items().length > 0, "the dashboard");
  return board;
};
const answer = (version: string, chipFamily = "ESP32"): ImprovInfo => ({
  firmware: FRY,
  version,
  chipFamily,
  state: 2,
});

describe("F2: an Improv answer with no usable version does not throw, and offers nothing", () => {
  it.each([
    ["only the firmware string", [FRY]],
    ["firmware and an empty version", [FRY, "", "ESP32", "FRY-TEST"]],
    ["firmware only, no chip, no name", [FRY]],
  ])(
    "%s: 'version unknown', no Install / Update, an honest line, no write",
    async (_label, strings) => {
      const errors: unknown[] = [];
      const onError = (e: unknown) => errors.push(e);
      process.on("unhandledRejection", onError);
      try {
        const board = await open({ ...answer("x"), strings });
        await sleep(100);
        const all = items();
        expect(all[0]).toContain(`${FRY} (version unknown)`);
        // a board that sends no chip says so too (C16-11: no chip, nothing to pick the build by)
        const noChip = strings.length < 3 || strings[2] === "";
        expect(all).toContain(
          `This page cannot tell which version your board runs Your board reported no version${noChip ? " and did not say which chip it is" : ""}, which this page cannot compare with the 0.4.34 it installs here, so nothing is offered: it could not tell whether that would be a downgrade.`,
        );
        expect(all.some((i) => /^(Install|Update|Downgrade)/.test(i))).toBe(
          false,
        );
        expect(all.some((i) => /Erase User Data/.test(i))).toBe(false);
        expect(text()).not.toContain("undefined");
        expect(text()).not.toContain("Connecting");
        expect(board.flashed).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        process.off("unhandledRejection", onError);
      }
    },
  );
});

describe("F3: the no-downgrade guard reads strict semantic versions and fails closed on the rest", () => {
  const offered = (version: string) =>
    open(answer(version)).then(() => ({
      items: items(),
      offersInstall: items().some((i) => /^(Update|Install)$/.test(i)),
      newer: items().some((i) =>
        /which is newer, so nothing is offered/.test(i),
      ),
      unknown: items().some((i) => /cannot tell which version/.test(i)),
    }));

  it.each([
    "0.4.35",
    "V0.4.36",
    "v0.4.36",
    "0.4.36-dirty",
    "0.4.36+dirty",
    "0.4.35-rc1",
    "1.0.0",
  ])(
    "a board on %s is newer than the page's 0.4.34: nothing is offered, and it says why",
    async (v) => {
      const r = await offered(v);
      expect(r.newer).toBe(true);
      expect(r.offersInstall).toBe(false);
      expect(r.unknown).toBe(false);
    },
  );

  it.each(["0.4.33", "v0.4.30", "0.4.4", "0.3.9", "0.4.34-rc1"])(
    "a board on %s is older (or a prerelease of the page's 0.4.34): the Update is offered",
    async (v) => {
      const r = await offered(v);
      expect(r.offersInstall).toBe(true);
      expect(r.newer).toBe(false);
      expect(r.unknown).toBe(false);
    },
  );

  it.each([
    "garbage",
    "fry-0.4.36",
    "dev-build",
    "0.4",
    "1",
    "0.4.x",
    " 0.4.35",
  ])(
    "a board that answers %j: nothing is offered, and the page says it cannot read the version",
    async (v) => {
      const r = await offered(v);
      expect(r.unknown).toBe(true);
      expect(r.offersInstall).toBe(false);
      expect(r.newer).toBe(false);
      expect(r.items.join("|")).toContain(`Your board reported "${v}"`);
    },
  );

  it("a manifest that advertises a prerelease: a board on the release is not offered it (0.4.35-rc1 is below 0.4.35)", async () => {
    await open(answer("0.4.35"), "ESP32", "manifest-rc.json");
    const all = items();
    expect(
      all.some((i) => /which is newer, so nothing is offered/.test(i)),
    ).toBe(true);
    expect(all.some((i) => /^(Update|Install)$/.test(i))).toBe(false);
  });

  it("the board already on the version the page installs is up to date, whatever its spelling would parse to (exact text match)", async () => {
    await open(answer("0.4.34"));
    const all = items();
    expect(all.some((i) => /^(Update|Install)$/.test(i))).toBe(false);
    expect(all.some((i) => /cannot tell which version/.test(i))).toBe(false);
    expect(all).toContain("Erase User Data");
  });

  it("a board running the very text the manifest installs is up to date even when that text is not a semantic version (no 'cannot tell' line, Erase User Data stays)", async () => {
    await open(answer("nightly"), "ESP32", "manifest-nightly.json");
    const all = items();
    expect(all.some((i) => /^(Update|Install)$/.test(i))).toBe(false);
    expect(all.some((i) => /cannot tell which version/.test(i))).toBe(false);
    expect(all).toContain("Erase User Data");
  });

  it("a board on another version, under a manifest that is not a semantic version either, is told the page cannot tell, and offered nothing", async () => {
    await open(answer("0.4.30"), "ESP32", "manifest-nightly.json");
    const all = items();
    expect(all.some((i) => /^(Update|Install)$/.test(i))).toBe(false);
    expect(all.some((i) => /cannot tell which version/.test(i))).toBe(true);
  });

  it("a different firmware is never held up by an unreadable version: a plain Install", async () => {
    await open({ ...answer("garbage"), firmware: "Something Else" });
    const all = items();
    expect(all).toContain("Install");
    expect(all.some((i) => /cannot tell which version/.test(i))).toBe(false);
  });
});

describe("F4: a board that answers after the dialog's 1.5 s window gets the plain Install, and it says so", () => {
  it("answering 2.2 s late (a 0.4.35 board, page 0.4.34): the no-answer dashboard names the unknown, the confirm page repeats it, nothing changes when the answer arrives", async () => {
    const board = await open({ ...answer("0.4.35"), answerDelayMs: 2200 });
    const NOTICE =
      "Your board did not say which version it runs (a blank board never does), so this page cannot check that it is not newer than this one. Install replaces whatever is on the board.";
    expect(items()).toEqual([
      `Version not reported ${NOTICE}`,
      "Install",
      "Logs & Console",
    ]);
    click("Install");
    await waitFor(() => /Erase device/.test(text()), "the erase question");
    click("Next");
    await waitFor(
      () => /Confirm Installation/.test(text()),
      "the confirm page",
    );
    expect(text()).toContain(
      "Do you want to install Fry Firmware 0.4.34 (ESP8266: 0.3.3)?",
    );
    expect(text()).toContain(NOTICE);
    // the late answer lands on a closed Improv client: the page does not move
    const before = text();
    await sleep(1200);
    expect(text()).toBe(before);
    expect(board.flashed).toBe(false);
  });

  it("a board that answers on time never sees the notice (the confirm page says what it runs instead)", async () => {
    await open(answer("0.4.30"));
    click("Update");
    await waitFor(
      () => /Confirm Installation/.test(text()),
      "the confirm page",
    );
    expect(text()).toContain("Your device is running Fry Firmware 0.4.30.");
    expect(text()).not.toContain("did not say which version");
  });
});

describe("F5: a board-reported next URL is linked only when it is http(s)", () => {
  const PROVISIONED = 4;
  const hrefs = (r: ParentNode) =>
    [...r.querySelectorAll("ew-list-item[type=link]")].map((n) => [
      flat(n.textContent),
      n.getAttribute("href"),
    ]);
  const render = async (
    client: any,
    method: "_renderDashboard" | "_renderProvision",
  ) => {
    await import("../../src/install-dialog.js");
    const { render: lit } = await import("lit");
    const el: any = document.createElement("ewt-install-dialog");
    el._manifest = MANIFESTS["manifest.json"];
    el._info = {
      name: "FRY-TEST",
      firmware: FRY,
      version: "0.4.34",
      chipFamily: "ESP32",
    };
    el._client = client;
    el._wasProvisioned = false;
    const host = document.createElement("div");
    lit(el[method]()[1], host);
    return hrefs(host);
  };

  it.each([
    "javascript:window.__xss=1",
    "data:text/html,<b>x</b>",
    "vbscript:x",
    "file:///etc/passwd",
    "//evil.example/x",
    "not a url",
    "",
  ])(
    "next URL %j: no Visit Device link on the dashboard or on the provisioned page",
    async (url) => {
      const client = { state: PROVISIONED, nextUrl: url };
      expect(await render(client, "_renderDashboard")).toEqual([]);
      expect(await render(client, "_renderProvision")).toEqual([]);
    },
  );

  it("an https next URL is linked on both pages; a javascript one falls back to the network state's first web address", async () => {
    const ok = { state: PROVISIONED, nextUrl: "https://fry-test.local/" };
    expect(await render(ok, "_renderDashboard")).toEqual([
      ["Visit Device", "https://fry-test.local/"],
    ]);
    expect(await render(ok, "_renderProvision")).toEqual([
      ["Visit Device", "https://fry-test.local/"],
    ]);
    const mixed = {
      state: PROVISIONED,
      nextUrl: "javascript:x",
      networkState: { urls: ["http://192.168.1.50/"] },
    };
    expect(await render(mixed, "_renderDashboard")).toEqual([
      ["Visit Device", "http://192.168.1.50/"],
    ]);
    expect(await render(mixed, "_renderProvision")).toEqual([]);
    const bad = {
      state: PROVISIONED,
      networkState: { urls: ["javascript:x"] },
    };
    expect(await render(bad, "_renderDashboard")).toEqual([]);
  });
});
