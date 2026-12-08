import { describe, expect, it, vi } from "vitest";
import { BootselChooser } from "../../src/flashers/bootsel-chooser.js";
import { flashPicoFromSerial } from "../../src/flashers/web-flow.js";
import { FakePicoboot } from "../fakes/fake-picoboot.js";
import { UF2_FAMILY, buildUf2 } from "../../src/flashers/uf2.js";

const dev = { vendorId: 0x2e8a, productId: 0x0003 };

describe("Pico two-step BOOTSEL chooser", () => {
  it("requestDevice is called only from the Connect button handler", async () => {
    const requestDevice = vi.fn(async () => dev);
    const c = new BootselChooser({ usb: { requestDevice } });
    const p = c.wait();
    await Promise.resolve();
    expect(requestDevice).not.toHaveBeenCalled();
    await c.connectClick();
    expect(requestDevice).toHaveBeenCalledTimes(1);
    expect(requestDevice).toHaveBeenCalledWith({
      filters: [
        { vendorId: 0x2e8a, productId: 0x0003 },
        { vendorId: 0x2e8a, productId: 0x000f },
      ],
    });
    expect(await p).toEqual({ kind: "usb", device: dev });
  });

  it("a cancelled picker offers the UF2 fallback and keeps waiting", async () => {
    const requestDevice = vi.fn(async () => {
      throw new DOMException("none", "NotFoundError");
    });
    const onChange = vi.fn();
    const dir = { name: "RPI-RP2" };
    const showDirectoryPicker = vi.fn(async () => dir);
    const c = new BootselChooser(
      { usb: { requestDevice }, showDirectoryPicker },
      onChange,
    );
    expect(c.showFallback).toBe(false);
    await c.connectClick();
    expect(c.showFallback).toBe(true);
    expect(c.message).toMatch(/No device/);
    expect(onChange).toHaveBeenCalled();
    expect(showDirectoryPicker).not.toHaveBeenCalled(); // only from its own click
    await c.fsClick();
    expect(showDirectoryPicker).toHaveBeenCalledWith({ mode: "readwrite" });
    expect(await c.wait()).toEqual({ kind: "fs", dir });
  });

  it("without WebUSB the fallback is shown immediately and Connect does nothing", async () => {
    const c = new BootselChooser({
      showDirectoryPicker: vi.fn(async () => ({})),
    });
    expect(c.usbAvailable).toBe(false);
    expect(c.showFallback).toBe(true);
    await c.connectClick();
    expect(c.message).toBeUndefined();
  });

  it("an aborted folder picker stays pending; cancel resolves", async () => {
    const c = new BootselChooser({
      showDirectoryPicker: async () => {
        throw new DOMException("x", "AbortError");
      },
    });
    await c.fsClick();
    expect(c.message).toMatch(/No folder/);
    c.cancel();
    expect(await c.wait()).toEqual({ kind: "cancel" });
  });
});

