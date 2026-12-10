import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 4000,
    reason:
      "A run recounts one batch of item rows and purges one batch of uses, each by key; thirty pages per written row cover the heap and the entries of their indexes.",
  },
  reason:
    "The recount claims due items through the partial due index and reads their uses inside the window, and those it has not counted all time, through the item window index; the purge walks only uses older than the window through the occurrence index. Current uses of items that are not due stay outside both ranges, so the measured batch reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
