import { Result } from "better-result";
import { and, eq, isNull, ne } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import type { InvoiceTotals } from "@stll/invoicing";
import { withBillingRead } from "@stll/permissions";

import type { Transaction } from "@/api/db/root";
import type { SafeDbError } from "@/api/db/safe-db";
import { resultTx } from "@/api/db/safe-db";
import { BILLING_STATUS, expenses, timeEntries } from "@/api/db/schema";
import type { invoices } from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { flatFeeInvoiceRefusal } from "@/api/lib/billing/invoice-arrangements";
import {
  decideDraftVat,
  invoiceLineVat,
} from "@/api/lib/billing/invoice-line-vat";
import {
  checkInvoiceLineCapacity,
  expenseLineDraft,
  insertInvoiceLines,
  type InvoiceLineDraft,
  type LineVat,
  lockDraftInvoiceForLines,
  manualLineDraft,
  recalculateInvoiceTotals,
  tExemptionReason,
  timeEntryLineDraft,
  tInvoiceLineQuantity,
  tLineDescription,
  tLineUnit,
  tVatRateBps,
  tVatTreatment,
} from "@/api/lib/billing/invoice-lines";
import { invoiceLineMoneyResponse } from "@/api/lib/billing/response-schemas";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import type { SafeId } from "@/api/lib/branded-types";
import {
  minorUnitAmountSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { PG_ERROR } from "@/api/lib/pg-error";

const createLineBodySchema = v.object({
  source: v.union([
    v.object({
      type: v.literal("manual"),
      description: tLineDescription,
      quantity: tInvoiceLineQuantity,
      unit: v.optional(v.nullable(tLineUnit)),
      unitPriceMinor: minorUnitAmountSchema(0),
    }),
    v.object({
      type: v.literal("time_entry"),
      timeEntryId: resourceIdSchema("timeEntry"),
      description: v.optional(tLineDescription),
    }),
    v.object({
      type: v.literal("expense"),
      expenseId: resourceIdSchema("expense"),
      description: v.optional(tLineDescription),
    }),
  ]),
  vatRateBps: v.optional(tVatRateBps),
  vatTreatment: v.optional(tVatTreatment),
  exemptionReason: v.optional(tExemptionReason),
});

/** The VAT the request states for the line; null leaves it to the invoice. */
const statedLineVat = ({
  vatRateBps,
  vatTreatment,
  exemptionReason,
}: v.InferOutput<typeof createLineBodySchema>): Result<
  LineVat | null,
  HandlerError
> => {
  if (vatRateBps !== undefined && vatTreatment !== undefined) {
    return Result.ok({
      vatRateBps,
      vatTreatment,
      vatBasis: "stated",
      exemptionReason: exemptionReason ?? null,
    });
  }
  return vatRateBps === undefined &&
    vatTreatment === undefined &&
    exemptionReason === undefined
    ? Result.ok(null)
    : Result.err(
        new HandlerError({
          status: 400,
          code: "invoice_line_vat_incomplete",
          message: "A line states both its VAT rate and its VAT treatment",
          hint: "Send vatRateBps and vatTreatment together, or leave out all VAT fields to take the VAT of the invoice.",
        }),
      );
};

type LineVatOptions = {
  organizationId: SafeId<"organization">;
  invoice: Parameters<typeof decideDraftVat>[1]["draft"] &
    Pick<typeof invoices.$inferSelect, "documentType">;
  stated: LineVat | null;
};

const newLineVat = async (
  tx: Transaction,
  { organizationId, invoice, stated }: LineVatOptions,
): Promise<Result<LineVat, HandlerError>> => {
  if (stated !== null) {
    return Result.ok(stated);
  }
  return invoice.documentType === "credit_note"
    ? Result.err(
        new HandlerError({
          status: 400,
          code: "invoice_line_vat_incomplete",
          message: "A credit note line states its VAT",
          hint: "Send the vatRateBps and vatTreatment of the original line it corrects.",
        }),
      )
    : invoiceLineVat(
        await decideDraftVat(tx, { organizationId, draft: invoice }),
        null,
      );
};

const lineParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

type CreatedLine = { id: SafeId<"invoiceLine">; totals: InvoiceTotals };

const NOT_BILLABLE_MESSAGE =
  "The entry must be approved, billable, priced in the invoice currency, and not already on an invoice";

const lineCreationError = (error: HandlerError | SafeDbError) =>
  DatabaseError.is(error) && error.code === PG_ERROR.UNIQUE_VIOLATION
    ? new HandlerError({ status: 409, message: NOT_BILLABLE_MESSAGE })
    : error;

type ReadInvoiceLineDraftOptions = {
  source: v.InferOutput<typeof createLineBodySchema>["source"];
  vat: LineVat;
  workspaceId: SafeId<"workspace">;
  currency: string;
};
const readInvoiceLineDraft = async (
  tx: Transaction,
  { source, vat, workspaceId, currency }: ReadInvoiceLineDraftOptions,
): Promise<Result<InvoiceLineDraft, HandlerError>> => {
  if (source.type === "time_entry") {
    const [entry] = await tx
      .select({
        id: timeEntries.id,
        billedMinutes: timeEntries.billedMinutes,
        rateAtEntry: timeEntries.rateAtEntry,
        narrative: timeEntries.narrative,
        invoiceNarrative: timeEntries.invoiceNarrative,
        noCharge: timeEntries.noCharge,
      })
      .from(timeEntries)
      .where(
        and(
          eq(timeEntries.id, source.timeEntryId),
          eq(timeEntries.workspaceId, workspaceId),
          eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
          eq(timeEntries.status, BILLING_STATUS.APPROVED),
          eq(timeEntries.billable, true),
          isNull(timeEntries.invoiceId),
          eq(timeEntries.currency, currency),
          ne(timeEntries.currency, UNPRICED_TIME_ENTRY_CURRENCY),
        ),
      )
      .limit(1)
      .for("update");
    if (!entry) {
      return Result.err(
        new HandlerError({ status: 400, message: NOT_BILLABLE_MESSAGE }),
      );
    }
    return Result.ok(timeEntryLineDraft(entry, vat, source.description));
  } else if (source.type === "expense") {
    const [expense] = await tx
      .select({
        id: expenses.id,
        amount: expenses.amount,
        markup: expenses.markup,
        description: expenses.description,
        invoiceDescription: expenses.invoiceDescription,
      })
      .from(expenses)
      .where(
        and(
          eq(expenses.id, source.expenseId),
          eq(expenses.workspaceId, workspaceId),
          eq(expenses.status, BILLING_STATUS.APPROVED),
          eq(expenses.billable, true),
          isNull(expenses.invoiceId),
          eq(expenses.currency, currency),
        ),
      )
      .limit(1)
      .for("update");
    if (!expense) {
      return Result.err(
        new HandlerError({ status: 400, message: NOT_BILLABLE_MESSAGE }),
      );
    }
    return Result.ok(expenseLineDraft(expense, vat, source.description));
  }
  return manualLineDraft({
    description: source.description,
    quantity: source.quantity,
    unit: source.unit ?? null,
    unitPrice: cents(source.unitPriceMinor),
    ...vat,
  });
};

const createInvoiceLine = createSafeHandler(
  {
    effect: "write",
    moneyResponse: invoiceLineMoneyResponse,
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Add one line to a draft invoice and recompute its totals. The source " +
      "is a manual line (description, decimal quantity, optional unit, unit " +
      "price in minor units), an approved unbilled time entry, or an " +
      "approved unbilled expense; an entry line takes its amount from the " +
      "entry and marks the entry billed. Leave out vatRateBps and " +
      "vatTreatment to take the VAT the invoice's seller, buyer and date " +
      "decide, which then follows their changes; send both (the rate in basis " +
      "points) to state another VAT, which stays. A credit note line states " +
      "its VAT. Only never-issued drafts accept lines; " +
      "issued invoices require a credit note even after reverting to draft.",
    permissions: withBillingRead({ invoice: ["update"] }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: invoiceRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: lineParamsSchema,
    body: createLineBodySchema,
  },
  async function* ({
    safeDb,
    user,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const stated = yield* statedLineVat(body);
    const now = new Date();

    const txResult = await resultTx(
      safeDb,
      async (tx): Promise<Result<CreatedLine, HandlerError>> => {
        const running = await guardRunningTimeEntries({
          tx,
          organizationId: session.activeOrganizationId,
          workspaceId,
          actorUserId: user.id,
          selection: {
            type: "invoice",
            runningCheck: "additional",
            invoiceId: params.invoiceId,
            additionalIds:
              body.source.type === "time_entry"
                ? [body.source.timeEntryId]
                : [],
          },
        });
        if (running.isErr()) {
          return Result.err(running.error);
        }
        const invoiceResult = await lockDraftInvoiceForLines(
          tx,
          {
            invoiceId: params.invoiceId,
            matterLocks: running.value,
            organizationId: session.activeOrganizationId,
            workspaceId,
          },
          recordAuditEvent,
        );
        if (invoiceResult.isErr()) {
          return Result.err(invoiceResult.error);
        }
        const invoice = invoiceResult.value;
        if (!invoice) {
          return Result.err(
            new HandlerError({
              status: 409,
              message: "Invoice not found or not in draft status",
            }),
          );
        }
        if (invoice.billingMode === "flat_fee") {
          return Result.err(flatFeeInvoiceRefusal());
        }

        if (
          invoice.documentType === "credit_note" &&
          body.source.type !== "manual"
        ) {
          return Result.err(
            new HandlerError({
              status: 422,
              message: "Credit notes cannot bill time entries or expenses",
            }),
          );
        }
        const capacity = await checkInvoiceLineCapacity(
          tx,
          { invoiceId: params.invoiceId, workspaceId },
          1,
        );
        if (capacity.isErr()) {
          return Result.err(capacity.error);
        }

        // Read and lock the entry the line bills before writing anything, so
        // a refusal commits nothing.
        const vat = await newLineVat(tx, {
          organizationId: session.activeOrganizationId,
          invoice,
          stated,
        });
        if (vat.isErr()) {
          return Result.err(vat.error);
        }
        const prepared = await readInvoiceLineDraft(tx, {
          source: body.source,
          vat: vat.value,
          workspaceId,
          currency: invoice.currency,
        });
        if (prepared.isErr()) {
          return Result.err(prepared.error);
        }
        const draft = prepared.value;

        // The locked entry is still eligible, so its claim cannot miss.
        const events: AuditEvent[] = [];
        const billed = {
          invoiceId: params.invoiceId,
          status: BILLING_STATUS.BILLED,
          updatedAt: now,
        };
        const billedChanges = {
          status: { old: BILLING_STATUS.APPROVED, new: BILLING_STATUS.BILLED },
          invoiceId: { old: null, new: params.invoiceId },
        };
        const completeLine = async (): Promise<
          Result<CreatedLine, HandlerError>
        > => {
          if (draft.expenseId !== null) {
            await tx
              .update(expenses)
              .set(billed)
              .where(
                and(
                  eq(expenses.id, draft.expenseId),
                  eq(expenses.workspaceId, workspaceId),
                ),
              );
            events.push({
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
              resourceId: draft.expenseId,
              changes: billedChanges,
            });
          }

          const scope = { invoiceId: params.invoiceId, workspaceId };
          // The line and the new totals record their own invoice events.
          const inserted = await insertInvoiceLines(
            tx,
            { ...scope, organizationId: session.activeOrganizationId },
            [draft],
            { recordAuditEvent },
          );
          if (inserted.isErr()) {
            return Result.err(inserted.error);
          }
          const lineId =
            inserted.value.at(0)?.id ??
            panic("Invoice line insert returned no row");
          const totals = await recalculateInvoiceTotals(
            tx,
            scope,
            now,
            recordAuditEvent,
          );

          if (totals.isErr()) {
            return Result.err(totals.error);
          }

          await recordAuditEvent(tx, events);

          return Result.ok({ id: lineId, totals: totals.value });
        };
        if (draft.timeEntryId === null) {
          return completeLine();
        }

        events.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: draft.timeEntryId,
          changes: billedChanges,
        });
        const completion: { result: Result<CreatedLine, HandlerError> | null } =
          {
            result: null,
          };
        await transitionBatch({
          tx,
          spec: TRANSITIONS.timeEntries,
          ids: [draft.timeEntryId],
          options: {
            from: [BILLING_STATUS.APPROVED],
            to: BILLING_STATUS.BILLED,
            guard:
              and(
                eq(timeEntries.id, draft.timeEntryId),
                eq(timeEntries.workspaceId, workspaceId),
                eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
              ) ?? panic("The invoice entry claim has no guard"),
            set: { invoiceId: params.invoiceId, updatedAt: now },
          },
          recordTransitionAuditEvent: async (_tx, changed) => {
            if (changed.length !== 1) {
              panic("The locked invoice entry claim returned no row");
            }
            completion.result = await completeLine();
          },
        });
        return (
          completion.result ??
          panic("The locked invoice entry claim returned no row")
        );
      },
    );

    return txResult.mapError(lineCreationError);
  },
);

export default createInvoiceLine;