describe("flashPicoFromSerial", () => {
  const mkPort = () => ({
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    setSignals: vi.fn(async () => {}),
  });
  const bin = new Uint8Array(300).fill(4);
  const manifest: any = {
    name: "x",
    version: "1",
    builds: [
      { chipFamily: "RP2040", parts: [{ path: "p.uf2", offset: 0 }] },
      { chipFamily: "RP2350", parts: [{ path: "q.uf2", offset: 0 }] },
    ],
  };
  const stubFetch = (uf2: Uint8Array) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () =>
          uf2.buffer.slice(uf2.byteOffset, uf2.byteOffset + uf2.byteLength),
      })),
    );

  it("touches, waits for the user's choice, flashes and finishes without requestDevice", async () => {
    const requestDevice = vi.fn();
    vi.stubGlobal("navigator", { usb: { requestDevice } });
    stubFetch(buildUf2(bin, 0x10000000, UF2_FAMILY.RP2040));
    const fake = new FakePicoboot("RP2040", 16384);
    const port = mkPort();
    const events: string[] = [];
    let chooserCalledAfterTouch = false;
    await flashPicoFromSerial(
      port as any,
      manifest,
      "http://x/manifest.json",
      (s, extra) => events.push(s.state + (extra?.chipFamily ?? "")),
      async () => {
        chooserCalledAfterTouch =
          port.open.mock.calls[0][0].baudRate === 1200 &&
          port.close.mock.calls.length === 1;
        return { kind: "usb", device: fake };
      },
      { settleMs: 0 },
    );
    expect(chooserCalledAfterTouch).toBe(true);
    expect(requestDevice).not.toHaveBeenCalled();
    expect(fake.flash.slice(0, 300)).toEqual(bin);
    expect(fake.rebooted).toBe(true);
    expect(events.at(-1)).toBe("finished");
    expect(events).toContain("initializingRP2040");
    vi.unstubAllGlobals();
  });

  it("C16-08: a UF2 that is not the file the manifest names (one flipped byte) is refused before anything is written", async () => {
    const good = buildUf2(bin, 0x10000000, UF2_FAMILY.RP2040);
    const sha = (await import("node:crypto"))
      .createHash("sha256")
      .update(good)
      .digest("hex");
    const hashed: any = {
      name: "x",
      version: "1",
      builds: [
        {
          chipFamily: "RP2040",
          parts: [{ path: "p.uf2", offset: 0, sha256: sha }],
        },
      ],
    };
    const run = async (uf2: Uint8Array) => {
      stubFetch(uf2);
      const fake = new FakePicoboot("RP2040", 16384);
      const events: any[] = [];
      await flashPicoFromSerial(
        mkPort() as any,
        hashed,
        "http://x/m.json",
        (s) => events.push(s),
        async () => ({ kind: "usb", device: fake }),
        { settleMs: 0 },
      );
      return { fake, events };
    };
    const ok = await run(good);
    expect(ok.events.at(-1).state).toBe("finished");
    const flipped = good.slice();
    flipped[300] ^= 1;
    const bad = await run(flipped);
    expect(bad.events.at(-1).state).toBe("error");
    expect(bad.events.at(-1).message).toMatch(
      /does not match the sha256 in the manifest.*nothing was written/,
    );
    expect(bad.fake.rebooted).toBe(false);
    expect(bad.fake.flash.every((b: number) => b === 0 || b === 0xff)).toBe(
      true,
    );
    vi.unstubAllGlobals();
  });

  it("cancel and wrong-family UF2 end in an error event, not a write", async () => {
    stubFetch(buildUf2(bin, 0x10000000, UF2_FAMILY.RP2350_ARM_S));
    const fake = new FakePicoboot("RP2040", 16384);
    const states: string[] = [];
    await flashPicoFromSerial(
      mkPort() as any,
      manifest,
      "http://x/m.json",
      (s) => states.push(s.state),
      async () => ({ kind: "usb", device: fake }),
      { settleMs: 0 },
    );
    expect(states.at(-1)).toBe("error");
    expect(fake.log.some((l) => l.cmdId === 0x03)).toBe(false);
    const s2: string[] = [];
    await flashPicoFromSerial(
      mkPort() as any,
      manifest,
      "http://x/m.json",
      (s) => s2.push(s.state),
      async () => ({ kind: "cancel" }),
      { settleMs: 0 },
    );
    expect(s2.at(-1)).toBe("error");
    vi.unstubAllGlobals();
  });

  it("fallback button path copies the UF2 to the chosen directory", async () => {
    const uf2 = buildUf2(bin, 0x10000000, UF2_FAMILY.RP2040);
    stubFetch(uf2);
    const written: Uint8Array[] = [];
    const dir = {
      getFileHandle: async (name: string) =>
        name === "INFO_UF2.TXT"
          ? {
              getFile: async () => ({
                text: async () => "Board-ID: RPI-RP2\n",
              }),
            }
          : {
              createWritable: async () => ({
                write: async (d: Uint8Array) => void written.push(d),
                close: async () => {},
              }),
            },
    };
    const states: string[] = [];
    await flashPicoFromSerial(
      mkPort() as any,
      manifest,
      "http://x/m.json",
      (s) => states.push(s.state),
      async () => ({ kind: "fs", dir }),
      { settleMs: 0 },
    );
    expect(states.at(-1)).toBe("finished");
    expect(written[0]).toHaveLength(uf2.length);
    vi.unstubAllGlobals();
  });
});

