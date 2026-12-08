import { describe, expect, it } from "vitest";
import {
  allowsDowngrade,
  hasBuildFor,
  isChipUnknown,
  isHeldBuild,
  isNewerVersion,
  isSameFirmwareName,
  isTargetBelowDevice,
  isVersionUnknown,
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

describe("isNewerVersion (strict semantic versions)", () => {
  it.each([
    ["0.4.34", "0.3.3", true],
    ["0.4.34", "0.4.33", true],
    ["0.4.34", "0.4.34", false],
    ["0.3.3", "0.4.34", false],
    ["0.10.0", "0.9.9", true],
    ["0.4.35", "0.4.4", true],
    ["0.4.4", "0.4.35", false],
    ["1.0.0", "0.9.9", true],
    ["10.0.0", "9.0.0", true],
    ["99999999999999999999.0.0", "99999999999999999998.0.0", true],
    ["v0.4.34", "0.3.3", true],
    ["V0.4.36", "0.4.35", true],
    ["0.4.35", "v0.4.35", false],
    // build metadata is ignored by precedence
    ["0.4.36+dirty", "0.4.36", false],
    ["0.4.36+build5", "0.4.35", true],
  ])("%s newer than %s is %s", (a, b, want) => {
    expect(isNewerVersion(a, b)).toBe(want);
  });

  // semver.org precedence: a prerelease is below its release, identifiers compare one by one
  it.each([
    ["0.4.35", "0.4.35-rc1", true],
    ["0.4.35-rc1", "0.4.35", false],
    ["0.4.35-rc1", "0.4.34", true],
    ["0.4.35-rc2", "0.4.35-rc1", true],
    ["0.4.35-rc1", "0.4.35-rc2", false],
    ["0.4.35-rc.10", "0.4.35-rc.9", true],
    ["0.4.35-rc.1", "0.4.35-rc", true],
    ["0.4.35-rc", "0.4.35-rc.1", false],
    ["0.4.35-alpha", "0.4.35-1", true],
    ["0.4.35-1", "0.4.35-alpha", false],
    ["0.4.35-beta", "0.4.35-alpha", true],
    ["0.4.35-alpha", "0.4.35-beta", false],
    ["0.4.35-rc1", "0.4.35-rc1", false],
    ["0.4.35-rc.1.2", "0.4.35-rc.1.2", false],
  ])("%s newer than %s is %s", (a, b, want) => {
    expect(isNewerVersion(a, b)).toBe(want);
  });

  it.each([
    "",
    "unknown",
    "garbage",
    "dev-build",
    "fry-0.4.36",
    "0.4",
    "1",
    "1.0",
    "0.4.34.1",
    "0.4.x",
    "00.4.34",
    "0.04.34",
    "0.4.34-",
    "0.4.34-01",
    "0.4.34+",
    "0.4.34 ",
    " 0.4.34",
    "vv0.4.34",
    "0.4.34\n",
  ])("%j is not a semantic version: never newer, never older", (v) => {
    expect(isNewerVersion(v, "0.3.3")).toBe(false);
    expect(isNewerVersion("0.4.34", v)).toBe(false);
  });

  it("is false for anything that is not a string", () => {
    for (const v of [undefined, null, 5, {}, [], true]) {
      expect(isNewerVersion(v, "0.3.3")).toBe(false);
      expect(isNewerVersion("0.4.34", v)).toBe(false);
    }
  });

  it("is false for a non-string that would READ as a version once turned into text (an array, an object with a toString)", () => {
    const asText = { toString: () => "0.9.9" };
    for (const v of [["0.9.9"], asText]) {
      expect(isNewerVersion(v, "0.3.3")).toBe(false);
      expect(isNewerVersion("0.4.34", v)).toBe(false);
    }
  });
});

describe("isVersionUnknown (the guard cannot read the board's answer)", () => {
  const m = manifest;
  it("is false when the board's version and the chip's target are both semantic versions", () => {
    expect(isVersionUnknown(m, "ESP32", "0.4.35")).toBe(false);
    expect(isVersionUnknown(m, "ESP32", "v0.4.30")).toBe(false);
    expect(isVersionUnknown(m, "ESP32", "0.4.35-rc1")).toBe(false);
    expect(isVersionUnknown(m, "ESP8266", "0.3.2")).toBe(false);
  });

  it.each([
    undefined,
    null,
    5,
    {},
    [],
    "",
    "garbage",
    "fry-0.4.36",
    "0.4",
    "1.0",
  ])("is true for the board version %j", (v) => {
    expect(isVersionUnknown(m, "ESP32", v)).toBe(true);
  });

  it("is true for a non-string that would read as a version once turned into text", () => {
    expect(isVersionUnknown(m, "ESP32", ["0.4.35"])).toBe(true);
    expect(isVersionUnknown(m, "ESP32", { toString: () => "0.4.35" })).toBe(
      true,
    );
  });

  it("is true when the version THIS manifest installs is not one either", () => {
    const odd = { version: "nightly", builds: [] } as any;
    expect(isVersionUnknown(odd, "ESP32", "0.4.35")).toBe(true);
    const oddChip = {
      version: "0.4.34",
      builds: [{ chipFamily: "ESP8266", version: "held", parts: [] }],
    } as any;
    expect(isVersionUnknown(oddChip, "ESP8266", "0.3.2")).toBe(true);
    expect(isVersionUnknown(oddChip, "ESP32", "0.4.30")).toBe(false);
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

  it("is false for the target version itself, an older device, or a version that does not parse (the dialog asks isVersionUnknown for those)", () => {
    expect(isTargetBelowDevice(manifest, "ESP32", "0.4.34")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP32", "0.4.33")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.3.3")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP8266", "0.3.1")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP32", "unknown")).toBe(false);
    expect(isTargetBelowDevice(manifest, "ESP32", undefined)).toBe(false);
  });

  it("is true for a board on a release when the manifest advertises that release's prerelease (target 0.4.35-rc1, board 0.4.35)", () => {
    const rc = { version: "0.4.35-rc1", builds: [] } as any;
    expect(isTargetBelowDevice(rc, "ESP32", "0.4.35")).toBe(true);
    expect(isTargetBelowDevice(rc, "ESP32", "0.4.35-rc1")).toBe(false);
    expect(isTargetBelowDevice(rc, "ESP32", "0.4.34")).toBe(false);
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

describe("isChipUnknown (C16-11: a board that names no chip is not guessed at)", () => {
  it("is true for anything but a non-empty string", () => {
    for (const v of [undefined, null, "", 5, {}, [], true])
      expect(isChipUnknown(v)).toBe(true);
    for (const v of ["ESP32", "ESP8266", "esp32", "x"])
      expect(isChipUnknown(v)).toBe(false);
  });

  it("makes the version unknown whatever the version and the manifest say", () => {
    expect(isVersionUnknown(manifest, undefined, "0.4.0")).toBe(true);
    expect(isVersionUnknown(manifest, "", manifest.version)).toBe(true);
    expect(isVersionUnknown(manifest, "ESP32", "0.4.0")).toBe(false);
  });
});

describe("isSameFirmwareName (C16-11: case and surrounding spaces are not another firmware)", () => {
  it.each([
    ["Fry Firmware", "Fry Firmware"],
    ["fry firmware", "Fry Firmware"],
    ["FRY FIRMWARE", "Fry Firmware"],
    ["Fry Firmware ", "Fry Firmware"],
    [" Fry Firmware\n", "Fry Firmware"],
    ["Fry Firmware", " fry firmware "],
  ])("%j is the manifest's %j", (reported, name) => {
    expect(isSameFirmwareName(reported, name)).toBe(true);
  });

  it.each([
    ["Other Firmware", "Fry Firmware"],
    ["Fry  Firmware", "Fry Firmware"],
    ["FryFirmware", "Fry Firmware"],
    ["", "Fry Firmware"],
    ["   ", "  "],
    [undefined, "Fry Firmware"],
    [5, "Fry Firmware"],
    ["Fry Firmware", undefined],
    [null, null],
  ])("%j is not the manifest's %j", (reported, name) => {
    expect(isSameFirmwareName(reported, name)).toBe(false);
  });
});
