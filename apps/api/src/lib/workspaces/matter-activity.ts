import { eq } from "drizzle-orm";

import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { assertMatterRowHeld } from "@/api/lib/db/aggregate-lock";

type TouchMatterActivityOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  at: Date;
};

/**
 * Records that something in the matter changed. The write locks the matter's
 * row, which comes before its documents in the lock order, so the transaction
 * must already hold that row when it locks its first document.
 */
export const touchMatterActivity = async ({
  tx,
  workspaceId,
  at,
}: TouchMatterActivityOptions): Promise<void> => {
  assertMatterRowHeld(tx, workspaceId);
  // audit: skip — the change the timestamp follows is audited by its writer.
  await tx
    .update(workspaces)
    .set({ lastActivityAt: at })
    .where(eq(workspaces.id, workspaceId));
};
