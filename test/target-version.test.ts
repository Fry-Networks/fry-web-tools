import { describe, expect, it } from "vitest";
import {
  isHeldBelowDevice,
  isNewerVersion,
  targetVersion,
  versionLabel,
} from "../src/util/target-version";

const manifest = {
  version: "0.4.34",
  builds: [
    { chipFamily: "ESP32", parts: [] },
    { chipFamily: "ESP8266", version: "0.3.3", parts: [] },
    { chipFamily: "ESP32-S3", version: "", parts: [] },
  ],
} as any;

describe("targetVersion", () => {
  it("is the chip's own build version when the manifest labels one", () => {
    expect(targetVersion(manifest, "ESP8266")).toBe("0.3.3");
  });

  it("is the manifest version for a chip whose build has no version", () => {
    expect(targetVersion(manifest, "ESP32")).toBe("0.4.34");
  });

  it("ignores an empty or non-string build version", () => {
    expect(targetVersion(manifest, "ESP32-S3")).toBe("0.4.34");
    const odd = {
      version: "1",
      builds: [{ chipFamily: "ESP32", version: 3, parts: [] }],
    } as any;
    expect(targetVersion(odd, "ESP32")).toBe("1");
  });

  it("is the manifest version for a chip with no build, no chip, or no builds list", () => {
    expect(targetVersion(manifest, "ESP32-C3")).toBe("0.4.34");
    expect(targetVersion(manifest, undefined)).toBe("0.4.34");
    expect(targetVersion(manifest, "")).toBe("0.4.34");
    expect(
      targetVersion({ version: "9", builds: "garbage" } as any, "ESP32"),
    ).toBe("9");
  });
});

describe("versionLabel (what the confirm text prints)", () => {
  it("is the chip's target version when the chip is known", () => {
    expect(versionLabel(manifest, "ESP8266")).toBe("0.3.3");
    expect(versionLabel(manifest, "ESP32")).toBe("0.4.34");
  });

  it("names the manifest version AND every held chip when the chip is not known", () => {
    expect(versionLabel(manifest, undefined)).toBe("0.4.34 (ESP8266: 0.3.3)");
    expect(versionLabel(manifest, "")).toBe("0.4.34 (ESP8266: 0.3.3)");
    const two = {
      version: "0.4.34",
      builds: [
        { chipFamily: "ESP32", parts: [] },
        { chipFamily: "ESP8266", version: "0.3.3", parts: [] },
        { chipFamily: "ESP32-C3", version: "0.4.1", parts: [] },
        // a second build of the same chip (another serialType) is named once
        { chipFamily: "ESP8266", version: "0.3.3", parts: [] },
      ],
    } as any;
    expect(versionLabel(two, undefined)).toBe(
      "0.4.34 (ESP8266: 0.3.3, ESP32-C3: 0.4.1)",
    );
  });

  it("is just the version when no build disagrees with the manifest", () => {
    const agree = {
      version: "0.3.3",
      builds: [{ chipFamily: "ESP8266", version: "0.3.3", parts: [] }],
    } as any;
    expect(versionLabel(agree, undefined)).toBe("0.3.3");
    const none = {
      version: "0.4.34",
      builds: [{ chipFamily: "ESP32", parts: [] }],
    } as any;
    expect(versionLabel(none, undefined)).toBe("0.4.34");
    expect(versionLabel({ version: "9", builds: "garbage" } as any)).toBe("9");
  });
});

describe("isNewerVersion", () => {
  it.each([
    ["0.4.34", "0.3.3", true],
    ["0.4.34", "0.4.33", true],
    ["0.4.34", "0.4.34", false],
    ["0.3.3", "0.4.34", false],
    ["0.10.0", "0.9.9", true],
    ["1.0", "0.9.9", true],
    ["1.0.0", "1.0", false],
    ["1.0", "1.0.1", false],
    ["1.0.1", "1.0", true],
    ["v0.4.34", "0.3.3", true],
    ["0.4.34-rc1", "0.4.33", true],
  ])("%s newer than %s is %s", (a, b, want) => {
    expect(isNewerVersion(a, b)).toBe(want);
  });

  it("never calls an unparseable version newer", () => {
    expect(isNewerVersion("unknown", "0.3.3")).toBe(false);
    expect(isNewerVersion("0.4.34", "unknown")).toBe(false);
    expect(isNewerVersion("", "")).toBe(false);
  });
});

describe("isHeldBelowDevice", () => {
  it("is true for a held chip whose device runs something newer than the held version", () => {
    expect(isHeldBelowDevice(manifest, "ESP8266", "0.4.34")).toBe(true);
    expect(isHeldBelowDevice(manifest, "ESP8266", "0.4.33")).toBe(true);
  });

  it("is false for the held version itself, an older device, another chip, or no chip", () => {
    expect(isHeldBelowDevice(manifest, "ESP8266", "0.3.3")).toBe(false);
    expect(isHeldBelowDevice(manifest, "ESP8266", "0.3.1")).toBe(false);
    expect(isHeldBelowDevice(manifest, "ESP32", "0.4.40")).toBe(false);
    expect(isHeldBelowDevice(manifest, undefined, "0.4.40")).toBe(false);
  });

  it("is false when the manifest itself is at the build's version (the dedicated 'previous release' button still offers it)", () => {
    const hold = {
      version: "0.3.3",
      builds: [{ chipFamily: "ESP8266", version: "0.3.3", parts: [] }],
    } as any;
    expect(isHeldBelowDevice(hold, "ESP8266", "0.4.34")).toBe(false);
  });
});
