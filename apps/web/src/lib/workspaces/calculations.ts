/**
 * What a workspace field contributes to a column calculation, and which
 * reductions a property's values allow.
 *
 * The reducer works on a small value type rather than on fields, so this is the
 * one place that knows how a workspace field maps onto it.
 */

import { panic } from "better-result";

import type {
  CalculationKind,
  CalculationValue,
  NumericCalculationKind,
} from "@stll/calculations";
import { NUMERIC_CALCULATION_KINDS } from "@stll/calculations";
import { tryToMinorUnits, unsafeCents } from "@stll/money";

import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type {
  EntityKind,
  WorkspaceField,
  WorkspaceProperty,
} from "@/lib/types";

/** Display order of the reductions available even on non-numeric columns. */
export const COUNTING_LABEL_KEYS = {
  count: "workspaces.calculations.kinds.count",
  "count-filled": "workspaces.calculations.kinds.countFilled",
  "count-empty": "workspaces.calculations.kinds.countEmpty",
  "count-unique": "workspaces.calculations.kinds.countUnique",
  "percent-filled": "workspaces.calculations.kinds.percentFilled",
  "percent-empty": "workspaces.calculations.kinds.percentEmpty",
} as const satisfies Record<
  Exclude<CalculationKind, NumericCalculationKind>,
  TranslationKey
>;

const COUNTING_KINDS = keysOf(COUNTING_LABEL_KEYS);

const CALCULATION_SUPPORT = {
  file: "none",
  text: "count",
  "single-select": "count",
  "multi-select": "count",
  date: "count",
  int: "numeric",
  money: "numeric",
  person: "count",
  record: "count",
} as const satisfies Record<
  WorkspaceProperty["content"]["type"],
  "none" | "count" | "numeric"
>;

/**
 * A share of the view's total needs the view's total, and a column only ever
 * holds its own page of rows, so it is not offered until something can supply
 * the whole.
 */
const OFFERED_NUMERIC_KINDS = NUMERIC_CALCULATION_KINDS.filter(
  (kind) => kind !== "percent-of-total",
);

export const calculationKindsForProperty = (
  property: WorkspaceProperty,
): readonly CalculationKind[] =>
  CALCULATION_SUPPORT[property.content.type] === "numeric"
    ? [...COUNTING_KINDS, ...OFFERED_NUMERIC_KINDS]
    : COUNTING_KINDS;

/** A property whose values can be reduced at all is worth offering. */
export const isCalculableProperty = (property: WorkspaceProperty): boolean =>
  CALCULATION_SUPPORT[property.content.type] !== "none";

/**
 * Whether a property applies to any of the kinds a view shows. A property
 * with no kind scope applies everywhere; a view with no kind restriction
 * shows everything. A board of tasks must not offer a totals column for a
 * property that only documents carry: the column would count nothing.
 */
export const propertyAppliesToKinds = (
  property: Pick<WorkspaceProperty, "kinds">,
  kinds: readonly EntityKind[] | null,
): boolean =>
  kinds === null ||
  property.kinds === null ||
  property.kinds.some((kind) => kinds.includes(kind));

export const toCalculationValue = (
  field: WorkspaceField | undefined,
): CalculationValue => {
  if (!field) {
    return { type: "empty" };
  }

  switch (field.content.type) {
    case "int": {
      const { currency, value } = field.content;
      if (currency === null) {
        return { type: "number", value };
      }
      // The cell renderer formats an int's value as major units and the money
      // reduction counts minor ones, so the amount is scaled by the currency's
      // own exponent on the way in. A money field needs no scaling: it already
      // stores minor units, which is the point of it being its own type.
      //
      // A stored int large enough that scaling it leaves the safe integer
      // range contributes nothing rather than taking the column header down:
      // this runs while a view renders, and no total is better than one that
      // silently stopped adding up.
      const amountCents = tryToMinorUnits({ amount: value, currency });
      if (amountCents === null) {
        return { type: "empty" };
      }
      return { type: "money", amountCents, currency };
    }
    case "money":
      return {
        type: "money",
        amountCents: unsafeCents(field.content.amountCents),
        currency: field.content.currency,
      };
    case "person":
      return textValue(field.content.name);
    case "text":
      return textValue(field.content.value);
    case "single-select":
      return textValue(field.content.value ?? "");
    case "multi-select":
      return textValue(field.content.value.join(", "));
    case "date":
      return textValue(field.content.value ?? "");
    case "clip":
      return textValue(field.content.url);
    // A record column aggregates through its projection columns, which hold
    // the scalars a calculation reads.
    case "file":
    case "record":
    case "error":
    case "pending":
    case "unsupported":
      return { type: "empty" };
    default: {
      field.content satisfies never;
      return panic(`Unhandled content: ${String(field.content)}`);
    }
  }
};

const textValue = (value: string): CalculationValue =>
  value.trim() === "" ? { type: "empty" } : { type: "text", value };
