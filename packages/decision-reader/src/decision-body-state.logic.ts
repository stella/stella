import { panic } from "better-result";

import {
  DECISION_BODY_UNAVAILABLE_REASON,
  type DecisionBodyUnavailableReason,
} from "@stll/api-contract/case-law-text-field";

import type { ReaderDecision } from "./reader-types";

/**
 * What a missing body means to a reader. Only `noText` says the publisher
 * offers no text; a text the read held back names its own hold, and a
 * transient one can still arrive.
 */
export const MISSING_BODY_KIND = {
  noText: "no-text",
  held: "held",
  transient: "transient",
} as const;

export type MissingBodyKind =
  (typeof MISSING_BODY_KIND)[keyof typeof MISSING_BODY_KIND];

export const missingBodyKind = (
  reason: DecisionBodyUnavailableReason,
): MissingBodyKind => {
  switch (reason) {
    case DECISION_BODY_UNAVAILABLE_REASON.absent:
    case DECISION_BODY_UNAVAILABLE_REASON.unavailable:
    case DECISION_BODY_UNAVAILABLE_REASON.emptyPayload:
      return MISSING_BODY_KIND.noText;
    case DECISION_BODY_UNAVAILABLE_REASON.withheld:
    case DECISION_BODY_UNAVAILABLE_REASON.leftCorpus:
      return MISSING_BODY_KIND.held;
    case DECISION_BODY_UNAVAILABLE_REASON.pending:
    case DECISION_BODY_UNAVAILABLE_REASON.readFailed:
      return MISSING_BODY_KIND.transient;
    default:
      reason satisfies never;
      return panic(`Unhandled missing body reason: ${String(reason)}`);
  }
};

type DecisionBodyFlags = Pick<
  ReaderDecision & { hasDocument: boolean },
  | "hasDocument"
  | "documentReadFailed"
  | "documentPending"
  | "bodyUnavailableReason"
>;

/** Whether the publisher offers no text for the decision. */
export const decisionHasNoDocument = (decision: DecisionBodyFlags): boolean => {
  const reason = decision.bodyUnavailableReason;
  if (reason !== undefined) {
    return (
      reason !== null && missingBodyKind(reason) === MISSING_BODY_KIND.noText
    );
  }
  return (
    !decision.hasDocument &&
    !decision.documentReadFailed &&
    !decision.documentPending
  );
};

/**
 * Whether the read shows no text for good: the publisher offers none, or the
 * read held it back. A text still on its way does not count.
 */
export const decisionShowsNoText = (decision: DecisionBodyFlags): boolean => {
  const reason = decision.bodyUnavailableReason;
  if (reason === undefined || reason === null) {
    return decisionHasNoDocument(decision);
  }
  return missingBodyKind(reason) !== MISSING_BODY_KIND.transient;
};

/**
 * Why a decision is on screen without its text.
 *
 * The read reports its cases separately because they are different answers
 * to the reader: a failed object read is retryable, a document nobody has
 * fetched yet resolves on its own, and a publisher that offers no text never
 * will. Collapsing them into "no text" is what leaves the pane blank.
 */
export const MISSING_BODY_REASON = DECISION_BODY_UNAVAILABLE_REASON;

export type MissingBodyReason =
  (typeof MISSING_BODY_REASON)[keyof typeof MISSING_BODY_REASON];

/**
 * The reason a client reads out of a served answer. The API and its clients
 * roll out separately, so an answer may state a reason this build does not
 * know: it reads as a text that cannot be read right now, which asking again
 * can fix.
 */
export const servedBodyUnavailableReason = (
  served: DecisionBodyUnavailableReason | null,
): MissingBodyReason | null =>
  served === null || Object.hasOwn(MISSING_BODY_REASON, served)
    ? served
    : MISSING_BODY_REASON.readFailed;

/** The read's own account of the document, as the decision endpoint ships it. */
export type DecisionDocumentState = {
  documentPending: boolean;
  documentReadFailed: boolean;
  documentUnavailable: boolean;
  bodyUnavailableReason?: DecisionBodyUnavailableReason | null | undefined;
};

export const missingBodyReason = ({
  documentPending,
  documentReadFailed,
  documentUnavailable,
  bodyUnavailableReason,
}: DecisionDocumentState): MissingBodyReason => {
  if (bodyUnavailableReason !== undefined && bodyUnavailableReason !== null) {
    return bodyUnavailableReason;
  }
  // Ahead of the other flags: with the payload refused, nothing else can
  // tell a failed read apart from a decision that never had a document.
  if (documentReadFailed) {
    return MISSING_BODY_REASON.readFailed;
  }

  if (documentPending) {
    return MISSING_BODY_REASON.pending;
  }

  return documentUnavailable
    ? MISSING_BODY_REASON.unavailable
    : MISSING_BODY_REASON.absent;
};

/** Whether asking again can still produce the text. */
export const missingBodyRetryable = (reason: MissingBodyReason): boolean =>
  missingBodyKind(reason) === MISSING_BODY_KIND.transient;
