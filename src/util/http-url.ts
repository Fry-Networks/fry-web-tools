/**
 * `url` when it is an absolute http: or https: URL, else undefined.
 *
 * A board reports its next URL over Improv, and the dialog puts it into an
 * `href` that opens in a new tab. A `javascript:` or `data:` URL there would run
 * in this page's origin, which holds the Web Serial grants, so only a web
 * address is ever linked.
 */
export const httpUrl = (url: unknown): string | undefined => {
  if (typeof url !== "string") return undefined;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
};
