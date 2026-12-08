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

const parts = (v: string): number[] | undefined => {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(v.trim());
  return m ? m[1].split(".").map(Number) : undefined;
};

/** `a` is a higher dotted-numeric version than `b` ("0.4.34" > "0.3.3"). Anything that does not parse is never "newer". */
export const isNewerVersion = (a: string, b: string): boolean => {
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
};

/**
 * The manifest holds this chip below its own version (the build's `version`
 * differs from the manifest's) and the device already runs something newer:
 * installing the held part would be a downgrade nobody asked for, so the
 * dialog offers nothing. A manifest that is itself at that older version (the
 * dedicated "previous release" button) holds nothing and still offers it.
 */
export const isHeldBelowDevice = (
  manifest: VersionedManifest,
  chipFamily: string | undefined,
  deviceVersion: string,
): boolean => {
  const own = ownVersion(manifest, chipFamily);
  return (
    own !== undefined &&
    own !== manifest.version &&
    isNewerVersion(deviceVersion, own)
  );
};
