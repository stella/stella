import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";

/** One expense's save, shared by every form that can write it. */
export const expenseSaveKey = (workspaceId: string, id: string) => [
  ...expensesQueryRoot(workspaceId),
  "saveExpense",
  id,
];
