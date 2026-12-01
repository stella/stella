import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  decisionDatePositionOf,
  decodeDecisionDateCursor,
  encodeDecisionDateCursor,
  rawDecisionDate,
} from "@/api/lib/case-law/decision-date-order";

const ID = "0192f5a8-4c3b-7d2e-8f10-1a2b3c4d5e6f";

describe("rawDecisionDate", () => {
  test("keeps date-only text and null", () => {
    expect(rawDecisionDate("2024-03-05")).toBe("2024-03-05");
    expect(rawDecisionDate(null)).toBeNull();
  });

  test("refuses a driver-decoded Date, a timestamp and a missing column", async () => {
    for (const value of [
      new Date("2024-03-05T00:00:00.000Z"),
      "2024-03-05T00:00:00.000Z",
      undefined,
    ]) {
      const refused = await rejectionOf(
        Promise.resolve().then(() => rawDecisionDate(value)),
      );
      expect(String(refused)).toContain("date-only text");
    }
  });

  test("a date read this way round-trips through a date cursor", () => {
    const position = decisionDatePositionOf({
      decisionDate: rawDecisionDate("2024-03-05"),
      id: ID,
    });
    expect(
      decodeDecisionDateCursor(
        encodeDecisionDateCursor("newest", position),
        "newest",
      ),
    ).toEqual(position);
  });
});
