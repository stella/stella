import { panic } from "better-result";
import type * as v from "valibot";

import type {
  LegalAnswerBasis,
  wordingCheckSchema,
  wordingDateSchema,
} from "@stll/api-contract/legal-resolve";
import { WORDING_MISS } from "@stll/api-contract/legal-resolve";
import type { LegislationExpressionEligibility } from "@stll/api-contract/legislation-expression";

type WordingDates = {
  versionValidFrom: string | null;
  versionValidTo: string | null;
};
export const wordingDate = (
  row: WordingDates,
): v.InferOutput<typeof wordingDateSchema> =>
  row.versionValidFrom === null && row.versionValidTo === null
    ? "date_unchecked"
    : "dated_wording";

export const wordingCheck = (
  row: LegislationExpressionEligibility & WordingDates,
): v.InferOutput<typeof wordingCheckSchema> => {
  if (row.expressionKind === "promulgated") {
    return "original_wording";
  }
  if (row.windowDisposition !== "effective") {
    return "historical_record";
  }
  return wordingDate(row);
};

export const decisionBasis = (
  country: string,
  completeness: LegalAnswerBasis["completeness"],
) =>
  ({
    read: "decision_index",
    scope: country,
    asOf: null,
    completeness,
  }) as const satisfies LegalAnswerBasis;

export const wordingBasis = ({
  scope,
  asOf,
}: {
  scope: string;
  asOf?: string | undefined;
}) =>
  ({
    read: "wordings",
    scope,
    asOf: asOf ?? null,
    completeness: "complete",
  }) as const satisfies LegalAnswerBasis;

type WindowRead = {
  scope: string;
  asOf: string;
  previousEnd: string | null;
  nextStart: string | null;
  repeal: string | null;
  never: string | null;
};

export const wordingMiss = ({
  scope,
  asOf,
  previousEnd,
  nextStart,
  repeal,
  never,
}: WindowRead) => {
  const basis = {
    ...wordingBasis({ scope, asOf }),
    ...(previousEnd === null ? {} : { previousEnd }),
    ...(nextStart === null ? {} : { nextStart }),
  };
  if (never !== null) {
    return {
      reason: WORDING_MISS.never,
      basis: { ...basis, sourceDocument: never },
    } as const;
  }
  if (nextStart !== null) {
    return {
      reason:
        previousEnd === null ? WORDING_MISS.beforeFirst : WORDING_MISS.gap,
      basis,
    } as const;
  }
  if (previousEnd !== null && repeal !== null) {
    return {
      reason: WORDING_MISS.repealed,
      basis: { ...basis, sourceDocument: repeal },
    } as const;
  }
  return {
    reason:
      previousEnd === null ? WORDING_MISS.unavailable : WORDING_MISS.afterLast,
    basis,
  } as const;
};

export type WordingMiss = ReturnType<typeof wordingMiss>;

export const wordingMissMessage = ({ reason, basis }: WordingMiss) => {
  switch (reason) {
    case WORDING_MISS.repealed:
      return `Stored record ${basis.sourceDocument} marks the legislation as repealed.`;
    case WORDING_MISS.never:
      return `Stored record ${basis.sourceDocument} marks the wording as never in force.`;
    case WORDING_MISS.beforeFirst:
    case WORDING_MISS.gap:
    case WORDING_MISS.afterLast:
    case WORDING_MISS.unavailable:
      return `No stored wording covers ${basis.asOf}.`;
    default:
      reason satisfies never;
      return panic("Unhandled wording reason");
  }
};

export const requestBasis = (index: number) =>
  ({
    read: "request",
    scope: `items[${String(index)}]`,
    asOf: null,
    completeness: "unchecked",
  }) as const satisfies LegalAnswerBasis;
