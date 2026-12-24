import { describe, expect, test } from "bun:test";

import {
  normalizeKeepingRaised,
  plainDigits,
  provisionNumberText,
  raisedDigits,
  withoutFootnoteCalls,
} from "./provision-numbering";

test("the digits of a raised index read back", () => {
  for (const [digits, raised] of [
    ["1", "¹"],
    ["23", "²³"],
    ["100", "¹⁰⁰"],
    ["4567890", "⁴⁵⁶⁷⁸⁹⁰"],
  ] as const) {
    expect(raisedDigits(digits)).toBe(raised);
    expect(plainDigits(raised)).toBe(digits);
  }
});

describe("a footnote call beside a provision's number", () => {
  test.each([
    ["Art. 54²⁾", "Art. 54"],
    ["Art. 54²", "Art. 54²"],
    ["Art. 22¹ ²⁾", "Art. 22¹"],
    ["Art. 5¹⁾ ²⁾", "Art. 5"],
    ["Art. 5¹⁾, ²⁾", "Art. 5,"],
    ["z późn. zm.¹²⁾)", "z późn. zm.)"],
    ["Art. 7*⁾ ust. 1", "Art. 7 ust. 1"],
    ["Art. 7\n²⁾", "Art. 7\n"],
    ["Art. 54¹²³⁴⁾", "Art. 54"],
    // As search text writes a raised number after a digit.
    ["Art. 54^2⁾", "Art. 54"],
    ["Art. 22^1 ²⁾", "Art. 22^1"],
    // A level bracket or star closes or marks something else.
    ["pkt 2)", "pkt 2)"],
    ["Art. 54² (uchylony)", "Art. 54² (uchylony)"],
    ["Art. 7* ust. 1", "Art. 7* ust. 1"],
  ])("%j reads as %j", (printed, read) => {
    expect(withoutFootnoteCalls(printed)).toBe(read);
  });

  test("is dropped before folding could level it into an index", () => {
    expect(normalizeKeepingRaised("Art. ５４²⁾")).toBe("Art. 54");
    expect(normalizeKeepingRaised("Art. ２２¹ ²⁾")).toBe("Art. 22¹");
  });

  test("is dropped only where a raised index numbers a provision", () => {
    expect(provisionNumberText("Art. 385^1 ²⁾", "raised")).toBe("Art. 385¹");
    expect(provisionNumberText("§ 10²⁾", "plain")).toBe("§ 10²⁾");
  });
});
