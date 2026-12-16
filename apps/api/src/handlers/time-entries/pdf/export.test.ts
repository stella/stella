import { describe, expect, test } from "bun:test";

import type { ScopedDb } from "@/api/db/safe-db";
import { toSafeId } from "@/api/lib/branded-types";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

import { exportPdfHandler } from "./export";

const timeEntryRow = (overrides: Record<string, unknown> = {}) => ({
  id: toSafeId<"timeEntry">("te_1"),
  activityGroup: "client",
  userId: "user_1",
  workItemId: toSafeId<"entity">("ent_1"),
  dateWorked: "2026-06-14",
  durationMinutes: 120,
  billedMinutes: 60,
  rateAtEntry: 10_000,
  currency: "USD",
  narrative: "Work",
  invoiceNarrative: null,
  billable: true,
  status: "approved",
  ...overrides,
});

const scopedDbReturning = (rows: unknown[]): ScopedDb => {
  let call = 0;
  return scopedDbDouble(async () => {
    call += 1;
    return call === 1
      ? { rows, timeZone: "UTC" }
      : [{ id: "user_1", name: "Alice" }];
  });
};

describe("exportPdfHandler totals", () => {
  test("Total Hours reconciles with billed minutes, not raw duration", async () => {
    // Two rows: 60 billed minutes each (durationMinutes is intentionally
    // larger). Total should be 2.00 billed hours, never 4.00 duration hours.
    const pdf = await exportPdfHandler({
      scopedDb: scopedDbReturning([timeEntryRow(), timeEntryRow()]),
      workspaceId: toSafeId<"workspace">("ws_1"),
      organizationId: toSafeId<"organization">("org_1"),
      query: {},
    });

    const text = new TextDecoder().decode(pdf);
    expect(text).toContain("Activity group: client");
    expect(text).toContain("Total Hours: 2.00");
    expect(text).not.toContain("Total Hours: 4.00");
  });

  test("totals amounts per currency instead of summing across currencies", async () => {
    const pdf = await exportPdfHandler({
      scopedDb: scopedDbReturning([
        timeEntryRow({
          currency: "USD",
          billedMinutes: 60,
          rateAtEntry: 10_000,
        }),
        timeEntryRow({
          currency: "EUR",
          billedMinutes: 60,
          rateAtEntry: 5000,
        }),
        timeEntryRow({
          currency: "USD",
          billedMinutes: 60,
          rateAtEntry: 10_000,
        }),
      ]),
      workspaceId: toSafeId<"workspace">("ws_1"),
      organizationId: toSafeId<"organization">("org_1"),
      query: {},
    });

    const text = new TextDecoder().decode(pdf);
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
