import type { ReadBudgetId } from "../read-budgets";

// Reads one chat's own state, then at most one memory by its text and one by
// the id it replaces; the save writes at most those two.
export default [] as const satisfies readonly ReadBudgetId[];
