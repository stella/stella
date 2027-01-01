import {
  MISSING_BODY_REASON,
  missingBodyReason,
} from "@stll/decision-reader/decision-body-state.logic";

import { DOCUMENT_ANSWER, type DocumentAnswer } from "@/document-answer";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";

type DecisionAnswerFields = Pick<
  PublicCaseLawDecision,
  | "bodyUnavailableReason"
  | "documentPending"
  | "documentReadFailed"
  | "documentUnavailable"
  | "textIncompleteReason"
>;

const INCOMPLETE_TEXT_ANSWERS = {
  gate_failed: DOCUMENT_ANSWER.degraded,
  text_changed: DOCUMENT_ANSWER.degraded,
  not_served: DOCUMENT_ANSWER.complete,
  redistribution_withheld: DOCUMENT_ANSWER.complete,
} as const satisfies Record<
  NonNullable<DecisionAnswerFields["textIncompleteReason"]>,
  DocumentAnswer
>;

/**
 * Whether a decision read lacks its text only for the moment: the stored text
 * could not be read, or the check that releases it failed or met a newer text.
 */
export const decisionDocumentAnswer = (
  decision: DecisionAnswerFields,
): DocumentAnswer => {
  if (missingBodyReason(decision) === MISSING_BODY_REASON.readFailed) {
    return DOCUMENT_ANSWER.degraded;
  }
  const { textIncompleteReason } = decision;
  if (textIncompleteReason === null) {
    return DOCUMENT_ANSWER.complete;
  }
  // The API and the web roll out together, not in order: a reason this build
  // does not know must not fail the page, and is not kept either.
  return Object.hasOwn(INCOMPLETE_TEXT_ANSWERS, textIncompleteReason)
    ? INCOMPLETE_TEXT_ANSWERS[textIncompleteReason]
    : DOCUMENT_ANSWER.degraded;
};

/** How long a decision read stays fresh: a degraded one is asked again. */
export const decisionStaleTime = (
  decision: DecisionAnswerFields | undefined,
): number =>
  decision !== undefined &&
  decisionDocumentAnswer(decision) === DOCUMENT_ANSWER.degraded
    ? 0
    : ROUTE_QUERY_STALE_TIME_MS;
