import type { ReadBudget } from "../read-budget-definition";

// Approved 2026-11-20 and re-measured 2026-12-09, set from measurement: the
// clean maximum over the repair, inline-raw and settled cohorts at 15,000
// and 30,000 audited decisions, plus about ten percent.
export default {
  surface: "scheduled-job",
  reads: { pages: 5500 },
  combinedPagesPerRun: 23_500,
  writes: {
    pagesPerWrittenRow: 46,
    ceilingPagesPerRun: 23_000,
    reason:
      "A repaired decision measured at most 41.4 written pages per row: its desired erasure state in every active generation and its epoch, plus the payload, pointer and search-row clears. The inline publisher-payload clear alone measured 37.2 per row.",
  },
  reason:
    "One 32-decision audit page, including durable pointer cleanup, search removal, inline publisher-payload cleanup, the projection of each tombstone and the citations each one answered, decided again. The limits were set from a 50-decision page without citations. With each decision cited once, a 40-decision page measured 26,008 combined and 23,909 written pages on 2026-12-16 in the corpus profile, whose five active generations each take the erasure, so the page takes 32.",
} as const satisfies ReadBudget;
