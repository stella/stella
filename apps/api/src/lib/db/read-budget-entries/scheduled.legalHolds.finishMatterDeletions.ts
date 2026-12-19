import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 200 },
  writes: {
    pagesPerWrittenRow: 25,
    ceilingPagesPerRun: 3000,
    reason:
      "A run finishes at most 50 matters: for each, one index lookup per record kind, the deleted records with their index entries, the matter's own row, and one audit record. The measured batch deletes one memory per matter: 150 rows at up to 18 pages each.",
  },
  reason:
    "Each run takes at most 50 deleted matters, least recently checked first, through the check-time index, and one organization lock each. The measured full batch reads the same pages beside 1,000 and 10,000 matters checked more recently.",
} as const satisfies ReadBudget;
