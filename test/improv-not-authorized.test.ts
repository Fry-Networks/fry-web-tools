import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  IMPROV_ERROR_NOT_AUTHORIZED,
  formatImprovWifiError,
} from "../src/util/improv-error";

describe("Improv provisioning error 0x04 (NotAuthorized) mapping", () => {
  it("maps Error::NotAuthorized (0x04) to 'Enter your FEM- key first'", () => {
    expect(IMPROV_ERROR_NOT_AUTHORIZED).toBe(0x04);
    expect(formatImprovWifiError(IMPROV_ERROR_NOT_AUTHORIZED)).toBe(
      "Enter your FEM- key first",
    );
  });

  it("preserves existing Improv error strings and unknown fallback", () => {
    expect(formatImprovWifiError(0x03)).toBe("Unable to connect");
    expect(formatImprovWifiError(0xfe)).toBe("Timeout");
    expect(formatImprovWifiError(0x00)).toBeUndefined();
    expect(formatImprovWifiError(0x02)).toBeUndefined();
    expect(formatImprovWifiError(0xff)).toBe("Unknown error (255)");
  });

  it("wires formatImprovWifiError into EwtInstallDialog._renderProvision()", () => {
    const src = readFileSync(
      path.resolve(__dirname, "../src/install-dialog.ts"),
      "utf8",
    );
    expect(src).toContain("formatImprovWifiError(this._client!.error)");
    expect(src).toContain('<p class="error">${error}</p>');
  });
});
