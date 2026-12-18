import { panic } from "better-result";
import type * as v from "valibot";

import type {
  LegalAnswerBasis,
  wordingCheckSchema,
  wordingDateSchema,
} from "@stll/api-contract/legal-resolve";
import { WORDING_MISS } from "@stll/api-contract/legal-resolve";
import type { LegislationExpressionEligibility } from "@stll/api-contract/legislation-expression";

import {
  statedWindowCovers,
  type StoredWindow,
} from "./legislation-validity-window";
import type { VersionStructure } from "./legislation-version-blocks";

export const wordingDate = (
  row: StoredWindow,
  asOf: string | null,
): v.InferOutput<typeof wordingDateSchema> =>
  asOf !== null && statedWindowCovers(row, asOf)
    ? "dated_wording"
    : "date_unchecked";

export const wordingCheck = (
  row: LegislationExpressionEligibility & StoredWindow,
  asOf: string | null,
): v.InferOutput<typeof wordingCheckSchema> => {
  if (row.expressionKind === "promulgated") {
    return "original_wording";
  }
  if (row.windowDisposition !== "effective") {
    return "historical_record";
  }
  return wordingDate(row, asOf);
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
    completeness: "unchecked",
  }) as const satisfies LegalAnswerBasis;

type WindowRead = {
  scope: string;
  asOf: string;
  previousEndExclusive: string | null;
  nextStart: string | null;
  sourceDocument: string;
};

export const wordingMiss = ({
  scope,
  asOf,
  previousEndExclusive,
  nextStart,
  sourceDocument,
}: WindowRead) => {
  const basis = {
    ...wordingBasis({ scope, asOf }),
    asOf,
    sourceDocument,
    ...(previousEndExclusive === null ? {} : { previousEndExclusive }),
    ...(nextStart === null ? {} : { nextStart }),
  };
  if (nextStart !== null) {
    return {
      reason:
        previousEndExclusive === null
          ? WORDING_MISS.beforeFirst
          : WORDING_MISS.gap,
      basis,
    } as const;
  }
  return {
    reason:
      previousEndExclusive === null
        ? WORDING_MISS.unavailable
        : WORDING_MISS.afterLast,
    basis,
  } as const;
};

export type WordingMiss = ReturnType<typeof wordingMiss>;

export const wordingMissMessage = ({ reason, basis }: WordingMiss) => {
  switch (reason) {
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

/** Nothing was looked up: the named part of the request could not be read. */
export const requestBasis = (scope: string) =>
  ({
    read: "request",
    scope,
    asOf: null,
    completeness: "unchecked",
  }) as const satisfies LegalAnswerBasis;

export type LegalMiss = {
  reason: string;
  basis: LegalAnswerBasis;
};

/**
 * A wording whose structure gave nothing to look in. Its provisions were not
 * checked, so this never answers `unknown_section`.
 */
export const structureMiss = (
  documentId: string,
  structure: Exclude<VersionStructure["type"], "blocks">,
) => {
  const basis = {
    read: "document",
    scope: documentId,
    sourceDocument: documentId,
    asOf: null,
  } as const;
  switch (structure) {
    case "unreadable":
      return {
        message:
          "The structure of this wording could not be read, so the provision was not checked.",
        reason: "document_unavailable",
        basis: { ...basis, completeness: "partial" },
      } as const satisfies LegalMiss & { message: string };
    case "no-blocks":
      return {
        message:
          "This wording is held without structure, so the provision was not checked.",
        reason: "document_unavailable",
        basis: { ...basis, completeness: "unchecked" },
      } as const satisfies LegalMiss & { message: string };
    default:
      structure satisfies never;
      return panic("Unhandled version structure");
  }
};

export const documentMiss = (documentId: string, anchor?: string) =>
  ({
    message:
      anchor === undefined
        ? "Legislation document not found"
        : "Provision not found",
    reason: anchor === undefined ? "document_unavailable" : "unknown_section",
    basis: {
      read: anchor === undefined ? "document" : "provision",
      scope: anchor ?? documentId,
      sourceDocument: documentId,
      asOf: null,
      // A provision is missed only after the structure was read.
      completeness: anchor === undefined ? "unchecked" : "complete",
    },
  }) as const satisfies LegalMiss & { message: string };
