import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  legalListColumns,
  legalLists,
  legalListSections,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockLegalListForUpdate,
  lockListColumnProperty,
} from "@/api/lib/db/aggregate-lock";
import { LIMITS } from "@/api/lib/limits";

type ListCapacityOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
} & ({ kind: "column"; propertyId: SafeId<"property"> } | { kind: "section" });

const capacity = {
  column: { table: legalListColumns, limit: LIMITS.legalListColumnsPerList },
  section: { table: legalListSections, limit: LIMITS.legalListSectionsPerList },
};

// Count in a separate statement after acquiring the parent lock so a waiter
// sees the previous writer's commit. The insert must use the same transaction.
export const lockListCapacity = async ({
  tx,
  workspaceId,
  listId,
  ...binding
}: ListCapacityOptions) => {
  const target =
    and(
      eq(legalLists.id, listId),
      eq(legalLists.workspaceId, workspaceId),
      eq(legalLists.status, "active"),
    ) ?? panic("List capacity requires an active list");
  const list = await lockLegalListForUpdate(tx, target);
  if (!list) {
    return { status: "missing" } as const;
  }
  if (binding.kind === "column") {
    const property = await lockListColumnProperty({
      tx,
      workspaceId,
      propertyId: binding.propertyId,
    });
    if (!property) {
      return { status: "missing" } as const;
    }
  }
  const { table, limit } = capacity[binding.kind];
  const count = await tx.$count(
    table,
    and(eq(table.workspaceId, workspaceId), eq(table.listId, listId)),
  );
  return count >= limit
    ? ({ status: "limit" } as const)
    : ({ status: "available", count } as const);
};
