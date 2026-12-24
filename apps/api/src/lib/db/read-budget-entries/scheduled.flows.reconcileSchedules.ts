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
    "One run compares at most 100 rows, flows and schedules together, each side taken in the order of its id with the other side read by key, and reads each flow it repairs again under its locks. Rows outside the page are not read, so the measured run over the last flows and the first schedules, with 50 repairs, reads the same pages beside 1,000 and 10,000 flows.",
} as const satisfies ReadBudget;