describe("chooser close and fs fallback reporting", () => {
  it("close() resolves a pending wait() with cancel and is idempotent", async () => {
    const c = new BootselChooser({ usb: { requestDevice: vi.fn() } });
    const p = c.wait();
    c.close();
    c.close();
    expect(await p).toEqual({ kind: "cancel" });
    await c.connectClick(); // after close: no throw
  });
  it("fs fallback announces chipFamily and build so the dialog shows the reboot notice", async () => {
    const mk = {
      open: async () => {},
      close: async () => {},
      setSignals: async () => {},
    };
    const uf2 = buildUf2(
      new Uint8Array(300).fill(4),
      0x10000000,
      UF2_FAMILY.RP2040,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () =>
          uf2.buffer.slice(uf2.byteOffset, uf2.byteOffset + uf2.byteLength),
      })),
    );
    const dir = {
      getFileHandle: async (name: string) =>
        name === "INFO_UF2.TXT"
          ? {
              getFile: async () => ({
                text: async () => "Board-ID: RPI-RP2\n",
              }),
            }
          : {
              createWritable: async () => ({
                write: async () => {},
                close: async () => {},
              }),
            },
    };
    const manifest: any = {
      name: "x",
      version: "1",
      builds: [{ chipFamily: "RP2040", parts: [{ path: "p.uf2", offset: 0 }] }],
    };
    const seen: { state: string; chip?: string; build?: unknown }[] = [];
    await flashPicoFromSerial(
      mk as any,
      manifest,
      "http://x/m.json",
      (s, extra) =>
        seen.push({
          state: s.state,
          chip: extra?.chipFamily,
          build: extra?.build,
        }),
      async () => ({ kind: "fs", dir }),
      { settleMs: 0 },
    );
    expect(seen.at(-1)!.state).toBe("finished");
    // flash.ts remembers chipFamily/build from this event for the FINISHED state
    expect(
      seen.some(
        (e) => e.state === "initializing" && e.chip === "RP2040" && e.build,
      ),
    ).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("UF2 drive fallback with several parts", () => {
  it("refuses with a clear message and writes nothing", async () => {
    const uf2 = buildUf2(
      new Uint8Array(300).fill(4),
      0x10000000,
      UF2_FAMILY.RP2040,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () =>
          uf2.buffer.slice(uf2.byteOffset, uf2.byteOffset + uf2.byteLength),
      })),
    );
    const created = vi.fn();
    const dir = {
      getFileHandle: async (name: string) =>
        name === "INFO_UF2.TXT"
          ? {
              getFile: async () => ({
                text: async () => "Board-ID: RPI-RP2\n",
              }),
            }
          : (created(name),
            {
              createWritable: async () => ({
                write: async () => {},
                close: async () => {},
              }),
            }),
    };
    const manifest: any = {
      name: "x",
      version: "1",
      builds: [
        {
          chipFamily: "RP2040",
          parts: [
            { path: "a.uf2", offset: 0 },
            { path: "b.uf2", offset: 0 },
          ],
        },
      ],
    };
    const ev: { state: string; message?: string }[] = [];
    const mk = {
      open: async () => {},
      close: async () => {},
      setSignals: async () => {},
    };
    await flashPicoFromSerial(
      mk as any,
      manifest,
      "http://x/m.json",
      (s) => ev.push({ state: s.state, message: (s as any).message }),
      async () => ({ kind: "fs", dir }),
      { settleMs: 0 },
    );
    expect(ev.at(-1)!.state).toBe("error");
    expect(ev.at(-1)!.message).toMatch(/one .*part|single|2 parts/i);
    expect(created).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
