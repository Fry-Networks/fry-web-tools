import { describe, expect, it } from "vitest";
import { targetVersion } from "../src/util/target-version";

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
