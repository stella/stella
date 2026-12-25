import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 2000,
    reason:
      "A run claims and ends each of its at most 20 rows by key and removes the rows whose last moment has passed through their own index; thirty pages per written row cover the heap and the entries of the table's three indexes.",
  },
  reason:
    "The walk probes the turn index twice for each organization that owes work, once to find it and once for its due rows, and reads at most 20 due rows of it; the batch of 20 is then read by key, with the matter each row names. Rows not yet due stay outside both ranges.",
} as const satisfies ReadBudget;
