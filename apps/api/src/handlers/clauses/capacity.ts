import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { CLAUSE_LIMIT_ERROR_CODE } from "@stll/api-contract/error";

import { clauses } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockTree } from "@/api/lib/db/tree-parent-guard";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

// Imports can create categories as well as clauses. All three admission paths
// share the category lock from the first count through the final insertion.
export const lockClauseCapacity = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  await lockTree(tx, { tree: "clauseCategories", scopeId: organizationId });
  const count = await tx.$count(
    clauses,
    eq(clauses.organizationId, organizationId),
  );
  const available = LIMITS.clausesPerOrganization - count;
  if (available <= 0) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: CLAUSE_LIMIT_ERROR_CODE,
        message: "Clause limit reached",
      }),
    );
  }
  return Result.ok(available);
};
