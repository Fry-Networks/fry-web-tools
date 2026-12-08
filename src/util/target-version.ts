import type { Manifest } from "../const.js";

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
  manifest: Pick<Manifest, "version" | "builds">,
  chipFamily?: string,
): string => {
  if (!chipFamily || !Array.isArray(manifest.builds)) return manifest.version;
  const own = manifest.builds.find((b) => b.chipFamily === chipFamily)?.version;
  return typeof own === "string" && own !== "" ? own : manifest.version;
};
