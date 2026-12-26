import * as v from "valibot";

import {
  BPS_PER_PERCENTAGE_POINT,
  INVOICE_LINE_INPUT_LIMITS,
  MINUTES_PER_HOUR,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "@stll/api-contract/billing";
import { currencyCodeSchema } from "@stll/api-contract/currency-code";
import {
  ENTITY_NAME_MAX_LENGTH,
  ENTITY_PRIORITIES,
  TASK_STATUSES,
} from "@stll/api-contract/entity-options";
import { CONTACT_TYPES } from "@stll/api-contract/workspace-contacts";

const MAX_SOURCE_ID_CHARS = 512;
const MAX_LINKED_RECORDS = 10_000;
const MIN_DURATION_MINUTES = 1;
const MIN_VAT_BPS = 0;
export const id = v.pipe(
  v.string(),
  v.trim(),
  v.nonEmpty(),
  v.maxLength(MAX_SOURCE_ID_CHARS),
);
export const text = v.pipe(v.string(), v.trim(), v.nonEmpty());
const money = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(INVOICE_LINE_INPUT_LIMITS.unitPriceMinMinor),
);
const date = v.pipe(v.string(), v.isoDate());
const source = { id, matterId: id };
const line = v.strictObject({
  description: v.pipe(
    text,
    v.maxLength(INVOICE_LINE_INPUT_LIMITS.descriptionMaxChars),
  ),
  amountMinor: money,
  vatRateBps: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(MIN_VAT_BPS),
    v.maxValue(BPS_PER_PERCENTAGE_POINT * 100),
  ),
  vatTreatment: v.picklist([
    "domestic_vat",
    "not_vat_payer",
    "outside_scope",
    "reverse_charge",
    "exempt",
  ]),
  exemptionReason: v.optional(
    v.pipe(
      text,
      v.maxLength(INVOICE_LINE_INPUT_LIMITS.exemptionReasonMaxChars),
    ),
  ),
});
const item = v.variant("kind", [
  v.strictObject({
    ...source,
    kind: v.literal("contact"),
    type: v.picklist(CONTACT_TYPES),
    displayName: text,
    email: v.optional(v.pipe(v.string(), v.email())),
    phone: v.optional(text),
    notes: v.optional(text),
  }),
  v.strictObject({ ...source, kind: v.literal("document"), fileName: text }),
  v.strictObject({
    ...source,
    kind: v.literal("task"),
    name: v.pipe(text, v.maxLength(ENTITY_NAME_MAX_LENGTH)),
    dueDate: v.optional(date),
    priority: v.optional(v.picklist(ENTITY_PRIORITIES)),
    status: v.optional(v.picklist(TASK_STATUSES)),
  }),
  v.strictObject({
    ...source,
    kind: v.literal("time"),
    dateWorked: date,
    timezoneId: text,
    durationMinutes: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(MIN_DURATION_MINUTES),
      v.maxValue(24 * MINUTES_PER_HOUR),
    ),
    narrative: v.pipe(text, v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH)),
    billable: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...source,
    kind: v.literal("invoice"),
    invoiceDate: date,
    dueDate: v.optional(date),
    currency: currencyCodeSchema,
    invoiceNumber: v.optional(text),
    reference: v.optional(text),
    notes: v.optional(text),
    line: v.optional(line),
    timeEntryIds: v.optional(v.array(v.pipe(v.string(), v.uuid())), []),
    expectedTotalAmount: v.optional(money),
  }),
]);
export type SourceItem = v.InferOutput<typeof item>;

const validInvoiceSource = (row: SourceItem) => {
  if (row.kind !== "invoice") {
    return true;
  }
  if (row.line) {
    return !row.timeEntryIds.length && row.expectedTotalAmount === undefined;
  }
  return (
    row.timeEntryIds.length > 0 &&
    new Set(row.timeEntryIds).size === row.timeEntryIds.length
  );
};

export const manifest = v.pipe(
  v.array(item),
  v.nonEmpty(),
  v.maxLength(MAX_LINKED_RECORDS),
  v.check((rows) => rows.every(validInvoiceSource)),
);
