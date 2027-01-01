import { Result } from "better-result";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import type { InvoiceLanguage } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import type { InvoiceDocumentType } from "@stll/invoicing";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import {
  expenses,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  sellerProfiles,
  settlementAccounts,
  timeEntries,
} from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { FieldDiffs } from "@/api/lib/audit-log";
import {
  creditNoteSellerRefusal,
  readCreditNoteSeller,
} from "@/api/lib/billing/credit-note-seller";
import {
  advanceDeductionsInputSchema,
  applyAdvanceDeductionChange,
  planAdvanceDeductionChange,
} from "@/api/lib/billing/invoice-advance-deductions";
import { flatFeeInvoiceRefusal } from "@/api/lib/billing/invoice-arrangements";
import {
  invoiceHasCreditedLines,
  tInvoiceDocumentType,
  validateInvoiceDocument,
} from "@/api/lib/billing/invoice-document-type";
import { recalculateInvoiceTotals } from "@/api/lib/billing/invoice-lines";
import { paymentInstructionRefusal } from "@/api/lib/billing/invoice-payment-instruction";
import { addressCountry } from "@/api/lib/billing/invoice-prefill.logic";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import {
  displayNameSchema,
  invoiceLanguageSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { lockInvoiceInStatus } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { pickDefined } from "@/api/lib/pick-defined";

const updateInvoiceBodySchema = v.object({
  // Instructions belong to the original draft and cannot be patched away.
  paymentInstruction: v.exactOptional(v.never()),
  invoiceNumber: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
  ),
  documentType: v.exactOptional(tInvoiceDocumentType),
  originalInvoiceId: v.exactOptional(v.nullable(resourceIdSchema("invoice"))),
  invoiceDate: v.exactOptional(apiDateSchema),
  dueDate: v.exactOptional(v.nullable(apiDateSchema)),
  reference: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(256)))),
  currency: v.exactOptional(currencyCodeSchema),
  language: v.exactOptional(invoiceLanguageSchema),
  notes: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
  taxableSupplyDate: v.exactOptional(v.nullable(apiDateSchema)),
  sellerProfileId: v.exactOptional(
    v.nullable(resourceIdSchema("sellerProfile")),
  ),
  settlementAccountId: v.exactOptional(
    v.nullable(resourceIdSchema("settlementAccount")),
  ),
  buyerName: v.exactOptional(v.nullable(displayNameSchema({ maxLength: 512 }))),
  buyerRegistrationId: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(64))),
  ),
  buyerTaxId: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(64)))),
  buyerVatId: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(64)))),
  buyerAddressLine1: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(512))),
  ),
  buyerAddressLine2: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(512))),
  ),
  buyerCity: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(256)))),
  buyerPostalCode: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(32))),
  ),
  buyerCountry: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(128))),
  ),
  advanceDeductions: v.exactOptional(advanceDeductionsInputSchema),
});

const retainsInstruction = (
  existing: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>,
  body: v.InferOutput<typeof updateInvoiceBodySchema>,
) => {
  if (Object.hasOwn(body, "paymentInstruction")) {
    return false;
  }
  if (
    existing.paymentInstruction !== null &&
    ((body.documentType ?? existing.documentType) !== existing.documentType ||
      (body.sellerProfileId !== undefined &&
        body.sellerProfileId !== existing.sellerProfileId) ||
      (body.currency !== undefined && body.currency !== existing.currency) ||
      (body.buyerCountry !== undefined &&
        addressCountry(body.buyerCountry) !== "CZ"))
  ) {
    return false;
  }
  return true;
};
const BUYER_FIELDS = [
  "buyerName",
  "buyerRegistrationId",
  "buyerTaxId",
  "buyerVatId",
  "buyerAddressLine1",
  "buyerAddressLine2",
  "buyerCity",
  "buyerPostalCode",
  "buyerCountry",
] as const;

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

type InvoiceUpdateSource = {
  currency: string;
  language: InvoiceLanguage;
  dueDate: string | null;
  invoiceDate: string;
  invoiceNumber: string | null;
  documentType: InvoiceDocumentType;
  originalInvoiceId: string | null;
  notes: string | null;
  reference: string | null;
  sellerProfileId: string | null;
  settlementAccountId: string | null;
  taxableSupplyDate: string | null;
};

