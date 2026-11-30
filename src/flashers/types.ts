// Minimal structural interfaces so the Fry flashers run against real WebUSB /
// WebSerial in the browser, node-usb / serialport in the Node harness, and
// scripted fakes in tests.

export interface UsbEndpointLike {
  endpointNumber: number;
  direction: "in" | "out";
  type: string;
}
export interface UsbLike {
  vendorId: number;
  productId: number;
  configuration?: {
    interfaces: {
      interfaceNumber: number;
      alternates: { interfaceClass: number; endpoints: UsbEndpointLike[] }[];
    }[];
  } | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(n: number): Promise<void>;
  claimInterface(n: number): Promise<void>;
  releaseInterface(n: number): Promise<void>;
  transferIn(
    ep: number,
    length: number,
  ): Promise<{ status: string; data?: DataView }>;
  transferOut(ep: number, data: Uint8Array): Promise<{ status: string }>;
  controlTransferIn(
    setup: UsbSetup,
    length: number,
  ): Promise<{ status: string; data?: DataView }>;
  controlTransferOut(
    setup: UsbSetup,
    data?: Uint8Array,
  ): Promise<{ status: string }>;
}
export interface UsbSetup {
  requestType: "vendor";
  recipient: "interface";
  request: number;
  value: number;
  index: number;
}

/** Raw serial link. read() returns up to n bytes, fewer (maybe none) on timeout. */
export interface ByteLink {
  write(data: Uint8Array): Promise<void>;
  read(n: number, timeoutMs: number): Promise<Uint8Array>;
  setBaudRate(baud: number): Promise<void>;
}

export interface SerialPortLike {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  setSignals?(signals: {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
  }): Promise<void>;
}

export type ProgressFn = (
  message: string,
  done?: number,
  total?: number,
) => void;
export interface FilePart {
  data: Uint8Array;
  offset: number;
}
