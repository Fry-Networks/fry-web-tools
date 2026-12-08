import { render } from "lit";
import { describe, expect, it } from "vitest";

// What the real install dialog (src/install-dialog.ts) tells a user about the version it is going to write: a chip that the
// manifest holds at an older release must not be offered "update to <the manifest's newer version>", and a board that already
// runs the version its own build installs is "up to date" (no Install / Update item), not offered a no-op re-flash.

const MANIFEST = {
  name: "Fry Firmware",
  version: "0.4.34",
  builds: [
    { chipFamily: "ESP32", parts: [] },
    { chipFamily: "ESP8266", version: "0.3.3", parts: [] },
  ],
};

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

// the dedicated "previous release" manifest: top-level 0.3.3, the same version on its ESP8266 build, and it says on purpose that it
// installs an older release than a board may run
const HOLD_MANIFEST = {
  name: "Fry Firmware",
  version: "0.3.3",
  allow_downgrade: true,
  builds: [{ chipFamily: "ESP8266", version: "0.3.3", parts: [] }],
};

// a page whose releases lag behind the boards (the flasher is moved only after the OTA canary), every chip the all-boards button knows
const PAGE_MANIFEST = {
  name: "Fry Firmware",
  version: "0.4.34",
  builds: ["ESP32", "ESP32-C3", "ESP32-S3", "RP2040", "RP2350", "BK7231N"].map(
    (chipFamily) => ({ chipFamily, parts: [] }),
  ),
};

const open = async (
  info:
    | {
        firmware: string;
        version: string;
        chipFamily: string;
      }
    | undefined,
  manifest: any = MANIFEST,
  erase = false,
) => {
  await import("../../src/install-dialog.js");
  const el: any = document.createElement("ewt-install-dialog");
  el._manifest = manifest;
  el._info = info ? { name: "FRY-TEST", ...info } : undefined;
  el._client = { state: 0 }; // the dashboard reads the Improv client's state for the Wi-Fi item
  el._installConfirmed = false;
  el._installErase = erase;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const text = (tpl: unknown) => {
    render(tpl as any, host);
    return host.textContent!.replace(/\s+/g, " ").trim();
  };
  return {
    el,
    confirm: () => text(el._renderInstall()[1]),
    dashboard: () => text(el._renderDashboard()[1]),
  };
};

describe("the update prompt names the version the chip's own build installs", () => {
  it("an ESP8266 on 0.3.2 is offered 0.3.3 (its build), not the manifest's 0.4.34", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.2",
      chipFamily: "ESP8266",
    });
    const t = d.confirm();
    expect(t).toContain("Your device is running Fry Firmware 0.3.2.");
    expect(t).toContain("Do you want to update to Fry Firmware 0.3.3?");
    expect(t).not.toContain("0.4.34");
  });

  it("an ESP32 on 0.4.30 is offered the manifest version", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.4.30",
      chipFamily: "ESP32",
    });
    expect(d.confirm()).toContain(
      "Do you want to update to Fry Firmware 0.4.34?",
    );
  });

  it("a different firmware on an ESP8266 is a plain install of the build's version", async () => {
    const d = await open({
      firmware: "Something Else",
      version: "1.0.0",
      chipFamily: "ESP8266",
    });
    const t = d.confirm();
    expect(t).toContain("Do you want to install Fry Firmware 0.3.3?");
    expect(t).not.toContain("Your device is running");
  });
});

describe("the same-version check uses the chip's own build version", () => {
  it("an ESP8266 already on 0.3.3 is up to date: the dashboard has no Install or Update item", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.3",
      chipFamily: "ESP8266",
    });
    expect(d.el._isSameVersion).toBe(true);
    const t = d.dashboard();
    expect(t).toContain("Erase User Data");
    expect(t).not.toMatch(/\bUpdate\b|\bInstall\b/);
  });

  it("an ESP8266 on 0.3.2 gets the Update item", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.2",
      chipFamily: "ESP8266",
    });
    expect(d.el._isSameVersion).toBe(false);
    expect(d.dashboard()).toMatch(/\bUpdate\b/);
  });

  it("an ESP32 on 0.3.3 is NOT up to date (the manifest's 0.4.34 is what it would get)", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.3",
      chipFamily: "ESP32",
    });
    expect(d.el._isSameVersion).toBe(false);
    expect(d.dashboard()).toMatch(/\bUpdate\b/);
  });

  it("an ESP32 on 0.4.34 is up to date", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.4.34",
      chipFamily: "ESP32",
    });
    expect(d.el._isSameVersion).toBe(true);
  });
});

