import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { parseTimeZoneId, Temporal } from "@stll/time";

import type { TimeEntryExportRow } from "@/api/handlers/time-entries/export-query";
import { toSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { completeRows } from "@/api/tests/helpers/complete-rows";

import { renderTimesheetPdf } from "./export";

const UTC = parseTimeZoneId("UTC") ?? panic("Runtime does not know UTC");

const timeEntryRow = (
  overrides: Partial<TimeEntryExportRow> = {},
): TimeEntryExportRow => ({
  id: toSafeId<"timeEntry">("te_1"),
  activityGroup: "client",
  userId: "user_1",
  workItemId: toSafeId<"entity">("ent_1"),
  dateWorked: "2026-06-14",
  durationMinutes: 120,
  billedMinutes: 60,
  rateAtEntry: cents(10_000),
  currency: "USD",
  narrative: "Work",
  invoiceNarrative: null,
  billable: true,
  noCharge: false,
  status: "approved",
  taskCode: null,
  activityCode: null,
  ...overrides,
});

const renderText = (rows: TimeEntryExportRow[]) =>
  new TextDecoder().decode(
    renderTimesheetPdf({
      rows: completeRows(rows),
      userMap: new Map([["user_1", "Alice"]]),
      timeZone: UTC,
      query: {},
      at: Temporal.Instant.from("2026-06-30T12:00:00Z"),
    }),
  );

describe("renderTimesheetPdf totals", () => {
  test("Total Hours reconciles with billed minutes, not raw duration", () => {
    // Two rows: 60 billed minutes each (durationMinutes is intentionally
    // larger). Total should be 2.00 billed hours, never 4.00 duration hours.
    const text = renderText([timeEntryRow(), timeEntryRow()]);
    expect(text).toContain("Activity group: client");
    expect(text).toContain("Total Hours: 2.00");
    expect(text).not.toContain("Total Hours: 4.00");
  });

  test("totals amounts per currency instead of summing across currencies", () => {
    const text = renderText([
      timeEntryRow({
        currency: "USD",
        billedMinutes: 60,
        rateAtEntry: cents(10_000),
      }),
      timeEntryRow({
        currency: "EUR",
        billedMinutes: 60,
        rateAtEntry: cents(5000),
      }),
      timeEntryRow({
        currency: "USD",
        billedMinutes: 60,
        rateAtEntry: cents(10_000),
      }),
    ]);
    expect(text).toContain("Total Amount: EUR 50.00");
    expect(text).toContain("Total Amount: USD 200.00");
    // EUR sorts before USD; a cross-currency sum (e.g. "250.00") must
    // never appear.
    const eurIndex = text.indexOf("Total Amount: EUR");
    const usdIndex = text.indexOf("Total Amount: USD");
    expect(eurIndex).toBeGreaterThan(-1);
    expect(eurIndex).toBeLessThan(usdIndex);
    expect(text).not.toContain("250.00");
  });
});
