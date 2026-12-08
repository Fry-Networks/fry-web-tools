export interface Logger {
  log(msg: string, ...args: any[]): void;
  error(msg: string, ...args: any[]): void;
  debug(msg: string, ...args: any[]): void;
}

/**
 * OTA firmware info for a build. Read by firmware that updates itself over
 * the air from the manifest (for example ESPHome's http_request update
 * platform). ESP Web Tools ignores it.
 */
export interface OtaInfo {
  /** URL or path of the OTA firmware binary, resolved like part paths. */
  path: string;
  /** MD5 hex digest of the OTA firmware binary. */
  md5: string;
  /** Release notes. Overrides the top-level `summary`. */
  summary?: string;
  /** Link to the release page. Overrides the top-level `release_url`. */
  release_url?: string;
}

export interface Build {
  chipFamily:
    | "ESP32"
    | "ESP32-C2"
    | "ESP32-C3"
    | "ESP32-C5"
    | "ESP32-C6"
    | "ESP32-C61"
    | "ESP32-H2"
    | "ESP32-P4"
    | "ESP32-S2"
    | "ESP32-S3"
    | "ESP8266"
    // Fry fork: non-Espressif families, see src/flashers/
    | "RP2040"
    | "RP2350"
    | "BK7231N";
  parts: {
    path: string;
    offset: number;
    /**
     * Fry fork: the SHA-256 of the file, as 64 hex digits. The browser checks every downloaded part against it before anything is
     * written (src/util/part-hash.ts); a part without one is written as upstream does.
     */
    sha256?: string;
  }[];
  serialType?: "cdc" | "uart";
  /**
   * Fry fork: the version of THIS build when it is not the manifest's (a chip
   * held back at an older release). The update prompt and the same-version
   * check use it for a device of this chip family; see util/target-version.ts.
   */
  version?: string;
  /** Used by firmware for OTA updates, ignored by ESP Web Tools. */
  ota?: OtaInfo;
}

export interface Manifest {
  name: string;
  version: string;
  home_assistant_domain?: string;
  funding_url?: string;
  /** OTA release notes for every build. A build's `ota.summary` wins. */
  summary?: string;
  /** OTA release page for every build. A build's `ota.release_url` wins. */
  release_url?: string;
  /** @deprecated use `new_install_prompt_erase` instead */
  new_install_skip_erase?: boolean;
  new_install_prompt_erase?: boolean;
  /* Time to wait to detect Improv Wi-Fi. Set to 0 to disable. */
  new_install_improv_wait_time?: number;
  /** Fry fork: per chip family, the screen presets the chooser offers. The chooser appears only for chips with an entry. */
  screen_presets?: Record<string, string[]>;
  /**
   * Fry fork: this manifest installs an OLDER release than a board may run, on purpose (a dedicated "previous release" button).
   * The install dialog then offers "Downgrade to <version>" to a board on a newer version. Without it (the default) a board
   * newer than the version the manifest installs is offered nothing.
   */
  allow_downgrade?: boolean;
  builds: Build[];
}

export interface BaseFlashState {
  state: FlashStateType;
  message: string;
  manifest?: Manifest;
  build?: Build;
  chipFamily?: Build["chipFamily"] | "Unknown Chip";
}

export interface InitializingState extends BaseFlashState {
  state: FlashStateType.INITIALIZING;
  details: { done: boolean };
}

export interface PreparingState extends BaseFlashState {
  state: FlashStateType.PREPARING;
  details: { done: boolean };
}

export interface ErasingState extends BaseFlashState {
  state: FlashStateType.ERASING;
  details: { done: boolean };
}

export interface WritingState extends BaseFlashState {
  state: FlashStateType.WRITING;
  details: { bytesTotal: number; bytesWritten: number; percentage: number };
}

export interface FinishedState extends BaseFlashState {
  state: FlashStateType.FINISHED;
}

export interface ErrorState extends BaseFlashState {
  state: FlashStateType.ERROR;
  details: { error: FlashError; details: string | Error };
}

export type FlashState =
  | InitializingState
  | PreparingState
  | ErasingState
  | WritingState
  | FinishedState
  | ErrorState;

export const enum FlashStateType {
  INITIALIZING = "initializing",
  PREPARING = "preparing",
  ERASING = "erasing",
  WRITING = "writing",
  FINISHED = "finished",
  ERROR = "error",
}

export const enum FlashError {
  FAILED_INITIALIZING = "failed_initialize",
  FAILED_MANIFEST_FETCH = "fetch_manifest_failed",
  NOT_SUPPORTED = "not_supported",
  FAILED_FIRMWARE_DOWNLOAD = "failed_firmware_download",
  WRITE_FAILED = "write_failed",
  // Fry fork: the board at the port is not the one the dialog was built from (src/flash.ts compares the chip esptool finds).
  BOARD_CHANGED = "board_changed",
}

declare global {
  interface HTMLElementEventMap {
    "state-changed": CustomEvent<FlashState>;
  }
}
