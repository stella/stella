import type { ReadBudgetId } from "../read-budgets";

// One section by its id, its two neighbours, and one more read by the same id
// when it is not in the current text. The answer is one text window.
export default [] as const satisfies readonly ReadBudgetId[];
