import * as v from "valibot";

import type { InvoiceLineCreditType } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";

import { tInvoiceDocumentType } from "@/api/lib/billing/invoice-document-type";
import { tExemptionReason } from "@/api/lib/billing/invoice-lines";
import {
  invoiceLanguageSchema,
  minorUnitAmountSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

export const createInvoiceBodySchema = v.object({
  invoiceNumber: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  ),
  documentType: v.optional(tInvoiceDocumentType),
  originalInvoiceId: v.optional(resourceIdSchema("invoice")),
  creditLines: v.optional(
    v.pipe(
      v.array(
        v.variant("type", [
          v.object({
            type: v.literal("full"),
            lineId: resourceIdSchema("invoiceLine"),
          }),
          v.object({
            type: v.literal("amount"),
            lineId: resourceIdSchema("invoiceLine"),
            netAmountMinor: v.pipe(
              minorUnitAmountSchema(1),
              v.description(
                "Net amount to credit in minor units, at the original line's VAT",
              ),
            ),
          }),
        ]),
      ),
      v.maxLength(LIMITS.invoiceLinesPerInvoice),
      v.description(
        "Credit note only: lines of the original invoice to credit, read from invoices.get. " +
          "full mirrors the line and, once the credit note is issued, makes the time entry, " +
          "expense, or flat-fee work it billed billable again; amount credits part of it and " +
          "releases nothing. Each line can be credited in full once.",
      ),
    ),
  ),
  invoiceDate: apiDateSchema,
  dueDate: v.optional(v.nullable(apiDateSchema)),
  reference: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(256)))),
  currency: currencyCodeSchema,
  language: v.optional(invoiceLanguageSchema),
  notes: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(10_000)))),
  timeEntryIds: v.pipe(
    v.array(resourceIdSchema("timeEntry")),
    v.minLength(0),
    v.maxLength(LIMITS.invoiceSourceItemsPerKind),
  ),
  expenseIds: v.optional(
    v.pipe(
      v.array(resourceIdSchema("expense")),
      v.minLength(0),
      v.maxLength(LIMITS.invoiceSourceItemsPerKind),
      v.description(
        "Approved, billable, not-yet-invoiced expenses of the matter to bill on this invoice",
      ),
    ),
  ),
  entryAdjustments: v.optional(
    v.pipe(
      v.array(
        v.object({
          timeEntryId: resourceIdSchema("timeEntry"),
          billedMinutes: v.pipe(
            v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100_000)),
            v.description(
              "Minutes to bill for the entry; its logged duration stays",
            ),
          ),
          noCharge: v.pipe(
            v.boolean(),
            v.description("Show the entry on the invoice at no charge"),
          ),
        }),
      ),
      v.maxLength(LIMITS.invoiceSourceItemsPerKind),
      v.description(
        "Billed minutes and no-charge to set on entries in timeEntryIds before they are billed; needs approval rights",
      ),
    ),
  ),
  sellerProfileId: v.optional(resourceIdSchema("sellerProfile")),
  taxableSupplyDate: v.optional(v.nullable(apiDateSchema)),
  exemptionReason: v.optional(
    v.pipe(
      tExemptionReason,
      v.description(
        "Legal basis for charging no VAT, stored on every line this creates. " +
          "Only for work billed as exempt or by a seller that is not a VAT payer; " +
          "vat.vatTreatment in the prefill says which applies.",
      ),
    ),
  ),
  expectedTotalAmount: v.optional(
    v.pipe(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(-Number.MAX_SAFE_INTEGER),
        v.maxValue(Number.MAX_SAFE_INTEGER),
      ),
      v.description(
        "Gross total in minor units that the caller reviewed; the invoice is not created when the computed total differs",
      ),
    ),
  ),
});

type CreditLineType = NonNullable<
  v.InferOutput<typeof createInvoiceBodySchema>["creditLines"]
>[number]["type"];
true satisfies [CreditLineType] extends [InvoiceLineCreditType]
  ? [InvoiceLineCreditType] extends [CreditLineType]
    ? true
    : never
  : never;
