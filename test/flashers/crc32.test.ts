import { describe, expect, it } from "vitest";
import { crc32 } from "../../src/flashers/crc32.js";

describe("crc32", () => {
  it("matches the zlib check value for 123456789", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });
  it("is 0 for empty input and unsigned", () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(new Uint8Array(4096).fill(0xff))).toBe(0xf154670a);
  });
  it("supports incremental updates", () => {
    const d = new TextEncoder().encode("123456789");
    expect(crc32(d.subarray(4), crc32(d.subarray(0, 4)))).toBe(0xcbf43926);
  });
});
