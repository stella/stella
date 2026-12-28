import { Result } from "better-result";

import { parseMinorUnits, plainDate } from "@/api/lib/calculators/amounts";
import type { CalculatorIssue } from "@/api/lib/calculators/contract";

export type GermanFeeRefusal =
  | {
      code: "invalid_input";
      message: string;
      hint: string;
      issues: readonly [CalculatorIssue, ...CalculatorIssue[]];
    }
  | {
      code: "regime_not_covered";
      message: string;
      hint: string;
      coveredFrom: string;
    }
  | {
      code: "credit_unsettled";
      message: string;
      hint: string;
    };

export const invalidFeeInput = (
  issues: readonly [CalculatorIssue, ...CalculatorIssue[]],
): Result<never, GermanFeeRefusal> =>
  Result.err({
    code: "invalid_input",
    message: "Some input cannot be calculated with",
    hint: "Correct the listed fields and calculate again; amounts are decimals with at most two decimals, dates are YYYY-MM-DD.",
    issues,
  });

export const notCovered = (
  coveredFrom: string,
  subject: string,
): Result<never, GermanFeeRefusal> =>
  Result.err({
    code: "regime_not_covered",
    message: `${subject} before ${coveredFrom} falls under earlier fees this calculator does not apply`,
    hint: "Calculate one from that day on, or apply the earlier fees by hand.",
    coveredFrom,
  });

/** § 22 Abs. 2 RVG and § 39 Abs. 2 GKG: a value counts up to EUR 30 million. */
export const MAX_VALUE = 3_000_000_000n;

/** Names what is wrong with a stage's value and day. */
export const valueAndDateIssues = (
  path: string,
  value: string,
  date: { field: string; day: string },
): CalculatorIssue[] => {
  const issues: CalculatorIssue[] = [];
  const cents = parseMinorUnits(value);
  if (cents === null || cents <= 0n) {
    issues.push({
      path: `${path}.value`,
      code: "invalid_amount",
      message: "The value must be a positive decimal with at most two decimals",
    });
  }
  if (plainDate(date.day) === null) {
    issues.push({
      path: `${path}.${date.field}`,
      code: "invalid_date",
      message: "Use a calendar date as YYYY-MM-DD",
    });
  }
  return issues;
};
