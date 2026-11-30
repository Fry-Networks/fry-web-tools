// Browser glue for the Fry multi-chip flashers. flash.ts calls into this file
// from two hook points; everything else lives in the pure modules next to it.
import type { Build, FlashState, Manifest } from "../const.js";
import { FlashError, FlashStateType } from "../const.js";
import { touch1200 } from "./bootsel.js";
import {
  detectSerialChip,
  familyFromUsb,
  selectBuild,
  UnsupportedChipError,
} from "./chip-dispatch.js";
import { flashBeken, flashPico } from "./orchestrate.js";
import type { FilePart } from "./types.js";
import {
  directoryPickerAvailable,
  flashUf2ViaDirectory,
} from "./uf2-fs-fallback.js";
import { WebSerialLink } from "./web-serial-link.js";

export type Emit = (
  state: FlashState,
  extra?: { chipFamily?: Build["chipFamily"]; build?: Build },
) => void;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const fetchParts = async (
  build: Build,
  manifestPath: string,
): Promise<FilePart[]> => {
  const manifestURL =
    manifestPath.startsWith("blob:") || manifestPath.startsWith("data:")
      ? location.toString()
      : new URL(manifestPath, location.toString()).toString();
  return Promise.all(
    build.parts.map(async (part) => {
      const resp = await fetch(new URL(part.path, manifestURL).toString());
      if (!resp.ok)
        throw new Error(
          `Downloading firmware ${part.path} failed: ${resp.status}`,
        );
      return {
        data: new Uint8Array(await resp.arrayBuffer()),
        offset: part.offset,
      };
    }),
  );
};

const fail = (
  emit: Emit,
  message: string,
  error: FlashError,
  details: unknown,
) =>
  emit({
    state: FlashStateType.ERROR,
    message,
    details: { error, details: details as any },
  });

const progressTo =
  (emit: Emit) => (message: string, done?: number, total?: number) => {
    if (done !== undefined && total) {
      const pct = Math.floor((done / total) * 100);
      emit({
        state: FlashStateType.WRITING,
        message: `${message} progress: ${pct}%`,
        details: { bytesTotal: total, bytesWritten: done, percentage: pct },
      });
    } else {
      emit({
        state: FlashStateType.INITIALIZING,
        message,
        details: { done: false },
      });
    }
  };

export const manifestHas = (manifest: Manifest, family: Build["chipFamily"]) =>
  manifest.builds.some((b) => b.chipFamily === family);

const requestBootselDevice = async (): Promise<any> => {
  const usb = (navigator as any).usb;
  return usb.requestDevice({
    filters: [
      { vendorId: 0x2e8a, productId: 0x0003 },
      { vendorId: 0x2e8a, productId: 0x000f },
    ],
  });
};

/** Pico (RP2040/RP2350) running firmware: 1200-baud touch, then PICOBOOT over WebUSB. */
export const flashPicoFromSerial = async (
  port: SerialPort,
  manifest: Manifest,
  manifestPath: string,
  emit: Emit,
): Promise<void> => {
  emit({
    state: FlashStateType.INITIALIZING,
    message: "Rebooting the Pico into BOOTSEL...",
    details: { done: false },
  });
  try {
    await touch1200(port as any);
    await sleep(1500);
    let dev: any;
    if ("usb" in navigator) {
      dev = await requestBootselDevice();
      const chip = familyFromUsb(dev.vendorId, dev.productId)!;
      const build = selectBuild(manifest, chip);
      emit(
        {
          state: FlashStateType.INITIALIZING,
          message: `Initialized. Found ${chip}`,
          details: { done: true },
        },
        { chipFamily: chip, build },
      );
      const parts = await fetchParts(build, manifestPath);
      await flashPico(dev, parts, progressTo(emit));
    } else if (directoryPickerAvailable()) {
      // No WebUSB: copy the UF2 to the RPI-RP2 drive instead.
      const build = manifest.builds.find(
        (b) => b.chipFamily === "RP2040" || b.chipFamily === "RP2350",
      );
      if (!build)
        throw new UnsupportedChipError(
          "This manifest has no RP2040/RP2350 build.",
        );
      const parts = await fetchParts(build, manifestPath);
      await flashUf2ViaDirectory(parts[0].data);
    } else {
      throw new Error(
        "This browser has neither WebUSB nor the File System Access API.",
      );
    }
  } catch (err: any) {
    console.error(err);
    const unsupported = err instanceof UnsupportedChipError;
    fail(
      emit,
      err?.name === "NotFoundError"
        ? "No BOOTSEL device was selected."
        : err.message,
      unsupported ? FlashError.NOT_SUPPORTED : FlashError.WRITE_FAILED,
      err,
    );
    return;
  }
  emit({ state: FlashStateType.FINISHED, message: "All done!" });
};

/**
 * Called after the Espressif ROM sync failed. Returns true when the device
 * turned out to be a BK7231N and this function ran (and reported) the whole
 * install; false when it is something else (nothing was reported).
 * Only invoked for manifests that carry a BK7231N build.
 */
export const flashBekenAfterEspFailure = async (
  port: SerialPort,
  espError: unknown,
  manifest: Manifest,
  manifestPath: string,
  emit: Emit,
): Promise<boolean> => {
  let link: WebSerialLink | undefined;
  try {
    await port.open({ baudRate: 115200, bufferSize: 8192 });
    link = new WebSerialLink(port);
    // reset the chip while linking so the first check lands right after reset
    const t0 = Date.now();
    let step = 0;
    const steps: [number, boolean | undefined, boolean | undefined][] = [
      [0, true, true],
      [100, undefined, false],
      [200, false, undefined],
    ];
    const onTry = async () => {
      while (step < steps.length && Date.now() - t0 >= steps[step][0]) {
        const [, rts, dtr] = steps[step++];
        await link!
          .setSignals({
            ...(rts !== undefined && { requestToSend: rts }),
            ...(dtr !== undefined && { dataTerminalReady: dtr }),
          })
          .catch(() => {});
      }
    };
    const found = await detectSerialChip({
      tryEspressif: () => Promise.reject(espError),
      bekenLink: async () => link!,
      onTry,
      tries: 60,
    }).catch(() => undefined);
    if (!found) {
      await link.release();
      await port.close();
      return false;
    }
    const build = selectBuild(manifest, "BK7231N");
    emit(
      {
        state: FlashStateType.INITIALIZING,
        message: "Initialized. Found BK7231N",
        details: { done: true },
      },
      { chipFamily: "BK7231N", build },
    );
    const parts = await fetchParts(build, manifestPath);
    await flashBeken(link, parts, progressTo(emit), { baud: 921600 });
    await link.release();
    await port.close();
    emit({ state: FlashStateType.FINISHED, message: "All done!" });
    return true;
  } catch (err: any) {
    console.error(err);
    try {
      await link?.release();
      await port.close();
    } catch {
      /* port may already be closed */
    }
    fail(emit, err.message, FlashError.WRITE_FAILED, err);
    return true;
  }
};
