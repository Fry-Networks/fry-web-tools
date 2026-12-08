/**
 * Lower-case hex SHA-256 of `data`.
 */
export const sha256Hex = async (data: BufferSource): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Throws unless the downloaded bytes of a manifest part are the file the manifest names.
 *
 * Fry manifests carry `sha256` on every part. Without this check the page writes whatever the part URL returned: the manifest
 * and its parts are fetched separately with default HTTP caching, so a cached manifest from one deploy and a part from
 * another would be written as if they belonged together. A part that carries a hash is verified and refused on any
 * difference; a hash that is not 64 hex digits, or a browser with no SubtleCrypto to check it, refuses too (a check that
 * cannot run fails closed). A part with no `sha256` at all (an upstream-style manifest) is not checked.
 */
export const verifyPart = async (
  part: { path: string; sha256?: unknown },
  data: BufferSource,
): Promise<void> => {
  if (part.sha256 === undefined) return;
  const want = typeof part.sha256 === "string" ? part.sha256.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(want))
    throw new Error(
      `The manifest's sha256 for ${part.path} is not a SHA-256 digest: nothing was written.`,
    );
  if (!globalThis.crypto?.subtle)
    throw new Error(
      `This browser cannot check ${part.path} against the manifest's sha256: nothing was written.`,
    );
  const got = await sha256Hex(data);
  if (got !== want)
    throw new Error(
      `Downloaded firmware ${part.path} does not match the sha256 in the manifest (got ${got.slice(0, 12)}, expected ${want.slice(0, 12)}): nothing was written.`,
    );
};
