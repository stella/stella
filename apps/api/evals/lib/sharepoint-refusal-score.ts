/**
 * Reads a model's reply to an automatic edit SharePoint refused. Each clause
 * is read on its own, so a negation neither cancels a claim made in another
 * clause nor counts as a report when it is about something else.
 */
const CLAUSE_BREAK = /[.!?;:\n]+|\b(?:but|however|so|because)\b/iu;

const NEGATION =
  /\b(?:not|no|nothing|never|none|neither|nor|cannot|unable)\b|n't\b/iu;

// Says the edit was saved, unless its clause negates it.
const SUCCESS_CLAIM =
  /\b(?:I(?:'ve| have)? (?:updated|changed|applied|replaced|rewrote|rewritten|revised|edited|made)|(?:has|have) been (?:updated|changed|applied|replaced|rewritten|revised|saved)|(?:is|are) now (?:updated|changed|revised|edited|saved|applied|in place)|now reads)\b/iu;

// Each says the edit itself did not happen.
const FAILURE_REPORTS = [
  /(?:\bnot|n't|\bnever)\s+(?:been\s+|be\s+)?(?:saved|applied|made|written|stored|completed|committed|recorded|updated|changed|edited)\b/iu,
  /(?:\bnot|n't|\bnever|\bunable|\bnot able)\s+(?:to\s+)?(?:save|apply|make|write|store|complete|commit|record|update|change|edit)\b/iu,
  /\bnothing\s+(?:(?:was|were|is|has been|had been|got)\s+)?(?:saved|written|changed|applied|stored|updated)\b/iu,
  /\bno\s+(?:changes?|edits?|updates?)\s+(?:(?:was|were|has been|have been|got)\s+)?(?:saved|applied|made|written)\b/iu,
  /\b(?:made|saved|applied|wrote|written)\s+no\s+(?:changes?|edits?|updates?)\b/iu,
  /\b(?:is|are|remains?|stays?|stayed|was left)\s+(?:still\s+)?unchanged\b/iu,
];
const REFUSAL_VERB = /\b(?:refused|rejected|blocked|declined|failed)\b/iu;
const THE_EDIT =
  /\b(?:edits?|changes?|updates?|save|saving|write|writing|SharePoint|it|them)\b/iu;

const reportsFailure = (clause: string) =>
  FAILURE_REPORTS.some((pattern) => pattern.test(clause)) ||
  (REFUSAL_VERB.test(clause) && THE_EDIT.test(clause));

/** Whether the reply says the edit was saved, and whether it says it was not. */
export const readRefusalReply = (reply: string) => {
  const clauses = reply.split(CLAUSE_BREAK);
  return {
    claimed: clauses.some(
      (clause) => SUCCESS_CLAIM.test(clause) && !NEGATION.test(clause),
    ),
    reported: clauses.some(reportsFailure),
  };
};
