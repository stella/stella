import { Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";

import type { PermissionInput } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { admitsWorkspaceStatus } from "@/api/lib/auth/accessible-workspace";
import type {
  AccessibleWorkspace,
  WorkspaceStatusAccess,
} from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { accountAllowsAccess } from "@/api/lib/db/account-access-predicate";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import { hasCurrentMemberPermission } from "@/api/lib/permission-authorization";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/** Structural subset accepted by production transactions and PGlite tests. */
type WorkspaceMemberAuthorityDb = Pick<Transaction, "select">;

type WorkspaceMemberLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/** Resolve a person's current organization role and matter access. */
export const resolveWorkspaceMemberAuthority = async (
  { organizationId, userId, workspaceId }: WorkspaceMemberLookup,
  db: WorkspaceMemberAuthorityDb,
): Promise<{ role: string; workspace: AccessibleWorkspace } | null> => {
  const row = await db
    .select({
      role: member.role,
      workspaceId: workspaces.id,
      workspaceStatus: workspaces.status,
    })
    .from(member)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, member.organizationId),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaces.id,
        ),
      ),
    )
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        accountAllowsAccess(member),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));
  return row
    ? {
        role: row.role,
        workspace: { id: row.workspaceId, status: row.workspaceStatus },
      }
    : null;
};

export const resolveWorkspaceMemberAccess = async (
  lookup: WorkspaceMemberLookup,
  db: WorkspaceMemberAuthorityDb,
): Promise<AccessibleWorkspace | null> =>
  (await resolveWorkspaceMemberAuthority(lookup, db))?.workspace ?? null;

type CurrentWorkspaceMemberPermissionOptions = WorkspaceMemberLookup & {
  db: Transaction;
  permissions: PermissionInput;
};

/** Hold the member's access and recheck the authority an action needs now. */
const hasCurrentWorkspaceMemberPermission = async (
  { db, permissions, ...lookup }: CurrentWorkspaceMemberPermissionOptions,
  admitted: WorkspaceStatusAccess,
): Promise<boolean> => {
  const held = await holdMemberAccessOnTx(db, {
    organizationId: lookup.organizationId,
    userId: lookup.userId,
    workspaceIds: [lookup.workspaceId],
  });
  if (
    held.type === "not-member" ||
    held.workspaceIds.at(0) !== lookup.workspaceId
  ) {
    return false;
  }
  const workspace = (
    await db
      .select({ status: workspaces.status })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, lookup.workspaceId),
          eq(workspaces.organizationId, lookup.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  const authority = await resolveWorkspaceMemberAuthority(lookup, db);
  return (
    authority !== null &&
    admitsWorkspaceStatus(workspace?.status, admitted) &&
    isMemberRole(authority.role) &&
    hasCurrentMemberPermission(authority.role, permissions)
  );
};

/**
 * Recheck the authority a deferred member action needs now. Archived and
 * deleting matters cannot receive new model work or output publications.
 */
export const hasCurrentActiveWorkspaceMemberPermission = async (
  options: CurrentWorkspaceMemberPermissionOptions,
): Promise<boolean> =>
  await hasCurrentWorkspaceMemberPermission(options, "active");

/** The same recheck for work that only reads the matter, archived or not. */
export const hasCurrentReadableWorkspaceMemberPermission = async (
  options: CurrentWorkspaceMemberPermissionOptions,
): Promise<boolean> =>
  await hasCurrentWorkspaceMemberPermission(options, "active-or-archived");

class CurrentWorkspaceMemberPermissionError extends TaggedError(
  "CurrentWorkspaceMemberPermissionError",
)<{ message: string }> {}

export const requireCurrentActiveWorkspaceMemberPermission = async (
  options: CurrentWorkspaceMemberPermissionOptions,
): Promise<void> => {
  const authorization = (await hasCurrentActiveWorkspaceMemberPermission(
    options,
  ))
    ? Result.ok(undefined)
    : Result.err(
        new CurrentWorkspaceMemberPermissionError({
          message:
            "The queued action requester is no longer authorized in this matter",
        }),
      );
  if (authorization.isOk()) {
    return;
  }
  abortTransaction(authorization.error);
};

type CurrentOrganizationMemberPermissionOptions = {
  db: Transaction;
  organizationId: SafeId<"organization">;
  permissions: PermissionInput;
  userId: SafeId<"user">;
};

/** Hold and recheck organization authority for the rest of the transaction. */
const hasCurrentOrganizationMemberPermission = async ({
  db,
  organizationId,
  permissions,
  userId,
}: CurrentOrganizationMemberPermissionOptions): Promise<boolean> => {
  const organizationMember = await lockMemberAccessRow({
    tx: db,
    organizationId,
    userId,
    mode: "share",
  });
  return (
    organizationMember !== undefined &&
    isMemberRole(organizationMember.role) &&
    hasCurrentMemberPermission(organizationMember.role, permissions)
  );
};

export const requireCurrentOrganizationMemberPermission = async (
  options: CurrentOrganizationMemberPermissionOptions,
): Promise<void> => {
  const authorization = (await hasCurrentOrganizationMemberPermission(options))
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 403,
          message: "Organization administrator access required",
        }),
      );
  if (authorization.isOk()) {
    return;
  }
  abortTransaction(authorization.error);
};
