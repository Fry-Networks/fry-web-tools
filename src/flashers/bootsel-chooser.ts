// Two-step Pico flow: after the 1200-baud touch the board re-enumerates as a
// BOOTSEL device, and `navigator.usb.requestDevice` needs a user gesture. So
// the dialog shows buttons and each button's own click handler calls into this
// class; nothing here calls requestDevice from the install flow itself.

export const BOOTSEL_FILTERS = [
  { vendorId: 0x2e8a, productId: 0x0003 },
  { vendorId: 0x2e8a, productId: 0x000f },
];

export type BootselChoice =
  { kind: "usb"; device: any } | { kind: "fs"; dir: any } | { kind: "cancel" };

export interface BootselEnv {
  usb?: { requestDevice(options: any): Promise<any> };
  showDirectoryPicker?: (options: any) => Promise<any>;
}

export class BootselChooser {
  /** Show the File System Access UF2 button. */
  showFallback: boolean;
  message?: string;
  private done!: (c: BootselChoice) => void;
  private promise = new Promise<BootselChoice>((r) => (this.done = r));

  constructor(
    private env: BootselEnv,
    private onChange: () => void = () => {},
  ) {
    // no WebUSB: the UF2 copy is the only way, offer it straight away
    this.showFallback = !env.usb;
  }

  get usbAvailable() {
    return !!this.env.usb;
  }
  get fsAvailable() {
    return typeof this.env.showDirectoryPicker === "function";
  }

  wait(): Promise<BootselChoice> {
    return this.promise;
  }

  /** Click handler of the "Connect Pico (BOOTSEL)" button. */
  async connectClick() {
    if (!this.env.usb) return;
    try {
      const device = await this.env.usb.requestDevice({
        filters: BOOTSEL_FILTERS,
      });
      this.done({ kind: "usb", device });
    } catch (err: any) {
      this.message =
        err?.name === "NotFoundError"
          ? "No device was selected."
          : `Could not open the device: ${err?.message ?? err}`;
      this.showFallback = true;
      this.onChange();
    }
  }

  /** Click handler of the "Copy UF2 to the RPI-RP2 drive" button. */
  async fsClick() {
    if (!this.fsAvailable) return;
    try {
      const dir = await this.env.showDirectoryPicker!({ mode: "readwrite" });
      this.done({ kind: "fs", dir });
    } catch (err: any) {
      this.message =
        err?.name === "AbortError"
          ? "No folder was selected."
          : `Could not open the folder: ${err?.message ?? err}`;
      this.onChange();
    }
  }

  cancel() {
    this.done({ kind: "cancel" });
  }

  /** The dialog was closed: resolve a pending wait() so the flow cannot hang. */
  close() {
    this.cancel();
  }
}
