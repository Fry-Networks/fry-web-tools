import { LitElement, html, PropertyValues, css, TemplateResult } from "lit";
import { state } from "lit/decorators.js";
import { formatFirmwareTitle } from "./util/format-firmware-title";
import { httpUrl } from "./util/http-url";
import {
  allowsDowngrade,
  hasBuildFor,
  isChipUnknown,
  isHeldBuild,
  isSameFirmwareName,
  isTargetBelowDevice,
  isVersionUnknown,
  targetVersion,
  versionLabel,
} from "./util/target-version";
import { WatchedImprovSerial } from "./util/improv-watch";
import "./components/ew-text-button";
import "./components/ew-list";
import "./components/ew-list-item";
import "./components/ew-divider";
import "./components/ew-checkbox";
import "./components/ewt-console";
import "./components/ew-dialog";
import "./components/ew-icon-button";
import "./components/ew-filled-text-field";
import type { EwFilledTextField } from "./components/ew-filled-text-field";
import "./components/ew-filled-select";
import "./components/ew-select-option";
import "./pages/ewt-page-progress";
import "./pages/ewt-page-message";
import {
  closeIcon,
  listItemConsole,
  listItemEraseUserData,
  listItemFundDevelopment,
  listItemHomeAssistant,
  listItemInstallIcon,
  listItemVisitDevice,
  listItemWifi,
  lockIcon,
  lockOpenIcon,
  networkWifi1Bar,
  networkWifi2Bar,
  networkWifi3Bar,
  networkWifiFull,
} from "./components/svg";
import { Logger, Manifest, FlashStateType, FlashState } from "./const.js";
import { ImprovSerial, Ssid } from "@improv-wifi/serial-sdk/dist/serial";
import {
  ImprovSerialCurrentState,
  ImprovSerialErrorState,
  PortNotReady,
} from "@improv-wifi/serial-sdk/dist/const";
import { flash } from "./flash";
import { BootselChooser } from "./flashers/bootsel-chooser";
import {
  KEEP_CURRENT,
  ScreenChoice,
  applyScreenChoice,
  choiceLabel,
  choicesForChip,
  defaultChoice,
  presetsForChip,
} from "./flashers/display-preset";
import { ScreenWakeLock } from "./util/wake-lock";
import { textDownload } from "./util/file-download";
import { fireEvent } from "./util/fire-event";
import { sleep } from "./util/sleep";
import { downloadManifest } from "./util/manifest";
import { dialogStyles } from "./styles";
import { version } from "./version";
import type { EwFilledSelect } from "./components/ew-filled-select";

console.log(
  `ESP Web Tools ${version} by Open Home Foundation; https://esphome.github.io/esp-web-tools/`,
);

const ERROR_ICON = "⚠️";
const OK_ICON = "🎉";

// A device that just booted can come back from its first scan with no networks
// at all. Keep looking (the SDK scans every 3s, so this covers four scans)
// before giving up and showing the form, or we'd tell the user we found nothing
// while the device was still warming up.
const SCAN_GRACE_PERIOD = 9100;

/** Name of the network with the strongest signal, null if there are none. */
const strongestSsid = (ssids: Ssid[]): string | null =>
  ssids.length
    ? ssids.reduce((best, ssid) => (ssid.rssi > best.rssi ? ssid : best)).name
    : null;

const signalStrength = (
  rssi: number,
): { icon: TemplateResult; class: string } => {
  if (rssi >= -50) return { icon: networkWifiFull, class: "signal-excellent" };
  if (rssi >= -60) return { icon: networkWifi3Bar, class: "signal-good" };
  if (rssi >= -70) return { icon: networkWifi2Bar, class: "signal-fair" };
  return { icon: networkWifi1Bar, class: "signal-weak" };
};

// The chooser's lead-in. After an install that erased the board nothing is stored, so "keep" is not offered.
const SCREEN_INTRO_KEEP =
  "Which screen does this board have? The first option sends nothing: a board keeps the screen it already has stored (a new board has none, and then only looks for an I2C OLED on its default pins). Any other pick replaces the stored one.";
const SCREEN_INTRO_ERASED =
  "The board was erased, so it has no stored screen. Which screen does this board have? Pick one, or Skip: a board with none stored only looks for an I2C OLED on its default pins.";

// The board gave this page no version to compare (it did not answer Improv within the window, or Improv is off): an Install over it
// may replace a NEWER release, and the page has no way to know. Said where the Install is offered and again on the confirm page.
const NO_VERSION_NOTICE =
  "Your board did not say which version it runs (a blank board never does), so this page cannot check that it is not newer than this one. Install replaces whatever is on the board.";

export class EwtInstallDialog extends LitElement {
  public port!: SerialPort;

  public manifestPath!: string;

  public logger: Logger = console;

  public overrides?: {
    checkSameFirmware?: (
      manifest: Manifest,
      deviceImprov: ImprovSerial["info"],
    ) => boolean;
  };

  private _manifest!: Manifest;

  private _info?: ImprovSerial["info"];

  // null = NOT_SUPPORTED
  @state() private _client?: WatchedImprovSerial | null;

  // Fry fork: why the dashboard was shown again instead of installing (the board at the port is not the one it was built from).
  @state() private _boardChanged?: string;

  // Fry fork: in-flight re-entrancy lock while _confirmInstall awaits _boardChange() / port handoff.
  @state() private _confirming = false;

  @state() private _state:
    | "ERROR"
    | "DASHBOARD"
    | "PROVISION"
    | "INSTALL"
    | "ASK_ERASE"
    | "LOGS"
    | "SCREEN" = "DASHBOARD";

  // Fry fork: Pico BOOTSEL two-step (buttons) and the post-install reboot notice.
  @state() private _bootsel?: BootselChooser;
  @state() private _rebootNotice = false;

  // Fry fork: screen preset chooser shown after an ESP32/ESP32-S3 install.
  @state() private _screenChip?: string;
  @state() private _screenChoice: ScreenChoice = defaultChoice();
  @state() private _screenBusy = false;
  @state() private _screenMsg?: string;

  @state() private _installErase = false;
  @state() private _installConfirmed = false;
  @state() private _installState?: FlashState;

  @state() private _provisionForce = false;
  private _wasProvisioned = false;

  @state() private _error?: string;

  @state() private _busy = false;

  // undefined = not loaded
  // null = not available
  @state() private _ssids?: Ssid[] | null;

  // Name of Ssid. Null = other
  @state() private _selectedSsid: string | null = null;

  // Prefill for the "Network Name" box shown when "Join other" is selected.
  // Only read while rendering a `_selectedSsid` change, so it needs no @state.
  private _manualSsid = "";

  private _unsubSSIDs?: () => Promise<void>;

  private _scanGraceTimeout?: ReturnType<typeof setTimeout>;

  private _bodyOverflow: string | null = null;

  private _viewportListening = false;

