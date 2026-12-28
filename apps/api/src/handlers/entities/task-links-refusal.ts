import { and, eq, inArray, or } from "drizzle-orm";

import { entityLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type RefuseDroppedTaskLinksOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: SafeId<"entity">[];
  /** The number of links the caller agreed to lose; none when undefined. */
  confirmedTaskLinks: number | undefined;
};

/**
 * A link stays within one matter, so a move removes every link that has an end
 * among the moved items, also one between two of them. Refuses while that is
 * more than the caller confirmed.
 */
export const refuseDroppedTaskLinks = async ({
  tx,
  workspaceId,
  entityIds,
  confirmedTaskLinks = 0,
}: RefuseDroppedTaskLinksOptions): Promise<HandlerError | null> => {
  const count = await tx.$count(
    entityLinks,
    and(
      eq(entityLinks.workspaceId, workspaceId),
      or(
        inArray(entityLinks.sourceEntityId, entityIds),
        inArray(entityLinks.targetEntityId, entityIds),
      ),
    ),
  );
  if (count <= confirmedTaskLinks) {
    return null;
  }
  return new HandlerError({
    status: 409,
    code: "entity_transfer_drops_task_links",
    retryable: false,
    message: `This move would remove task links, which cannot move to another matter: ${count}. Nothing was moved.`,
    hint: `Ask the person whether the links may be removed. If so, repeat the move with confirmedTaskLinks: ${count}. A copy keeps the original and its links.`,
    taskLinks: { count },
  });
};
