import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 2000 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 4000,
    reason:
      "A run writes at most one scheduler row per compared flow by key, and its own cursor with one audit row; thirty pages per written row cover the heap and the entries of the table's indexes.",
  },
  reason:
    "One run compares at most 100 flows, taken in the order of their id, with their scheduler rows read by key, and reads each flow it repairs again under its locks. Flows behind the page are not read, so the measured run with 25 repairs reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