  protected render() {
    if (!this.port) {
      return html``;
    }
    let heading: string | undefined;
    let content: TemplateResult;
    let allowClosing = false;

    // During installation phase we temporarily remove the client
    if (
      this._client === undefined &&
      this._state !== "INSTALL" &&
      this._state !== "LOGS" &&
      this._state !== "SCREEN"
    ) {
      if (this._error) {
        [heading, content] = this._renderError(this._error);
      } else {
        content = this._renderProgress("Connecting");
      }
    } else if (this._state === "INSTALL" && this._bootsel) {
      [heading, content] = this._renderBootsel(this._bootsel);
    } else if (this._state === "INSTALL") {
      [heading, content, allowClosing] = this._renderInstall();
    } else if (this._state === "SCREEN") {
      [heading, content] = this._renderScreen();
    } else if (this._state === "ASK_ERASE") {
      [heading, content] = this._renderAskErase();
    } else if (this._state === "ERROR") {
      [heading, content] = this._renderError(this._error!);
    } else if (this._state === "DASHBOARD") {
      [heading, content, allowClosing] = this._client
        ? this._renderDashboard()
        : this._renderDashboardNoImprov();
    } else if (this._state === "PROVISION") {
      [heading, content] = this._renderProvision();
    } else if (this._state === "LOGS") {
      [heading, content] = this._renderLogs();
    }

    return html`
      <ew-dialog
        open
        .heading=${heading!}
        @cancel=${this._preventDefault}
        @closed=${this._handleClose}
      >
        ${heading ? html`<div slot="headline">${heading}</div>` : ""}
        ${
          allowClosing
            ? html`
                <ew-icon-button slot="headline" @click=${this._closeDialog}>
                  ${closeIcon}
                </ew-icon-button>
              `
            : ""
        }
        ${content!}
      </ew-dialog>
    `;
  }

  _renderProgress(label: string | TemplateResult, progress?: number) {
    return html`
      <ewt-page-progress
        slot="content"
        .label=${label}
        .progress=${progress}
      ></ewt-page-progress>
    `;
  }

  _renderError(label: string): [string, TemplateResult] {
    const heading = "Error";
    const content = html`
      <ewt-page-message
        slot="content"
        .icon=${ERROR_ICON}
        .label=${label}
      ></ewt-page-message>
      <div slot="actions">
        <ew-text-button @click=${this._closeDialog}>Close</ew-text-button>
      </div>
    `;
    return [heading, content];
  }

  _renderDashboard(): [string, TemplateResult, boolean] {
    const heading = formatFirmwareTitle(this._manifest.name);
    let content: TemplateResult;
    let allowClosing = true;

    content = html`
      <div slot="content">
        <ew-list>
          <ew-list-item>
            <div slot="headline">Connected to ${this._info!.name}</div>
            <div slot="supporting-text">
              ${this._info!.firmware}&nbsp;${this._deviceVersionText}
              ${this._info!.chipFamily ? `(${this._info!.chipFamily})` : ""}
            </div>
          </ew-list-item>
          ${
            this._boardChanged
              ? html`
                  <ew-list-item>
                    <div slot="headline">The board changed</div>
                    <div slot="supporting-text">${this._boardChanged}</div>
                  </ew-list-item>
                `
              : ""
          }
          ${
            this._isVersionUnknown
              ? html`
                  <ew-list-item>
                    <div slot="headline">
                      This page cannot tell which version your board runs
                    </div>
                    <div slot="supporting-text">
                      ${
                        this._client?.conflict
                          ? html`Your board answered more than once, and the
                            answers disagree about what it is, so this page
                            cannot tell what it runs. Nothing is offered: it
                            could not tell whether that would be a downgrade.`
                          : html`Your board reported
                            ${
                              this._reportedVersion === undefined
                                ? "no version"
                                : `"${this._reportedVersion}"`
                            }${
                              isChipUnknown(this._info!.chipFamily)
                                ? " and did not say which chip it is"
                                : ""
                            },
                            which this page cannot compare with the
                            ${this._targetVersion} it installs here, so nothing
                            is offered: it could not tell whether that would be
                            a downgrade.`
                      }
                    </div>
                  </ew-list-item>
                `
              : ""
          }
          ${
            this._isNewerThanPage
              ? html`
                  <ew-list-item>
                    <div slot="headline">
                      ${
                        this._isHeldChip
                          ? html`This page holds ${this._info!.chipFamily} at
                            ${this._targetVersion}`
                          : html`This page installs ${this._targetVersion}`
                      }
                    </div>
                    <div slot="supporting-text">
                      Your board runs ${this._info!.version}, which is newer, so
                      nothing is offered.
                    </div>
                  </ew-list-item>
                `
              : ""
          }
          ${
            this._hasNoBuild
              ? html`
                  <ew-list-item>
                    <div slot="headline">
                      This button has no firmware for ${this._info!.chipFamily}
                    </div>
                    <div slot="supporting-text">
                      Try another Connect &amp; Flash button on this page.
                    </div>
                  </ew-list-item>
                `
              : ""
          }
          ${
            !this._isSameVersion &&
            !this._isNewerThanPage &&
            !this._hasNoBuild &&
            !this._isVersionUnknown
              ? html`
                  <ew-list-item
                    type="button"
                    @click=${() => {
                      if (this._isSameFirmware) {
                        this._startInstall(false);
                      } else if (this._manifest.new_install_prompt_erase) {
                        this._state = "ASK_ERASE";
                      } else {
                        this._startInstall(true);
                      }
                    }}
                  >
                    ${listItemInstallIcon}
                    <div slot="headline">
                      ${
                        this._isDowngrade
                          ? `Downgrade to ${this._targetVersion}`
                          : this._isSameFirmware
                            ? "Update"
                            : "Install"
                      }
                    </div>
                    ${
                      this._isDowngrade
                        ? html`<div slot="supporting-text">
                            ${this._targetVersion} is OLDER than the
                            ${this._info!.version} your board runs.
                          </div>`
                        : ""
                    }
                  </ew-list-item>
                `
              : ""
          }
          ${
            this._deviceUrl === undefined
              ? ""
              : html`
                  <ew-list-item
                    type="link"
                    href=${this._deviceUrl}
                    target="_blank"
                  >
                    ${listItemVisitDevice}
                    <div slot="headline">Visit Device</div>
                  </ew-list-item>
                `
          }
          ${
            !this._manifest.home_assistant_domain || !this._isOnline
              ? ""
              : html`
                  <ew-list-item
                    type="link"
                    href=${`https://my.home-assistant.io/redirect/config_flow_start/?domain=${encodeURIComponent(this._manifest.home_assistant_domain)}`}
                    target="_blank"
                  >
                    ${listItemHomeAssistant}
                    <div slot="headline">Add to Home Assistant</div>
                  </ew-list-item>
                `
          }
          ${
            !this._showsWifiItem
              ? ""
              : html`
                  <ew-list-item
                    type="button"
                    @click=${() => {
                      this._state = "PROVISION";
                      if (
                        this._client!.state ===
                        ImprovSerialCurrentState.PROVISIONED
                      ) {
                        this._provisionForce = true;
                      }
                    }}
                  >
                    ${listItemWifi}
                    <div slot="headline">
                      ${
                        this._client!.state ===
                        ImprovSerialCurrentState.PROVISIONED
                          ? "Change Wi-Fi"
                          : "Connect to Wi-Fi"
                      }
                    </div>
                  </ew-list-item>
                `
          }
          <ew-list-item
            type="button"
            @click=${async () => {
              const client = this._client;
              if (client) {
                await this._closeClientWithoutEvents(client);
                await sleep(100);
              }
              // Also set `null` back to undefined.
              this._client = undefined;
              this._state = "LOGS";
            }}
          >
            ${listItemConsole}
            <div slot="headline">Logs & Console</div>
          </ew-list-item>
          ${
            this._isSameFirmware && httpUrl(this._manifest.funding_url)
              ? html`
                  <ew-list-item
                    type="link"
                    href=${httpUrl(this._manifest.funding_url)!}
                    target="_blank"
                  >
                    ${listItemFundDevelopment}
                    <div slot="headline">Fund Development</div>
                  </ew-list-item>
                `
              : ""
          }
          ${
            this._isSameVersion && !this._hasNoBuild
              ? html`
                  <ew-list-item
                    type="button"
                    class="danger"
                    @click=${() => this._startInstall(true)}
                  >
                    ${listItemEraseUserData}
                    <div slot="headline">Erase User Data</div>
                  </ew-list-item>
                `
              : ""
          }
        </ew-list>
      </div>
    `;

    return [heading, content, allowClosing];
  }
  _renderDashboardNoImprov(): [string, TemplateResult, boolean] {
    const heading = formatFirmwareTitle(this._manifest.name);
    let content: TemplateResult;
    let allowClosing = true;

    content = html`
      <div slot="content">
        <ew-list>
          <ew-list-item>
            <div slot="headline">Version not reported</div>
            <div slot="supporting-text">${NO_VERSION_NOTICE}</div>
          </ew-list-item>
          <ew-list-item
            type="button"
            @click=${() => {
              if (this._manifest.new_install_prompt_erase) {
                this._state = "ASK_ERASE";
              } else {
                // Default is to erase a device that does not support Improv Serial
                this._startInstall(true);
              }
            }}
          >
            ${listItemInstallIcon}
            <div slot="headline">Install</div>
          </ew-list-item>
          <ew-list-item
            type="button"
            @click=${async () => {
              // Also set `null` back to undefined.
              this._client = undefined;
              this._state = "LOGS";
            }}
          >
            ${listItemConsole}
            <div slot="headline">Logs & Console</div>
          </ew-list-item>
        </ew-list>
      </div>
    `;

    return [heading, content, allowClosing];
  }

