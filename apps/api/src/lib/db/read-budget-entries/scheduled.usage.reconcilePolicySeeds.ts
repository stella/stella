import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 200 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 400,
    reason:
      "Thirty pages per written row cover a policy upsert or visibility change with the table's unique and partial indexes and the run's single audit insert.",
  },
  reason:
    "One run upserts at most the configured catalog (bounded by the catalog ceiling of 100 rows) by its unique policy key and locks the public rows the configuration no longer lists; hidden history from earlier configurations stays outside both reads.",
} as const satisfies ReadBudget;