type InvoiceUpdateChanges = Partial<InvoiceUpdateSource>;

type InvoiceUpdateResult =
  | { status: "updated"; id: SafeId<"invoice"> }
  | { status: "not-updated" }
  | { status: "currency-has-entries" };

const buildInvoiceUpdateAuditChanges = (
  existing: InvoiceUpdateSource,
  changedFields: InvoiceUpdateChanges,
): FieldDiffs => {
  const changes: FieldDiffs = {};
  if (changedFields.documentType !== undefined) {
    changes["documentType"] = {
      old: existing.documentType,
      new: changedFields.documentType,
    };
  }
  if (changedFields.originalInvoiceId !== undefined) {
    changes["originalInvoiceId"] = {
      old: existing.originalInvoiceId,
      new: changedFields.originalInvoiceId,
    };
  }
  if (changedFields.invoiceNumber !== undefined) {
    changes["invoiceNumber"] = {
      old: existing.invoiceNumber,
      new: changedFields.invoiceNumber,
    };
  }
  if (changedFields.invoiceDate !== undefined) {
    changes["invoiceDate"] = {
      old: existing.invoiceDate,
      new: changedFields.invoiceDate,
    };
  }
  if (changedFields.dueDate !== undefined) {
    changes["dueDate"] = {
      old: existing.dueDate,
      new: changedFields.dueDate,
    };
  }
  if (changedFields.reference !== undefined) {
    changes["reference"] = {
      old: existing.reference,
      new: changedFields.reference,
    };
  }
  if (changedFields.notes !== undefined) {
    changes["notes"] = { old: existing.notes, new: changedFields.notes };
  }
  if (changedFields.currency !== undefined) {
    changes["currency"] = {
      old: existing.currency,
      new: changedFields.currency,
    };
  }
  if (changedFields.language !== undefined) {
    changes["language"] = {
      old: existing.language,
      new: changedFields.language,
    };
  }
  if (changedFields.taxableSupplyDate !== undefined) {
    changes["taxableSupplyDate"] = {
      old: existing.taxableSupplyDate,
      new: changedFields.taxableSupplyDate,
    };
  }
  if (changedFields.sellerProfileId !== undefined) {
    changes["sellerProfileId"] = {
      old: existing.sellerProfileId,
      new: changedFields.sellerProfileId,
    };
  }
  const nextChanges: FieldDiffs = {
    ...changes,
    ...(changedFields.settlementAccountId === undefined
      ? {}
      : {
          settlementAccountId: {
            old: existing.settlementAccountId,
            new: changedFields.settlementAccountId,
          },
        }),
  };
  return nextChanges;
};

type InvoiceEntriesScope = {
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
  lines: "all" | "entry-sourced";
};
const invoiceHasEntries = async (
  tx: Transaction,
  { invoiceId, lines }: InvoiceEntriesScope,
) => {
  const line = await tx
    .select({ id: invoiceLines.id })
    .from(invoiceLines)
    .where(
      and(
        eq(invoiceLines.invoiceId, invoiceId),
        lines === "entry-sourced"
          ? ne(invoiceLines.source, INVOICE_LINE_SOURCE.MANUAL)
          : undefined,
      ),
    )
    .limit(1);
  if (line.at(0)) {
    return true;
  }

  const attachedTimeEntry = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(and(eq(timeEntries.invoiceId, invoiceId)))
    .limit(1);
  if (attachedTimeEntry.at(0)) {
    return true;
  }

  const attachedExpense = await tx
    .select({ id: expenses.id })
    .from(expenses)
    .where(and(eq(expenses.invoiceId, invoiceId)))
    .limit(1);
  if (attachedExpense.at(0)) {
    return true;
  }
  return false;
};

/** The draft row's own fields; the caller holds its lock and audits the change. */
const updateDraftRow = async (
  tx: Transaction,
  {
    invoiceId,
    workspaceId,
    documentType,
    set,
  }: {
    invoiceId: SafeId<"invoice">;
    workspaceId: SafeId<"workspace">;
    /** Always written: an edit of the deductions alone names no other column. */
    documentType: InvoiceDocumentType;
    set: Partial<typeof invoices.$inferInsert>;
  },
) =>
  // audit: skip - the calling update records the changed fields
  await tx
    .update(invoices)
    .set({ ...set, documentType })
    .where(
      and(
        eq(invoices.id, invoiceId),
        invoiceInMatter(invoices, workspaceId),
        eq(invoices.status, INVOICE_STATUS.DRAFT),
      ),
    )
    .returning({ id: invoices.id });

