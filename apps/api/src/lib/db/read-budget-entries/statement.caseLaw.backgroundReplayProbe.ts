import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 32,
  reason:
    "One background replay lag probe against a caught-up 100,000-decision source, beside another 100,000-decision source an older parser read. Each arm uses a LIMIT 1 ordered read: the four native parser arms use the replay-pending index and the shared-rule arm uses the epoch index. 32 pages leave room for deeper production indexes without admitting a walk of the source.",
} as const satisfies ReadBudget;
