import { and, eq, gte, lte, or } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";

import { BILLING_STATUS, timeEntries, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { timeEntryAwaitsDecisionOf } from "@/api/lib/billing/time-entry-authorization";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type { ValidatedOrgUserId } from "@/api/lib/validated-org-user-id";
import { visibleWorkspaceSql } from "@/api/lib/workspaces/visible-workspace-sql";

type ApprovalQueueScopeOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  from?: string | undefined;
  to?: string | undefined;
  member?: ValidatedOrgUserId | null;
  matter?: SafeId<"workspace"> | undefined;
};

/**
 * The entries waiting for this approver: submitted only, in a live matter or
 * internal, assigned to them (owners/admins also see those without an approver
 * who can decide them), within the optional filters. The queue's page, its
 * count and the team time report share it. Read it with `workspaces` joined.
 */
export const approvalQueueScope = ({
  organizationId,
  userId,
  memberRole,
  from,
  to,
  member,
  matter,
}: ApprovalQueueScopeOptions) =>
  and(
    eq(timeEntries.organizationId, organizationId),
    eq(timeEntries.status, BILLING_STATUS.SUBMITTED),
    or(
      eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.INTERNAL),
      and(
        eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
        visibleWorkspaceSql(),
      ),
    ),
    timeEntryAwaitsDecisionOf({ organizationId, memberRole, userId }),
    from ? gte(timeEntries.dateWorked, from) : undefined,
    to ? lte(timeEntries.dateWorked, to) : undefined,
    member ? eq(timeEntries.userId, member) : undefined,
    matter ? eq(timeEntries.workspaceId, matter) : undefined,
  );

export type ApprovalQueueScope = ReturnType<typeof approvalQueueScope>;

type CountApprovalQueueOptions = {
  scope: ApprovalQueueScope;
  organizationId: SafeId<"organization">;
};

/** Counted up to a ceiling, so a long backlog costs a bounded scan. */
export const countApprovalQueue = async (
  tx: Transaction,
  { scope, organizationId }: CountApprovalQueueOptions,
): Promise<number> => {
  const pending = await readBounded(
    tx
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .leftJoin(
        workspaces,
        and(
          eq(timeEntries.workspaceId, workspaces.id),
          eq(workspaces.organizationId, organizationId),
        ),
      )
      .where(scope),
    LIMITS.timeApprovalPendingCountMax,
  );
  return pending.type === "overflow" ? pending.cap : pending.rows.length;
};