/** A credit note stores its lines negative; changing to or from one flips them. */
const negateLineAmounts = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
  now: Date,
) =>
  // audit: skip - the calling update records the document type change
  await tx
    .update(invoiceLines)
    .set({
      netAmount: sql`-${invoiceLines.netAmount}`,
      vatAmount: sql`-${invoiceLines.vatAmount}`,
      grossAmount: sql`-${invoiceLines.grossAmount}`,
      updatedAt: now,
    })
    .where(and(eq(invoiceLines.invoiceId, invoiceId)));

/** Lines that credit the original keep the credit note's type and original. */
type CreditNoteDocument = {
  documentType: InvoiceDocumentType;
  originalInvoiceId: SafeId<"invoice"> | null;
};
const creditedLinesPinDocument = async (
  tx: Transaction,
  existing: CreditNoteDocument & { id: SafeId<"invoice"> },
  next: CreditNoteDocument,
) =>
  (next.documentType !== existing.documentType ||
    next.originalInvoiceId !== existing.originalInvoiceId) &&
  (await invoiceHasCreditedLines(tx, existing.id))
    ? new HandlerError({
        status: 409,
        code: "invoice_line_not_creditable",
        message:
          "Lines that credit the original keep the credit note's type and original",
        hint: "Delete those lines first, then change the document type or original invoice.",
      })
    : null;

type IssuedIdentity = CreditNoteDocument & {
  sellerProfileId: SafeId<"sellerProfile"> | null;
};

/**
 * What an issued invoice reverted to draft keeps: its document type, the
 * original it corrects, its seller (its first issue recorded the seller's VAT
 * status) and its assigned number. One owner, so a reverted draft never
 * reissues as another document.
 */
const issuedIdentityRefusal = (
  existing: IssuedIdentity & {
    finalizedAt: Date | null;
    invoiceNumber: string | null;
  },
  next: IssuedIdentity & { invoiceNumber: string | null | undefined },
) =>
  existing.finalizedAt === null ||
  (next.documentType === existing.documentType &&
    next.originalInvoiceId === existing.originalInvoiceId &&
    next.sellerProfileId === existing.sellerProfileId &&
    (next.invoiceNumber === undefined ||
      next.invoiceNumber === existing.invoiceNumber))
    ? null
    : new HandlerError({
        status: 409,
        code: "invoice_issued_identity_locked",
        message:
          "Document type, original invoice, seller, and assigned number cannot be cleared or changed after finalize",
        hint: "Finalize the invoice again as it was issued, take it back as removal in invoices.get says (delete or correct it), then bill on a new invoice.",
      });

type SellerProfileAvailabilityOptions = {
  sellerProfileId: SafeId<"sellerProfile">;
  organizationId: SafeId<"organization">;
};
const sellerProfileIsAvailable = async (
  tx: Transaction,
  { sellerProfileId, organizationId }: SellerProfileAvailabilityOptions,
) => {
  const [profile] = await tx
    .select({ id: sellerProfiles.id })
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.id, sellerProfileId),
        eq(sellerProfiles.organizationId, organizationId),
        isNull(sellerProfiles.archivedAt),
      ),
    )
    .limit(1);
  return profile !== undefined;
};

