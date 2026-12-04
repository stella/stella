import type { ReadBudgetId } from "../read-budgets";

// The upstream register supplies this page directly. The read-scaling scenario
// verifies that the handler executes zero SQL statements at either page size.
export default [] as const satisfies readonly ReadBudgetId[];
