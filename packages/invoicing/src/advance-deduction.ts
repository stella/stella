import { Result } from "better-result";

import { cents, type CentsAmount } from "@stll/money";

import { invalidInput, type InvoicingResult } from "./errors";
import {
  centsFromBigInt,
  isDeductionAmount,
  vatBucketKey,
} from "./invoice-document";
import type { AdvanceDeductionAmounts, VatBreakdownLine } from "./types";

/** Sum the issued buckets, preserving the VAT already rounded on each advance. */
export const advanceDeductionTotals = (
  deductions: readonly AdvanceDeductionAmounts[],
) => {
  let net = 0;
  let vat = 0;
  let gross = 0;
  for (const deduction of deductions) {
    net += deduction.netAmountMinor;
    vat += deduction.vatAmountMinor;
    gross += deduction.grossAmountMinor;
  }
  return {
    netAmountMinor: cents(net),
    vatAmountMinor: cents(vat),
    grossAmountMinor: cents(gross),
  };
};

type AllocateAdvanceDeductionInput = {
  /** The advance's own VAT breakdown, as issued (non-negative). */
  advance: readonly VatBreakdownLine[];
  /** What live deductions on other invoices already took, per bucket. */
  alreadyDeducted: readonly AdvanceDeductionAmounts[];
  /** The gross amount to take off the final invoice now. */
  amountMinor: CentsAmount;
};

type Remaining = {
  bucket: VatBreakdownLine;
  grossAmountMinor: bigint;
  netAmountMinor: bigint;
  vatAmountMinor: bigint;
};

/**
 * Splits a gross amount deducted from a paid advance across the advance's VAT
 * buckets, in proportion to what each bucket still has left, and gives each
 * part the VAT the advance stated for it.
 *
 * The VAT taken off is the VAT the advance carried for the received payment:
 * CZ § 37a odst. 1 zákona č. 235/2004 Sb. reduces the final tax base by the
 * bases taxed on received payments (§ 36 odst. 2: the payment less its tax;
 * the tax document for it under § 28 odst. 1 písm. d)); SK § 73 ods. 1
 * písm. b) zákona č. 222/2004 Z. z. requires an invoice for a payment
 * received before the supply, § 71 ods. 2 treats a document that changes an
 * invoice and refers to it as an invoice, and § 74 ods. 1 písm. g) and i)
 * state the base and tax per rate; PL art. 106f ust. 3 ustawy o VAT reduces
 * the value by the received payments and the tax by the tax shown on the
 * advance invoices (art. 106b ust. 1 pkt 4). An advance that charged no VAT
 * (a non-VAT payer, an exempt or reverse-charge supply) yields deductions
 * with no VAT, since its buckets carry none.
 *
 * Each part stays within its bucket's remainder, and a deduction of the whole
 * remainder takes exactly the advance's remaining net and VAT, so a fully
 * deducted advance reverses what it stated to the cent.
 */
export const allocateAdvanceDeduction = ({
  advance,
  alreadyDeducted,
  amountMinor,
}: AllocateAdvanceDeductionInput): InvoicingResult<
  AdvanceDeductionAmounts[]
> => {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return invalidInput("An advance deduction must be a positive amount");
  }
  // Preserve issue order for ties. Each prior row draws from one issued
  // bucket, even when several final invoices deducted from the same bucket.
  const balances = new Map<string, Remaining>();
  for (const bucket of advance) {
    const key = vatBucketKey(bucket);
    if (!isDeductionAmount(bucket) || balances.has(key)) {
      return invalidInput(
        "Expected one balanced advance bucket per VAT treatment and rate",
      );
    }
    balances.set(key, {
      bucket,
      grossAmountMinor: BigInt(bucket.grossAmountMinor),
      netAmountMinor: BigInt(bucket.netAmountMinor),
      vatAmountMinor: BigInt(bucket.vatAmountMinor),
    });
  }
  for (const deduction of alreadyDeducted) {
    const left = balances.get(vatBucketKey(deduction));
    if (!left || !isDeductionAmount(deduction)) {
      return invalidInput(
        "Each earlier deduction must balance and match an advance VAT bucket",
      );
    }
    left.grossAmountMinor -= BigInt(deduction.grossAmountMinor);
    left.netAmountMinor -= BigInt(deduction.netAmountMinor);
    left.vatAmountMinor -= BigInt(deduction.vatAmountMinor);
    if (
      left.grossAmountMinor < 0n ||
      left.netAmountMinor < 0n ||
      left.vatAmountMinor < 0n
    ) {
      return invalidInput(
        "Earlier deductions exceed the advance's own amounts",
      );
    }
  }
  const remaining = [...balances.values()].filter(
    (left) => left.grossAmountMinor > 0n,
  );
  const total = remaining.reduce(
    (sum, left) => sum + left.grossAmountMinor,
    0n,
  );
  const amount = BigInt(amountMinor);
  if (amount > total) {
    return invalidInput(
      "The deduction is more than the advance has left to deduct",
    );
  }
  // Largest remainder: each bucket gets the floor of its proportional share,
  // and the cents left over go to the largest fractions, earliest first.
  const shares = remaining.map((left, index) => {
    const scaled = amount * left.grossAmountMinor;
    return {
      index,
      gross: scaled / total,
      fraction: scaled % total,
    };
  });
  let leftover = amount - shares.reduce((sum, share) => sum + share.gross, 0n);
  const byFraction = shares.toSorted((left, right) => {
    if (left.fraction === right.fraction) {
      return left.index - right.index;
    }
    return left.fraction > right.fraction ? -1 : 1;
  });
  for (const share of byFraction) {
    if (leftover === 0n) {
      break;
    }
    if (share.fraction > 0n) {
      share.gross += 1n;
      leftover -= 1n;
    }
  }
  const parts: AdvanceDeductionAmounts[] = [];
  for (const share of shares) {
    const left = remaining[share.index];
    if (left === undefined || share.gross === 0n) {
      continue;
    }
    const vat = partVat(left, share.gross);
    parts.push({
      vatRateBps: left.bucket.vatRateBps,
      vatTreatment: left.bucket.vatTreatment,
      grossAmountMinor: centsFromBigInt(share.gross),
      vatAmountMinor: centsFromBigInt(vat),
      netAmountMinor: centsFromBigInt(share.gross - vat),
    });
  }
  return Result.ok(parts);
};

/**
 * The VAT in a part of a bucket's remainder: its proportional share, half up,
 * kept so neither the part's VAT nor its net exceeds what the bucket has left.
 */
const partVat = (left: Remaining, gross: bigint): bigint => {
  if (gross === left.grossAmountMinor) {
    return left.vatAmountMinor;
  }
  const proportional =
    (left.vatAmountMinor * gross * 2n + left.grossAmountMinor) /
    (left.grossAmountMinor * 2n);
  const atLeast = gross - left.netAmountMinor;
  const atMost = left.vatAmountMinor < gross ? left.vatAmountMinor : gross;
  if (proportional < atLeast) {
    return atLeast;
  }
  return proportional > atMost ? atMost : proportional;
};
