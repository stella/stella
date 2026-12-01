import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  INVOICE_ATTACHMENT,
  INVOICE_BILLING_PURPOSE,
  invoiceLines,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const originalLine = alias(invoiceLines, "credited_original_line");

type CreditedWork = {
  lines: {
    id: SafeId<"invoiceLine">;
    workspaceId: SafeId<"workspace">;
  }[];
  timeEntryIds: SafeId<"timeEntry">[];
  expenseIds: SafeId<"expense">[];
};

/**
 * The work a credit note's `credited_line` lines take back: each original
 * line it names, the time entry or expense that line bills, and for a flat-fee
 * line the entries the fee covers. A credit note bills one original, so every
 * line here belongs to it.
 */
export const readCreditedWork = async (
  tx: Transaction,
  creditNoteId: SafeId<"invoice">,
): Promise<CreditedWork> => {
  // A credit note holds at most the line limit, and a flat-fee invoice covers
  // at most a matter's entries, so an overflow is a broken invariant.
  const linesRead = await readBounded(
    tx
      .select({
        id: originalLine.id,
        invoiceId: originalLine.invoiceId,
        workspaceId: originalLine.workspaceId,
        timeEntryId: originalLine.timeEntryId,
        expenseId: originalLine.expenseId,
        billingPurpose: originalLine.billingPurpose,
      })
      .from(invoiceLines)
      .innerJoin(originalLine, eq(originalLine.id, invoiceLines.creditedLineId))
      .where(eq(invoiceLines.invoiceId, creditNoteId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (linesRead.type === "overflow") {
    return panic("A credit note holds more lines than an invoice may");
  }
  const lines = linesRead.rows;
  const flatFeeInvoices = [
    ...new Set(
      lines
        .filter(
          (line) => line.billingPurpose === INVOICE_BILLING_PURPOSE.FLAT_FEE,
        )
        .map((line) => line.invoiceId),
    ),
  ];
  const coveredRead =
    flatFeeInvoices.length === 0
      ? { type: "complete" as const, rows: [] }
      : await readBounded(
          tx
            .select({ id: timeEntries.id })
            .from(timeEntries)
            .where(
              and(
                inArray(timeEntries.invoiceId, flatFeeInvoices),
                eq(timeEntries.invoiceAttachment, INVOICE_ATTACHMENT.COVERED),
              ),
            ),
          LIMITS.timeEntriesPerWorkspace,
        );
  if (coveredRead.type === "overflow") {
    return panic("A flat fee covers more entries than a matter holds");
  }
  const covered = coveredRead.rows;
  return {
    lines: lines.map((line) => ({
      id: line.id,
      workspaceId: line.workspaceId,
    })),
    timeEntryIds: [
      ...lines.flatMap((line) =>
        line.timeEntryId === null ? [] : [line.timeEntryId],
      ),
      ...covered.map((entry) => entry.id),
    ],
    expenseIds: lines.flatMap((line) =>
      line.expenseId === null ? [] : [line.expenseId],
    ),
  };
};

/** The credited work no longer matches what the transition locked or read. */
export const creditedWorkChanged = () =>
  new HandlerError({
    status: 409,
    code: "time_entry_selection_changed",
    message: "The credited work changed while the credit note was issued",
    hint: "Reload the credit note and issue it again.",
  });
