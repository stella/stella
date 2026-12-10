import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 48,
  statementDeadlineMs: 5000,
  reason:
    "The resolution state of the decisions one row write names, read before and after it: for each, the decision by primary key, its identifiers by their decision index range, and its source by primary key for the identifier retype checks. Measured for one decision, as the one-row insert reads it: 48 shared buffers allow index descent on production-depth indexes, visibility checks and a TOASTed metadata value. A settled chunk reads up to SETTLED_DECISION_CHUNK_MAX decisions in one call with the same descents for each, so its pages grow with the chunk and never with the corpus.",
} as const satisfies ReadBudget;
