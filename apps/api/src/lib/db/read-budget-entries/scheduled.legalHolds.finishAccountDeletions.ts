import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1700 },
  writes: {
    pagesPerWrittenRow: 25,
    ceilingPagesPerRun: 3000,
    reason:
      "A run finishes at most 20 accounts, each in one organization: the content no hold retains with its index entries, the account's own row, and one audit record. The measured batch deletes one memory per account: 60 rows at up to 13 pages each.",
  },
  reason:
    "Each run takes at most 20 deleted accounts, least recently checked first, through the check-time index, and one organization lock each; the accounts that fail are counted through their own partial index. For each account every content table is read through its index by person: with rows of 500 other people in each, the measured full batch reads 1,546 pages, the same beside 1,000 and 10,000 accounts checked more recently.",
} as const satisfies ReadBudget;
