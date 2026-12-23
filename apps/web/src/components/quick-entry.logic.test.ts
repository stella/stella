import { describe, expect, test } from "bun:test";

import { APIError } from "@/lib/errors/api";

import { quickEntryRefusalKey } from "./quick-entry.logic";

describe("quick entry refusal messages", () => {
  test("selects actionable messages from typed API error codes", () => {
    for (const [code, key] of [
      ["invalid_date_worked", "billing.quickEntry.invalidDate"],
      ["future_date_worked", "billing.quickEntry.futureDate"],
      ["outside_edit_window", "billing.quickEntry.outsideEditWindow"],
      ["narrative_required", "billing.quickEntry.narrativeRequired"],
      ["time_period_locked", "billing.quickEntry.periodLocked"],
    ] as const) {
      expect(
        quickEntryRefusalKey(
          new APIError({ code, status: 400, message: "Refused" }),
        ),
      ).toBe(key);
    }
  });

  test("shows the generic failure for unknown, missing and untyped codes", () => {
    for (const error of [
      new APIError({ code: "unknown", status: 500, message: "Failed" }),
      new APIError({ status: 500, message: "Failed" }),
      { code: "narrative_required", status: 400, message: "Refused" },
      null,
    ]) {
      expect(quickEntryRefusalKey(error)).toBe("errors.actionFailed");
    }
  });
});
