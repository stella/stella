import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  INVOICE_LINE_SOURCE,
  type InvoiceLineSource,
} from "@stll/api-contract";
import { type InvoiceTotals, quantityText } from "@stll/invoicing";
import { withBillingRead } from "@stll/permissions";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import { type BILLING_ARRANGEMENT_MODES, invoiceLines } from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { flatFeeInvoiceRefusal } from "@/api/lib/billing/invoice-arrangements";
import {
  lineVatBasis,
  statedLineVatBasis,
} from "@/api/lib/billing/invoice-line-vat";
import {
  type InvoiceLineDraft,
  type LineVat,
  lockDraftInvoiceForLines,
  manualLineDraft,
  priceLines,
  recalculateInvoiceTotals,
  recordedLineValues,
  storedLineCredit,
  tExemptionReason,
  tInvoiceLineQuantity,
  tLineDescription,
  tLineUnit,
  tVatRateBps,
  tVatTreatment,
} from "@/api/lib/billing/invoice-lines";
import { invoiceLineMoneyResponse } from "@/api/lib/billing/response-schemas";
import type { SafeId } from "@/api/lib/branded-types";
import {
  minorUnitAmountSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { pickDefined } from "@/api/lib/pick-defined";

const updateLineBodySchema = v.object({
  description: v.optional(tLineDescription),
  quantity: v.optional(tInvoiceLineQuantity),
  unit: v.optional(v.nullable(tLineUnit)),
  unitPriceMinor: v.optional(minorUnitAmountSchema(0)),
  vatRateBps: v.optional(tVatRateBps),
  vatTreatment: v.optional(tVatTreatment),
  resetToRecorded: v.optional(v.literal(true)),
  exemptionReason: v.optional(tExemptionReason),
});

const lineParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
  lineId: resourceIdSchema("invoiceLine"),
});

type UpdatedLine = { id: SafeId<"invoiceLine">; totals: InvoiceTotals };

const UPDATED_FIELDS = [
  "description",
  "quantity",
  "unit",
  "unitPriceMinor",
  "vatRateBps",
  "vatTreatment",
  "exemptionReason",
] as const;

type LineAmountPatch = Pick<
  v.InferOutput<typeof updateLineBodySchema>,
  "quantity" | "unitPriceMinor"
>;

type StoredLineAmount = Pick<InvoiceLineDraft, "quantity" | "unitPrice">;

const changesLineAmount = (changed: LineAmountPatch, line: StoredLineAmount) =>
  (changed.quantity !== undefined &&
    quantityText(changed.quantity) !== quantityText(line.quantity)) ||
  (changed.unitPriceMinor !== undefined &&
    changed.unitPriceMinor !== line.unitPrice);

type FixedLineChangeOptions = {
  billingMode: (typeof BILLING_ARRANGEMENT_MODES)[number];
  line: { source: InvoiceLineSource; unit: string | null };
  changesAmount: boolean;
  changedUnit: string | null | undefined;
  changedFields: readonly string[];
  resetToRecorded: true | undefined;
};

/**
 * A flat fee keeps its snapshotted amount and unit; a credited line mirrors
 * its original in full, so only its description may change.
 */
const fixedLineChangeRefusal = ({
  billingMode,
  line,
  changesAmount,
  changedUnit,
  changedFields,
  resetToRecorded,
}: FixedLineChangeOptions) => {
  if (
    billingMode === "flat_fee" &&
    (changesAmount || (changedUnit !== undefined && changedUnit !== line.unit))
  ) {
    return flatFeeInvoiceRefusal();
  }
  return line.source === INVOICE_LINE_SOURCE.CREDITED_LINE &&
    (resetToRecorded === true ||
      changedFields.some((field) => field !== "description"))
    ? new HandlerError({
        status: 409,
        code: "credited_line_amount_fixed",
        message:
          "A line that credits an original line in full keeps its quantity, price, and VAT",
        hint: "Change only its description, or delete it and credit a different amount with a manual line.",
      })
    : null;
};

