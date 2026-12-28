import type { ReadBudgetId } from "../read-budgets";

// One bounded page of books (25) with their editions, or one capped search
// with where each hit is. The read-scaling scenario measures statements and
// response size beside a growing number of other organizations' books.
export default [] as const satisfies readonly ReadBudgetId[];