describe("a chip that is not identified (no Improv answer) is never offered one version it may not get", () => {
  it("names the manifest version and the held chip's version", async () => {
    const d = await open(undefined);
    const t = d.confirm();
    expect(t).toContain(
      "Do you want to install Fry Firmware 0.4.34 (ESP8266: 0.3.3)?",
    );
    expect(t).not.toContain("Your device is running");
  });

  it("says the same on the erase path", async () => {
    const d = await open(undefined, MANIFEST, true);
    const t = d.confirm();
    expect(t).toContain(
      "Do you want to install Fry Firmware 0.4.34 (ESP8266: 0.3.3)?",
    );
    expect(t).toContain("All data on the device will be erased.");
  });

  it("names a single version when no chip is held (the dedicated 0.3.3 manifest, or a manifest whose builds agree)", async () => {
    expect((await open(undefined, HOLD_MANIFEST)).confirm()).toContain(
      "Do you want to install Fry Firmware 0.3.3?",
    );
    expect(
      (
        await open(undefined, { ...MANIFEST, builds: [MANIFEST.builds[0]] })
      ).confirm(),
    ).toContain("Do you want to install Fry Firmware 0.4.34?");
  });
});

describe("a board that is newer than the version the page installs is offered no downgrade (any chip)", () => {
  it.each(["0.4.34", "0.4.33", "0.10.0"])(
    "a held ESP8266 on %s gets no Install or Update item, only a message saying why",
    async (version) => {
      const d = await open({
        firmware: "Fry Firmware",
        version,
        chipFamily: "ESP8266",
      });
      expect(d.el._isSameVersion).toBe(false);
      expect(d.el._isNewerThanPage).toBe(true);
      const t = d.dashboard();
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
      expect(t).not.toContain("Erase User Data");
      expect(t).toContain("This page holds ESP8266 at 0.3.3");
      expect(t).toContain(`Your board runs ${version}, which is newer`);
    },
  );

  it("an ESP8266 on 0.3.2 or 0.3.3 gets no such message", async () => {
    for (const version of ["0.3.2", "0.3.3"]) {
      const d = await open({
        firmware: "Fry Firmware",
        version,
        chipFamily: "ESP8266",
      });
      expect(d.el._isNewerThanPage).toBe(false);
      expect(d.dashboard()).not.toContain("This page holds");
    }
  });

  // C12-F1: the page serves 0.4.34, boards already run 0.4.35 (the flasher moves after the OTA canary)
  it.each([
    ["WROOM / CYD", "ESP32"],
    ["ESP32-C3", "ESP32-C3"],
    ["ESP32-S3", "ESP32-S3"],
    ["Pico W", "RP2040"],
    ["Pico 2 W", "RP2350"],
    ["BK7231N", "BK7231N"],
  ])(
    "a %s board on 0.4.35 against a 0.4.34 page gets no Install, Update or Erase item and a line saying why",
    async (_name, chipFamily) => {
      const d = await open(
        { firmware: "Fry Firmware", version: "0.4.35", chipFamily },
        PAGE_MANIFEST,
      );
      expect(d.el._isSameVersion).toBe(false);
      expect(d.el._isNewerThanPage).toBe(true);
      expect(d.el._isDowngrade).toBe(false);
      const t = d.dashboard();
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
      expect(t).not.toContain("Erase User Data");
      expect(t).toContain("This page installs 0.4.34");
      expect(t).not.toContain("This page holds");
      expect(t).toContain(
        "Your board runs 0.4.35, which is newer, so nothing is offered.",
      );
    },
  );

  it("a board on the page's own version still gets no Update item (the upstream behaviour), and one on an older version gets Update", async () => {
    const same = await open(
      { firmware: "Fry Firmware", version: "0.4.34", chipFamily: "ESP32" },
      PAGE_MANIFEST,
    );
    expect(same.el._isNewerThanPage).toBe(false);
    expect(same.dashboard()).not.toMatch(/\bUpdate\b|This page installs/);
    const older = await open(
      { firmware: "Fry Firmware", version: "0.4.33", chipFamily: "ESP32" },
      PAGE_MANIFEST,
    );
    expect(older.dashboard()).toMatch(/\bUpdate\b/);
    expect(older.dashboard()).not.toContain("This page installs");
  });

  // the version must be a semantic version ("9.9.9"): "9.9" is unreadable, so the guard would stay out of the way for that reason and this
  // test would pass even if the guard ignored whose firmware it is (a mutant run found exactly that after the strict-semver change)
  it("another firmware on the board is a plain install, whatever its version", async () => {
    const d = await open({
      firmware: "Something Else",
      version: "9.9.9",
      chipFamily: "ESP8266",
    });
    expect(d.el._isNewerThanPage).toBe(false);
    expect(d.dashboard()).toMatch(/\bInstall\b/);
  });

  it("a version that does not parse is never called newer, and (C14-F3) nothing is offered either: the guard fails closed", async () => {
    const d = await open(
      { firmware: "Fry Firmware", version: "dev-build", chipFamily: "ESP32" },
      PAGE_MANIFEST,
    );
    expect(d.el._isNewerThanPage).toBe(false);
    expect(d.el._isVersionUnknown).toBe(true);
    expect(d.dashboard()).not.toMatch(/\bUpdate\b/);
    expect(d.dashboard()).not.toMatch(/\bInstall\b/);
  });
});

