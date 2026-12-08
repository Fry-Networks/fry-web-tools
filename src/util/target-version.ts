import type { Manifest } from "../const.js";

type VersionedManifest = Pick<Manifest, "version" | "builds">;

/**
 * The build's own `version`, when the manifest labels one (a non-empty string),
 * else undefined. Only the first build of a chip family is looked at:
 * flash.ts prefers a build whose `serialType` matches the port, then one
 * without; no Fry manifest has `serialType` builds, so the two agree today.
 */
const ownVersion = (
  manifest: VersionedManifest,
  chipFamily?: string,
): string | undefined => {
  if (!chipFamily || !Array.isArray(manifest.builds)) return undefined;
  const own = manifest.builds.find((b) => b.chipFamily === chipFamily)?.version;
  return typeof own === "string" && own !== "" ? own : undefined;
};

/**
 * The version this manifest installs on a device of `chipFamily`: that chip's
 * build `version` when the manifest labels one (a chip held back at an older
 * release inside a manifest that carries a newer one for the other chips),
 * else the manifest's own `version`.
 *
 * The update prompt and the same-version check use it, so the dialog never
 * says "update to <manifest version>" while the part it writes is older.
 */
export const targetVersion = (
  manifest: VersionedManifest,
  chipFamily?: string,
): string => ownVersion(manifest, chipFamily) ?? manifest.version;

/**
 * The version to print in the confirm text. For a device whose chip family is
 * known it is `targetVersion`. When the chip is not known yet (the device did
 * not answer Improv: a blank board, or firmware without Improv) the part is
 * only chosen later, from what esptool reports, so the text must not name one
 * version for every chip: it names the manifest's version and, in brackets,
 * every chip that gets another one ("0.4.34 (ESP8266: 0.3.3)"). A manifest
 * whose builds all agree prints just its version.
 */
export const versionLabel = (
  manifest: VersionedManifest,
  chipFamily?: string,
): string => {
  if (chipFamily) return targetVersion(manifest, chipFamily);
  if (!Array.isArray(manifest.builds)) return manifest.version;
  const others = new Map<string, string>();
  for (const b of manifest.builds) {
    const own = ownVersion(manifest, b.chipFamily);
    if (
      own !== undefined &&
      own !== manifest.version &&
      !others.has(b.chipFamily)
    )
      others.set(b.chipFamily, own);
  }
  return others.size
    ? `${manifest.version} (${[...others].map(([c, v]) => `${c}: ${v}`).join(", ")})`
    : manifest.version;
};

/** A parsed semantic version (semver.org 2.0.0 precedence rules); build metadata is accepted and ignored. */
interface Semver {
  core: [string, string, string];
  pre: string[];
}

// semver.org's own regular expression, plus one tolerated leading "v" or "V"
// (the usual way a version is tagged). No other prefix, no fewer than three
// numbers, no leading zeros: anything else is not a version this page can order.
const SEMVER =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/** The version as a semantic version, or undefined for anything that is not a string holding one (a board may answer with anything). */
const parseVersion = (v: unknown): Semver | undefined => {
  const m = typeof v === "string" ? SEMVER.exec(v) : null;
  return m
    ? { core: [m[1], m[2], m[3]], pre: m[4] ? m[4].split(".") : [] }
    : undefined;
};

// Digit strings without leading zeros: a longer one is bigger, equal lengths compare as text (no Number precision limits).
const compareNumeric = (a: string, b: string): number =>
  a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0;

const isNumeric = (id: string) => /^\d+$/.test(id);

/** Semver precedence: negative, 0, positive. A prerelease is below its release; numeric identifiers are below alphanumeric ones. */
const compareSemver = (x: Semver, y: Semver): number => {
  for (let i = 0; i < 3; i++) {
    const d = compareNumeric(x.core[i], y.core[i]);
    if (d !== 0) return d;
  }
  if (x.pre.length === 0 || y.pre.length === 0)
    return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const a = x.pre[i];
    const b = y.pre[i];
    const d =
      isNumeric(a) && isNumeric(b)
        ? compareNumeric(a, b)
        : isNumeric(a)
          ? -1
          : isNumeric(b)
            ? 1
            : a < b
              ? -1
              : a > b
                ? 1
                : 0;
    if (d !== 0) return d;
  }
  return x.pre.length - y.pre.length;
};

