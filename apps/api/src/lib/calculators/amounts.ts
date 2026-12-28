import { Result } from "better-result";

import { Temporal } from "@stll/time";

/**
 * Exact amounts and dates as the statutory calculators read and write them:
 * integer minor units of a currency with two decimals, and ISO dates.
 */

const MONEY = /^(?<whole>\d{1,15})(?:\.(?<fraction>\d{1,2}))?$/u;

/** Minor units of a plain decimal amount with at most two decimals. */
export const parseMinorUnits = (text: string): bigint | null => {
  const groups = MONEY.exec(text.trim())?.groups;
  if (groups === undefined) {
    return null;
  }
  const fraction = (groups["fraction"] ?? "").padEnd(2, "0");
  return BigInt(groups["whole"] ?? "0") * 100n + BigInt(fraction);
};

export const formatMinorUnits = (value: bigint): string => {
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  const fraction = String(magnitude % 100n).padStart(2, "0");
  return `${sign}${String(magnitude / 100n)}.${fraction}`;
};

/** Rounds a non-negative quotient half up. */
export const divideHalfUp = (numerator: bigint, denominator: bigint): bigint =>
  (numerator * 2n + denominator) / (denominator * 2n);

export const plainDate = (text: string): Temporal.PlainDate | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    return null;
  }
  const parsed = Result.try(() => Temporal.PlainDate.from(text));
  return Result.isError(parsed) ? null : parsed.value;
};
