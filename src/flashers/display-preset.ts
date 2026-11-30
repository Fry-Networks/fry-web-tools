// Screen-preset chooser protocol, shared with the Fry firmware:
//   -> FRY+DISPLAY=<name>\r\n          (115200 8N1, after boot)
//   <- FRY+OK DISPLAY=<name> | FRY+ERR <reason>   (within ~2 s, then the board restarts)
// Only lines beginning "FRY+" are consumed; IMPROV frames and logs are ignored.
export type DisplayPreset = "none" | "oled" | "cyd" | "s3tft" | "s3cap";

const ALL: DisplayPreset[] = ["none", "oled", "cyd", "s3tft", "s3cap"];

/**
 * Options for the chooser: exactly the manifest's `screen_presets` entry for
 * the chip (names the firmware protocol does not know are dropped). No entry
 * means no chooser.
 */
export const presetsForChip = (
  chipFamily: string | undefined,
  fromManifest?: Record<string, string[]>,
): DisplayPreset[] => {
  const list = chipFamily ? fromManifest?.[chipFamily] : undefined;
  return Array.isArray(list)
    ? list.filter((n): n is DisplayPreset => ALL.includes(n as DisplayPreset))
    : [];
};

/** First entry of the manifest's list for the chip ("none" when there is no list). */
export const defaultPreset = (
  chipFamily: string | undefined,
  fromManifest?: Record<string, string[]>,
): DisplayPreset => presetsForChip(chipFamily, fromManifest)[0] ?? "none";

export const PRESET_LABELS: Record<DisplayPreset, string> = {
  none: "No screen / auto-detect",
  oled: "OLED",
  cyd: 'CYD 2.8" touch',
  s3tft: "ESP32-S3 TFT",
  s3cap: "ESP32-S3 capacitive touch",
};

export const buildDisplayCommand = (name: DisplayPreset): Uint8Array =>
  new TextEncoder().encode(`FRY+DISPLAY=${name}\r\n`);

export interface LineIO {
  write(data: Uint8Array): Promise<void>;
  /** Next complete line, or null on timeout. */
  readLine(timeoutMs: number): Promise<string | null>;
}

export type PresetResult =
  | { ok: true; name: DisplayPreset }
  | { ok: false; reason: string; timeout: boolean };

export const setDisplayPreset = async (
  io: LineIO,
  name: DisplayPreset,
  opts: { timeoutMs?: number } = {},
): Promise<PresetResult> => {
  if (!ALL.includes(name)) throw new Error(`Unknown display preset "${name}"`);
  const timeoutMs = opts.timeoutMs ?? 3000;
  await io.write(buildDisplayCommand(name));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const line = await io.readLine(left);
    if (line === null) break;
    const t = line.trim();
    if (!t.startsWith("FRY+")) continue;
    if (t === `FRY+OK DISPLAY=${name}`) return { ok: true, name };
    if (t.startsWith("FRY+ERR")) {
      return {
        ok: false,
        reason: t.slice(7).trim() || "error",
        timeout: false,
      };
    }
  }
  return {
    ok: false,
    timeout: true,
    reason:
      "No reply from the board. It may be running older firmware without screen presets.",
  };
};

/**
 * Send a preset and ALWAYS release the reader/writer locks before returning,
 * so the caller can start Improv (which needs the streams) right after.
 */
export const applyDisplayPreset = async (
  port: SerialPort,
  name: DisplayPreset,
  opts: { timeoutMs?: number } = {},
): Promise<PresetResult> => {
  const io = lineIOFromPort(port);
  try {
    return await setDisplayPreset(io, name, opts);
  } finally {
    await io.close();
  }
};

/** LineIO over a WebSerial port that is already open. Releases its locks in close(). */
export const lineIOFromPort = (port: SerialPort) => {
  const writer = port.writable!.getWriter();
  const reader = port.readable!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  const io: LineIO & { close(): Promise<void> } = {
    write: (d) => writer.write(d),
    async readLine(timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const i = buf.indexOf("\n");
        if (i >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, "");
          buf = buf.slice(i + 1);
          return line;
        }
        const left = deadline - Date.now();
        if (left <= 0) return null;
        pending ??= reader.read();
        const r = await Promise.race([
          pending,
          new Promise<null>((res) => setTimeout(() => res(null), left)),
        ]);
        if (r === null) return null;
        pending = undefined;
        if (r.done) return null;
        buf += dec.decode(r.value, { stream: true });
      }
    },
    async close() {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      reader.releaseLock();
      writer.releaseLock();
    },
  };
  return io;
};