/**
 * `a` is a higher semantic version than `b` ("0.4.34" > "0.3.3", "0.4.35" >
 * "0.4.35-rc1"). Anything that is not a semantic version (a missing or
 * non-string value, "garbage", "0.4", "fry-0.4.36") is never "newer": callers
 * that must not guess ask `isVersionUnknown` first.
 */
export const isNewerVersion = (a: unknown, b: unknown): boolean => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  return !!x && !!y && compareSemver(x, y) > 0;
};

/**
 * The board named no chip (a missing or empty string): which build this page would write, and so which version it would
 * install, depends on the chip, so the guard has nothing to compare.
 */
export const isChipUnknown = (chipFamily: unknown): boolean =>
  typeof chipFamily !== "string" || chipFamily === "";

/**
 * The board's answer and the version this manifest installs on it cannot be
 * ordered (one is not a semantic version, or the board sent no version at
 * all, or no chip: a manifest may hold one chip at an older release), so the
 * page cannot say whether installing would be a downgrade. The dialog then
 * offers nothing and says so: a guard that cannot read its input fails
 * closed.
 */
export const isVersionUnknown = (
  manifest: VersionedManifest,
  chipFamily: string | undefined,
  deviceVersion: unknown,
): boolean =>
  isChipUnknown(chipFamily) ||
  !parseVersion(deviceVersion) ||
  !parseVersion(targetVersion(manifest, chipFamily));

/**
 * The firmware name a board reported is the manifest's name. Compared after trimming and ignoring case: a board that says
 * "fry firmware" or "Fry Firmware " is still Fry firmware, and treating it as another firmware would switch every guard off
 * (another firmware gets the plain Install over whatever it runs).
 */
export const isSameFirmwareName = (
  reported: unknown,
  manifestName: unknown,
): boolean =>
  typeof reported === "string" &&
  typeof manifestName === "string" &&
  reported.trim() !== "" &&
  reported.trim().toLowerCase() === manifestName.trim().toLowerCase();

/**
 * The manifest labels this chip's build with a version of its own that differs
 * from the manifest's: the chip is "held" below the others. Only the wording
 * of the no-downgrade notice depends on it ("This page holds ESP8266 at
 * 0.3.3" versus "This page installs ...").
 */
export const isHeldBuild = (
  manifest: VersionedManifest,
  chipFamily: string | undefined,
): boolean => {
  const own = ownVersion(manifest, chipFamily);
  return own !== undefined && own !== manifest.version;
};

/**
 * What this manifest installs on a device of `chipFamily` is OLDER than what
 * the device already runs (semantic-version compare, any chip). Installing it
 * would be a downgrade. It happens on purpose-built "previous release"
 * manifests, and by accident whenever a page serves release X while boards
 * already run X+1 (the flasher is moved only after the OTA canary).
 */
export const isTargetBelowDevice = (
  manifest: VersionedManifest,
  chipFamily: string | undefined,
  deviceVersion: unknown,
): boolean =>
  isNewerVersion(deviceVersion, targetVersion(manifest, chipFamily));

/**
 * The manifest says, on purpose, that it installs an OLDER release than the
 * one a board may run (`allow_downgrade: true`: the dedicated "previous
 * release" button, the way back). Nothing else in a manifest can say it, so a
 * page that merely lags behind a newer board never downgrades it.
 */
export const allowsDowngrade = (manifest: { allow_downgrade?: unknown }) =>
  manifest.allow_downgrade === true;

/**
 * The manifest has a build for this chip family. An unknown chip, or a
 * `builds` list that is not an array (nothing to say), counts as "yes":
 * the dialog leaves those to flash.ts, exactly as upstream does.
 */
export const hasBuildFor = (
  manifest: VersionedManifest,
  chipFamily: string | undefined,
): boolean =>
  !chipFamily ||
  !Array.isArray(manifest.builds) ||
  manifest.builds.some((b) => b.chipFamily === chipFamily);
