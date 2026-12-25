import { eq, isNull, or } from "drizzle-orm";

import { timeEntries } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { hasMemberPermission } from "@/api/lib/permission-authorization";

export const canApproveTimeEntries = (
  memberRole: AuthorizedMemberRole,
): boolean => hasMemberPermission(memberRole, { timeEntry: ["approve"] });

type TimeEntryAwaitsDecisionOfOptions = {
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
};

/** The submitted entries one person decides: those assigned to them, and for
 *  owners and admins the unassigned ones too. */
export const timeEntryAwaitsDecisionOf = ({
  memberRole,
  userId,
}: TimeEntryAwaitsDecisionOfOptions) =>
  canApproveTimeEntries(memberRole)
    ? or(
        eq(timeEntries.approverUserId, userId),
        isNull(timeEntries.approverUserId),
      )
    : eq(timeEntries.approverUserId, userId);

type CanManageTimeEntryOptions = {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  entryUserId: string | null;
};

export const canManageTimeEntry = ({
  memberRole,
  currentUserId,
  entryUserId,
}: CanManageTimeEntryOptions): boolean =>
  entryUserId === currentUserId || canApproveTimeEntries(memberRole);

/**
 * Approving changes another timekeeper's entry, so the assigned approver path
 * spends `timeEntry:update` even though the approval queue itself is open to
 * readers. Every role that can read time entries holds it; a credential
 * narrowed below it approves nothing, assigned or not.
 */
export const canApproveAssignedTimeEntry = ({
  memberRole,
  currentUserId,
  approverUserId,
}: {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  approverUserId: string | null;
}) =>
  canApproveTimeEntries(memberRole) ||
  (approverUserId === currentUserId &&
    hasMemberPermission(memberRole, { timeEntry: ["update"] }));
