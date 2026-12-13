import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 2900,
  reason:
    "One hourly snapshot of every listed statute, with each shard's body: one index-only pass over the listed versions (20,000 Works of five versions measure 1,927 pages). It reads the whole index by design, so the bound is one pass with 50% headroom: a second pass or a heap visit per version does not fit.",
} as const satisfies ReadBudget;