type SellerChangeOptions = {
  existing: IssuedIdentity;
  next: IssuedIdentity;
  requestedSellerId: SafeId<"sellerProfile"> | null | undefined;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
};
const sellerChangeRefusal = async (
  tx: Transaction,
  {
    existing,
    next,
    requestedSellerId,
    workspaceId,
    organizationId,
  }: SellerChangeOptions,
): Promise<HandlerError | null> => {
  const creditedSellerId = await readCreditNoteSeller(tx, next, workspaceId);
  // A draft stored with another seller stays editable otherwise.
  if (
    creditedSellerId !== null &&
    next.sellerProfileId !== creditedSellerId &&
    (next.sellerProfileId !== existing.sellerProfileId ||
      next.documentType !== existing.documentType ||
      next.originalInvoiceId !== existing.originalInvoiceId)
  ) {
    return creditNoteSellerRefusal(creditedSellerId);
  }
  if (
    requestedSellerId === undefined ||
    requestedSellerId === null ||
    // The original's seller is right for its credit note even when archived.
    requestedSellerId === creditedSellerId ||
    (await sellerProfileIsAvailable(tx, {
      sellerProfileId: requestedSellerId,
      organizationId,
    }))
  ) {
    return null;
  }
  return new HandlerError({
    status: 400,
    code: "seller_profile_not_found",
    message: "Seller profile not found or archived",
    hint: "List seller profiles with seller-profiles.list and pass an active sellerProfileId.",
  });
};

type SettlementAccountChangeOptions = {
  existing: {
    finalizedAt: Date | null;
    sellerProfileId: SafeId<"sellerProfile"> | null;
    settlementAccountId: SafeId<"settlementAccount"> | null;
  };
  nextSellerProfileId: SafeId<"sellerProfile"> | null;
  nextCurrency: string;
  requestedAccountId: SafeId<"settlementAccount"> | null | undefined;
  organizationId: SafeId<"organization">;
};

const settlementAccountChangeRefusal = async (
  tx: Transaction,
  {
    existing,
    nextSellerProfileId,
    nextCurrency,
    requestedAccountId,
    organizationId,
  }: SettlementAccountChangeOptions,
): Promise<HandlerError | null> => {
  if (
    existing.finalizedAt !== null &&
    requestedAccountId !== undefined &&
    requestedAccountId !== existing.settlementAccountId
  ) {
    return new HandlerError({
      status: 409,
      code: "invoice_issued_identity_locked",
      message: "Settlement account cannot be changed after first finalize",
      hint: "Issued invoices preserve their snapshotted settlement coordinates.",
    });
  }
  if (requestedAccountId === undefined || requestedAccountId === null) {
    return null;
  }
  if (nextSellerProfileId === null) {
    return new HandlerError({
      status: 400,
      code: "settlement_account_not_found",
      message: "Select a seller profile before choosing a settlement account",
      hint: "Set sellerProfileId together with settlementAccountId.",
    });
  }
  const [account] = await tx
    .select({
      id: settlementAccounts.id,
      currency: settlementAccounts.currency,
    })
    .from(settlementAccounts)
    .where(
      and(
        eq(settlementAccounts.id, requestedAccountId),
        eq(settlementAccounts.organizationId, organizationId),
        eq(settlementAccounts.sellerProfileId, nextSellerProfileId),
        isNull(settlementAccounts.archivedAt),
      ),
    )
    .limit(1);
  if (!account) {
    return new HandlerError({
      status: 400,
      code: "settlement_account_not_found",
      message:
        "Settlement account not found, archived, or belongs to another seller profile",
      hint: "List active accounts with seller-profiles.accounts.list and pass an active settlementAccountId.",
    });
  }
  if (account.currency !== nextCurrency) {
    return new HandlerError({
      status: 400,
      code: "settlement_account_currency_mismatch",
      message: `Settlement account currency (${account.currency}) does not match invoice currency (${nextCurrency})`,
      hint: "Select a settlement account in the invoice currency or clear the selection.",
    });
  }
  return null;
};

const clearsSettlementAccount = ({
  existing,
  nextSellerProfileId,
  nextCurrency,
  requestedAccountId,
}: {
  existing: {
    sellerProfileId: SafeId<"sellerProfile"> | null;
    currency: string;
    settlementAccountId: SafeId<"settlementAccount"> | null;
  };
  nextSellerProfileId: SafeId<"sellerProfile"> | null;
  nextCurrency: string;
  requestedAccountId: SafeId<"settlementAccount"> | null | undefined;
}) =>
  (nextSellerProfileId !== existing.sellerProfileId ||
    nextCurrency !== existing.currency) &&
  requestedAccountId === undefined &&
  existing.settlementAccountId !== null;

