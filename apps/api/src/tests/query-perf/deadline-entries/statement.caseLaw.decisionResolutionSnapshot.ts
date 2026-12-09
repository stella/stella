import { READ_BUDGETS } from "@/api/lib/db/read-budgets";

// The snapshot read sets this bound in the writer's transaction, or keeps
// the writer's tighter one.
export default READ_BUDGETS["statement.caseLaw.decisionResolutionSnapshot"]
  .statementDeadlineMs;
