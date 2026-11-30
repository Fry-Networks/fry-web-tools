import { describe, expect, it, vi } from "vitest";
import { touch1200, isPicoCdc } from "../../src/flashers/bootsel.js";

describe("1200-baud BOOTSEL touch", () => {
  it("opens at 1200 baud, drops DTR, closes", async () => {
    const calls: string[] = [];
    const port = {
      open: vi.fn(async (o: any) => void calls.push("open:" + o.baudRate)),
      setSignals: vi.fn(
        async (s: any) => void calls.push("sig:" + JSON.stringify(s)),
      ),
      close: vi.fn(async () => void calls.push("close")),
    };
    await touch1200(port, { settleMs: 0 });
    expect(calls).toEqual([
      "open:1200",
      'sig:{"dataTerminalReady":false,"requestToSend":false}',
      "close",
    ]);
  });
  it("still closes the port when setSignals throws", async () => {
    const port = {
      open: vi.fn(async () => {}),
      setSignals: vi.fn(async () => {
        throw new Error("nope");
      }),
      close: vi.fn(async () => {}),
    };
    await touch1200(port, { settleMs: 0 });
    expect(port.close).toHaveBeenCalled();
  });
  it("works without setSignals", async () => {
    const port = { open: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    await touch1200(port, { settleMs: 0 });
    expect(port.close).toHaveBeenCalled();
  });
  it("recognises the Raspberry Pi CDC serial ids only", () => {
    expect(isPicoCdc({ usbVendorId: 0x2e8a, usbProductId: 0xf00a })).toBe(true);
    expect(isPicoCdc({ usbVendorId: 0x2e8a, usbProductId: 0x000a })).toBe(true);
    expect(isPicoCdc({ usbVendorId: 0x2e8a, usbProductId: 0x0003 })).toBe(
      false,
    );
    expect(isPicoCdc({ usbVendorId: 0x2e8a, usbProductId: 0x000f })).toBe(
      false,
    );
    expect(isPicoCdc({ usbVendorId: 0x1a86, usbProductId: 0x7523 })).toBe(
      false,
    );
    expect(isPicoCdc({})).toBe(false);
  });
});
