import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 2000,
    reason:
      "A run claims and ends each of its at most 20 rows by key and removes the rows whose last moment has passed through their own index; thirty pages per written row cover the heap and the entries of the table's four indexes.",
  },
  reason:
    "A run with nothing due reads the earliest row through the run-time index and stops. Otherwise the walk probes the turn index once for each organization that owes work and reads at most 20 rows of each with something due; the batch of 20 is then read by key, with the matter each row names. The measured walk visits 50 organizations. Rows not yet due and the rest of a backlog stay outside the index ranges, so 1,000 and 10,000 of them cost the same but for the index height.",
} as const satisfies ReadBudget;
