import { describe, expect, it } from "vitest";
import { httpUrl } from "../src/util/http-url";

describe("httpUrl (a board-reported URL is linked only when it is a web address)", () => {
  it.each([
    "http://fry-test.local/",
    "https://fry-test.local/setup?x=1#top",
    "HTTP://FRY.LOCAL",
    "http://192.168.1.50:8080/",
    "http://[fe80::1]/",
  ])("keeps %s as it is", (url) => {
    expect(httpUrl(url)).toBe(url);
  });

  it.each([
    "javascript:window.__xss=1",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "ftp://fry.local/",
    "blob:https://fry.local/uuid",
    "mailto:a@b.c",
    "//evil.example/x",
    "/relative/path",
    "fry.local/setup",
    "not a url",
    "",
  ])("drops %j", (url) => {
    expect(httpUrl(url)).toBeUndefined();
  });

  it("drops anything that is not a string", () => {
    const readsAsUrl = { toString: () => "https://x/" };
    for (const v of [
      undefined,
      null,
      5,
      {},
      [],
      true,
      () => "https://x/",
      ["https://x/"],
      readsAsUrl,
    ]) {
      expect(httpUrl(v)).toBeUndefined();
    }
  });
});
