import { panic } from "better-result";
import type * as v from "valibot";

import type {
  LegalAnswerBasis,
  wordingCheckSchema,
  wordingDateSchema,
} from "@stll/api-contract/legal-resolve";
import { WORDING_MISS } from "@stll/api-contract/legal-resolve";
import type { LegislationExpressionEligibility } from "@stll/api-contract/legislation-expression";
import type { ProvisionWording } from "@stll/legal-ast/document-ast";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import type { WordingUndeterminedReason } from "@stll/legal-ast/provision-wording";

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

type UndeterminedWording = {
  day: string;
  reason: WordingUndeterminedReason;
  printed: readonly {
    type: ProvisionWording["type"] | null;
    date: string | null;
  }[];
};

const UNDETERMINED_WORDING = {
  before_first_wording: "it is printed only in wording that begins later",
  after_last_wording: "it is printed only in wording that has ended",
  wording_gap: "no printed wording covers the day",
  wording_overlap: "more than one printed wording claims the day",
  wording_date_unknown: "a printed wording states no date",
} as const satisfies Record<WordingUndeterminedReason, string>;

/**
 * The published reason for a day no wording is determined for. Dates that
 * overlap or are not stated are the publisher's own dates leaving the day
 * unanswered; the message beside it says which.
 */
export const undeterminedWordingMiss = (reason: WordingUndeterminedReason) => {
  switch (reason) {
    case "before_first_wording":
    case "after_last_wording":
    case "wording_gap":
      return reason;
    case "wording_overlap":
    case "wording_date_unknown":
      return WORDING_MISS.publisherWindowInconsistent;
    default:
      reason satisfies never;
      return panic("Unhandled undetermined wording reason");
  }
};

/**
 * A provision the consolidation prints without a wording for the day, with
 * the dates its wordings state: each is a day `as_of` can ask for.
 */
export const undeterminedWordingMessage = ({
  day,
  reason,
  printed,
}: UndeterminedWording): string => {
  const dates = printed
    .map(({ type, date }) =>
      type === null || date === null
        ? "without a date"
        : `${type === "from" ? "from" : "before"} ${date}`,
    )
    .join("; ");
  // A change without its date leaves every day open, so no other day helps.
  const settlable =
    printed.some(({ date }) => date !== null) &&
    !printed.some(({ type, date }) => type !== null && date === null);
  const retry = settlable ? " Pass as_of with a day one of them covers." : "";
  return `No wording of this provision is determined for ${day}: ${UNDETERMINED_WORDING[reason]}. Printed wordings: ${dates}.${retry}`;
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

export const documentMiss = (documentId: string) =>
  ({
    message: "Legislation document not found",
    reason: "document_unavailable",
    basis: {
      read: "document",
      scope: documentId,
      sourceDocument: documentId,
      asOf: null,
      completeness: "unchecked",
    },
  }) as const satisfies LegalMiss & { message: string };

/** Why no answer about a provision can be given from a text with such gaps. */
export const PROVISION_NOT_SETTLED =
  "Text of this act is missing, so it cannot be said whether the act has this provision.";

/**
 * How a provision the structure does not print is answered, for every road.
 * "Unknown section" only where the act cannot have it in what is missing, and
 * "complete" only where nothing is known to be missing.
 */
export const provisionAbsenceAnswer = (absence: ProvisionAbsence) => {
  switch (absence.type) {
    case "absent":
      return {
        reason: "unknown_section",
        completeness: absence.gaps.length === 0 ? "complete" : "partial",
      } as const;
    case "unknown":
      return {
        reason: "document_unavailable",
        completeness: "partial",
      } as const;
    default:
      absence.type satisfies never;
      return panic("Unhandled provision absence");
  }
};

/** A provision missed after the structure was read. */
export const provisionMiss = (
  documentId: string,
  anchor: string,
  absence: ProvisionAbsence,
) => {
  const { completeness, reason } = provisionAbsenceAnswer(absence);
  return {
    message:
      absence.type === "absent" ? "Provision not found" : PROVISION_NOT_SETTLED,
    reason,
    basis: {
      read: "provision",
      scope: anchor,
      sourceDocument: documentId,
      asOf: null,
      completeness,
    },
  } as const satisfies LegalMiss & { message: string };
};
