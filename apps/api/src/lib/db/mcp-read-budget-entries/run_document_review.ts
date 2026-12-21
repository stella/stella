import type { ReadBudgetId } from "../read-budgets";

// Pins one playbook and one document, then checks the active slot and queues a run. The scaling case grows completed runs for that same document.
export default [] as const satisfies readonly ReadBudgetId[];
