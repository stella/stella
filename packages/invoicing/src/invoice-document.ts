import { Result } from "better-result";

import { cents, type CentsAmount } from "@stll/money";

import { invalidInput, type InvoicingResult } from "./errors";
import { calculateLineNetAmount } from "./line-amount";
import type {
  AdvanceDeductionAmounts,
  InvoiceDocument,
  InvoiceDocumentInput,
  InvoiceDocumentType,
  InvoiceLine,
  InvoiceLineInput,
  InvoiceTotals,
  VatBreakdownLine,
} from "./types";

const BASIS_POINTS_DENOMINATOR = 10_000n;

type CalculateDocumentTotalsInput = {
  documentType: InvoiceDocumentType;
  lines: readonly InvoiceLineInput[];
  /** Paid advances taken off a final invoice; empty on every other document. */
  advanceDeductions: readonly AdvanceDeductionAmounts[];
};

/**
 * Line amounts and the document totals. A final invoice's totals are its
 * lines minus the paid advances it deducts, per VAT treatment and rate (CZ
 * § 37a odst. 1 zákona č. 235/2004 Sb.; PL art. 106f ust. 3 ustawy o VAT),
 * so a deduction never exceeds the lines of its own bucket and nothing due
 * goes negative.
 */
export const calculateDocumentTotals = ({
  documentType,
  lines,
  advanceDeductions,
}: CalculateDocumentTotalsInput): InvoicingResult<{
  lines: InvoiceLine[];
  totals: InvoiceTotals;
}> => {
  const calculatedLines: InvoiceLine[] = [];
  const breakdown = new Map<string, VatBreakdownLine>();
  let netAmountMinor = cents(0);
  let vatAmountMinor = cents(0);
  let grossAmountMinor = cents(0);

  for (const line of lines) {
    if (line.netAmountMinor < 0 || !Number.isSafeInteger(line.netAmountMinor)) {
      return invalidInput(
        "Line net amount must be a non-negative minor amount",
      );
    }
    if (!Number.isSafeInteger(line.vatRateBps) || line.vatRateBps < 0) {
      return invalidInput("VAT rate must be non-negative integer basis points");
    }

    const { measurement } = line;
    if (measurement !== undefined) {
      if (!measurement.unit.trim()) {
        return invalidInput("A measured line requires a unit");
      }
      const net = calculateLineNetAmount(measurement);
      if (net.isErr()) {
        return Result.err(net.error);
      }
      if (net.value !== line.netAmountMinor) {
        return invalidInput(
          "Quantity and unit price must match the line net amount",
        );
      }
    }

    const sign = documentType === "credit_note" ? -1 : 1;
    const lineVat =
      line.vatTreatment === "domestic_vat"
        ? centsFromBigInt(
            lineVatMinor(BigInt(line.netAmountMinor), line.vatRateBps),
          )
        : cents(0);
    const signedNet = cents(sign * line.netAmountMinor || 0);
    const signedVat = cents(sign * lineVat || 0);
    const signedGross = cents(signedNet + signedVat);
    calculatedLines.push({
      ...line,
      ...(measurement && { measurement: { ...measurement } }),
      netAmountMinor: signedNet,
      vatAmountMinor: signedVat,
      grossAmountMinor: signedGross,
    });

    netAmountMinor = cents(netAmountMinor + signedNet);
    vatAmountMinor = cents(vatAmountMinor + signedVat);
    grossAmountMinor = cents(grossAmountMinor + signedGross);

    const key = vatBucketKey(line);
    const existing = breakdown.get(key);
    if (existing) {
      breakdown.set(key, {
        ...existing,
        netAmountMinor: cents(existing.netAmountMinor + signedNet),
        vatAmountMinor: cents(existing.vatAmountMinor + signedVat),
        grossAmountMinor: cents(existing.grossAmountMinor + signedGross),
      });
    } else {
      breakdown.set(key, {
        vatRateBps: line.vatRateBps,
        vatTreatment: line.vatTreatment,
        netAmountMinor: signedNet,
        vatAmountMinor: signedVat,
        grossAmountMinor: signedGross,
      });
    }
  }

  if (advanceDeductions.length > 0 && documentType !== "invoice") {
    return invalidInput("Only a final invoice can deduct paid advances");
  }
  for (const deduction of advanceDeductions) {
    if (!isDeductionAmount(deduction)) {
      return invalidInput(
        "An advance deduction must be non-negative minor amounts whose net and VAT add up to its gross",
      );
    }
    const key = vatBucketKey(deduction);
    const bucket = breakdown.get(key);
    if (
      bucket === undefined ||
      bucket.netAmountMinor < deduction.netAmountMinor ||
      bucket.vatAmountMinor < deduction.vatAmountMinor ||
      bucket.grossAmountMinor < deduction.grossAmountMinor
    ) {
      return invalidInput(
        `The advance deduction at ${String(deduction.vatRateBps / 100)} % (${deduction.vatTreatment}) exceeds the invoice's lines at that rate`,
      );
    }
    breakdown.set(key, {
      ...bucket,
      netAmountMinor: cents(bucket.netAmountMinor - deduction.netAmountMinor),
      vatAmountMinor: cents(bucket.vatAmountMinor - deduction.vatAmountMinor),
      grossAmountMinor: cents(
        bucket.grossAmountMinor - deduction.grossAmountMinor,
      ),
    });
    netAmountMinor = cents(netAmountMinor - deduction.netAmountMinor);
    vatAmountMinor = cents(vatAmountMinor - deduction.vatAmountMinor);
    grossAmountMinor = cents(grossAmountMinor - deduction.grossAmountMinor);
  }

  return Result.ok({
    lines: calculatedLines,
    totals: {
      netAmountMinor,
      vatAmountMinor,
      grossAmountMinor,
      vatBreakdown: [...breakdown.values()],
    },
  });
};

