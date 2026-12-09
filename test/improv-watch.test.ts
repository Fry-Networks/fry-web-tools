import { describe, expect, it } from "vitest";
import { WatchedImprovSerial } from "../src/util/improv-watch";

// Improv serial framing, as the SDK reads it: "IMPROV", version 1, type, length, data, checksum, "\n"
const packet = (type: number, data: number[], goodSum = true) => {
  const head = [
    0x49,
    0x4d,
    0x50,
    0x52,
    0x4f,
    0x56,
    1,
    type,
    data.length,
    ...data,
  ];
  const sum = head.reduce((a, b) => a + b, 0) & 0xff;
  return [...head, goodSum ? sum : (sum + 1) & 0xff];
};
const enc = new TextEncoder();
const infoData = (cmd: number, strings: string[]) => {
  const body = strings.flatMap((s) => [s.length, ...enc.encode(s)]);
  return [cmd, body.length, ...body];
};
const result = (cmd: number, strings: string[], goodSum = true) =>
  packet(4, infoData(cmd, strings), goodSum);

const quiet = { log() {}, error() {}, debug() {} };
const make = () => {
  const c = new WatchedImprovSerial({} as SerialPort, quiet);
  // the SDK's packet handler would answer a pending request; none is pending, which is the duplicate case
  return {
    c,
    feed: (line: number[]) => (c as any)._handleIncomingPacket(line),
  };
};
const FRY = "Fry Firmware";

describe("WatchedImprovSerial records every device-info answer on the wire (C16-11)", () => {
  it("one answer, or the same answer twice, is not a conflict", () => {
    const { c, feed } = make();
    expect(c.conflict).toBe(false);
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"]));
    expect(c.answers).toEqual([[FRY, "0.4.34", "ESP32", "A"]]);
    expect(c.conflict).toBe(false);
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"]));
    expect(c.answers.length).toBe(2);
    expect(c.conflict).toBe(false);
  });

  it("the device name alone is not what the guards read", () => {
    const { c, feed } = make();
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"]));
    feed(result(3, [FRY, "0.4.34", "ESP32", "renamed"]));
    expect(c.conflict).toBe(false);
  });

  it.each([
    ["version", [FRY, "0.4.30", "ESP32", "A"]],
    ["chip", [FRY, "0.4.34", "ESP8266", "A"]],
    ["firmware name", ["Other", "0.4.34", "ESP32", "A"]],
    ["a shorter answer", [FRY]],
  ])("a second answer that differs in %s is a conflict", (_what, second) => {
    const { c, feed } = make();
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"]));
    feed(result(3, second));
    expect(c.conflict).toBe(true);
  });

  it("other packets are not answers: another command's result, a state packet, a bad checksum", () => {
    const { c, feed } = make();
    feed(result(7, ["1"])); // network state
    feed(packet(1, [2])); // current state
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"], false)); // damaged
    expect(c.answers).toEqual([]);
    feed(result(3, [FRY, "0.4.34", "ESP32", "A"]));
    expect(c.answers.length).toBe(1);
  });

  it("an answer whose strings run past its data ends cleanly", () => {
    const { c, feed } = make();
    // total length says 9 but the data holds a 200-byte string header and nothing more
    feed(packet(4, [3, 9, 200, 65]));
    expect(c.answers.length).toBe(1);
    expect(c.conflict).toBe(false);
  });

  it("rebaseToLatest drops pre-swap answers after a consistent fresh exchange and refuses empty or conflicting ones (C18-06)", () => {
    const { c, feed } = make();
    let changedEvents = 0;
    c.addEventListener("state-changed", () => {
      changedEvents++;
    });
    feed(result(3, [FRY, "0.4.33", "ESP32", "A"]));
    expect(changedEvents).toBe(0);
    const beforeSwap = c.answers.length;
    // Empty fresh slice fails closed
    expect(c.rebaseToLatest(beforeSwap)).toBe(false);

    // Swap to 0.4.32 -> conflict is set and state-changed fires
    feed(result(3, [FRY, "0.4.32", "ESP32", "B"]));
    expect(c.conflict).toBe(true);
    expect(changedEvents).toBe(1);
    // Consistent single fresh answer rebases cleanly
    expect(c.rebaseToLatest(beforeSwap)).toBe(true);
    expect(c.conflict).toBe(false);
    expect(c.answers).toEqual([[FRY, "0.4.32", "ESP32", "B"]]);

    // Disagreeing fresh exchange refuses to rebase and keeps conflict intact
    const beforeConflict = c.answers.length;
    feed(result(3, [FRY, "0.4.31", "ESP32", "C"]));
    feed(result(3, [FRY, "0.4.35", "ESP32", "D"]));
    expect(c.conflict).toBe(true);
    expect(c.rebaseToLatest(beforeConflict)).toBe(false);
    expect(c.conflict).toBe(true);
  });
});
