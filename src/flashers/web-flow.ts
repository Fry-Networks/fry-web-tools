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
import { flashBeken, flashPico, validateBekenParts } from "./orchestrate.js";
import { verifyPart } from "../util/part-hash.js";
import type { BootselChoice } from "./bootsel-chooser.js";
import type { FilePart } from "./types.js";
import { flashUf2ViaDirectory } from "./uf2-fs-fallback.js";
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
      const data = new Uint8Array(await resp.arrayBuffer());
      await verifyPart(part, data);
      return { data, offset: part.offset };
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

/**
 * Pico (RP2040/RP2350) running firmware: 1200-baud touch, then the user picks
 * the BOOTSEL device with their own click (`chooseBootsel`), then PICOBOOT
 * over WebUSB or, from the fallback button, a UF2 copy to the RPI-RP2 drive.
 */
export const flashPicoFromSerial = async (
  port: SerialPort,
  manifest: Manifest,
  manifestPath: string,
  emit: Emit,
  chooseBootsel: () => Promise<BootselChoice>,
  opts: { settleMs?: number; expectChip?: string } = {},
): Promise<void> => {
  emit({
    state: FlashStateType.INITIALIZING,
    message: "Rebooting the Pico into BOOTSEL...",
    details: { done: false },
  });
  try {
    await touch1200(port as any);
    await sleep(opts.settleMs ?? 1500);
    const choice = await chooseBootsel();
    if (choice.kind === "cancel") {
      throw new Error("Installation cancelled.");
    }
    if (choice.kind === "usb") {
      const dev = choice.device;
      const chip = familyFromUsb(dev.vendorId, dev.productId)!;
      if (opts.expectChip && chip !== opts.expectChip) {
        fail(
          emit,
          `The board changed: the dialog was built for ${opts.expectChip} and ${chip} is connected now. Nothing was written. Go back and check what is connected.`,
          FlashError.BOARD_CHANGED,
          chip,
        );
        return;
      }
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
    } else {
      const build = opts.expectChip
        ? manifest.builds.find((b) => b.chipFamily === opts.expectChip)
        : manifest.builds.find(
            (b) => b.chipFamily === "RP2040" || b.chipFamily === "RP2350",
          );
      if (!build) {
        throw new UnsupportedChipError(
          opts.expectChip
            ? `This manifest has no ${opts.expectChip} build.`
            : "This manifest has no RP2040/RP2350 build.",
        );
      }
      // chipFamily/build make the dialog show the reboot notice at the end
      // (and not take the Espressif port.open + Improv path)
      emit(
        {
          state: FlashStateType.INITIALIZING,
          message: `Copying the UF2 for ${build.chipFamily}`,
          details: { done: true },
        },
        { chipFamily: build.chipFamily, build },
      );
      if (build.parts.length !== 1) {
        throw new Error(
          `The UF2 drive copy can only install a single part, this build has ${build.parts.length}. Use the Connect Pico (BOOTSEL) button instead.`,
        );
      }
      const parts = await fetchParts(build, manifestPath);
      emit({
        state: FlashStateType.PREPARING,
        message: "Copying the UF2 to the BOOTSEL drive...",
        details: { done: false },
      });
      await flashUf2ViaDirectory(parts[0].data, {
        picker: async () => choice.dir,
      });
    }
  } catch (err: any) {
    console.error(err);
    fail(
      emit,
      err.message,
      err instanceof UnsupportedChipError
        ? FlashError.NOT_SUPPORTED
        : FlashError.WRITE_FAILED,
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
    validateBekenParts(build.parts); // offsets and .uf2 are rejected before any download or write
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
