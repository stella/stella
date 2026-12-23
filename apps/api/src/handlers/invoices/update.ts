import { Result } from "better-result";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import type { InvoiceLanguage } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { INVOICE_BUYER_LIMITS } from "@stll/api-contract/billing";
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
  timeEntries,
} from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder, FieldDiffs } from "@/api/lib/audit-log";
import {
  advanceDeductionsInputSchema,
  applyAdvanceDeductionChange,
  planAdvanceDeductionChange,
} from "@/api/lib/billing/invoice-advance-deductions";
import { flatFeeInvoiceRefusal } from "@/api/lib/billing/invoice-arrangements";
import {
  invoiceContentMutationRefusal,
  invoiceHasCreditedLines,
  tInvoiceDocumentType,
  validateInvoiceDocument,
} from "@/api/lib/billing/invoice-document-type";
import { redecideDraftLineVat } from "@/api/lib/billing/invoice-line-vat";
import {
  lockDraftInvoiceForLines,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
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
  buyerName: v.exactOptional(
    v.nullable(
      displayNameSchema({ maxLength: INVOICE_BUYER_LIMITS.nameMaxChars }),
    ),
  ),
  buyerRegistrationId: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(64))),
  ),
  buyerTaxId: v.exactOptional(v.nullable(v.pipe(v.string(), v.maxLength(64)))),
  buyerVatId: v.exactOptional(
    v.nullable(
      v.pipe(v.string(), v.maxLength(INVOICE_BUYER_LIMITS.vatIdMaxChars)),
    ),
  ),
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
  recalculateVat: v.exactOptional(v.literal(true)),
});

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

/** The fields that decide the VAT of a draft's lines. */
const VAT_FIELDS = [
  "sellerProfileId",
  "buyerVatId",
  "buyerCountry",
  "invoiceDate",
  "taxableSupplyDate",
  "documentType",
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
  taxableSupplyDate: string | null;
};

type InvoiceUpdateChanges = Partial<InvoiceUpdateSource>;

type InvoiceUpdateResult =
  | { status: "updated"; id: SafeId<"invoice"> }
  | { status: "not-updated" }
  | { status: "currency-has-entries" }
  | { status: "seller-profile-not-found" };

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
  return changes;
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
    set,
  }: {
    invoiceId: SafeId<"invoice">;
    workspaceId: SafeId<"workspace">;
    set: Partial<typeof invoices.$inferInsert>;
  },
) =>
  // audit: skip - the calling update records the changed fields
  await tx
    .update(invoices)
    .set(set)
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
  (await invoiceHasCreditedLines(tx, existing.id, "any"))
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

