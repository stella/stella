import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { organizationMemberRemoval } from "@/api/db/auth-schema";

type ExecutingDatabase = {
  execute: (query: SQLWrapper) => PromiseLike<unknown>;
};

type RemovedMember = { organizationId: string; userId: string };

/**
 * Lets a person an administrator removed join again, for a suite about what
 * their second membership starts with. In production an administrator's
 * invitation or approval does it, through `admitMember`.
 */
export const letRemovedMemberReturn = async (
  db: ExecutingDatabase,
  { organizationId, userId }: RemovedMember,
): Promise<void> => {
  await db.execute(
    sql`DELETE FROM ${organizationMemberRemoval} WHERE ${organizationMemberRemoval.organizationId} = ${organizationId} AND ${organizationMemberRemoval.userId} = ${userId}`,
  );
};
