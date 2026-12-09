import { Transport, ESPLoader } from "esptool-js";
import {
  Build,
  FlashError,
  FlashState,
  Manifest,
  FlashStateType,
} from "./const";
import { sleep } from "./util/sleep";
import { verifyPart } from "./util/part-hash";
import type { BootselChoice } from "./flashers/bootsel-chooser";

/**
 * Perform a hard reset using esploader's chip-specific reset logic.
 * First asserts RTS to enter reset, then calls esploader.after() which
 * uses the chip-specific reset procedure to release.
 */
const hardResetDevice = async (transport: Transport, esploader: ESPLoader) => {
  await transport.setRTS(true);
  await sleep(100);
  await esploader.after();
};

/** The error state for a port whose chip is not the one the dialog was built from. */
const boardChanged = (expected: string, found: string): FlashState => ({
  state: FlashStateType.ERROR,
  message: `The board changed: the dialog was built for ${expected} and ${found} is connected now. Nothing was written. Go back and check what is connected.`,
  details: { error: FlashError.BOARD_CHANGED, details: found },
});

export const flash = async (
  onEvent: (state: FlashState) => void,
  port: SerialPort,
  manifestPath: string,
  manifest: Manifest,
  eraseFirst: boolean,
  // Fry fork: UI hooks of the install dialog (optional).
  hooks?: {
    chooseBootsel?: () => Promise<BootselChoice>;
    /**
     * The chip the board's Improv answer named, which the dialog's guards (no downgrade, the chip's build) were decided
     * for. When the chip found at the port is another one the board was swapped, and nothing is written.
     */
    expectChip?: string;
  },
) => {
  let build: Build | undefined;
  let chipFamily: Build["chipFamily"];

  const fireStateEvent = (stateUpdate: FlashState) =>
    onEvent({
      ...stateUpdate,
      manifest,
      build,
      chipFamily,
    });

  // Fry fork: lets the non-Espressif flashers report through the same events.
  const emitExtra = (
    stateUpdate: FlashState,
    extra?: { chipFamily?: Build["chipFamily"]; build?: Build },
  ) => {
    if (extra?.chipFamily) chipFamily = extra.chipFamily;
    if (extra?.build) build = extra.build;
    fireStateEvent(stateUpdate);
  };

  const transport = new Transport(port);

  const portInfo = port.getInfo();
  const isCdcUsbPort =
    portInfo &&
    portInfo.usbVendorId === 0x303a &&
    portInfo.usbProductId !== undefined &&
    [0x1001, 0x1002, 0x1003, 0x0002, 0x0003].includes(portInfo.usbProductId);

  // Fry fork: a Raspberry Pi RP2 running firmware is not an esptool target.
  if (
    portInfo &&
    portInfo.usbVendorId === 0x2e8a &&
    manifest.builds.some(
      (b) => b.chipFamily === "RP2040" || b.chipFamily === "RP2350",
    )
  ) {
    if (
      hooks?.expectChip &&
      hooks.expectChip !== "RP2040" &&
      hooks.expectChip !== "RP2350"
    ) {
      fireStateEvent(boardChanged(hooks.expectChip, "a Raspberry Pi RP2"));
      return;
    }
    const { flashPicoFromSerial } = await import("./flashers/web-flow");
    await flashPicoFromSerial(
      port,
      manifest,
      manifestPath,
      emitExtra,
      hooks?.chooseBootsel ??
        (async () => ({
          kind: "usb",
          device: await (navigator as any).usb.requestDevice({
            filters: [
              { vendorId: 0x2e8a, productId: 0x0003 },
              { vendorId: 0x2e8a, productId: 0x000f },
            ],
          }),
        })),
      { expectChip: hooks?.expectChip },
    );
    return;
  }

  const esploader = new ESPLoader({
    transport,
    baudrate: 115200,
    enableTracing: false,
  });

  // For debugging
  (window as any).esploader = esploader;

  fireStateEvent({
    state: FlashStateType.INITIALIZING,
    message: "Initializing...",
    details: { done: false },
  });

  try {
    await esploader.main();
    await esploader.flashId();
  } catch (err: any) {
    console.error(err);
    // Fry fork: a manifest with a BK7231N build gets a Beken probe before giving up (not for a board that answered Improv as
    // another chip: that board was swapped, and the dialog's guards were decided for the other one).
    if (
      manifest.builds.some((b) => b.chipFamily === "BK7231N") &&
      (!hooks?.expectChip || hooks.expectChip === "BK7231N")
    ) {
      await transport.disconnect();
      const { flashBekenAfterEspFailure } = await import("./flashers/web-flow");
      if (
        await flashBekenAfterEspFailure(
          port,
          err,
          manifest,
          manifestPath,
          emitExtra,
        )
      ) {
        return;
      }
      fireStateEvent({
        state: FlashStateType.ERROR,
        message:
          "Failed to initialize. Try resetting your device or holding the BOOT button while clicking INSTALL.",
        details: { error: FlashError.FAILED_INITIALIZING, details: err },
      });
      return;
    }
    fireStateEvent({
      state: FlashStateType.ERROR,
      message:
        "Failed to initialize. Try resetting your device or holding the BOOT button while clicking INSTALL.",
      details: { error: FlashError.FAILED_INITIALIZING, details: err },
    });

    await hardResetDevice(transport, esploader);
    await transport.disconnect();
    return;
  }

  chipFamily = esploader.chip.CHIP_NAME as any;

  fireStateEvent({
    state: FlashStateType.INITIALIZING,
    message: `Initialized. Found ${chipFamily}`,
    details: { done: true },
  });

  if (hooks?.expectChip && hooks.expectChip !== chipFamily) {
    // the port is released first: the dialog reopens it a moment after it hears of an error
    await hardResetDevice(transport, esploader);
    await transport.disconnect();
    fireStateEvent(boardChanged(hooks.expectChip, chipFamily));
    return;
  }

  const detectedSerialType = isCdcUsbPort ? "cdc" : "uart";
  build =
    manifest.builds.find(
      (b) => b.chipFamily === chipFamily && b.serialType === detectedSerialType,
    ) ||
    manifest.builds.find(
      (b) => b.chipFamily === chipFamily && b.serialType === undefined,
    );

  if (!build) {
    fireStateEvent({
      state: FlashStateType.ERROR,
      message: `Your ${chipFamily} board is not supported.`,
      details: { error: FlashError.NOT_SUPPORTED, details: chipFamily },
    });
    await hardResetDevice(transport, esploader);
    await transport.disconnect();
    return;
  }

  fireStateEvent({
    state: FlashStateType.PREPARING,
    message: "Preparing installation...",
    details: { done: false },
  });

  const manifestURL =
    manifestPath.startsWith("blob:") || manifestPath.startsWith("data:")
      ? location.toString()
      : new URL(manifestPath, location.toString()).toString();
  const filePromises = build.parts.map(async (part) => {
    try {
      const url = new URL(part.path, manifestURL).toString();
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(
          `Downloading firmware ${part.path} failed: ${resp.status}`,
        );
      }

      const reader = new FileReader();
      const blob = await resp.blob();

      const buffer = await new Promise<ArrayBuffer>((resolve) => {
        reader.addEventListener("load", () =>
          resolve(reader.result as ArrayBuffer),
        );
        reader.readAsArrayBuffer(blob);
      });
      // Fry fork: the bytes are the file the manifest names, or nothing is written (src/util/part-hash.ts).
      await verifyPart(part, buffer);
      return { ok: true as const, buffer };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  const fileArray: Array<{ data: Uint8Array; address: number }> = [];
  let totalSize = 0;

  for (let part = 0; part < filePromises.length; part++) {
    const result = await filePromises[part];
    if (!result.ok) {
      const err: any = result.error;
      // the port is released first: the dialog reopens it a moment after it hears of an error
      await hardResetDevice(transport, esploader);
      await transport.disconnect();
      fireStateEvent({
        state: FlashStateType.ERROR,
        message: err.message,
        details: {
          error: FlashError.FAILED_FIRMWARE_DOWNLOAD,
          details: err.message,
        },
      });
      return;
    }
    const data = new Uint8Array(result.buffer, 0, result.buffer.byteLength);
    fileArray.push({ data, address: build.parts[part].offset });
    totalSize += data.length;
  }

  fireStateEvent({
    state: FlashStateType.PREPARING,
    message: "Installation prepared",
    details: { done: true },
  });

  if (eraseFirst) {
    fireStateEvent({
      state: FlashStateType.ERASING,
      message: "Erasing device...",
      details: { done: false },
    });
    await esploader.eraseFlash();
    fireStateEvent({
      state: FlashStateType.ERASING,
      message: "Device erased",
      details: { done: true },
    });
  }

  fireStateEvent({
    state: FlashStateType.WRITING,
    message: `Writing progress: 0%`,
    details: {
      bytesTotal: totalSize,
      bytesWritten: 0,
      percentage: 0,
    },
  });

  let totalWritten = 0;

  try {
    await esploader.writeFlash({
      fileArray,
      flashSize: "keep",
      flashMode: "keep",
      flashFreq: "keep",
      eraseAll: false,
      compress: true,
      // report progress
      reportProgress: (fileIndex: number, written: number, total: number) => {
        const uncompressedWritten =
          (written / total) * fileArray[fileIndex].data.length;

        const newPct = Math.floor(
          ((totalWritten + uncompressedWritten) / totalSize) * 100,
        );

        // we're done with this file
        if (written === total) {
          totalWritten += uncompressedWritten;
          return;
        }

        fireStateEvent({
          state: FlashStateType.WRITING,
          message: `Writing progress: ${newPct}%`,
          details: {
            bytesTotal: totalSize,
            bytesWritten: totalWritten + written,
            percentage: newPct,
          },
        });
      },
    });
  } catch (err: any) {
    fireStateEvent({
      state: FlashStateType.ERROR,
      message: err.message,
      details: { error: FlashError.WRITE_FAILED, details: err },
    });
    await hardResetDevice(transport, esploader);
    await transport.disconnect();
    return;
  }

  fireStateEvent({
    state: FlashStateType.WRITING,
    message: "Writing complete",
    details: {
      bytesTotal: totalSize,
      bytesWritten: totalWritten,
      percentage: 100,
    },
  });

  await hardResetDevice(transport, esploader);

  console.log("DISCONNECT");
  await transport.disconnect();

  fireStateEvent({
    state: FlashStateType.FINISHED,
    message: "All done!",
  });
};