  _renderProvision(): [string | undefined, TemplateResult] {
    let heading: string | undefined = "Configure Wi-Fi";
    let content: TemplateResult;

    if (this._busy) {
      return [heading, this._renderProgress("Trying to connect")];
    }

    if (this._client!.state === ImprovSerialCurrentState.STOPPED) {
      heading = undefined;
      content = html`
        <div slot="content">
          <ewt-page-message
            .icon=${ERROR_ICON}
            .label=${html`The connected device has Wi-Fi turned off, so it can't
              be configured right now.<br />Enable the device's Wi-Fi, then try
              again.`}
          ></ewt-page-message>
        </div>
        <div slot="actions">
          <ew-text-button
            @click=${() => {
              this._state = "DASHBOARD";
            }}
          >
            Back
          </ew-text-button>
        </div>
      `;
    } else if (
      !this._provisionForce &&
      this._client!.state === ImprovSerialCurrentState.PROVISIONED
    ) {
      heading = undefined;
      const showSetupLinks =
        !this._wasProvisioned &&
        (this._nextUrl !== undefined ||
          "home_assistant_domain" in this._manifest);
      content = html`
        <div slot="content">
          <ewt-page-message
            .icon=${OK_ICON}
            label="Device connected to the network!"
          ></ewt-page-message>
          ${
            showSetupLinks
              ? html`
                  <ew-list>
                    ${
                      this._nextUrl === undefined
                        ? ""
                        : html`
                            <ew-list-item
                              type="link"
                              href=${this._nextUrl}
                              target="_blank"
                              @click=${() => {
                                this._state = "DASHBOARD";
                              }}
                            >
                              ${listItemVisitDevice}
                              <div slot="headline">Visit Device</div>
                            </ew-list-item>
                          `
                    }
                    ${
                      !this._manifest.home_assistant_domain
                        ? ""
                        : html`
                            <ew-list-item
                              type="link"
                              href=${`https://my.home-assistant.io/redirect/config_flow_start/?domain=${encodeURIComponent(this._manifest.home_assistant_domain)}`}
                              target="_blank"
                              @click=${() => {
                                this._state = "DASHBOARD";
                              }}
                            >
                              ${listItemHomeAssistant}
                              <div slot="headline">Add to Home Assistant</div>
                            </ew-list-item>
                          `
                    }
                    <ew-list-item
                      type="button"
                      @click=${() => {
                        this._state = "DASHBOARD";
                      }}
                    >
                      <div slot="start" class="fake-icon"></div>
                      <div slot="headline">Skip</div>
                    </ew-list-item>
                  </ew-list>
                `
              : ""
          }
        </div>

        ${
          !showSetupLinks
            ? html`
                <div slot="actions">
                  <ew-text-button
                    @click=${() => {
                      this._state = "DASHBOARD";
                    }}
                  >
                    Continue
                  </ew-text-button>
                </div>
              `
            : ""
        }
      `;
    } else if (this._ssids === undefined) {
      // Waiting for the first scan to come back.
      content = this._renderProgress("Scanning for networks");
    } else {
      let error: string | undefined;

      switch (this._client!.error) {
        case ImprovSerialErrorState.UNABLE_TO_CONNECT:
          error = "Unable to connect";
          break;

        case ImprovSerialErrorState.TIMEOUT:
          error = "Timeout";
          break;

        case ImprovSerialErrorState.NO_ERROR:
        // Happens when list SSIDs not supported.
        case ImprovSerialErrorState.UNKNOWN_RPC_COMMAND:
          break;

        default:
          error = `Unknown error (${this._client!.error})`;
      }
      const selectedSsid = this._ssids?.find(
        (info) => info.name === this._selectedSsid,
      );
      content = html`
        <div slot="content">
          <div>Connect your device to the network to start using it.</div>
          ${error ? html`<p class="error">${error}</p>` : ""}
          ${
            this._ssids !== null
              ? html`
                  <ew-filled-select
                    menu-positioning="fixed"
                    label="Network"
                    @change=${(ev: { target: EwFilledSelect }) => {
                      const index = ev.target.selectedIndex;
                      // The "Join Other" item is always the last item.
                      this._selectedSsid =
                        index === this._ssids!.length
                          ? null
                          : this._ssids![index].name;
                      // Picking "Join other" ourselves starts from a blank name.
                      this._manualSsid = "";
                    }}
                  >
                    ${this._ssids!.map((info) => {
                      const signal = signalStrength(info.rssi);
                      return html`
                        <ew-select-option
                          .selected=${selectedSsid === info}
                          .value=${info.name}
                        >
                          <span slot="start" class=${signal.class}>
                            ${signal.icon}
                          </span>
                          <span slot="headline">${info.name}</span>
                          <span slot="end" class="network-details">
                            <span class="signal-strength">${info.rssi}dB</span>
                            <span
                              class=${
                                info.secured ? "lock-secured" : "lock-unsecured"
                              }
                            >
                              ${info.secured ? lockIcon : lockOpenIcon}
                            </span>
                          </span>
                        </ew-select-option>
                      `;
                    })}
                    <ew-divider></ew-divider>
                    <ew-select-option .selected=${!selectedSsid}>
                      Join other…
                    </ew-select-option>
                  </ew-filled-select>
                `
              : ""
          }
          ${
            // Show input box if command not supported or "Join Other" selected
            !selectedSsid
              ? html`
                  <ew-filled-text-field
                    label="Network Name"
                    name="ssid"
                    .value=${this._manualSsid}
                  ></ew-filled-text-field>
                `
              : ""
          }
          ${
            !selectedSsid || selectedSsid.secured
              ? html`
                  <ew-filled-text-field
                    label="Password"
                    name="password"
                    type="password"
                    @keydown=${(ev: KeyboardEvent) => {
                      if (ev.key === "Enter") {
                        this._doProvision();
                      }
                    }}
                  ></ew-filled-text-field>
                `
              : ""
          }
        </div>
        <div slot="actions">
          <ew-text-button
            @click=${() => {
              this._state = "DASHBOARD";
            }}
          >
            ${this._installState && this._installErase ? "Skip" : "Back"}
          </ew-text-button>
          <ew-text-button @click=${this._doProvision}>Connect</ew-text-button>
        </div>
      `;
    }
    return [heading, content];
  }

  _renderAskErase(): [string | undefined, TemplateResult] {
    const heading = "Erase device";
    const content = html`
      <div slot="content">
        <div>
          Do you want to erase the device before installing
          ${this._manifest.name}? All data on the device will be lost.
        </div>
        <label class="formfield">
          <ew-checkbox touch-target="wrapper" class="danger"></ew-checkbox>
          Erase device
        </label>
      </div>
      <div slot="actions">
        <ew-text-button
          @click=${() => {
            this._state = "DASHBOARD";
          }}
        >
          Back
        </ew-text-button>
        <ew-text-button
          @click=${() => {
            const checkbox = this.shadowRoot!.querySelector("ew-checkbox")!;
            this._startInstall(checkbox.checked);
          }}
        >
          Next
        </ew-text-button>
      </div>
    `;

    return [heading, content];
  }

  _renderInstall(): [string | undefined, TemplateResult, boolean] {
    let heading: string | undefined;
    let content: TemplateResult;
    const allowClosing = false;

    const isUpdate = !this._installErase && this._isSameFirmware;
    const isDowngrade = isUpdate && this._isDowngrade;

    if (!this._installConfirmed && this._isSameVersion) {
      heading = "Erase User Data";
      content = html`
        <div slot="content">
          Do you want to reset your device and erase all user data from your
          device?
        </div>
        <div slot="actions">
          <ew-text-button
            class="danger"
            ?disabled=${this._confirming}
            @click=${this._confirmInstall}
          >
            Erase User Data
          </ew-text-button>
        </div>
      `;
    } else if (!this._installConfirmed) {
      heading = "Confirm Installation";
      const action = isDowngrade
        ? "downgrade to"
        : isUpdate
          ? "update to"
          : "install";
      content = html`
        <div slot="content">
          ${
            isUpdate
              ? html`Your device is running
                  ${this._info!.firmware}&nbsp;${this._deviceVersionText}.<br /><br />`
              : ""
          }
          Do you want to ${action}
          ${this._manifest.name}&nbsp;${this._versionLabel}?
          ${
            isDowngrade
              ? html`<br /><br />${this._versionLabel} is OLDER than the
                  ${this._deviceVersionText} your board runs.`
              : ""
          }
          ${!this._info ? html`<br /><br />${NO_VERSION_NOTICE}` : ""}
          ${
            this._installErase
              ? html`<br /><br />All data on the device will be erased.`
              : ""
          }
        </div>
        <div slot="actions">
          <ew-text-button
            ?disabled=${this._confirming}
            @click=${() => {
              if (this._confirming) return;
              this._state = "DASHBOARD";
            }}
          >
            Back
          </ew-text-button>
          <ew-text-button
            ?disabled=${this._confirming}
            @click=${this._confirmInstall}
          >
            ${isDowngrade ? "Downgrade" : "Install"}
          </ew-text-button>
        </div>
      `;
    } else if (
      !this._installState ||
      this._installState.state === FlashStateType.INITIALIZING ||
      this._installState.state === FlashStateType.PREPARING
    ) {
      heading = "Installing";
      content = this._renderProgress("Preparing installation");
    } else if (this._installState.state === FlashStateType.ERASING) {
      heading = "Installing";
      content = this._renderProgress("Erasing");
    } else if (
      this._installState.state === FlashStateType.WRITING ||
      // When we're finished, keep showing this screen with 100% written
      // until Improv is initialized / not detected.
      (this._installState.state === FlashStateType.FINISHED &&
        this._client === undefined)
    ) {
      heading = "Installing";
      let percentage: number | undefined;
      let undeterminateLabel: string | undefined;
      if (this._installState.state === FlashStateType.FINISHED) {
        // We're done writing and detecting improv, show spinner
        undeterminateLabel = "Wrapping up";
      } else if (this._installState.details.percentage < 4) {
        // We're writing the firmware under 4%, show spinner or else we don't show any pixels
        undeterminateLabel = "Installing";
      } else {
        // We're writing the firmware over 4%, show progress bar
        percentage = this._installState.details.percentage;
      }
      content = this._renderProgress(
        html`
          ${undeterminateLabel ? html`${undeterminateLabel}<br />` : ""}
          <br />
          This will take
          ${
            this._installState.chipFamily === "ESP8266"
              ? "a minute"
              : "2 minutes"
          }.<br />
          Keep this page visible for fastest installation.
        `,
        percentage,
      );
    } else if (this._installState.state === FlashStateType.FINISHED) {
      heading = undefined;
      const supportsImprov = this._client !== null;
      content = this._rebootNotice
        ? html`
            <ewt-page-message
              slot="content"
              .icon=${OK_ICON}
              label="Installation complete! The board is rebooting into the new firmware."
            ></ewt-page-message>
            <div slot="actions">
              <ew-text-button @click=${() => this._closeDialog()}>
                Close
              </ew-text-button>
            </div>
          `
        : html`
            <ewt-page-message
              slot="content"
              .icon=${OK_ICON}
              label="Installation complete!"
            ></ewt-page-message>

            <div slot="actions">
              <ew-text-button
                @click=${() => {
                  this._state =
                    supportsImprov && this._installErase
                      ? "PROVISION"
                      : "DASHBOARD";
                }}
              >
                Next
              </ew-text-button>
            </div>
          `;
    } else if (this._installState.state === FlashStateType.ERROR) {
      heading = "Installation failed";
      content = html`
        <ewt-page-message
          slot="content"
          .icon=${ERROR_ICON}
          .label=${this._installState.message}
        ></ewt-page-message>
        <div slot="actions">
          <ew-text-button
            @click=${async () => {
              this._initialize();
              this._state = "DASHBOARD";
            }}
          >
            Back
          </ew-text-button>
        </div>
      `;
    }
    return [heading, content!, allowClosing];
  }

  _renderLogs(): [string | undefined, TemplateResult] {
    let heading: string | undefined = `Logs`;
    let content: TemplateResult;

    content = html`
      <div slot="content">
        <ewt-console .port=${this.port} .logger=${this.logger}></ewt-console>
      </div>
      <div slot="actions">
        <ew-text-button
          @click=${async () => {
            await this.shadowRoot!.querySelector("ewt-console")!.reset();
          }}
        >
          Reset Device
        </ew-text-button>
        <ew-text-button
          @click=${() => {
            textDownload(
              this.shadowRoot!.querySelector("ewt-console")!.logs(),
              `esp-web-tools-logs.txt`,
            );

            this.shadowRoot!.querySelector("ewt-console")!.reset();
          }}
        >
          Download Logs
        </ew-text-button>
        <ew-text-button
          @click=${async () => {
            await this.shadowRoot!.querySelector("ewt-console")!.disconnect();
            this._state = "DASHBOARD";
            this._initialize();
          }}
        >
          Back
        </ew-text-button>
      </div>
    `;

    return [heading, content!];
  }

  public override willUpdate(changedProps: PropertyValues) {
    // The Wi-Fi page is only for devices that are offered the Wi-Fi item.
    if (this._state === "PROVISION" && !this._showsWifiItem) {
      this._state = "DASHBOARD";
    }
    if (!changedProps.has("_state")) {
      return;
    }
    // Clear errors when changing between pages unless we change
    // to the error page.
    if (this._state !== "ERROR") {
      this._error = undefined;
    }
    // Scan for networks from scratch every time we enter provisioning.
    // `_syncScanning` picks it up from here.
    if (this._state === "PROVISION") {
      this._ssids = undefined;
      // The client never resets its error itself, so an old one (e.g. a
      // timed-out scan) would otherwise render on the form forever.
      if (this._client) {
        this._client.error = ImprovSerialErrorState.NO_ERROR;
      }
    } else {
      // Reset this value if we leave provisioning.
      this._provisionForce = false;
    }

    if (this._state === "INSTALL") {
      this._installConfirmed = false;
      this._installState = undefined;
    }
  }

  // Online via provisioned Wi-Fi or any other interface (e.g. Ethernet).
  private get _isOnline(): boolean {
    return (
      this._client?.state === ImprovSerialCurrentState.PROVISIONED ||
      this._client?.networkState?.online === true
    );
  }

  /** The URL the board reports for its next step, only when it is a web address: it goes into an href (see util/http-url). */
  private get _nextUrl(): string | undefined {
    return httpUrl(this._client?.nextUrl);
  }

  // Devices online via another interface report their URL in the network state.
  private get _deviceUrl(): string | undefined {
    return this._nextUrl ?? httpUrl(this._client?.networkState?.urls[0]);
  }

  // Devices that don't report network state can't rule Wi-Fi out, so they keep the item.
  private get _showsWifiItem(): boolean {
    const networkState = this._client?.networkState;
    if (!networkState) {
      return true;
    }
    // Offline with Wi-Fi off keeps the item, as it explains how to get online.
    return (
      networkState.supportsWifi &&
      (this._client!.state !== ImprovSerialCurrentState.STOPPED ||
        !networkState.online)
    );
  }

  /**
   * Return if the provision page shows the network form (and not a message).
   */
  private get _showsProvisionForm() {
    const clientState = this._client?.state;
    return (
      clientState !== undefined &&
      clientState !== ImprovSerialCurrentState.STOPPED &&
      (this._provisionForce ||
        clientState !== ImprovSerialCurrentState.PROVISIONED)
    );
  }

  // Scan while (and only while) the network form is shown. Driven from
  // `updated()`, so entering the form starts scanning and leaving it stops.
  private _syncScanning() {
    const shouldScan =
      this._state === "PROVISION" && !this._busy && this._showsProvisionForm;

    if (shouldScan === !!this._unsubSSIDs) {
      return;
    }

    if (!shouldScan) {
      this._stopScanning();
      return;
    }

    // Give a device that comes back empty-handed a little longer before we
    // show the form and tell the user there are no networks.
    this._scanGraceTimeout = setTimeout(() => {
      this._scanGraceTimeout = undefined;
      if (this._ssids === undefined && this._state === "PROVISION") {
        this._ssids = [];
        this._selectedSsid = null;
      }
    }, SCAN_GRACE_PERIOD);

    // `null` means the device can't scan, and we ask for the network manually.
    this._unsubSSIDs = this._client!.subscribeSSIDs((ssids: Ssid[] | null) => {
      // Keep waiting while a device that hasn't found anything yet is still
      // within its grace period.
      if (
        this._ssids === undefined &&
        ssids?.length === 0 &&
        this._scanGraceTimeout
      ) {
        return;
      }

      // A scan error after we already have networks is transient, not "device
      // can't scan" (e.g. a late failure packet from a just-failed provision
      // rejecting our scan). Keep the list we have; scanning stops until we
      // re-enter the form.
      if (ssids === null && this._ssids) {
        return;
      }

      if (this._ssids === undefined) {
        // First result. Preselect the strongest network, or "Join other" if
        // the device can't scan or found nothing.
        this._selectedSsid = ssids === null ? null : strongestSsid(ssids);
      } else if (
        this._selectedSsid !== null &&
        !ssids?.some((ssid) => ssid.name === this._selectedSsid)
      ) {
        // The selected network dropped off the list. A subscription merges scans
        // from scratch, so this happens when we resume scanning (ie. after a
        // failed provision) and the first scan misses it. Fall back to "Join
        // other" prefilled with the network they picked, so they keep the data
        // they entered and can simply hit Connect again.
        this._manualSsid = this._selectedSsid;
        this._selectedSsid = null;
      }
      this._ssids = ssids;
    });
  }

  private async _stopScanning() {
    clearTimeout(this._scanGraceTimeout);
    this._scanGraceTimeout = undefined;

    const unsubscribe = this._unsubSSIDs;
    if (!unsubscribe) {
      return;
    }
    this._unsubSSIDs = undefined;
    await unsubscribe();
  }

  protected override firstUpdated(changedProps: PropertyValues) {
    super.firstUpdated(changedProps);
    this._bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    this._initialize();
  }

  protected override updated(changedProps: PropertyValues) {
    super.updated(changedProps);

    if (changedProps.has("_state")) {
      this.setAttribute("state", this._state);
      this._syncViewportTracking();
    }

    this._syncScanning();

    // The dashboard menu and the Wi-Fi page both follow the device's network state.
    if (this._state === "DASHBOARD" || this._state === "PROVISION") {
      this._client?.startNetworkStatePolling();
    } else {
      this._client?.stopNetworkStatePolling();
    }

    if (this._state !== "PROVISION") {
      return;
    }

    if (changedProps.has("_selectedSsid") && this._selectedSsid === null) {
      // If we pick "Join other", select SSID input.
      this._focusFormElement("ew-filled-text-field[name=ssid]");
    } else if (
      changedProps.has("_ssids") &&
      changedProps.get("_ssids") === undefined
    ) {
      // Form is shown when SSIDs are first loaded/marked not supported. Later
      // scans must not steal focus back from whatever the user is filling in.
      this._focusFormElement();
    }
  }

  private _focusFormElement(
    selector = "ew-filled-text-field, ew-filled-select",
  ) {
    const formEl = this.shadowRoot!.querySelector(
      selector,
    ) as LitElement | null;
    if (formEl) {
      formEl.updateComplete.then(() => setTimeout(() => formEl.focus(), 100));
    }
  }

  private async _initialize(justInstalled = false) {
    if (this.port.readable === null || this.port.writable === null) {
      this._state = "ERROR";
      this._error =
        "Serial port is not readable/writable. Close any other application using it and try again.";
      return;
    }

    try {
      this._manifest = await downloadManifest(this.manifestPath);
    } catch (err: any) {
      this._state = "ERROR";
      this._error = "Failed to download manifest";
      return;
    }

    if (this._manifest.new_install_improv_wait_time === 0) {
      this._client = null;
      return;
    }

    const client = new WatchedImprovSerial(this.port!, this.logger);
    client.addEventListener("state-changed", () => {
      this.requestUpdate();
    });
    client.addEventListener("error-changed", () => this.requestUpdate());
    client.addEventListener("network-state-changed", () =>
      this.requestUpdate(),
    );
    try {
      // Improv re-sends the request every second until this timeout, so 1500ms
      // gets us a single retry. That gives a device that was busy on our first
      // try (ie. still streaming the results of a Wi-Fi scan from before a page
      // reload) a second chance to answer us.
      // If a device was just installed, give new firmware 10 seconds (overridable) to
      // format the rest of the flash and do other stuff.
      const timeout = !justInstalled
        ? 1500
        : this._manifest.new_install_improv_wait_time !== undefined
          ? this._manifest.new_install_improv_wait_time * 1000
          : 10000;
      const answered = await client.initialize(timeout);
      // A copy: the dashboard, and the guards built from it, are the board as it answered NOW; a later answer replaces
      // `client.info`, never this.
      this._info = answered ? { ...answered } : answered;
      this._client = client;
      client.addEventListener("disconnect", this._handleDisconnect);
    } catch (err: any) {
      // Clear old value
      this._info = undefined;
      if (err instanceof PortNotReady) {
        this._state = "ERROR";
        this._error =
          "Serial port is not ready. Close any other application using it and try again.";
      } else {
        this._client = null; // not supported
        this.logger.error("Improv initialization failed.", err);
      }
    }
  }

  private _startInstall(erase: boolean) {
    this._boardChanged = undefined;
    this._state = "INSTALL";
    this._installErase = erase;
    this._installConfirmed = false;
  }

  // Keeps the screen awake while an install is running.
  private _wakeLock = new ScreenWakeLock();

  /**
   * Ask the board once more, before anything is written, and say how it differs from the board the dashboard (and every
   * guard on it: "never downgrade", "same version", the chip's build) was built from. Undefined when it is the same board
   * (or there is nothing to compare: the board never answered Improv).
   *
   * The dashboard is built once, when the dialog opens. A board swapped behind the same serial adapter, or one that answers
   * twice with different answers, would otherwise be flashed under guards that were decided for another board.
   */
  private async _boardChange(): Promise<string | undefined> {
    const client = this._client;
    const before = this._info;
    if (!client || !before) return undefined;
    if (client.conflict)
      return "It answered more than once with different answers, so this page cannot tell what it is. Nothing was written.";
    const beforeCount = client.answers.length;
    try {
      await client.requestInfo(1500);
    } catch {
      // the timeout of that request is reported as an error of the client; the dashboard shows no such error
      client.error = 0 as ImprovSerialErrorState; // NO_ERROR
      return "It did not answer when this page asked again, so this page cannot tell it is the board shown here. Check the connection and try again. Nothing was written.";
    }
    const now = client.info;
    if (
      !client.conflict &&
      now?.firmware === before.firmware &&
      now?.version === before.version &&
      now?.chipFamily === before.chipFamily
    )
      return undefined;
    if (!client.rebaseToLatest(beforeCount))
      return "It answered more than once with different answers, so this page cannot tell what it is. Nothing was written.";
    if (now) this._info = { ...now };
    return `It now answers as ${now?.firmware} ${now?.version} (${now?.chipFamily}), not as ${before.firmware} ${before.version} (${before.chipFamily}) as shown before. The choices below are for the board that answers now. Nothing was written.`;
  }

  private async _confirmInstall() {
    if (this._confirming || this._installConfirmed) return;
    this._confirming = true;
    try {
      const changed = await this._boardChange();
      if (changed) {
        this._boardChanged = changed;
        this._installConfirmed = false;
        this._state = "DASHBOARD";
        return;
      }
      this._boardChanged = undefined;
      // What the dashboard was built from; read before the client goes away.
      const expectChip = this._client ? this._info?.chipFamily : undefined;
      this._installConfirmed = true;
      this._installState = undefined;
      this._rebootNotice = false;
      if (this._client) {
        await this._closeClientWithoutEvents(this._client);
      }
      this._client = undefined;

      // Close port. ESPLoader likes opening it.
      await this.port.close();
      this._wakeLock.acquire();
      flash(
        (state) => {
          this._installState = state;

          if (
            state.state === FlashStateType.FINISHED &&
            (state.chipFamily === "RP2040" ||
              state.chipFamily === "RP2350" ||
              state.chipFamily === "BK7231N")
          ) {
            // These boards reboot into the new firmware and there is no Improv:
            // do not reopen the (possibly re-enumerated) port.
            this._client = null;
            this._rebootNotice = true;
            this.requestUpdate();
          } else if (state.state === FlashStateType.FINISHED) {
            sleep(100)
              // Flashing closes the port
              .then(() =>
                this.port.open({ baudRate: 115200, bufferSize: 8192 }),
              )
              .then(() => {
                if (
                  presetsForChip(
                    state.chipFamily,
                    this._manifest.screen_presets,
                  ).length
                ) {
                  this._screenChip = state.chipFamily;
                  this._screenChoice = defaultChoice();
                  this._screenMsg = undefined;
                  this._state = "SCREEN";
                  return;
                }
                return this._initialize(true);
              })
              .then(() => this.requestUpdate());
          } else if (state.state === FlashStateType.ERROR) {
            sleep(100)
              // Flashing closes the port
              .then(() =>
                this.port.open({ baudRate: 115200, bufferSize: 8192 }),
              );
          }
        },
        this.port,
        this.manifestPath,
        this._manifest,
        this._installErase,
        {
          chooseBootsel: this._chooseBootsel,
          // The chip the dashboard was built from; flash.ts refuses to write when the chip it finds is another one.
          expectChip,
        },
      ).finally(() => this._wakeLock.release());
    } finally {
      this._confirming = false;
    }
  }

  private _chooseBootsel = async () => {
    const w = window as any;
    const chooser = new BootselChooser(
      {
        usb: "usb" in navigator ? (navigator as any).usb : undefined,
        showDirectoryPicker:
          typeof w.showDirectoryPicker === "function"
            ? w.showDirectoryPicker.bind(w)
            : undefined,
      },
      () => this.requestUpdate(),
    );
    this._bootsel = chooser;
    try {
      return await chooser.wait();
    } finally {
      this._bootsel = undefined;
    }
  };

  _renderBootsel(c: BootselChooser): [string | undefined, TemplateResult] {
    return [
      "Connect your Pico",
      html`
        <div slot="content">
          The board is rebooting into BOOTSEL mode.
          ${
            c.usbAvailable
              ? html`Click <b>Connect Pico (BOOTSEL)</b> and pick the "RP2 Boot"
                  device.`
              : html`This browser has no WebUSB, copy the UF2 to the RPI-RP2
                drive instead.`
          }
          ${c.message ? html`<p>${c.message}</p>` : ""}
        </div>
        <div slot="actions">
          <ew-text-button @click=${() => c.cancel()}>Cancel</ew-text-button>
          ${
            c.showFallback && c.fsAvailable
              ? html`<ew-text-button @click=${() => c.fsClick()}>
                  Copy UF2 to the RPI-RP2 drive
                </ew-text-button>`
              : ""
          }
          ${
            c.usbAvailable
              ? html`<ew-text-button @click=${() => c.connectClick()}>
                  Connect Pico (BOOTSEL)
                </ew-text-button>`
              : ""
          }
        </div>
      `,
    ];
  }

  _renderScreen(): [string | undefined, TemplateResult] {
    // An install that erased the board wiped the stored screen too: "keep" would keep nothing, so it is not offered, and Apply
    // waits for a real pick (Skip sends nothing).
    const erased = this._installErase;
    const choices = choicesForChip(
      this._screenChip,
      this._manifest.screen_presets,
      erased,
    );
    const finish = async () => {
      // The dashboard, not "INSTALL": entering INSTALL resets the confirm step (willUpdate), so the user landed on the
      // "Erase User Data" confirmation of the board they had just flashed, one click from a second flash. The dashboard
      // shows "Connecting" until the board has answered Improv (or not) and then what it runs.
      this._state = "DASHBOARD";
      await this._initialize(true);
      this.requestUpdate();
    };
    const apply = async () => {
      this._screenBusy = true;
      this._screenMsg = undefined;
      try {
        // the serial locks are released inside applyDisplayPreset, before
        // finish() lets Improv take the streams
        const res = await applyScreenChoice(this.port, this._screenChoice);
        if (res.ok) {
          if (res.sent) {
            this._screenMsg = "Saved. The board is restarting...";
            await sleep(1500);
          }
          this._screenBusy = false;
          await finish();
          return;
        }
        this._screenMsg = res.timeout
          ? res.reason
          : `The board refused: ${res.reason}`;
      } catch (err: any) {
        this._screenMsg = err.message;
      }
      this._screenBusy = false;
    };
    return [
      "Select your screen",
      html`
        <div slot="content">
          ${erased ? SCREEN_INTRO_ERASED : SCREEN_INTRO_KEEP}
          ${choices.map(
            (p) => html`
              <label style="display: block; margin: 8px 0">
                <input
                  type="radio"
                  name="fry-screen"
                  .checked=${this._screenChoice === p}
                  ?disabled=${this._screenBusy}
                  @change=${() => (this._screenChoice = p)}
                />
                ${choiceLabel(p)}
              </label>
            `,
          )}
          ${this._screenMsg ? html`<p>${this._screenMsg}</p>` : ""}
        </div>
        <div slot="actions">
          <ew-text-button ?disabled=${this._screenBusy} @click=${finish}>
            Skip
          </ew-text-button>
          <ew-text-button
            ?disabled=${
              this._screenBusy ||
              (erased && this._screenChoice === KEEP_CURRENT)
            }
            @click=${apply}
          >
            Apply
          </ew-text-button>
        </div>
      `,
    ];
  }

  private async _doProvision() {
    // Read the form before setting `_busy`: that swaps the form for a progress
    // view, and the render happens during any await below — after which these
    // fields no longer exist and we'd provision with an empty password.
    const ssid =
      this._selectedSsid === null
        ? (
            this.shadowRoot!.querySelector(
              "ew-filled-text-field[name=ssid]",
            ) as EwFilledTextField
          ).value
        : this._selectedSsid;
    const password =
      (
        this.shadowRoot!.querySelector(
          "ew-filled-text-field[name=password]",
        ) as EwFilledTextField | null
      )?.value || "";

    this._busy = true;
    this._wasProvisioned =
      this._client!.state === ImprovSerialCurrentState.PROVISIONED;
    // Wait for any in-flight scan to settle before provisioning so we don't
    // have two RPC commands in flight at once. Marking busy above already tells
    // `_syncScanning` to stop, but the provision RPC needs it stopped *now*.
    await this._stopScanning();
    try {
      // Devices try to connect for ~30s, or ~90s when switching networks. Our
      // timeout must comfortably exceed that: it's only a safety net, and if it
      // fires first the device's late failure packet rejects the *next* RPC we
      // send (the resumed network scan) instead of this one.
      await this._client!.provision(
        ssid,
        password,
        this._wasProvisioned ? 95000 : 45000,
      );
    } catch (err: any) {
      return;
    } finally {
      // If we end up back on the network form, `_syncScanning` resumes scanning.
      this._busy = false;
      this._provisionForce = false;
    }
  }

  private _handleDisconnect = () => {
    this._state = "ERROR";
    this._error = "Disconnected";
  };

  private _closeDialog() {
    this.shadowRoot!.querySelector("ew-dialog")!.close();
  }

  private async _handleClose() {
    this._bootsel?.close();
    if (this._client) {
      await this._closeClientWithoutEvents(this._client);
    }
    fireEvent(this, "closed" as any);
    document.body.style.overflow = this._bodyOverflow!;
    this.parentNode!.removeChild(this);
  }

  /**
   * Return if the device runs same firmware as manifest.
   */
  private get _isSameFirmware() {
    return !this._info
      ? false
      : this.overrides?.checkSameFirmware
        ? this.overrides.checkSameFirmware(this._manifest, this._info)
        : isSameFirmwareName(this._info.firmware, this._manifest.name);
  }

  /**
   * Return if the device runs same firmware and version as manifest.
   */
  private get _isSameVersion() {
    return (
      this._isSameFirmware &&
      !this._client?.conflict &&
      !isChipUnknown(this._info!.chipFamily) &&
      this._info!.version === this._targetVersion
    );
  }

  /** The version the board reported, when it is a non-empty string (a malformed Improv answer has none). */
  private get _reportedVersion(): string | undefined {
    const v: unknown = this._info?.version;
    return typeof v === "string" && v !== "" ? v : undefined;
  }

  /** What the dashboard prints after the firmware name: never "undefined". */
  private get _deviceVersionText() {
    return this._reportedVersion ?? "(version unknown)";
  }

  /**
   * Fry firmware answered, this manifest has a build for the chip, the version
   * is not the one it installs, and the two cannot be ordered (the board sent
   * no version, or something that is not a semantic version). The guard cannot
   * read its input, so nothing is offered: it fails closed, never open.
   */
  private get _isVersionUnknown() {
    if (this._client?.conflict) return true;
    return (
      this._isSameFirmware &&
      !this._hasNoBuild &&
      !this._isSameVersion &&
      isVersionUnknown(
        this._manifest,
        this._info!.chipFamily,
        this._info!.version,
      )
    );
  }

  /**
   * The version the manifest installs on this device: its chip's build
   * `version` when the manifest labels one, else the manifest's version.
   */
  private get _targetVersion() {
    return targetVersion(this._manifest, this._info?.chipFamily);
  }

  /**
   * What the confirm text prints. With no Improv answer the chip is unknown
   * until esptool reports it, so a manifest that holds one chip at another
   * version names both ("0.4.34 (ESP8266: 0.3.3)"), never a single version
   * the part about to be written may not carry.
   */
  private get _versionLabel() {
    return versionLabel(this._manifest, this._info?.chipFamily);
  }

  /**
   * The board runs Fry firmware that is NEWER than what this manifest would
   * install on it. That is a downgrade, whatever the chip: the page may simply
   * lag behind the release the board already runs. A chip the manifest has no
   * build for is not a downgrade (nothing would be installed; _hasNoBuild says so).
   */
  private get _isTargetBelowDevice() {
    return (
      this._isSameFirmware &&
      !this._client?.conflict &&
      !this._hasNoBuild &&
      !isChipUnknown(this._info!.chipFamily) &&
      isTargetBelowDevice(
        this._manifest,
        this._info!.chipFamily,
        this._info!.version,
      )
    );
  }

  /** A downgrade the manifest asked for (`allow_downgrade`): offered as "Downgrade to X", never as "Update". */
  private get _isDowngrade() {
    return this._isTargetBelowDevice && allowsDowngrade(this._manifest);
  }

  /** A downgrade nobody asked for: nothing is offered, and the dashboard says why. */
  private get _isNewerThanPage() {
    return this._isTargetBelowDevice && !allowsDowngrade(this._manifest);
  }

  /** The manifest labels this chip's build with a version below the manifest's (only the notice's wording differs). */
  private get _isHeldChip() {
    return isHeldBuild(this._manifest, this._info?.chipFamily);
  }

  /** Improv named the chip and this manifest has no build for it: flashing would only end in "not supported". */
  private get _hasNoBuild() {
    return (
      !this._client?.conflict &&
      !hasBuildFor(this._manifest, this._info?.chipFamily)
    );
  }

  private async _closeClientWithoutEvents(client: ImprovSerial) {
    // Let an in-flight scan settle before we pull the port out from under it.
    await this._stopScanning();
    client.removeEventListener("disconnect", this._handleDisconnect);
    await client.close();
  }

  public override disconnectedCallback() {
    super.disconnectedCallback();
    this._wakeLock.release();
    this._syncViewportTracking();
  }

  // On phones the logs view fills the screen. The on-screen keyboard shrinks
  // the visual viewport but not the layout viewport (so `dvh` does not
  // change), so while the logs are shown we mirror the visual viewport into
  // CSS variables that the narrow-screen styles use for size and position.
  private _syncViewportTracking() {
    const vv = window.visualViewport;
    const shouldTrack = this.isConnected && this._state === "LOGS" && !!vv;
    if (shouldTrack === this._viewportListening) {
      return;
    }
    this._viewportListening = shouldTrack;
    if (shouldTrack) {
      vv!.addEventListener("resize", this._updateViewportVars);
      vv!.addEventListener("scroll", this._updateViewportVars);
      this._updateViewportVars();
    } else {
      vv?.removeEventListener("resize", this._updateViewportVars);
      vv?.removeEventListener("scroll", this._updateViewportVars);
      this.style.removeProperty("--ewt-vv-height");
      this.style.removeProperty("--ewt-vv-top");
    }
  }

  private _updateViewportVars = () => {
    const vv = window.visualViewport!;
    this.style.setProperty("--ewt-vv-height", `${vv.height}px`);
    this.style.setProperty("--ewt-vv-top", `${vv.offsetTop}px`);
  };

  private _preventDefault(ev: Event) {
    ev.preventDefault();
  }

  static styles = [
    dialogStyles,
    css`
      :host {
        --mdc-dialog-max-width: 390px;
      }
      div[slot="headline"] {
        padding-right: 48px;
      }
      ew-dialog > div[slot="headline"] {
        white-space: pre-line;
      }
      ew-icon-button[slot="headline"] {
        position: absolute;
        right: 4px;
        top: 8px;
      }
      ew-icon-button[slot="headline"] svg {
        padding: 8px;
        color: var(--text-color);
      }
      .dialog-nav svg {
        color: var(--text-color);
      }
      .table-row {
        display: flex;
      }
      .table-row.last {
        margin-bottom: 16px;
      }
      .table-row svg {
        width: 20px;
        margin-right: 8px;
      }
      ew-filled-text-field,
      ew-filled-select {
        display: block;
        margin-top: 16px;
      }
      ew-select-option svg {
        width: 24px;
        height: 24px;
        display: block;
      }
      .network-details {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: 16px;
        color: var(--text-color);
        font-size: 12px;
      }
      .signal-excellent,
      .signal-good,
      .lock-secured {
        color: #34a853;
      }
      .signal-fair {
        color: #fbbc04;
      }
      .signal-weak,
      .lock-unsecured {
        color: var(--danger-color);
      }
      label.formfield {
        display: inline-flex;
        align-items: center;
        padding-right: 8px;
      }
      ew-list {
        margin: 0 -24px;
        padding: 0;
      }
      ew-list-item svg {
        height: 24px;
      }
      ewt-page-message + ew-list {
        padding-top: 16px;
      }
      .fake-icon {
        width: 24px;
      }
      .error {
        color: var(--danger-color);
      }
      .danger {
        --mdc-theme-primary: var(--danger-color);
        --mdc-theme-secondary: var(--danger-color);
        --md-sys-color-primary: var(--danger-color);
        --md-sys-color-on-surface: var(--danger-color);
      }
      button.link {
        background: none;
        color: inherit;
        border: none;
        padding: 0;
        font: inherit;
        text-align: left;
        text-decoration: underline;
        cursor: pointer;
      }
      :host([state="LOGS"]) ew-dialog {
        max-width: 90vw;
        max-height: 90vh;
      }
      ewt-console {
        width: calc(80vw - 48px);
        height: calc(90vh - 168px);
      }
      /* On phones the logs view takes the whole screen */
      @media (max-width: 600px) {
        :host([state="LOGS"]) ew-dialog {
          width: 100dvw;
          height: var(--ewt-vv-height, 100dvh);
          max-width: 100dvw;
          max-height: var(--ewt-vv-height, 100dvh);
          margin: var(--ewt-vv-top, 0px) 0 0;
        }
        :host([state="LOGS"]) div[slot="headline"] {
          padding: 12px 16px 0;
        }
        :host([state="LOGS"]) div[slot="content"] {
          padding: 8px 0 0;
        }
        :host([state="LOGS"]) div[slot="actions"] {
          padding: 8px;
        }
        :host([state="LOGS"]) ewt-console {
          width: 100%;
          /* headline + content padding + actions */
          height: calc(var(--ewt-vv-height, 100dvh) - 112px);
        }
      }
    `,
  ];
}

customElements.define("ewt-install-dialog", EwtInstallDialog);

declare global {
  interface HTMLElementTagNameMap {
    "ewt-install-dialog": EwtInstallDialog;
  }
}
