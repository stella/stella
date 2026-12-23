import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { parseTimeZoneId, Temporal } from "@stll/time";

import { BILLING_STATUS } from "@/api/db/schema";
import type { TimeEntryExportRow } from "@/api/handlers/time-entries/export-query";
import { toSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { completeRows } from "@/api/tests/helpers/complete-rows";

import { escapeLedesField, renderLedes } from "./export";

const UTC = parseTimeZoneId("UTC") ?? panic("Runtime does not know UTC");

const timeEntryRow = (
  overrides: Partial<TimeEntryExportRow> = {},
): TimeEntryExportRow => ({
  id: toSafeId<"timeEntry">("te_1"),
  activityGroup: "client",
  userId: "user_1",
  workItemId: toSafeId<"entity">("ent_1"),
  dateWorked: "2026-06-14",
  durationMinutes: 60,
  billedMinutes: 60,
  rateAtEntry: cents(10_000),
  currency: "USD",
  narrative: "Work",
  invoiceNarrative: null,
  billable: true,
  noCharge: false,
  status: BILLING_STATUS.APPROVED,
  taskCode: null,
  activityCode: null,
  ...overrides,
});

// The renderer carries its own billing guard, so the rows here are ones the
// export's SQL conditions would never hand it.
const runExportResult = (rows: TimeEntryExportRow[], userName = "Alice") =>
  renderLedes({
    rows: completeRows(rows),
    userMap: new Map([["user_1", userName]]),
    timeZone: UTC,
    workspaceId: toSafeId<"workspace">("ws_1"),
    at: Temporal.Instant.from("2026-06-30T12:00:00Z"),
  });

const runExport = (rows: TimeEntryExportRow[], userName?: string) =>
  runExportResult(rows, userName).unwrap().body;

test("the renderer takes a complete set, never the rows of a limited read", () => {
  const limited = [timeEntryRow({})];
  const render = () =>
    renderLedes({
      // @ts-expect-error -- a plain array does not say that it is every row
      rows: limited,
      userMap: new Map(),
      timeZone: UTC,
      workspaceId: toSafeId<"workspace">("ws_1"),
      at: Temporal.Instant.from("2026-06-30T12:00:00Z"),
    });
  expect(render().isOk()).toBe(true);
});

describe("renderLedes billing integrity", () => {
  test("excludes non-billable, no-charge, and written-off entries from the LEDES file", () => {
    const output = runExport([
      timeEntryRow({ narrative: "Billable work" }),
      timeEntryRow({ billable: false, narrative: "Internal non-billable" }),
      // The fake bypasses SQL and CHECKs: activity alone must refuse a charged row.
      timeEntryRow({ activityGroup: "internal", narrative: "Internal work" }),
      timeEntryRow({ noCharge: true, narrative: "Written off" }),
      timeEntryRow({
        narrative: "Deleted approved time",
        status: BILLING_STATUS.WRITTEN_OFF,
      }),
    ]);

    expect(output).toContain("Billable work");
    expect(output).not.toContain("Internal non-billable");
    expect(output).not.toContain("Internal work");
    expect(output).not.toContain("Written off");
    expect(output).not.toContain("Deleted approved time");
  });

  test("emits one line item per billable charged entry", () => {
    const output = runExport([
      timeEntryRow({ narrative: "First" }),
      timeEntryRow({ narrative: "Second" }),
    ]);

    const dataLines = output
      .split("\n")
      .filter((line) => line.endsWith("[]") && !line.startsWith("LEDES1998B"))
      // drop the header row (starts with INVOICE_DATE)
      .filter((line) => !line.startsWith("INVOICE_DATE"));

    expect(dataLines).toHaveLength(2);
  });

  test("emits the batch total and billing period identically on every row, unaffected by a skipped line", () => {
    const output = runExport([
      timeEntryRow({
        dateWorked: "2026-06-10",
        billedMinutes: 60,
        rateAtEntry: cents(10_000), // $100.00 line total
        narrative: "First",
      }),
      // Non-billable: must not contribute to the total or widen the period.
      timeEntryRow({
        dateWorked: "2026-01-01",
        billable: false,
        narrative: "Skipped",
      }),
      timeEntryRow({
        dateWorked: "2026-06-20",
        billedMinutes: 120,
        rateAtEntry: cents(15_000), // $300.00 line total
        narrative: "Second",
      }),
    ]);

    const dataLines = output
      .split("\n")
      .filter((line) => line.endsWith("[]") && !line.startsWith("LEDES1998B"))
      .filter((line) => !line.startsWith("INVOICE_DATE"));

    expect(dataLines).toHaveLength(2);

    // Batch total is the sum of the two included lines ($100 + $300), not
    // either line's individual total; the skipped non-billable line does
    // not affect it.
    const expectedInvoiceTotal = "400.00";
    // Billing period spans the two included lines' dates only; the skipped
    // line's earlier date must not widen the period.
    const expectedStart = "20260610";
    const expectedEnd = "20260620";

    for (const line of dataLines) {
      const fields = line.replace(/\[\]$/u, "").split("|");
      expect(fields[4]).toBe(expectedInvoiceTotal); // INVOICE_TOTAL
      expect(fields[5]).toBe(expectedStart); // BILLING_START_DATE
      expect(fields[6]).toBe(expectedEnd); // BILLING_END_DATE
    }

    // Per-line fields still vary: LINE_ITEM_TOTAL (index 12) differs from
    // INVOICE_TOTAL and from each other.
    const firstFields = (dataLines[0] ?? "").replace(/\[\]$/u, "").split("|");
    const secondFields = (dataLines[1] ?? "").replace(/\[\]$/u, "").split("|");
    expect(firstFields[12]).toBe("100.00");
    expect(secondFields[12]).toBe("300.00");
  });

  test("scales rate, line total, and invoice total by the currency's own exponent", () => {
    // JPY has no minor unit: 10,000 stored units are 10,000 yen, not 100.00.
    // An hour at that rate is a 10,000 yen line and a 10,000 yen batch.
    const output = runExport([
      timeEntryRow({
        currency: "JPY",
        rateAtEntry: cents(10_000),
        narrative: "Yen",
      }),
    ]);

    const line = output
      .split("\n")
      .find(
        (row) =>
          row.endsWith("[]") &&
          !row.startsWith("LEDES1998B") &&
          !row.startsWith("INVOICE_DATE"),
      );
    if (line === undefined) {
      throw new TypeError("Expected one LEDES line item");
    }
    const fields = line.replace(/\[\]$/u, "").split("|");

    expect(fields.at(4)).toBe("10000"); // INVOICE_TOTAL
    expect(fields.at(12)).toBe("10000"); // LINE_ITEM_TOTAL
    expect(fields.at(20)).toBe("10000"); // LINE_ITEM_UNIT_COST
  });

  test("fails fast on a mixed-currency batch instead of emitting a cross-currency total", () => {
    // LEDES 1998B has no currency field: a batch spanning USD and EUR has
    // no representable INVOICE_TOTAL, so the export must refuse outright.
    const result = runExportResult([
      timeEntryRow({ currency: "USD", narrative: "Dollar work" }),
      timeEntryRow({ currency: "EUR", narrative: "Euro work" }),
    ]);

    expect(Result.isError(result)).toBe(true);
    if (!Result.isError(result)) {
      throw new TypeError("Expected mixed-currency export to fail");
    }
    expect(result.error).toBeInstanceOf(HandlerError);
    if (!(result.error instanceof HandlerError)) {
      throw new TypeError("Expected a handler error");
    }
    expect(result.error.status).toBe(400);
    expect(result.error.message).toContain("single currency");
  });

  test("rejects unpriced entries instead of emitting zero-value fee lines", () => {
    const result = runExportResult([
      timeEntryRow({ currency: "XXX", rateAtEntry: cents(0) }),
    ]);

    expect(Result.isError(result)).toBe(true);
    if (!Result.isError(result)) {
      throw new TypeError("Expected unpriced export to fail");
    }
    expect(result.error).toBeInstanceOf(HandlerError);
    if (!(result.error instanceof HandlerError)) {
      throw new TypeError("Expected a handler error");
    }
    expect(result.error.message).toContain("without an effective rate");
  });

  test("neutralizes delimiter injection in narrative and timekeeper name", () => {
    const output = runExport(
      [timeEntryRow({ narrative: "first line\nspurious|F|999" })],
      "Eve|Hacker",
    );

    // One entry must remain exactly one record line: the narrative newline
    // must not inject a second line.
    const dataLines = output
      .split("\n")
      .filter((line) => line.endsWith("[]") && !line.startsWith("LEDES1998B"))
      .filter((line) => !line.startsWith("INVOICE_DATE"));
    expect(dataLines).toHaveLength(1);

    // Delimiters in user-controlled fields are replaced with spaces.
    expect(output).toContain("first line spurious F 999");
    expect(output).toContain("Eve Hacker");
    expect(output).not.toContain("Eve|Hacker");
  });
});

describe("escapeLedesField", () => {
  test("replaces pipes, newlines, and carriage returns with spaces", () => {
    expect(escapeLedesField("a|b")).toBe("a b");
    expect(escapeLedesField("line1\nline2")).toBe("line1 line2");
    expect(escapeLedesField("a\r\nb")).toBe("a  b");
    expect(escapeLedesField("a|b\nc|d")).toBe("a b c d");
  });

  test("leaves ordinary text untouched", () => {
    expect(escapeLedesField("Regular narrative, with punctuation.")).toBe(
      "Regular narrative, with punctuation.",
    );
    expect(escapeLedesField("")).toBe("");
  });
});
