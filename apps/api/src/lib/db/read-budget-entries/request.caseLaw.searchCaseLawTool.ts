import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 820,
  reason:
    "One agent search call, every phrasing included: the filter scope and court vocabulary once per call, then per phrasing the serving target, the source registry, the candidate page the engine returns and the page rows. Five phrasings over a 32-candidate engine page read 741 pages on the request work fixture; the budget keeps a tenth over it, and no case may read more pages at twice the rejected corpus.",
} as const satisfies ReadBudget;