type SettleLineVatOptions = {
  scope: Omit<Parameters<typeof lockDraftInvoiceForLines>[1], "matterLocks">;
  draft: Parameters<typeof redecideDraftLineVat>[1]["draft"];
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** Attached entries still without a line get theirs first, so none is missed. */
const settleLineVat = async (
  tx: Transaction,
  { scope, draft, now, recordAuditEvent }: SettleLineVatOptions,
) => {
  const lines = await lockDraftInvoiceForLines(
    tx,
    { ...scope, matterLocks: { type: "acquire" } },
    recordAuditEvent,
  );
  return lines.isErr()
    ? Result.err(lines.error)
    : await redecideDraftLineVat(tx, {
        invoiceId: scope.invoiceId,
        organizationId: scope.organizationId,
        draft,
        now,
      });
};

type SettleDraftAmountsOptions = {
  scope: { invoiceId: SafeId<"invoice">; workspaceId: SafeId<"workspace"> };
  /** The draft before the update, with the document type after it. */
  existing: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>;
  vatChanges: Partial<
    Pick<typeof invoices.$inferSelect, (typeof VAT_FIELDS)[number]>
  >;
  recalculateVat: boolean;
  deductionChange: Parameters<typeof applyAdvanceDeductionChange>[1];
  signChanged: boolean;
  organizationId: SafeId<"organization">;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * Brings the deductions, the lines' VAT and the totals in line with the
 * updated draft. An invoice issued before keeps the VAT it was issued with.
 */
const settleDraftAmounts = async (
  tx: Transaction,
  {
    scope,
    existing,
    vatChanges,
    recalculateVat,
    deductionChange,
    signChanged,
    organizationId,
    now,
    recordAuditEvent,
  }: SettleDraftAmountsOptions,
): Promise<Result<void, HandlerError>> => {
  const written = await applyAdvanceDeductionChange(tx, deductionChange, {
    ...scope,
    now,
    recordAuditEvent,
  });
  if (written.isErr()) {
    return Result.err(written.error);
  }
  const lineVat =
    existing.finalizedAt !== null ||
    (!recalculateVat && Object.keys(vatChanges).length === 0)
      ? Result.ok("unchanged" as const)
      : await settleLineVat(tx, {
          scope: { ...scope, organizationId },
          draft: { ...existing, ...vatChanges },
          now,
          recordAuditEvent,
        });
  if (lineVat.isErr()) {
    return Result.err(lineVat.error);
  }
  if (
    !signChanged &&
    lineVat.value === "unchanged" &&
    deductionChange.type === "unchanged"
  ) {
    return Result.ok(undefined);
  }
  return (await recalculateInvoiceTotals(tx, scope, now, recordAuditEvent)).map(
    () => undefined,
  );
};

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
      "require an eligible original in the same matter. Currency cannot change while " +
      "the invoice has lines or attached entries. advanceDeductions replaces the " +
      "paid advances a draft final invoice (documentType invoice) deducts: each " +
      "{ advanceInvoiceId, amount } takes a gross amount in minor units, at most " +
      "what the advance has paid and not yet deducted elsewhere, from an issued " +
      "advance of the same seller, client, matter and currency; [] removes them. " +
      "Only a draft that was never finalized can set or clear them: a reverted " +
      "invoice keeps the deductions it was issued with. " +
      "Sending the seller, buyer VAT ID, buyer country, invoice date or taxable " +
      "supply date decides the VAT of the lines again, and so does recalculateVat: " +
      "true alone, for when the seller's VAT status or a VAT rate changed; a line " +
      "whose VAT was stated for it keeps it. " +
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
    const changedFields = pickDefined(body, [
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
    ]);
    const changedBuyerFields = pickDefined(body, BUYER_FIELDS);
    const set = {
      ...changedFields,
      ...changedBuyerFields,
      updatedAt: new Date(),
    };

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
          const issued = issuedIdentityRefusal(existing, {
            documentType,
            originalInvoiceId,
            sellerProfileId:
              changedFields.sellerProfileId === undefined
                ? existing.sellerProfileId
                : changedFields.sellerProfileId,
            invoiceNumber: changedFields.invoiceNumber,
          });
          const locked =
            issued ??
            (body.recalculateVat === true
              ? invoiceContentMutationRefusal(existing)
              : undefined);
          if (locked !== undefined) {
            return Result.err(locked);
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

          const { sellerProfileId } = changedFields;
          if (sellerProfileId !== undefined && sellerProfileId !== null) {
            const profile = await sellerProfileIsAvailable(tx, {
              sellerProfileId,
              organizationId: session.activeOrganizationId,
            });
            if (!profile) {
              return Result.ok({ status: "seller-profile-not-found" });
            }
          }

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
          if (signChanged) {
            await negateLineAmounts(tx, params.invoiceId, set.updatedAt);
          }

          const scope = { invoiceId: params.invoiceId, workspaceId };
          const updated = await updateDraftRow(tx, { ...scope, set });
          const settled = await settleDraftAmounts(tx, {
            scope,
            existing: { ...existing, documentType },
            vatChanges: pickDefined(body, VAT_FIELDS),
            recalculateVat: body.recalculateVat === true,
            deductionChange: deductionChange.value,
            signChanged,
            organizationId: session.activeOrganizationId,
            now: set.updatedAt,
            recordAuditEvent,
          });
          if (settled.isErr()) {
            return Result.err(settled.error);
          }
          const row = updated.at(0);
          if (!row) {
            return Result.ok({ status: "not-updated" });
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
            resourceId: row.id,
            changes: buildInvoiceUpdateAuditChanges(existing, changedFields),
            // Buyer details are personal data: record which changed, not values.
            metadata: {
              changedBuyerFields: Object.keys(changedBuyerFields),
              recalculatedVat: body.recalculateVat === true,
            },
          });
          return Result.ok({ status: "updated", id: row.id });
        },
      ),
    );

    if (result.status === "seller-profile-not-found") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Seller profile not found or archived",
        }),
      );
    }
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
