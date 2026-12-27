import { INVOICE_LINE_INPUT_LIMITS } from "@stll/api-contract";
import { quantityText } from "@stll/invoicing";
import { parseLocaleDecimal, parseLocaleMinorUnits } from "@stll/money";

/** A line as its fields write it. */
export type LineValues = {
  description: string;
  quantity: string;
  unitPrice: string;
};

type LineValuesFormat = { currency: string; locale: string };

/** What the fields mean, however the amounts are written; text that is not an
 *  amount means itself. */
const meaningOf = (
  { description, quantity, unitPrice }: LineValues,
  { currency, locale }: LineValuesFormat,
): LineValues => ({
  description,
  quantity: parseLocaleDecimal({
    amount: quantity,
    locale,
    maximumFractionDigits: INVOICE_LINE_INPUT_LIMITS.quantityScale,
  })
    .map(quantityText)
    .unwrapOr(quantity),
  unitPrice: parseLocaleMinorUnits({ amount: unitPrice, currency, locale })
    .map(String)
    .unwrapOr(unitPrice),
});

type TakeStoredValuesOptions = LineValuesFormat & {
  typed: LineValues;
  /** What the fields held before anybody edited them. */
  unedited: LineValues;
  stored: LineValues;
};

/**
 * The fields of a line once newer stored values arrive: an edited field keeps
 * what was typed, the others show what is stored. The same amount written
 * another way is not an edit.
 */
export const takeStoredValues = ({
  typed,
  unedited,
  stored,
  ...format
}: TakeStoredValuesOptions): LineValues => {
  const mine = meaningOf(typed, format);
  const before = meaningOf(unedited, format);
  const now = meaningOf(stored, format);
  const shown = (field: keyof LineValues) =>
    mine[field] === before[field] || mine[field] === now[field]
      ? stored[field]
      : typed[field];
  return {
    description: shown("description"),
    quantity: shown("quantity"),
    unitPrice: shown("unitPrice"),
  };
};