/** The VAT bucket a line, breakdown row or deduction belongs to. */
export const vatBucketKey = ({
  vatTreatment,
  vatRateBps,
}: Pick<VatBreakdownLine, "vatTreatment" | "vatRateBps">): string =>
  `${vatTreatment}:${String(vatRateBps)}`;

export const isDeductionAmount = (
  deduction: AdvanceDeductionAmounts,
): boolean =>
  [
    deduction.netAmountMinor,
    deduction.vatAmountMinor,
    deduction.grossAmountMinor,
  ].every((amount) => Number.isSafeInteger(amount) && amount >= 0) &&
  deduction.netAmountMinor + deduction.vatAmountMinor ===
    deduction.grossAmountMinor;

export const createInvoiceDocument = (
  input: InvoiceDocumentInput,
): InvoicingResult<InvoiceDocument> => {
  if (input.lines.length === 0) {
    return invalidInput("Invoice document requires at least one line");
  }

  const calculated = calculateDocumentTotals({
    documentType: input.documentType,
    lines: input.lines,
    advanceDeductions: input.advanceDeductions ?? [],
  });
  if (calculated.isErr()) {
    return Result.err(calculated.error);
  }
  return Result.ok({
    ...input,
    ...calculated.value,
    ...(input.advanceDeductions && {
      advanceDeductions: input.advanceDeductions.map((row) => ({ ...row })),
    }),
  });
};

export type CreateSingleLineDocumentInput = Omit<
  InvoiceDocumentInput,
  "lines"
> & {
  description: string;
  netAmountMinor: CentsAmount;
  vatRateBps: number;
};

export const createSingleLineDocument = ({
  description,
  netAmountMinor,
  vatRateBps,
  ...input
}: CreateSingleLineDocumentInput): InvoicingResult<InvoiceDocument> =>
  createInvoiceDocument({
    ...input,
    lines: [
      {
        description,
        netAmountMinor,
        vatRateBps,
        vatTreatment: "domestic_vat",
      },
    ],
  });

/** A minor amount computed in bigint arithmetic; `cents` refuses one outside the safe range. */
export const centsFromBigInt = (value: bigint): CentsAmount =>
  cents(Number(value));

/** Round once on the magnitude, so a credit unit reverses the original
 * even at exactly half a minor unit. */
export const lineVatMinor = (netMinor: bigint, vatRateBps: number): bigint => {
  const magnitude = netMinor < 0n ? -netMinor : netMinor;
  const tax =
    (magnitude * BigInt(vatRateBps) + BASIS_POINTS_DENOMINATOR / 2n) /
    BASIS_POINTS_DENOMINATOR;
  return netMinor < 0n ? -tax : tax;
};
