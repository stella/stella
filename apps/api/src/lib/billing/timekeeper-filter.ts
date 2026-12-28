import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { timeEntries } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

type TimekeeperOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * Whether time can be listed by this person: a member, or someone who left
 * and whose time the reader can see. A read under the reader's own scope, so
 * an unknown person and one whose time is out of reach give the same answer.
 */
export const isTimekeeper = async (
  tx: Transaction,
  { organizationId, userId }: TimekeeperOptions,
): Promise<boolean> => {
  const [membership] = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(1);
  if (membership) {
    return true;
  }
  const [entry] = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.organizationId, organizationId),
        eq(timeEntries.userId, userId),
      ),
    )
    .limit(1);
  return entry !== undefined;
};
