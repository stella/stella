import { panic, Result } from "better-result";
import { and, eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import type { HandlerErrorCreditLimit } from "@stll/api-contract/handler-refusal";
import { CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE } from "@stll/api-contract/refusal-constants";
import type { InvoiceDocumentType } from "@stll/invoicing";

import { INVOICE_STATUS, invoiceLines, invoices } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  advanceDeductedError,
  liveDeductedAmount,
} from "@/api/lib/billing/invoice-advance-deductions";
import {
  type CreditedLines,
  creditTotalFits,
  largestFittingNet,
} from "@/api/lib/billing/invoice-credit-limit.logic";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { lockOriginalInvoice } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const tInvoiceDocumentType = v.picklist([
  "invoice",
  "advance",
  "credit_note",
]);
true satisfies [InvoiceDocumentType] extends [
  v.InferOutput<typeof tInvoiceDocumentType>,
]
  ? [v.InferOutput<typeof tInvoiceDocumentType>] extends [InvoiceDocumentType]
    ? true
    : never
  : never;

/** A status revert keeps the issued document frozen; corrections use a credit note. */
export const invoiceContentMutationRefusal = ({
  finalizedAt,
}: {
  finalizedAt: Date | null;
}) =>
  finalizedAt === null
    ? undefined
    : new HandlerError({
        status: 409,
        message:
          "Issued invoice content cannot be edited; create a credit note instead",
      });

export const notCreditable = (message: string, hint: string) =>
  new HandlerError({
    status: 409,
    code: "invoice_line_not_creditable",
    message,
    hint,
  });

const originalLine = alias(invoiceLines, "credit_target");

// Keep the signed difference until the write check: a negative balance
// means even a one-unit overrun must be refused.
const lineNetLeft = sql`abs(${originalLine.netAmount}) - sum(abs(${invoiceLines.netAmount}))`;

/** One balance per linked original line, including draft reservations. */
export const liveLineCreditBalances = (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
) =>
  tx
    .select({ id: originalLine.id, left: lineNetLeft.mapWith(Number) })
    .from(invoices)
    .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
    .innerJoin(
      originalLine,
      and(
        eq(originalLine.invoiceId, originalInvoiceId),
        or(
          eq(invoiceLines.creditedLineId, originalLine.id),
          eq(invoiceLines.amountCreditedLineId, originalLine.id),
        ),
      ),
    )
    .where(
      and(
        eq(invoices.originalInvoiceId, originalInvoiceId),
        eq(invoices.organizationId, originalLine.organizationId),
        ne(invoices.status, INVOICE_STATUS.VOID),
      ),
    )
    .groupBy(originalLine.id, originalLine.netAmount);

/**
 * The caller locks the original before this statement. Count the draft's
 * actual rows alongside other live notes, so an edit replaces its previous
 * reservation and deleting a line or voiding a note returns capacity.
 */
const exceedsOriginalLine = async (
  tx: Transaction,
  {
    invoiceId,
    originalInvoiceId,
  }: {
    invoiceId: SafeId<"invoice">;
    originalInvoiceId: SafeId<"invoice">;
  },
) => {
  const overdrawn = await liveLineCreditBalances(tx, originalInvoiceId)
    .having(
      sql`bool_or(${invoiceLines.invoiceId} = ${invoiceId})
      AND ${lineNetLeft} < 0`,
    )
    .limit(1);
  return overdrawn.length > 0;
};

/** The line a refusal over the original's total names an amount for. */
type LimitedLine = CreditedLines & {
  line: HandlerErrorCreditLimit["line"];
};

type ValidateInvoiceDocumentOptions = {
  workspaceId: SafeId<"workspace">;
  documentType: InvoiceDocumentType;
  originalInvoiceId: SafeId<"invoice"> | null;
  currency: string;
} & (
  | {
      invoiceId: SafeId<"invoice">;
      totalAmount: number;
      /** Left out when the change is to the document, not to a line. */
      limited?: LimitedLine | undefined;
    }
  | { invoiceId?: never; totalAmount?: never; limited?: never }
);

const LIMITED_LINE_NAMES = {
  changed: "the changed line",
  last: "the last line",
} as const satisfies Record<LimitedLine["line"], string>;

const exceedsOriginalError = (creditLimit?: HandlerErrorCreditLimit) =>
  new HandlerError({
    status: 422,
    code: CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE,
    message: "Credit notes together cannot exceed their original invoice",
    ...(creditLimit !== undefined && {
      creditLimit,
      hint:
        creditLimit.netAmountMinor === 0
          ? "Nothing more of the original's total, VAT included, can be credited here. Leave the line out, or void or reduce another credit note."
          : `With the other lines unchanged, ${LIMITED_LINE_NAMES[creditLimit.line]} can have a net amount of at most ${String(creditLimit.netAmountMinor)} (${creditLimit.currency}, minor units).`,
    }),
  });

