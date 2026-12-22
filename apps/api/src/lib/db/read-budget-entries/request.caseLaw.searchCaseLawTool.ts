import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 255,
  reason:
    "One agent call shares filter scope, serving target and registries. Concurrent phrasings batch candidate, page and language reads. Five phrasings read 151 pages at both corpus sizes. The largest unexcepted request read 228 pages, with a tenth of headroom rounded up.",
} as const satisfies ReadBudget;
