import type { ReadBudgetId } from "../read-budgets";

export default [
  "statement.legislation.candidateRows",
  "statement.legislation.citedKeys",
] as const satisfies readonly ReadBudgetId[];
