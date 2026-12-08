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

const open = async (info: {
  firmware: string;
  version: string;
  chipFamily: string;
}) => {
  await import("../../src/install-dialog.js");
  const el: any = document.createElement("ewt-install-dialog");
  el._manifest = MANIFEST;
  el._info = { name: "FRY-TEST", ...info };
  el._client = { state: 0 }; // the dashboard reads the Improv client's state for the Wi-Fi item
  el._installConfirmed = false;
  el._installErase = false;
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
  it("an ESP8266 on 0.3.1 is offered 0.3.3 (its build), not the manifest's 0.4.34", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.1",
      chipFamily: "ESP8266",
    });
    const t = d.confirm();
    expect(t).toContain("Your device is running Fry Firmware 0.3.1.");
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
      version: "1.0",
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

  it("an ESP8266 on 0.3.1 gets the Update item", async () => {
    const d = await open({
      firmware: "Fry Firmware",
      version: "0.3.1",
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
