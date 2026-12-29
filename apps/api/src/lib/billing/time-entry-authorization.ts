import { panic } from "better-result";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { PermissionInput } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  hasMemberPermission,
  rolesGranting,
} from "@/api/lib/permission-authorization";
import { memberMattersSql } from "@/api/lib/workspaces/authorized-workspace-ids";

export const canApproveTimeEntries = (
  memberRole: AuthorizedMemberRole,
): boolean => hasMemberPermission(memberRole, { timeEntry: ["approve"] });

/** What an entry's approver spends to decide it; an approver whose role does
 *  not grant it is one who cannot decide. */
const DECIDE_ASSIGNED_ENTRY: PermissionInput = { timeEntry: ["update"] };

/** The organization's members who can decide an entry that names them. */
const decidingMembersSql = (organizationId: SafeId<"organization">): SQL =>
  sql`SELECT ${member.userId} FROM ${member} WHERE ${and(
    eq(member.organizationId, organizationId),
    inArray(member.role, rolesGranting(DECIDE_ASSIGNED_ENTRY)),
  )}`;

type DecidedMattersOptions = {
  organizationId: SafeId<"organization">;
  /** A query with one column, the people to answer for. */
  people: SQL;
};

/** Every (person, matter) in which these people can decide an entry. The
 *  matters are read once for each person. */
const decidedMattersSql = ({
  organizationId,
  people,
}: DecidedMattersOptions): SQL => sql`SELECT approver.user_id, matter.workspace_id
  FROM (
    SELECT DISTINCT person.user_id FROM (${people}) person (user_id)
    WHERE person.user_id IN (${decidingMembersSql(organizationId)})
  ) approver
  CROSS JOIN LATERAL ${memberMattersSql({
    organizationId,
    userId: sql`approver.user_id`,
  })} matter`;

/** Whose decision a statement asks about: the approvers of every submitted
 *  entry, those of the selected entries, or one person. */
type AskedApprovers =
  | { type: "submitted" }
  | { type: "selected"; ids: readonly SafeId<"timeEntry">[] }
  | { type: "person"; userId: SafeId<"user"> };

type NamedApproverDecidesOptions = {
  organizationId: SafeId<"organization">;
  approvers: AskedApprovers;
};

const reviewed = alias(timeEntries, "reviewed_entry");

/** Whether the statement asks about this entry. */
const isAsked = (
  approvers: AskedApprovers,
  entry: typeof timeEntries | typeof reviewed,
): SQL => {
  switch (approvers.type) {
    case "submitted":
      return eq(entry.status, BILLING_STATUS.SUBMITTED);
    case "selected":
      return inArray(entry.id, [...approvers.ids]);
    case "person":
      return eq(entry.approverUserId, approvers.userId);
    default:
      approvers satisfies never;
      return panic("Unhandled approver scope");
  }
};

/** Whether the client entry in scope, one the statement asks about, names an
 *  approver who can decide it. */
const matterApproverDecides = ({
  organizationId,
  approvers,
}: NamedApproverDecidesOptions): SQL => {
  const pair = sql`(${timeEntries.approverUserId}, ${timeEntries.workspaceId})`;
  if (approvers.type === "person") {
    return sql`${pair} IN (${decidedMattersSql({
      organizationId,
      people: sql`SELECT ${approvers.userId}::text`,
    })})`;
  }
  // Lists the pairs nobody can decide, not the many that somebody can: the
  // list stays short however many matters the approvers reach. EXCEPT reads
  // each side once; a join could be planned to search one side per pair.
  return sql`${timeEntries.approverUserId} IS NOT NULL
    AND ${pair} NOT IN (
      WITH named AS MATERIALIZED (
        SELECT DISTINCT ${reviewed.approverUserId} AS user_id, ${reviewed.workspaceId} AS workspace_id
        FROM ${timeEntries} "reviewed_entry"
        WHERE ${and(
          eq(reviewed.organizationId, organizationId),
          isNotNull(reviewed.approverUserId),
          isNotNull(reviewed.workspaceId),
          isAsked(approvers, reviewed),
        )}
      )
      SELECT named.user_id, named.workspace_id FROM named
      EXCEPT
      ${decidedMattersSql({
        organizationId,
        people: sql`SELECT named.user_id FROM named`,
      })}
    )`;
};

/**
 * Whether the time entry in scope names an approver who can still decide it:
 * one whose role may decide and who reaches its matter now or, for internal
 * work, is a member of the organization. Never null. What an approval queue
 * shows and what a reviewer may decide both follow from this, so neither
 * depends on every write that changes someone's access or role also clearing
 * their name from the entries.
 *
 * `approvers` covers every entry the statement asks about; an entry outside
 * it, client or internal, counts as undecidable.
 */
export const namedApproverDecides = (
  options: NamedApproverDecidesOptions,
): SQL<boolean> =>
  sql<boolean>`COALESCE(${isAsked(options.approvers, timeEntries)} AND CASE
    WHEN ${timeEntries.workspaceId} IS NULL
    THEN ${timeEntries.approverUserId} IN (${decidingMembersSql(options.organizationId)})
    ELSE ${matterApproverDecides(options)}
  END, false)`;

type TimeEntryAwaitsDecisionOfOptions = {
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
};

/** The submitted entries one person decides: those assigned to them while
 *  they reach the matter, and for owners and admins every entry that has no
 *  such approver. */
export const timeEntryAwaitsDecisionOf = ({
  organizationId,
  memberRole,
  userId,
}: TimeEntryAwaitsDecisionOfOptions) =>
  canApproveTimeEntries(memberRole)
    ? or(
        eq(timeEntries.approverUserId, userId),
        sql`NOT ${namedApproverDecides({
          organizationId,
          approvers: { type: "submitted" },
        })}`,
      )
    : and(
        eq(timeEntries.approverUserId, userId),
        namedApproverDecides({
          organizationId,
          approvers: { type: "person", userId },
        }),
      );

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
 * Whether a reviewer may decide an entry: owners and admins may, and its
 * approver while they reach it (`namedApproverDecides`).
 *
 * Approving changes another timekeeper's entry, so the assigned approver path
 * spends `timeEntry:update` even though the approval queue itself is open to
 * readers. Every role that can read time entries holds it; a credential
 * narrowed below it approves nothing, assigned or not.
 */
export const canApproveAssignedTimeEntry = ({
  memberRole,
  currentUserId,
  approverUserId,
  approverDecides,
}: {
  memberRole: AuthorizedMemberRole;
  currentUserId: SafeId<"user">;
  approverUserId: string | null;
  approverDecides: boolean;
}) =>
  canApproveTimeEntries(memberRole) ||
  (approverUserId === currentUserId &&
    approverDecides &&
    hasMemberPermission(memberRole, DECIDE_ASSIGNED_ENTRY));
