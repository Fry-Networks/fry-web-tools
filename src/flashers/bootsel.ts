import type { SerialPortLike } from "./types.js";

export const RPI_VID = 0x2e8a;

/** True for a Raspberry Pi RP2 chip running firmware with a USB CDC serial port. */
export const isPicoCdc = (info: {
  usbVendorId?: number;
  usbProductId?: number;
}): boolean =>
  info.usbVendorId === RPI_VID &&
  info.usbProductId !== undefined &&
  info.usbProductId !== 0x0003 &&
  info.usbProductId !== 0x000f;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * arduino-pico style "1200 baud touch": opening the CDC port at 1200 baud and
 * dropping DTR makes the firmware reboot into BOOTSEL. The port must be closed
 * before calling; it is left closed.
 */
export const touch1200 = async (
  port: SerialPortLike,
  opts: { settleMs?: number } = {},
): Promise<void> => {
  await port.open({ baudRate: 1200 });
  try {
    await port.setSignals?.({ dataTerminalReady: false, requestToSend: false });
  } catch {
    /* some stacks reject setSignals; closing the port also drops DTR */
  }
  await wait(opts.settleMs ?? 100);
  await port.close();
};