const applyDraftRowAndDeductions = async (
  tx: Transaction,
  {
    scope,
    documentType,
    finalSet,
    signChanged,
    deductionChange,
    now,
    recordAuditEvent,
  }: {
    scope: { invoiceId: SafeId<"invoice">; workspaceId: SafeId<"workspace"> };
    documentType: InvoiceDocumentType;
    finalSet: Partial<typeof invoices.$inferInsert>;
    signChanged: boolean;
    deductionChange: Awaited<
      ReturnType<typeof planAdvanceDeductionChange>
    > extends Result<infer T, HandlerError>
      ? T
      : never;
    now: Date;
    recordAuditEvent: Parameters<typeof recalculateInvoiceTotals>[2];
  },
): Promise<Result<{ id: SafeId<"invoice"> } | null, HandlerError>> => {
  if (signChanged) {
    await negateLineAmounts(tx, scope.invoiceId, now);
  }
  const updated = await updateDraftRow(tx, {
    ...scope,
    documentType,
    set: finalSet,
  });
  const written = await applyAdvanceDeductionChange(tx, deductionChange, {
    ...scope,
    now,
    recordAuditEvent,
  });
  if (written.isErr()) {
    return Result.err(written.error);
  }
  if (signChanged || deductionChange.type === "replace") {
    const totals = await recalculateInvoiceTotals(tx, scope, recordAuditEvent);
    if (totals.isErr()) {
      return Result.err(totals.error);
    }
  }
  return Result.ok(updated.at(0) ?? null);
};

const CHANGED_INVOICE_FIELDS = [
  "invoiceNumber",
  "documentType",
  "originalInvoiceId",
  "invoiceDate",
  "dueDate",
  "reference",
  "notes",
  "currency",
  "language",
  "taxableSupplyDate",
  "sellerProfileId",
  "settlementAccountId",
] as const;