/** The linked document is authorized and stable until this transaction commits. */
export const validateInvoiceDocument = async (
  tx: Transaction,
  {
    workspaceId,
    documentType,
    originalInvoiceId,
    currency,
    totalAmount,
    invoiceId,
    limited,
  }: ValidateInvoiceDocumentOptions,
): Promise<Result<void, HandlerError>> => {
  if (documentType !== "credit_note") {
    return originalInvoiceId === null
      ? Result.ok(undefined)
      : Result.err(
          new HandlerError({
            status: 422,
            message: "Only a credit note can reference an original invoice",
          }),
        );
  }
  if (originalInvoiceId === null) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "A credit note requires an original invoice",
      }),
    );
  }
  const rows = await lockOriginalInvoice(tx, {
    invoiceId: originalInvoiceId,
    workspaceId,
  });
  const original = rows.at(0);
  if (!original) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Original invoice not found in this matter",
      }),
    );
  }
  if (original.documentType === "credit_note") {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "A credit note cannot reference another credit note",
      }),
    );
  }
  if (
    original.status !== INVOICE_STATUS.FINALIZED &&
    original.status !== INVOICE_STATUS.SENT &&
    original.status !== INVOICE_STATUS.PAID
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Original invoice must be finalized, sent, or paid",
      }),
    );
  }
  if (original.currency !== currency) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Credit note currency must match its original invoice",
      }),
    );
  }
  if (
    original.documentType === "advance" &&
    (await liveDeductedAmount(tx, originalInvoiceId)) > 0
  ) {
    return Result.err(
      advanceDeductedError(
        "An advance deducted on a live invoice cannot be credited",
      ),
    );
  }
  if (totalAmount === undefined) {
    return Result.ok(undefined);
  }
  // The original row serializes reservations across every related credit note.
  // This sum reads through row security, and it is complete: the original is
  // visible only to a caller authorized for every matter it bills
  // (stella_invoice_access), and a credit note bills only those matters
  // (insertInvoiceLines), so every related credit note is visible here.
  if (await exceedsOriginalLine(tx, { invoiceId, originalInvoiceId })) {
    return Result.err(
      notCreditable(
        "Credit notes together exceed an original line's net amount",
        "Reduce the amount by the credits already recorded against that line.",
      ),
    );
  }
  const credits = await tx
    .select({
      amount: sql<string>`coalesce(sum(abs(${invoices.totalAmount})), 0)`,
    })
    .from(invoices)
    .where(
      and(
        invoiceInMatter(invoices, workspaceId),
        eq(invoices.originalInvoiceId, originalInvoiceId),
        ne(invoices.status, INVOICE_STATUS.VOID),
        ne(invoices.id, invoiceId),
      ),
    );
  const credited = credits.at(0);
  if (!credited) {
    return panic("Credit aggregate did not return a row");
  }
  const capacity = {
    originalTotal: original.totalAmount,
    otherCredits: BigInt(credited.amount),
  };
  if (creditTotalFits(capacity, totalAmount)) {
    return Result.ok(undefined);
  }
  if (limited === undefined) {
    return Result.err(exceedsOriginalError());
  }
  const netAmountMinor = largestFittingNet(capacity, limited);
  // With something left, 0 means the other lines alone are too much: no amount
  // of this one helps, and "nothing left" would be untrue.
  return Result.err(
    netAmountMinor === 0 && creditTotalFits(capacity, 1)
      ? exceedsOriginalError()
      : exceedsOriginalError({ line: limited.line, netAmountMinor, currency }),
  );
};

type ActiveInvoiceCreditOptions = {
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
};

export const hasActiveInvoiceCredit = async (
  tx: Transaction,
  { invoiceId, workspaceId }: ActiveInvoiceCreditOptions,
) => {
  const credits = await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        invoiceInMatter(invoices, workspaceId),
        eq(invoices.originalInvoiceId, invoiceId),
        ne(invoices.status, INVOICE_STATUS.VOID),
      ),
    )
    .limit(1);
  return credits.length > 0;
};

/** A line crediting an original line, in full or in part, binds the note to its original. */
export const invoiceHasCreditedLines = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
) =>
  (
    await tx
      .select({ id: invoiceLines.id })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.invoiceId, invoiceId),
          or(
            isNotNull(invoiceLines.creditedLineId),
            isNotNull(invoiceLines.amountCreditedLineId),
          ),
        ),
      )
      .limit(1)
  ).length > 0;
