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

/** First entry of the manifest's list for the chip ("none" when there is no list). Not the chooser's default any more: see defaultChoice. */
export const defaultPreset = (
  chipFamily: string | undefined,
  fromManifest?: Record<string, string[]>,
): DisplayPreset => presetsForChip(chipFamily, fromManifest)[0] ?? "none";

export const PRESET_LABELS: Record<DisplayPreset, string> = {
  none: "No screen (OLED auto-detect only)",
  oled: "OLED",
  cyd: 'CYD 2.8" touch',
  s3tft: "ESP32-S3 TFT",
  s3cap: "ESP32-S3 capacitive touch",
};

export const buildDisplayCommand = (name: DisplayPreset): Uint8Array =>
  new TextEncoder().encode(`FRY+DISPLAY=${name}\r\n`);

// ---- what the chooser offers -------------------------------------------------------------------------------------------------
// A board that already runs Fry firmware may have a stored screen (the firmware keeps it in NVS, which an install without Erase
// never touches), and any FRY+DISPLAY=<name> REPLACES it: "none" stores "no screen, I2C OLED probe only", which switches a CYD or
// an ESP32-S3 TFT off. So the chooser starts on an entry that sends nothing, and only an explicit pick writes to the board.

/** Chooser entry that sends nothing: the board keeps whatever screen setting it has stored (a new board has none). */
export const KEEP_CURRENT = "keep" as const;
export type ScreenChoice = DisplayPreset | typeof KEEP_CURRENT;

export const KEEP_LABEL = "Keep current screen setting";

/**
 * The chooser's entries for the chip: "keep" first, then the manifest's presets. Empty = no chooser (no manifest entry).
 * After an install that ERASED the board there is nothing stored to keep, so "keep" is not offered then: only the real choices.
 */
export const choicesForChip = (
  chipFamily: string | undefined,
  fromManifest?: Record<string, string[]>,
  erased = false,
): ScreenChoice[] => {
  const presets = presetsForChip(chipFamily, fromManifest);
  if (!presets.length) return [];
  return erased ? presets : [KEEP_CURRENT, ...presets];
};

/** What the chooser starts on, whatever order the manifest lists the presets in: keep. */
export const defaultChoice = (): ScreenChoice => KEEP_CURRENT;

export const choiceLabel = (choice: ScreenChoice): string =>
  choice === KEEP_CURRENT ? KEEP_LABEL : PRESET_LABELS[choice];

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

export type ChoiceResult =
  | { ok: true; name: DisplayPreset; sent: true }
  | { ok: true; name: typeof KEEP_CURRENT; sent: false }
  | Extract<PresetResult, { ok: false }>;

/**
 * Apply the chooser's pick. "keep" returns at once and does not touch the port (no FRY+DISPLAY line, no stream locks, no restart
 * of the board); any other pick sends exactly FRY+DISPLAY=<name> through applyDisplayPreset.
 */
export const applyScreenChoice = async (
  port: SerialPort,
  choice: ScreenChoice,
  opts: { timeoutMs?: number } = {},
): Promise<ChoiceResult> => {
  if (choice === KEEP_CURRENT) {
    return { ok: true, name: KEEP_CURRENT, sent: false };
  }
  const res = await applyDisplayPreset(port, choice, opts);
  return res.ok ? { ok: true, name: res.name, sent: true } : res;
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
