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
    "One 40-decision audit page, including durable pointer cleanup, search removal, inline publisher-payload cleanup, the projection of each tombstone and the citations each one answered, decided again. Measured on 2026-12-15 at most 19,864 combined, 17,959 written and 1,958 read pages per run in the redaction profile (repair cohort, 15,000 decisions, each cited once). The limits were set from a 50-decision page without citations.",
} as const satisfies ReadBudget;
