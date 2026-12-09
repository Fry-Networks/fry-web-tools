# ESP Web Tools

## Fry Networks fork

This is the Fry Networks fork of [esphome/esp-web-tools](https://github.com/esphome/esp-web-tools) (Apache-2.0, copyright the ESPHome authors, see `LICENSE` and `NOTICE`). It keeps the upstream install flow and adds:

- **RP2040 / RP2350 (Pico W, Pico 2 W)** through WebUSB PICOBOOT, with a `showDirectoryPicker` UF2 copy as fallback. A Pico running firmware is put into BOOTSEL with the 1200-baud touch, then the dialog shows a "Connect Pico (BOOTSEL)" button (its own click opens the WebUSB picker) and, if WebUSB is missing or the picker is cancelled, a UF2 copy button. Manifest `chipFamily`: `RP2040`, `RP2350`; parts are a `.uf2` (offset 0) or a raw `.bin` at `0x10000000`.
- **BK7231N** through the WebSerial BootROM UART protocol (link check, chip id, baud switch, 4 KiB erase/write with CRC check, reboot). Manifest `chipFamily`: `BK7231N`; the part is the raw app image (for example `.rbl`) at offset `0x11000`. Offsets below `0x11000` (bootloader) and `.uf2` parts are rejected; backups can still read the whole flash. The flash size is read from the flash id only (512 KiB to 16 MiB, power of two); an asserted size (harness `--flash-size`) must match it, and every part is range- and alignment-checked against it before the first erase. All offsets and lengths must be safe integers inside the flash (`offset + length <= flash size`, no 32-bit wraparound). The BK probe only runs after the Espressif ROM sync has failed AND the manifest has a BK7231N build. That is not proof the device is not Espressif: an Espressif board whose ROM sync fails (wrong boot mode, bad cable, busy port) can still receive the BK link-check frames and the RTS/DTR reset pulses. Nothing is erased or written unless the BK chip id answers as 0x7231c. Pico UF2 blocks with the NOT_MAIN_FLASH flag, or targets outside the chip's flash window (2 MiB RP2040, 4 MiB RP2350), and raw `.bin` parts beyond that window are refused before the first erase.
- **Screen preset chooser**: when the manifest has a `"screen_presets": {"<chipFamily>": ["none","oled","cyd",...]}` entry for the installed ESP32 or ESP32-S3, the install ends with a "Select your screen" step. It starts on a preselected first option, "Keep current screen setting", which sends nothing (a stored screen on the board stays; Skip is the same), followed by exactly the manifest's list ("none" is labelled "No screen (OLED auto-detect only)"); any other pick sends `FRY+DISPLAY=<name>` over USB serial and replaces the board's stored screen. No entry, no chooser.
- **Per-build version**: a build may carry its own `"version"` (a chip held back at an older release inside a manifest whose top-level `version` is newer). For a device whose Improv chip family matches that build, the "update to <name> <version>" prompt names the build's version and the same-version check compares with it (an ESP8266 already on the version its build installs gets no Install/Update item; no-downgrade rule below). A device that does not answer Improv has no known chip when the confirm text is written (esptool only reports it later, and the part is chosen from that), so the text names the manifest's version and every chip that gets another one, e.g. "install Fry Firmware 0.4.34 (ESP8266: 0.3.3)", never one version that part may not carry. Builds without `"version"` use the manifest's. ESP Web Tools ignores the field.
- **No downgrade by accident**: when a board that runs this firmware reports a version NEWER than the one the manifest would install on it (semantic-version compare, any chip: one leading "v" is tolerated, a prerelease is below its release, build metadata is ignored), the dashboard has no Install, Update or Erase User Data item, only a line saying so ("This page installs 0.4.34" or, for a chip held at its own build version, "This page holds ESP8266 at 0.3.3", then "Your board runs 0.4.35, which is newer, so nothing is offered."). A page that serves release X while boards already run X+1 therefore never writes X over them. A board on the same version gets no Update item (upstream behaviour). A manifest that installs an older release on purpose (a dedicated "previous release" button) says so with `"allow_downgrade": true`; its dialog then offers "Downgrade to <version>", asks "Do you want to downgrade to ...?", says the version is OLDER than the one the board runs, and its confirm button says Downgrade. Only the literal `true` counts. ESP Web Tools ignores the field. A board that answered Improv with a chip the manifest has no build for gets no Install/Update item either, only "This button has no firmware for <chip>".
- **A version it cannot read fails closed**: a board that reports a version that is not a semantic version ("garbage", "fry-0.4.36", "0.4"), or none at all (an Improv answer with fewer than four strings), is shown as "(version unknown)" and gets no Install, Update or Erase User Data item, only "This page cannot tell which version your board runs ..." (a manifest whose own version is not a semantic version does the same for every board). A board whose version text equals the one the manifest installs is still "up to date". A board that does not answer Improv inside the dialog's 1.5 s window (a late answer is ignored) gets the plain Install, with a "Version not reported" line on the dashboard and the same sentence on the confirm page: the page cannot check that the board does not run something newer, and Install replaces whatever is on it.
- **Web addresses only in links**: the "Visit Device" item for the address a board reports over Improv (its next URL, else the first address of its network state) is shown only for an absolute http: or https: URL; a javascript: or data: URL is dropped. The same holds for the manifest's `funding_url` ("Fund Development").
- **The board is asked again before anything is written**: the dashboard, and every guard on it (no downgrade, "same version", the chip's build), is built once, from the board that answered when the dialog opened. When you press Install, Update or Erase User Data the dialog asks the board once more (firmware name, version, chip). If the answer differs, or there is none, or the board answered twice with different answers, it goes back to the dashboard with a "The board changed" line, rebuilt for the board that answers now, and writes nothing. `flash.ts` also refuses to write when the chip esptool finds is not the chip the Improv answer named (an error state `board_changed`, the port released first). A late answer (after the 1.5 s window) is still ignored, as documented above.
- **Names and chips are not guessed**: the "is this Fry firmware" test ignores case and surrounding spaces ("fry firmware", "Fry Firmware "); a board that names no chip (fewer than three strings, or an empty one) is "version unknown" like a board with no usable version, because the chip decides which build would be written; two device-info answers that disagree in firmware, version or chip make the version unknown.
- **Parts are checked against the manifest**: a part may carry `"sha256"` (64 hex digits). The browser hashes the downloaded bytes (`crypto.subtle.digest`) before anything is written to the board and refuses the install on a mismatch, on a value that is not a digest, or when the browser has no SubtleCrypto (a check that cannot run fails closed). A part without `sha256` (an upstream-style manifest) is written as before. This covers the ESP parts, the Pico UF2 parts (serial and drive-copy flows) and the Beken parts.
- **Chooser after an erase**: when the install that just finished ERASED the board ("Erase device" ticked, or Erase User Data), the stored screen is gone, so the chooser does not offer "Keep current screen setting": it lists only the manifest's presets, none selected, and Apply stays disabled until one is picked (Skip sends nothing).
- **Auto-update**: Dependabot (weekly, grouped), `upstream-sync.yml` (weekly merge of upstream `main` into a `sync/upstream-<date>` PR; a read-only `test` job runs npm ci/test/build, a separate `publish` job holds the write token and pushes the same tree) and `fry-ci.yml`. Upstream's publish, release and Pages workflows are guarded to run only in `esphome/esp-web-tools`. A sync that finds new upstream commits and no open sync PR ends in a PR (a failure before the PR exists, such as a rejected push, is a red run and opens nothing), and the run is red whenever that PR needs a human: a merge whose npm ci/test/build fails opens as a draft titled `[tests failing]`, a conflicting merge as a draft with a `CONFLICTS.md` note. A sync PR (head `sync/upstream-*`, base `main`) that is still open while upstream is ahead turns the run red (and opens nothing new). Merge sync PRs with a merge commit, not squash or rebase: a squash drops upstream's commits from main's history and the next sync sees them as new. The sync never changes `.github/workflows` (its token cannot push those files); upstream's changes to them are listed in the PR body (conflict PRs too). Every `gh` call is pinned to this repository with `GH_REPO`. The merge script is covered by `test/sync-merge.test.ts`, the workflow by `test/sync-workflow.test.ts`.

The new code lives in `src/flashers/`; upstream files only carry small hooks (`src/const.ts`, `src/flash.ts`, `src/install-dialog.ts`).

### Linux and WebUSB

Chrome needs permission to open the Pico in BOOTSEL mode (`2e8a:0003` RP2040, `2e8a:000f` RP2350). Install the udev rules that ship with picotool (`99-picotool.rules`), or add a rule such as `SUBSYSTEM=="usb", ATTRS{idVendor}=="2e8a", ATTRS{idProduct}=="0003|000f", TAG+="uaccess"`, then run `sudo udevadm control --reload-rules && sudo udevadm trigger`. Chrome on Linux can reach the Pico's normal serial port without extra rules only when your user is in the `dialout` (or `uucp`) group.

Allow flashing ESPHome or other ESP-based firmwares via the browser. Will automatically detect the board type and select a supported firmware. [See website for full documentation.](https://esphome.github.io/esp-web-tools/)

```html
<esp-web-install-button
  manifest="firmware_esphome/manifest.json"
></esp-web-install-button>
```

Example manifest:

The optional `serialType` field (`"cdc"` or `"uart"`) lets you ship separate firmware variants for chips that support both native USB CDC (built-in USB) and external USB-to-UART bridges. The correct variant is selected automatically based on the detected connection. Builds without a `serialType` are used as a fallback for any connection type.

```json
{
  "name": "ESPHome",
  "version": "2021.10.3",
  "home_assistant_domain": "esphome",
  "funding_url": "https://esphome.io/guides/supporters.html",
  "builds": [
    {
      "chipFamily": "ESP32",
      "parts": [
        { "path": "bootloader_dout_40m.bin", "offset": 4096 },
        { "path": "partitions.bin", "offset": 32768 },
        { "path": "boot_app0.bin", "offset": 57344 },
        { "path": "esp32.bin", "offset": 65536 }
      ]
    },
    {
      "chipFamily": "ESP32-C3",
      "parts": [
        { "path": "bootloader_dout_40m.bin", "offset": 0 },
        { "path": "partitions.bin", "offset": 32768 },
        { "path": "boot_app0.bin", "offset": 57344 },
        { "path": "esp32-c3.bin", "offset": 65536 }
      ]
    },
    {
      "chipFamily": "ESP32-S2",
      "parts": [
        { "path": "bootloader_dout_40m.bin", "offset": 4096 },
        { "path": "partitions.bin", "offset": 32768 },
        { "path": "boot_app0.bin", "offset": 57344 },
        { "path": "esp32-s2.bin", "offset": 65536 }
      ]
    },
    {
      "chipFamily": "ESP32-S3",
      "serialType": "uart",
      "parts": [
        { "path": "bootloader_dout_40m.bin", "offset": 4096 },
        { "path": "partitions.bin", "offset": 32768 },
        { "path": "boot_app0.bin", "offset": 57344 },
        { "path": "esp32-s3.bin", "offset": 65536 }
      ]
    },
    {
      "chipFamily": "ESP32-S3",
      "serialType": "cdc",
      "parts": [
        { "path": "bootloader_dout_40m.bin", "offset": 4096 },
        { "path": "partitions.bin", "offset": 32768 },
        { "path": "boot_app0.bin", "offset": 57344 },
        { "path": "esp32-s3-cdc.bin", "offset": 65536 }
      ]
    },
    {
      "chipFamily": "ESP8266",
      "parts": [
        { "path": "esp8266.bin", "offset": 0 }
      ]
    }
  ]
}
```

### Manifest fields

Top-level fields:

| Field                          | Required | Description                                                                                                                       |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `name`                         | Required | Name of the firmware. Shown in the install dialog and compared with the firmware name reported by the device (via Improv Serial). |
| `version`                      | Required | Version of the firmware. The only version field: it applies to all builds, builds have no version of their own.                   |
| `builds`                       | Required | List of builds, at least one. See the build fields below.                                                                         |
| `home_assistant_domain`        | Optional | Home Assistant integration domain. If present, the user is linked to add the device to Home Assistant.                            |
| `funding_url`                  | Optional | Link to a page explaining how users can fund development.                                                                         |
| `new_install_prompt_erase`     | Optional | Set to true to let the user choose whether to erase all data on a new installation.                                               |
| `new_install_improv_wait_time` | Optional | Seconds to wait for an Improv Serial response after first install. Defaults to 10, 0 disables detection.                          |
| `summary`                      | Optional | OTA release notes for every build. Read by device firmware, ignored by ESP Web Tools.                                             |
| `release_url`                  | Optional | OTA release page for every build. Read by device firmware, ignored by ESP Web Tools.                                              |
| `$schema`                      | Optional | URL of the JSON Schema, for editor validation. Ignored by ESP Web Tools.                                                          |

Each entry in `builds`:

| Field        | Required | Description                                                                                              |
| ------------ | -------- | -------------------------------------------------------------------------------------------------------- |
| `chipFamily` | Required | Chip family of the build, for example ESP32-S3. Selected automatically based on the connected device.    |
| `parts`      | Required | Files to write to the flash. See the part fields below.                                                  |
| `serialType` | Optional | cdc (native USB) or uart (USB-to-UART bridge). Builds without it are a fallback for any connection type. |
| `ota`        | Optional | OTA firmware for this build. Read by device firmware, ignored by ESP Web Tools.                          |

Each entry in `parts`:

| Field    | Required | Description                                                                      |
| -------- | -------- | -------------------------------------------------------------------------------- |
| `path`   | Required | Path or URL of the file, relative to the path of the manifest.                   |
| `offset` | Required | Offset in bytes on the flash where the file is written (a non-negative integer). |

The `ota` object of a build (see [OTA updates](#ota-updates)):

| Field         | Required | Description                                                    |
| ------------- | -------- | -------------------------------------------------------------- |
| `path`        | Required | URL or path of the OTA firmware binary.                        |
| `md5`         | Required | MD5 hex digest (32 hex characters) of the OTA firmware binary. |
| `summary`     | Optional | Release notes. Overrides the top-level summary.                |
| `release_url` | Optional | Link to the release page. Overrides the top-level release_url. |

`version` only exists at the top level of the manifest. A build is selected by its `chipFamily` (and `serialType` if set), so a build cannot carry its own version. To offer two variants of the firmware for the same chip, for example a standard and an enhanced one, publish a separate manifest for each and give each its own install button.

A JSON Schema for the manifest is published at <https://esphome.github.io/esp-web-tools/manifest.schema.json>. Reference it with a `$schema` key to get validation and autocomplete in editors that support JSON Schema:

```json
{
  "$schema": "https://esphome.github.io/esp-web-tools/manifest.schema.json",
  "name": "My Firmware",
  "version": "1.0.0",
  "builds": [
    {
      "chipFamily": "ESP32",
      "parts": [{ "path": "esp32.bin", "offset": 0 }]
    }
  ]
}
```

### OTA updates

The manifest can also describe over-the-air (OTA) updates, so a device that is already installed can check the same manifest for a newer `version` and update itself. ESP Web Tools ignores these fields. They are for the firmware on the device, and any firmware can read them. ESPHome's [`http_request` update platform](https://esphome.io/components/update/http_request/) is one implementation.

```json
{
  "name": "My Firmware",
  "version": "1.2.0",
  "summary": "Bug fixes and a new sensor.",
  "release_url": "https://example.com/releases/1.2.0",
  "builds": [
    {
      "chipFamily": "ESP32",
      "parts": [{ "path": "esp32.factory.bin", "offset": 0 }],
      "ota": {
        "path": "esp32.ota.bin",
        "md5": "0123456789abcdef0123456789abcdef"
      }
    },
    {
      "chipFamily": "ESP32-C3",
      "parts": [{ "path": "esp32-c3.factory.bin", "offset": 0 }],
      "ota": {
        "path": "esp32-c3.ota.bin",
        "md5": "fedcba9876543210fedcba9876543210"
      }
    }
  ]
}
```

- `ota` (per build, optional): the OTA firmware for that build. A device updating over the air uses the build matching its chip, so that build needs an `ota` block. Builds without it still work for browser installs.
  - `path` (required): URL or path of the OTA firmware binary. A full `http(s)` URL is used as-is, a leading `/` is relative to the manifest's host, otherwise it is relative to the manifest's directory.
  - `md5` (required): MD5 hex digest of that binary.
  - `summary` (optional): release notes.
  - `release_url` (optional): link to the release page.
- `summary` and `release_url` (top level, optional): set once for every build, so a manifest with many chips does not repeat the release notes. A value inside a build's `ota` block overrides the top-level one. Firmware that predates the top-level form only reads `ota.summary` and `ota.release_url`, so it will not show the notes if they are only at the top level (the update itself still works). ESPHome reads the top-level form from 2026.12.0.

## Development

Run `script/develop`. This starts a server. Open it on http://localhost:5001.

The website is `index.html` and `404.html` with the assets in `static`.
`script/build_website` renders them into `website/dist`, which is what GitHub
Pages serves. That build is also where the analytics snippet in
`website/plausible-analytics.html` gets inlined, so it is not part of the pages
you see while developing.

[![ESPHome - A project from the Open Home Foundation](https://www.openhomefoundation.org/badges/esphome.png)](https://www.openhomefoundation.org/)
