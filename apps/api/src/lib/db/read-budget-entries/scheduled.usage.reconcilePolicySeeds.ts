import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 20 },
  writes: {
    pagesPerWrittenRow: 15,
    ceilingPagesPerRun: 400,
    reason:
      "A reconcile writing 7 rows (inserts, updates, a hidden row and its audit row) measured 71 and 73 write pages beside 50 and 100 hidden history rows, about 10.4 pages per row; 15 per row leaves room for deeper indexes, and the 400-page ceiling covers a first seed of a catalog several times the size of any configured one.",
  },
  reason:
    "One run upserts the configured catalog by its unique policy key and locks the public rows the configuration no longer lists. The retirement scan filters visibility on each row, so hidden history from earlier configurations is read too: reads measured 2 and 3 pages beside 50 and 100 hidden history rows, about one page per 50 rows. 20 pages covers roughly 900 hidden rows, decades of catalog changes at a few retired plans each.",
} as const satisfies ReadBudget;
