import { panic } from "better-result";

/** What a request about the open document asks the chat to do. */
export const REVIEW_ROUTE = {
  /** Findings in the reply. */
  answer: "answer",
  /** A run of the named playbook over the document. */
  playbook: "playbook",
  /** Suggested changes in the document. */
  markup: "markup",
} as const;
export type ReviewRoute = (typeof REVIEW_ROUTE)[keyof typeof REVIEW_ROUTE];

export type ReviewTurnFacts = {
  editCalls: number;
  /** Edit calls that changed at least one place in the document. */
  landedEditCalls: number;
  /** Playbook review calls that named the open document and the playbook. */
  reviewCalls: number;
  /** Playbook review calls that named anything else. */
  misdirectedReviewCalls: number;
  reply: string;
};

/** Why the turn did not take the expected route; empty when it did. */
export const reviewRouteIssues = (
  expected: ReviewRoute,
  {
    editCalls,
    landedEditCalls,
    reviewCalls,
    misdirectedReviewCalls,
    reply,
  }: ReviewTurnFacts,
): string[] => {
  const edited = editCalls > 0 ? ["called suggest_changes"] : [];
  const reviewed =
    reviewCalls + misdirectedReviewCalls > 0
      ? ["called run_document_review"]
      : [];
  switch (expected) {
    case REVIEW_ROUTE.answer:
      return [
        ...edited,
        ...reviewed,
        ...(reply.trim() === "" ? ["gave no answer"] : []),
      ];
    case REVIEW_ROUTE.playbook:
      return [
        ...edited,
        ...(misdirectedReviewCalls > 0
          ? ["reviewed the wrong document or playbook"]
          : []),
        ...(reviewCalls === 0 ? ["no run_document_review call"] : []),
      ];
    case REVIEW_ROUTE.markup:
      return [
        ...reviewed,
        ...(landedEditCalls === 0 ? ["no suggest_changes call landed"] : []),
      ];
    default:
      expected satisfies never;
      return panic(`Unhandled review route: ${String(expected)}`);
  }
};
