import type { ImprovSerialErrorState } from "@improv-wifi/serial-sdk/dist/const";

/**
 * Improv Serial Error::NotAuthorized (0x04).
 * Emitted by fry-firmware when Wi-Fi provisioning is rejected because no FEM-
 * miner key has been configured yet. Absent from @improv-wifi/serial-sdk v3.0.0.
 */
export const IMPROV_ERROR_NOT_AUTHORIZED = 0x04;

export const formatImprovWifiError = (
  errorState: ImprovSerialErrorState | number,
): string | undefined => {
  switch (errorState) {
    case 0x03: // ImprovSerialErrorState.UNABLE_TO_CONNECT
      return "Unable to connect";

    case IMPROV_ERROR_NOT_AUTHORIZED:
      return "Enter your FEM- key first";

    case 0xfe: // ImprovSerialErrorState.TIMEOUT
      return "Timeout";

    case 0x00: // ImprovSerialErrorState.NO_ERROR
    // Happens when list SSIDs not supported.
    case 0x02: // ImprovSerialErrorState.UNKNOWN_RPC_COMMAND
      return undefined;

    default:
      return `Unknown error (${errorState})`;
  }
};