describe("the dedicated previous-release manifest (allow_downgrade) says 'downgrade', never 'update' (C12-F2)", () => {
  const board = (version: string) => ({
    firmware: "Fry Firmware",
    version,
    chipFamily: "ESP8266",
  });

  it.each(["0.4.33", "0.4.34", "0.4.35"])(
    "an ESP8266 on %s is offered 'Downgrade to 0.3.3' with a line saying 0.3.3 is older",
    async (version) => {
      const d = await open(board(version), HOLD_MANIFEST);
      expect(d.el._isDowngrade).toBe(true);
      expect(d.el._isNewerThanPage).toBe(false);
      const t = d.dashboard();
      expect(t).toContain("Downgrade to 0.3.3");
      expect(t).toContain(
        `0.3.3 is OLDER than the ${version} your board runs.`,
      );
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b/);
      expect(t).not.toContain("This page");
    },
  );

  it("the confirm page asks 'downgrade to' and says the version is older; its button says Downgrade", async () => {
    const d = await open(board("0.4.34"), HOLD_MANIFEST);
    const t = d.confirm();
    expect(t).toContain("Your device is running Fry Firmware 0.4.34.");
    expect(t).toContain("Do you want to downgrade to Fry Firmware 0.3.3?");
    expect(t).toContain("0.3.3 is OLDER than the 0.4.34 your board runs.");
    expect(t).toMatch(/Back\s*Downgrade$/);
    expect(t).not.toMatch(/update to|\bInstall$/);
  });

  it("a board on an older version is still told 'update to 0.3.3', a board on 0.3.3 is up to date", async () => {
    const older = await open(board("0.3.2"), HOLD_MANIFEST);
    expect(older.el._isDowngrade).toBe(false);
    expect(older.dashboard()).toMatch(/\bUpdate\b/);
    expect(older.confirm()).toContain(
      "Do you want to update to Fry Firmware 0.3.3?",
    );
    expect(older.confirm()).not.toMatch(/OLDER|downgrade/i);
    const same = await open(board("0.3.3"), HOLD_MANIFEST);
    expect(same.el._isSameVersion).toBe(true);
    expect(same.dashboard()).not.toMatch(/Downgrade|\bUpdate\b/);
  });

  it("the same manifest WITHOUT allow_downgrade (a page that merely lags) offers nothing to the newer board", async () => {
    const lagging = { ...HOLD_MANIFEST, allow_downgrade: undefined };
    const d = await open(board("0.4.34"), lagging);
    expect(d.el._isDowngrade).toBe(false);
    expect(d.el._isNewerThanPage).toBe(true);
    expect(d.dashboard()).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
    // only the literal boolean true counts
    const odd = await open(board("0.4.34"), {
      ...HOLD_MANIFEST,
      allow_downgrade: "yes",
    });
    expect(odd.el._isDowngrade).toBe(false);
  });

  it("another firmware on the board is a plain install on the previous-release button", async () => {
    const d = await open(
      { firmware: "Something Else", version: "9.9.9", chipFamily: "ESP8266" },
      HOLD_MANIFEST,
    );
    expect(d.el._isDowngrade).toBe(false);
    expect(d.dashboard()).toMatch(/\bInstall\b/);
    expect(d.confirm()).toContain("Do you want to install Fry Firmware 0.3.3?");
  });

  it("an erase install of a newer board never says 'downgrade' (Erase User Data is not offered to it)", async () => {
    const d = await open(board("0.4.34"), HOLD_MANIFEST, true);
    expect(d.confirm()).toContain("Do you want to install Fry Firmware 0.3.3?");
    expect(d.confirm()).not.toMatch(/downgrade|OLDER/i);
  });
});

