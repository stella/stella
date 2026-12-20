import { panic, Result } from "better-result";
import { count, eq, sql } from "drizzle-orm";

import {
  CATEGORY_LIMIT_REACHED_CODE,
  CATEGORY_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract/error";

import type { SafeDb } from "@/api/db/safe-db-types";
import { clauseCategories, templateCategories } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockTree } from "@/api/lib/db/tree-parent-guard";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

type CategoryCreation = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
} & (
  | { tree: "clauseCategories"; parentId: SafeId<"clauseCategory"> | undefined }
  | {
      tree: "templateCategories";
      parentId: SafeId<"templateCategory"> | undefined;
    }
);

const categories = {
  clauseCategories: {
    table: clauseCategories,
    limit: LIMITS.clauseCategoriesCount,
  },
  templateCategories: {
    table: templateCategories,
    limit: LIMITS.templateCategoriesCount,
  },
};

// A parent or final slot can disappear while waiting for the tree lock.
// Validate both against the committed tree before inserting and auditing.
export async function* withCategorySlot<T>(
  { safeDb, organizationId, tree, parentId }: CategoryCreation,
  insert: (tx: Transaction) => Promise<T>,
) {
  const { table, limit } = categories[tree];
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      await lockTree(tx, { tree, scopeId: organizationId });
      const [state] = await tx
        .select({
          size: count(),
          matches: sql<number>`count(*) filter (where ${table.id} = ${parentId ?? null})::int`,
        })
        .from(table)
        .where(eq(table.organizationId, organizationId));
      if (!state) {
        return panic("Missing category aggregate");
      }
      const full = state.size >= limit;
      // At capacity the clause API reports the limit first, the template API
      // reports a missing parent first.
      if (
        parentId &&
        state.matches === 0 &&
        (tree === "templateCategories" || !full)
      ) {
        return { status: "missing" } as const;
      }
      if (full) {
        return { status: "full" } as const;
      }
      return { status: "created", row: await insert(tx) } as const;
    }),
  );
  switch (outcome.status) {
    case "full":
      return Result.err(
        new HandlerError({
          status: 400,
          code: CATEGORY_LIMIT_REACHED_CODE,
          message: "Category limit reached",
        }),
      );
    case "missing":
      return Result.err(
        new HandlerError({
          status: 404,
          code: CATEGORY_NOT_FOUND_ERROR_CODE,
          message: "Parent category not found",
        }),
      );
    case "created":
      return Result.ok(outcome.row);
    default:
      outcome satisfies never;
      return panic("Unhandled category admission result");
  }
}
