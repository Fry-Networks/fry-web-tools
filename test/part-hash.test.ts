import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex, verifyPart } from "../src/util/part-hash";

const bytes = new Uint8Array([1, 2, 3, 4, 5, 250, 251, 252]);
const hex = createHash("sha256").update(bytes).digest("hex");

afterEach(() => vi.unstubAllGlobals());

describe("sha256Hex", () => {
  it("is the lower-case hex SHA-256", async () => {
    expect(await sha256Hex(bytes)).toBe(hex);
    expect(await sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});

describe("verifyPart (C16-08: the bytes are the file the manifest names, or nothing is written)", () => {
  it("accepts the right bytes, in either case of hex", async () => {
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: hex }, bytes),
    ).resolves.toBeUndefined();
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: hex.toUpperCase() }, bytes),
    ).resolves.toBeUndefined();
  });

  it("refuses one flipped byte", async () => {
    const flipped = bytes.slice();
    flipped[4] ^= 1;
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: hex }, flipped),
    ).rejects.toThrow(
      /Downloaded firmware fw\/a\.bin does not match the sha256 in the manifest.*nothing was written/,
    );
  });

  it("refuses a truncated or extended part", async () => {
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: hex }, bytes.slice(0, 7)),
    ).rejects.toThrow(/does not match/);
    await expect(
      verifyPart(
        { path: "fw/a.bin", sha256: hex },
        new Uint8Array([...bytes, 0]),
      ),
    ).rejects.toThrow(/does not match/);
  });

  it.each([
    ["not hex", "zz".repeat(32)],
    ["too short", hex.slice(1)],
    ["empty", ""],
    ["a number", 5],
    ["null", null],
    ["an object", {}],
  ])("a sha256 that is %s fails closed", async (_label, sha256) => {
    await expect(
      verifyPart({ path: "fw/a.bin", sha256 }, bytes),
    ).rejects.toThrow(/is not a SHA-256 digest/);
  });

  it("a part with no sha256 at all (an upstream-style manifest) is not checked", async () => {
    await expect(
      verifyPart({ path: "fw/a.bin" }, bytes),
    ).resolves.toBeUndefined();
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: undefined }, bytes),
    ).resolves.toBeUndefined();
  });

  it("a browser without SubtleCrypto cannot check, so it refuses", async () => {
    vi.stubGlobal("crypto", {});
    await expect(
      verifyPart({ path: "fw/a.bin", sha256: hex }, bytes),
    ).rejects.toThrow(/cannot check fw\/a\.bin/);
  });
});
