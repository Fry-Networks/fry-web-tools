import { ImprovSerial } from "@improv-wifi/serial-sdk/dist/serial";
import type { Logger } from "../const";

const RPC_RESULT = 4; // ImprovSerialMessageType.RPC_RESULT
const REQUEST_INFO = 3; // ImprovSerialRPCCommand.REQUEST_INFO

/**
 * The strings of a REQUEST_INFO result in a raw Improv line ("IMPROV", version, type, length, data, checksum), decoded like the
 * SDK does, or undefined for anything else (another packet, a bad checksum, a result for another command).
 */
const infoAnswer = (line: number[]): string[] | undefined => {
  const payload = line.slice(6);
  if (payload[1] !== RPC_RESULT) return undefined;
  let sum = 0;
  for (let i = 0; i < line.length - 1; i++) sum += line[i];
  if ((sum & 0xff) !== payload[3 + payload[2]]) return undefined;
  const data = payload.slice(3, 3 + payload[2]);
  if (data[0] !== REQUEST_INFO) return undefined;
  const decoder = new TextDecoder("utf-8");
  const out: string[] = [];
  for (let i = 2; i < 2 + data[1]; i += data[i] + 1)
    out.push(
      decoder.decode(new Uint8Array(data.slice(i + 1, i + data[i] + 1))),
    );
  return out;
};

/** What the dialog guards on: firmware name, version and chip (the first three strings of the answer). */
const identity = (answer: string[]) => JSON.stringify(answer.slice(0, 3));

/**
 * The SDK's Improv client, plus a record of every device-info answer that crossed the wire.
 *
 * The SDK resolves the first answer to a request and drops anything else it did not ask for, so a board that answers twice
 * ("0.4.40", then "0.4.30"), or a second board behind the same port, never shows. The dialog guards on what the board said
 * (a board newer than the page is not downgraded), so two answers that disagree on firmware, version or chip are surfaced as
 * `conflict` and the guard fails closed.
 */
export class WatchedImprovSerial extends ImprovSerial {
  /** Every device-info answer this connection has seen, in order. */
  readonly answers: string[][] = [];

  constructor(port: SerialPort, logger: Logger) {
    super(port, logger);
    // `_handleIncomingPacket` is private in the SDK's typings and plain JavaScript at run time; the SDK is pinned to one
    // version (package.json) and a test drives a real board through this path.
    const self = this as any;
    const handle = self._handleIncomingPacket;
    self._handleIncomingPacket = (line: number[]) => {
      const answer = infoAnswer(line);
      if (answer) {
        this.answers.push(answer);
        if (this.conflict) this.dispatchEvent(new Event("state-changed"));
      }
      return handle.call(this, line);
    };
  }

  /** Two answers on this connection disagree about what the board is. */
  get conflict(): boolean {
    return this.answers.some((a) => identity(a) !== identity(this.answers[0]));
  }

  /**
   * Drop pre-swap answers after a single consistent answer from a swapped board so
   * the rebuilt dashboard reflects the board connected now. Returns false (leaving
   * conflict intact) when the new exchange itself carried no answer or disagreed.
   */
  rebaseToLatest(sinceIndex: number): boolean {
    const fresh = this.answers.slice(sinceIndex);
    if (
      fresh.length === 0 ||
      fresh.some((a) => identity(a) !== identity(fresh[0]))
    )
      return false;
    this.answers.splice(0, this.answers.length, fresh[fresh.length - 1]);
    return true;
  }
}
