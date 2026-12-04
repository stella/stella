import type { ReadBudgetId } from "../read-budgets";

// The read-scaling scenario measures two upstream requests and one delegated
// file delivery as attachment counts grow. The shared store owns its database
// admission for temporary file capacity.
export default [] as const satisfies readonly ReadBudgetId[];
