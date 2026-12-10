import { Result } from "better-result";

import { cents, type CentsAmount } from "@stll/money";

import { invalidInput, type InvoicingResult } from "./errors";
import type { VatTreatment } from "./types";

export const VAT_TREATMENTS = [
  "domestic_vat",
  "not_vat_payer",
  "reverse_charge",
  "outside_scope",
  "exempt",
] as const satisfies readonly VatTreatment[];

true satisfies Exclude<
  VatTreatment,
  (typeof VAT_TREATMENTS)[number]
> extends never
  ? true
  : never;

/**
 * What an issued document's own lines say about its seller's VAT status. A
 * seller that is not a VAT payer bills every line as `not_vat_payer`; any
 * other treatment prints the document as a VAT payer's tax document. A
 * document without lines says nothing, so its status is unknown.
 */
export type IssuerVatStatus = "vat_payer" | "non_payer" | "unknown";

export const issuerVatStatusOf = (
  treatments: readonly VatTreatment[],
): IssuerVatStatus => {
  if (treatments.length === 0) {
    return "unknown";
  }
  return treatments.every((treatment) => treatment === "not_vat_payer")
    ? "non_payer"
    : "vat_payer";
};

type SellerVatPayerAfterIssueInput = {
  /** Whether this is the document's first issue. */
  firstIssue: boolean;
  /** The status recorded by its earlier issues; ignored on a first issue. */
  recorded: boolean | null;
  /** The seller's VAT-payer status this issue reads; null without a seller. */
  current: boolean | null;
};

/**
 * The seller VAT-payer status a document holds after an issue, over all its
 * issues: a VAT payer's once any issue was, unknown once any issue's status
 * is unknown, a non-payer's only when every issue was. An earlier issue may
 * have reached the client before a revert withdrew it (a send in transport),
 * so a later issue never clears what an earlier one recorded.
 */
export const sellerVatPayerAfterIssue = ({
  firstIssue,
  recorded,
  current,
}: SellerVatPayerAfterIssueInput): boolean | null => {
  const issues = firstIssue ? [current] : [recorded, current];
  if (issues.includes(true)) {
    return true;
  }
  return issues.includes(null) ? null : false;
};

type IssuedVatStatusInput = {
  /** The seller's VAT-payer status recorded over the document's issues; null when unknown. */
  sellerVatPayerAtIssue: boolean | null;
  treatments: readonly VatTreatment[];
};

/**
 * An issued document's seller VAT status: a non-payer only when the status
 * recorded over its issues says so and its own lines confirm it. A VAT
 * payer may bill every line as `not_vat_payer`, and a seller profile can
 * change after issue, so neither the lines nor the current profile decide
 * alone. No recorded status is unknown.
 */
export const issuedVatStatusOf = ({
  sellerVatPayerAtIssue,
  treatments,
}: IssuedVatStatusInput): IssuerVatStatus => {
  if (sellerVatPayerAtIssue === null) {
    return "unknown";
  }
  return sellerVatPayerAtIssue ? "vat_payer" : issuerVatStatusOf(treatments);
};

const QUANTITY_PATTERN = /^(?<whole>0|[1-9]\d*)(?:\.(?<fraction>\d+))?$/u;
const MAX_MINOR_AMOUNT = BigInt(Number.MAX_SAFE_INTEGER);

type CalculateLineNetAmountInput = {
  /** A non-negative decimal written with a dot, e.g. "1.5" or "0.1667". */
  quantity: string;
  unitPriceMinor: CentsAmount;
};

/**
 * Net amount of one line: quantity times unit price, rounded half up to a
 * whole minor unit. The product is exact (bigint), so neither a long decimal
 * quantity nor a large unit price loses precision before the one rounding.
 */
export const calculateLineNetAmount = ({
  quantity,
  unitPriceMinor,
}: CalculateLineNetAmountInput): InvoicingResult<CentsAmount> => {
  const match = QUANTITY_PATTERN.exec(quantity);
  const whole = match?.groups?.["whole"];
  if (whole === undefined) {
    return invalidInput("Quantity must be a non-negative decimal number");
  }
  if (!Number.isSafeInteger(unitPriceMinor) || unitPriceMinor < 0) {
    return invalidInput("Unit price must be a non-negative minor amount");
  }

  const fraction = match?.groups?.["fraction"] ?? "";
  const scale = 10n ** BigInt(fraction.length);
  const product = BigInt(`${whole}${fraction}`) * BigInt(unitPriceMinor);
  const rounded = (product * 2n + scale) / (scale * 2n);
  if (rounded > MAX_MINOR_AMOUNT) {
    return invalidInput("Line amount exceeds the largest supported amount");
  }
  return Result.ok(cents(Number(rounded)));
};
