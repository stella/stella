import type { ReadBudgetId } from "../read-budgets";

// One bounded search (at most 20 rows) over the memories one member can read
// from one chat. The read-scaling scenario measures statements and response
// size beside a growing number of the member's memories that do not match.
export default [] as const satisfies readonly ReadBudgetId[];