type PatchedLineVatOptions = {
  organizationId: SafeId<"organization">;
  invoice: Parameters<typeof statedLineVatBasis>[1]["draft"];
  line: typeof invoiceLines.$inferSelect;
  changed: Pick<
    v.InferOutput<typeof updateLineBodySchema>,
    "vatRateBps" | "vatTreatment" | "exemptionReason"
  >;
};

/** The line's VAT after the patch; a patch that names no VAT keeps its basis. */
const patchedLineVat = async (
  tx: Transaction,
  { organizationId, invoice, line, changed }: PatchedLineVatOptions,
): Promise<LineVat> => {
  const rate = {
    vatRateBps: changed.vatRateBps ?? line.vatRateBps,
    vatTreatment: changed.vatTreatment ?? line.vatTreatment,
  };
  return {
    ...rate,
    vatBasis:
      changed.vatRateBps === undefined && changed.vatTreatment === undefined
        ? lineVatBasis(line)
        : await statedLineVatBasis(tx, {
            organizationId,
            draft: invoice,
            rate,
          }),
    exemptionReason:
      changed.exemptionReason === undefined
        ? line.exemptionReason
        : changed.exemptionReason,
  };
};

const updateInvoiceLine = createSafeHandler(
  {
    effect: "write",
    moneyResponse: invoiceLineMoneyResponse,
    contract: "patch",
    description:
      "Change one line of a draft invoice and recompute its totals. Any line " +
      "accepts description, quantity, unit price, and VAT overrides without " +
      "changing the source time entry or expense. Set resetToRecorded to true " +
      "alone to restore the recorded description, quantity, unit and price. " +
      "Recorded values remain available for reporting. A flat-fee line keeps its " +
      "snapshotted quantity, unit, and price; its description and VAT may change. A credited_line " +
      "mirrors the original line it credits in full, so only its description may change; " +
      "credit a different amount with a manual line instead. Omitted fields stay " +
      "unchanged. Only drafts that have never been issued can be edited; " +
      "issued invoices require a credit note, even after reverting to draft.",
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
    body: updateLineBodySchema,
  },
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const changed = pickDefined(body, UPDATED_FIELDS);
    const changedFields = Object.keys(changed);
    if (body.resetToRecorded && changedFields.length > 0) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Reset cannot be combined with line changes",
        }),
      );
    }
    if (changedFields.length === 0 && !body.resetToRecorded) {
      return Result.err(
        new HandlerError({ status: 400, message: "No line fields to change" }),
      );
    }
    const now = new Date();

    // Every refusal below comes before this request writes anything, so
    // returning it commits no partial change.
    const refuse = (status: 400 | 404 | 409, message: string) =>
      Result.err(new HandlerError({ status, message }));

    const result = yield* Result.await(
      resultTx(
        safeDb,
        async (tx): Promise<Result<UpdatedLine, HandlerError>> => {
          const invoiceResult = await lockDraftInvoiceForLines(
            tx,
            {
              invoiceId: params.invoiceId,
              matterLocks: { type: "acquire" },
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
            return refuse(409, "Invoice not found or not in draft status");
          }
          const [line] = await tx
            .select()
            .from(invoiceLines)
            .where(
              and(
                eq(invoiceLines.id, params.lineId),
                eq(invoiceLines.invoiceId, params.invoiceId),
                eq(invoiceLines.workspaceId, workspaceId),
              ),
            )
            .limit(1);
          if (!line) {
            return refuse(404, "Invoice line not found");
          }

          const changesAmount = changesLineAmount(changed, line);
          const fixedRefusal = fixedLineChangeRefusal({
            billingMode: invoice.billingMode,
            line,
            changesAmount,
            changedUnit: changed.unit,
            changedFields,
            resetToRecorded: body.resetToRecorded,
          });
          if (fixedRefusal !== null) {
            return Result.err(fixedRefusal);
          }
          const recorded = recordedLineValues(line);
          const values = body.resetToRecorded
            ? {
                description: recorded.recordedDescription,
                quantity: recorded.recordedQuantity,
                unit: recorded.recordedUnit,
                unitPriceMinor: recorded.recordedUnitPrice,
              }
            : changed;

          const vat = await patchedLineVat(tx, {
            organizationId: session.activeOrganizationId,
            invoice,
            line,
            changed,
          });
          let draft: InvoiceLineDraft = {
            description: values.description ?? line.description,
            quantity: line.quantity,
            unit: values.unit === undefined ? line.unit : values.unit,
            unitPrice: line.unitPrice,
            netAmount: cents(Math.abs(line.netAmount)),
            ...vat,
            source: line.source,
            billingPurpose: line.billingPurpose,
            timeEntryId: line.timeEntryId,
            expenseId: line.expenseId,
            credit: storedLineCredit(line),
          };
          if (changesAmount || body.resetToRecorded) {
            const manual = manualLineDraft({
              description: draft.description,
              quantity: values.quantity ?? line.quantity,
              unit: values.unit === undefined ? line.unit : values.unit,
              unitPrice:
                values.unitPriceMinor === undefined
                  ? line.unitPrice
                  : cents(values.unitPriceMinor),
              ...vat,
            });
            if (manual.isErr()) {
              return Result.err(manual.error);
            }
            draft = {
              ...manual.value,
              source: line.source,
              timeEntryId: line.timeEntryId,
              expenseId: line.expenseId,
              credit: draft.credit,
              billingPurpose: line.billingPurpose,
              ...(body.resetToRecorded
                ? { netAmount: cents(Math.abs(recorded.recordedNetAmount)) }
                : {}),
            };
          }
          const priced = priceLines([draft], invoice.documentType);
          if (priced.isErr()) {
            return Result.err(priced.error);
          }
          const pricedLine =
            priced.value[0] ?? panic("Pricing one line returned no line");

          // Compare the priced result, including the original values captured on
          // the first edit. A reset and a partial patch share this decision.
          const next = {
            ...recorded,
            description: pricedLine.description,
            quantity: pricedLine.quantity,
            unit: pricedLine.unit,
            unitPrice: pricedLine.unitPrice,
            netAmount: pricedLine.netAmount,
            vatRateBps: pricedLine.vatRateBps,
            vatTreatment: pricedLine.vatTreatment,
            vatBasis: pricedLine.vatBasis,
            exemptionReason: pricedLine.exemptionReason,
            vatAmount: pricedLine.vatAmount,
            grossAmount: pricedLine.grossAmount,
          };
          const current: Record<string, unknown> = line;
          const lineChange = Object.entries(next).some(
            ([field, value]) => current[field] !== value,
          )
            ? "changed"
            : "unchanged";
          if (lineChange === "changed") {
            await tx
              .update(invoiceLines)
              .set({ ...next, updatedAt: now })
              .where(
                and(
                  eq(invoiceLines.id, line.id),
                  eq(invoiceLines.workspaceId, workspaceId),
                ),
              );
          }
          // The new totals record their own invoice event.
          const totals = await recalculateInvoiceTotals(
            tx,
            { invoiceId: params.invoiceId, workspaceId, lineChange },
            now,
            recordAuditEvent,
          );

          if (totals.isErr()) {
            return Result.err(totals.error);
          }

          if (lineChange === "unchanged") {
            return Result.ok({ id: line.id, totals: totals.value });
          }

          // Field names only: a line description can quote privileged work.
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
            resourceId: params.invoiceId,
            changes: {
              lineNetAmount: { old: line.netAmount, new: pricedLine.netAmount },
            },
            metadata: {
              lineId: line.id,
              changedFields: body.resetToRecorded
                ? ["resetToRecorded"]
                : changedFields,
            },
          });

          return Result.ok({ id: line.id, totals: totals.value });
        },
      ),
    );

    return Result.ok(result);
  },
);

export default updateInvoiceLine;
