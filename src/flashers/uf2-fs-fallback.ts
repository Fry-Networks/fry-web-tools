// Fallback when WebUSB is unavailable: copy the UF2 onto the RPI-RP2 /
// RP2350 mass-storage drive with the File System Access API.
import { RpChip, Uf2Error, checkUf2Family, parseUf2 } from "./uf2.js";

export interface DirHandleLike {
  getFileHandle(
    name: string,
    opts?: { create?: boolean },
  ): Promise<{
    getFile?(): Promise<{ text(): Promise<string> }>;
    createWritable?(): Promise<{
      write(d: Uint8Array): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}

export const directoryPickerAvailable = (w: any = globalThis): boolean =>
  typeof w.showDirectoryPicker === "function";

export const flashUf2ViaDirectory = async (
  uf2: Uint8Array,
  opts: {
    picker?: (o: { mode: "readwrite" }) => Promise<DirHandleLike>;
    fileName?: string;
  } = {},
): Promise<{ chip: RpChip }> => {
  const picker =
    opts.picker ?? ((o) => (globalThis as any).showDirectoryPicker(o));
  const blocks = parseUf2(uf2);
  const dir = await picker({ mode: "readwrite" });
  let info = "";
  try {
    const fh = await dir.getFileHandle("INFO_UF2.TXT");
    info = await (await fh.getFile!()).text();
  } catch {
    info = "";
  }
  const chip: RpChip | undefined = /RP2350/i.test(info)
    ? "RP2350"
    : /RPI-RP2/i.test(info)
      ? "RP2040"
      : undefined;
  if (!chip) {
    throw new Uf2Error(
      "That folder is not a BOOTSEL drive (no INFO_UF2.TXT naming RPI-RP2 or RP2350). Hold BOOTSEL while plugging in the board and pick the RPI-RP2 drive.",
    );
  }
  checkUf2Family(blocks, chip);
  const fh = await dir.getFileHandle(opts.fileName ?? "firmware.uf2", {
    create: true,
  });
  const w = await fh.createWritable!();
  await w.write(uf2);
  await w.close();
  return { chip };
};
