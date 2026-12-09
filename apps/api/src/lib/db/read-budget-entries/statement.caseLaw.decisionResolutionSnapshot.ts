import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 48,
  statementDeadlineMs: 5000,
  reason:
    "The resolution state of one decision, read before and after each decision row write: the decision by primary key, its identifiers by their decision index range, and its source by primary key for the identifier retype checks. 48 shared buffers allow index descent on production-depth indexes, visibility checks and a TOASTed metadata value; independent of corpus cardinality.",
} as const satisfies ReadBudget;
