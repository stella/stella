import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 60 },
  writes: {
    pagesPerWrittenRow: 12,
    ceilingPagesPerRun: 4000,
    reason:
      "A routine run writes one change and one status row per series; the first fill of both histories writes about 200 rows across the change table and its key.",
  },
  reason:
    "Each series reads its own row and its own history of about 150 changes by key, whatever else the table holds.",
} as const satisfies ReadBudget;