describe("a chip the manifest has no build for gets no Install, Update or Erase item (C12-F3)", () => {
  it.each(["ESP32", "ESP32-C3", "ESP32-S3", "RP2040"])(
    "a %s board that answered Improv on the dedicated ESP8266 button",
    async (chipFamily) => {
      const d = await open(
        { firmware: "Fry Firmware", version: "0.3.3", chipFamily },
        HOLD_MANIFEST,
      );
      expect(d.el._hasNoBuild).toBe(true);
      const t = d.dashboard();
      expect(t).toContain(`This button has no firmware for ${chipFamily}`);
      expect(t).toContain("Try another Connect & Flash button on this page.");
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
      expect(t).not.toContain("Erase User Data");
    },
  );

  it.each([
    ["RP2040", MANIFEST, "0.4.35"],
    ["ESP32", HOLD_MANIFEST, "0.4.35"],
    ["ESP32-S3", HOLD_MANIFEST, "0.4.33"],
  ])(
    "a %s on a version newer than the page's gets only the no-firmware line, not 'This page installs ...' (the page installs nothing for it)",
    async (chipFamily, manifest, version) => {
      const d = await open(
        { firmware: "Fry Firmware", version, chipFamily },
        manifest,
      );
      expect(d.el._isTargetBelowDevice).toBe(false);
      expect(d.el._isNewerThanPage).toBe(false);
      expect(d.el._isDowngrade).toBe(false);
      const t = d.dashboard();
      expect(t).toContain(`This button has no firmware for ${chipFamily}`);
      expect(t).not.toContain("This page installs");
      expect(t).not.toContain("This page holds");
      expect(t).not.toContain("which is newer");
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
    },
  );

  it.each([
    ["ESP32", HOLD_MANIFEST, "garbage"],
    ["RP2040", MANIFEST, "fry-0.4.36"],
    ["ESP32-C3", HOLD_MANIFEST, ""],
  ])(
    "a %s with a version the page cannot read gets only the no-firmware line, not the 'cannot tell which version' notice as well",
    async (chipFamily, manifest, version) => {
      const d = await open(
        { firmware: "Fry Firmware", version, chipFamily },
        manifest,
      );
      expect(d.el._hasNoBuild).toBe(true);
      expect(d.el._isVersionUnknown).toBe(false);
      const t = d.dashboard();
      expect(t).toContain(`This button has no firmware for ${chipFamily}`);
      expect(t).not.toContain("cannot tell which version");
      expect(t).not.toMatch(/\bUpdate\b|\bInstall\b|Downgrade/);
    },
  );

  it("the confirm page never prints 'undefined' for a board that sent no version (defence in depth: the dashboard offers it nothing, but the page can be rendered)", async () => {
    const d = await open(
      {
        firmware: "Fry Firmware",
        version: undefined as any,
        chipFamily: "ESP32",
      },
      MANIFEST,
    );
    const t = d.confirm();
    expect(t).toContain(
      "Your device is running Fry Firmware (version unknown)",
    );
    expect(t).not.toContain("undefined");
  });

  it("a Pico on the plain button (no RP2040 build)", async () => {
    const d = await open(
      { firmware: "Fry Firmware", version: "0.4.33", chipFamily: "RP2040" },
      MANIFEST,
    );
    expect(d.el._hasNoBuild).toBe(true);
    expect(d.dashboard()).not.toMatch(/\bUpdate\b|\bInstall\b/);
  });

  it("a chip the manifest builds, a board that did not answer, and a manifest without a builds list are left to flash.ts", async () => {
    const known = await open({
      firmware: "Fry Firmware",
      version: "0.4.30",
      chipFamily: "ESP32",
    });
    expect(known.el._hasNoBuild).toBe(false);
    expect(known.dashboard()).not.toContain("This button has no firmware");
    expect((await open(undefined)).el._hasNoBuild).toBe(false);
    const odd = await open(
      { firmware: "Fry Firmware", version: "0.4.30", chipFamily: "ESP32" },
      { name: "Fry Firmware", version: "0.4.34", builds: "garbage" },
    );
    expect(odd.el._hasNoBuild).toBe(false);
  });
});
