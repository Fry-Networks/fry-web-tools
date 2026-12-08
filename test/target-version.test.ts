import { describe, expect, it } from "vitest";
import {
  allowsDowngrade,
  hasBuildFor,
  isHeldBuild,
  isNewerVersion,
  isTargetBelowDevice,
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

describe("isHeldBuild", () => {
  it("is true for a chip whose build carries a version that differs from the manifest's", () => {
    expect(isHeldBuild(manifest, "ESP8266")).toBe(true);
  });

  it("is false for a chip without a build version, with an empty one, with the manifest's own, or no chip", () => {
    expect(isHeldBuild(manifest, "ESP32")).toBe(false);
    expect(isHeldBuild(manifest, "ESP32-S3")).toBe(false);
    expect(isHeldBuild(manifest, undefined)).toBe(false);
    const hold = {
      version: "0.3.3",
      builds: [{ chipFamily: "ESP8266", version: "0.3.3", parts: [] }],
    } as any;
    expect(isHeldBuild(hold, "ESP8266")).toBe(false);
  });
});

describe("isTargetBelowDevice (what the manifest installs is older than what the board runs, any chip)", () => {
  it("is true when the device runs something newer than the chip's target version", () => {
    expect(isTargetBelowDevice(manifest, "ESP32", "0.4.35")).toBe(true);
    expect(isTargetBelowDevice(manifest, "ESP32", "0.5.0")).toBe(true);
    expect(isTargetBelowDevice(manifest, "ESP32-C3", "0.4.35")).toBe(true);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.4.34")).toBe(true);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.3.4")).toBe(true);
  });

  it("is false for the target version itself, an older device, or a version that does not parse", () => {
    expect(isTargetBelowDevice(manifest, "ESP32", "0.4.34")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP32", "0.4.33")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.3.3")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.3.1")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP32", "unknown")).toBe(false);
  });

  it("uses the manifest version for a chip with no build or no chip", () => {
    expect(isTargetBelowDevice(manifest, "ESP32-C3", "0.4.35")).toBe(true);
    expect(isTargetBelowDevice(manifest, undefined, "0.4.35")).toBe(true);
    expect(isTargetBelowDevice(manifest, undefined, "0.4.34")).toBe(false);
  });

  it("is true on the previous-release manifest too (target 0.3.3, board 0.4.34): the dialog tells the two cases apart with allow_downgrade", () => {
    const hold = {
      version: "0.3.3",
      builds: [{ chipFamily: "ESP8266", version: "0.3.3", parts: [] }],
    } as any;
    expect(isTargetBelowDevice(hold, "ESP8266", "0.4.34")).toBe(true);
  });
});

describe("allowsDowngrade", () => {
  it("is true only for the literal boolean true", () => {
    expect(allowsDowngrade({ allow_downgrade: true })).toBe(true);
    expect(allowsDowngrade({ allow_downgrade: false })).toBe(false);
    expect(allowsDowngrade({ allow_downgrade: "true" })).toBe(false);
    expect(allowsDowngrade({ allow_downgrade: 1 })).toBe(false);
    expect(allowsDowngrade({})).toBe(false);
  });
});

describe("hasBuildFor", () => {
  it("is true for a chip the manifest builds and false for one it does not", () => {
    expect(hasBuildFor(manifest, "ESP32")).toBe(true);
    expect(hasBuildFor(manifest, "ESP8266")).toBe(true);
    expect(hasBuildFor(manifest, "RP2040")).toBe(false);
    expect(hasBuildFor(manifest, "ESP32-C3")).toBe(false);
  });

  it("leaves an unknown chip and a manifest without a builds list to flash.ts (true)", () => {
    expect(hasBuildFor(manifest, undefined)).toBe(true);
    expect(hasBuildFor(manifest, "")).toBe(true);
    expect(
      hasBuildFor({ version: "9", builds: "garbage" } as any, "ESP32"),
    ).toBe(true);
  });
});
