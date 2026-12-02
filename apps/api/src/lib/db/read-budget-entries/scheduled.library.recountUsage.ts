import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 4000,
    reason:
      "A recount updates at most 200 item rows and a purge deletes at most 1,000 uses per batch, each by key; thirty pages per written row cover the heap and the entries of their indexes.",
  },
  reason:
    "The recount claims due items through the partial due index and reads only their uses inside the window through the item window index; the purge walks only uses older than the window through the occurrence index. Current uses of items that are not due stay outside both ranges, so the measured batch reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