const updateInvoice = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Change a draft invoice's number, issue date (invoiceDate), taxable " +
      "supply date, due date, reference, notes, currency, issuing seller " +
      "profile, buyer details as they should read on the document, or the " +
      "advances it deducts. " +
      "Omitted fields stay unchanged; null clears an optional field. Only " +
      "draft invoices can be edited. Type, original invoice, issuing seller " +
      "profile, and assigned number become immutable after the first finalize, " +
      "including after reverting to draft; changing one is refused with " +
      "invoice_issued_identity_locked. Credit notes " +
      "require an eligible original in the same matter and keep its seller " +
      "(credit_note_seller_differs). Currency cannot change while " +
      "the invoice has lines or attached entries. advanceDeductions replaces the " +
      "paid advances a draft final invoice (documentType invoice) deducts: each " +
      "{ advanceInvoiceId, amount } takes a gross amount in minor units, at most " +
      "what the advance has paid and not yet deducted elsewhere, from an issued " +
      "advance of the same seller, client, matter and currency; [] removes them. " +
      "Only a draft that was never finalized can set or clear them: a reverted " +
      "invoice keeps the deductions it was issued with. " +
      "invoices.get lists the eligible ones as deductibleAdvances. The deduction is " +
      "split across the advance's VAT rates and takes the VAT it stated, and the " +
      "invoice's totals and amount due are its lines minus the deductions; refusals " +
      "carry advance_deduction_refused.",
    permissions: { invoice: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: invoiceRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: invoiceParamsSchema,
    body: updateInvoiceBodySchema,
  },
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const changedFields = pickDefined(body, CHANGED_INVOICE_FIELDS);
    const changedBuyerFields = pickDefined(body, BUYER_FIELDS);
    const set = { ...changedFields, ...changedBuyerFields };
    const now = new Date();

    const result = yield* Result.await(
      resultTx(
        safeDb,
        async (tx): Promise<Result<InvoiceUpdateResult, HandlerError>> => {
          const existing = await lockInvoiceInStatus(tx, {
            invoiceId: params.invoiceId,
            workspaceId,
            status: INVOICE_STATUS.DRAFT,
            matterLocks: { type: "acquire" },
          });
          if (!existing) {
            return Result.ok({ status: "not-updated" });
          }

          const documentType =
            changedFields.documentType ?? existing.documentType;
          if (
            existing.billingMode === "flat_fee" &&
            documentType !== "invoice"
          ) {
            return Result.err(flatFeeInvoiceRefusal());
          }
          const originalInvoiceId =
            changedFields.originalInvoiceId === undefined
              ? existing.originalInvoiceId
              : changedFields.originalInvoiceId;
          const next = {
            documentType,
            originalInvoiceId,
            sellerProfileId:
              changedFields.sellerProfileId === undefined
                ? existing.sellerProfileId
                : changedFields.sellerProfileId,
          };
          if (!retainsInstruction(existing, body)) {
            return Result.err(paymentInstructionRefusal());
          }
          const issued = issuedIdentityRefusal(existing, {
            ...next,
            invoiceNumber: changedFields.invoiceNumber,
          });
          if (issued !== null) {
            return Result.err(issued);
          }
          const pinned = await creditedLinesPinDocument(tx, existing, {
            documentType,
            originalInvoiceId,
          });
          if (pinned !== null) {
            return Result.err(pinned);
          }
          if (
            documentType === "credit_note" &&
            documentType !== existing.documentType &&
            (await invoiceHasEntries(tx, {
              invoiceId: params.invoiceId,
              workspaceId,
              lines: "entry-sourced",
            }))
          ) {
            return Result.err(
              new HandlerError({
                status: 422,
                message: "Credit notes cannot bill time entries or expenses",
              }),
            );
          }
          const valid = await validateInvoiceDocument(tx, {
            invoiceId: params.invoiceId,
            workspaceId,
            documentType,
            originalInvoiceId,
            currency: changedFields.currency ?? existing.currency,
            totalAmount: existing.totalAmount,
          });
          if (valid.isErr()) {
            return Result.err(valid.error);
          }

          const seller = await sellerChangeRefusal(tx, {
            existing,
            next,
            requestedSellerId: changedFields.sellerProfileId,
            workspaceId,
            organizationId: session.activeOrganizationId,
          });
          if (seller !== null) {
            return Result.err(seller);
          }

          const nextCurrency = changedFields.currency ?? existing.currency;
          const accountRefusal = await settlementAccountChangeRefusal(tx, {
            existing,
            nextSellerProfileId: next.sellerProfileId,
            nextCurrency,
            requestedAccountId: changedFields.settlementAccountId,
            organizationId: session.activeOrganizationId,
          });
          if (accountRefusal !== null) {
            return Result.err(accountRefusal);
          }
          const finalSet = clearsSettlementAccount({
            existing,
            nextSellerProfileId: next.sellerProfileId,
            nextCurrency,
            requestedAccountId: changedFields.settlementAccountId,
          })
            ? { ...set, settlementAccountId: null }
            : set;

          if (
            changedFields.currency !== undefined &&
            changedFields.currency !== existing.currency &&
            (await invoiceHasEntries(tx, {
              invoiceId: params.invoiceId,
              workspaceId,
              lines: "all",
            }))
          ) {
            return Result.ok({ status: "currency-has-entries" });
          }

          const deductionChange = await planAdvanceDeductionChange(tx, {
            invoiceId: params.invoiceId,
            existing,
            changes: { ...changedFields, documentType },
            requested: body.advanceDeductions,
          });
          if (deductionChange.isErr()) {
            return Result.err(deductionChange.error);
          }

          const signChanged =
            (documentType === "credit_note") !==
            (existing.documentType === "credit_note");
          const applied = await applyDraftRowAndDeductions(tx, {
            scope: { invoiceId: params.invoiceId, workspaceId },
            documentType,
            finalSet,
            signChanged,
            deductionChange: deductionChange.value,
            now,
            recordAuditEvent,
          });
          if (applied.isErr()) {
            return Result.err(applied.error);
          }
          const row = applied.value;
          if (!row) {
            return Result.ok({ status: "not-updated" });
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
            resourceId: row.id,
            changes: buildInvoiceUpdateAuditChanges(existing, changedFields),
            // Buyer details are personal data: record which changed, not values.
            metadata: { changedBuyerFields: Object.keys(changedBuyerFields) },
          });
          return Result.ok({ status: "updated", id: row.id });
        },
      ),
    );

    if (result.status === "currency-has-entries") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invoice currency cannot change while entries are attached",
        }),
      );
    }
    if (result.status === "not-updated") {
      return Result.err(
        new HandlerError({
          status: 409,
          message: "Invoice not found or not in draft status",
        }),
      );
    }
    return Result.ok({ id: result.id });
  },
);

export default updateInvoice;
