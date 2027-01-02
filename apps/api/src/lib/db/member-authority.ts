import { Result, TaggedError } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import type { PermissionInput } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { admitsWorkspaceStatus } from "@/api/lib/auth/accessible-workspace";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { accountAllowsAccess } from "@/api/lib/db/account-access-predicate";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import {
  holdMemberAccessOnTx,
  type MatterHoldMode,
} from "@/api/lib/db/member-access-hold";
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

type MemberStandingLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The matter asked about; null asks about the organization alone. */
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * A member's role now and whether they reach the matter, null once they are no
 * member. A plain read that takes no row lock, for work that asks again and
 * again while it runs; work that must not start or write past a departure
 * holds the member (`holdMemberAccessOnTx`) instead.
 */
export const readMemberStanding = async (
  { organizationId, userId, workspaceId }: MemberStandingLookup,
  db: WorkspaceMemberAuthorityDb,
): Promise<{ role: string; reachesMatter: boolean } | null> =>
  (
    await db
      .select({
        role: member.role,
        reachesMatter:
          workspaceId === null
            ? sql<boolean>`true`
            : memberReachesMatterSql(
                {
                  organizationId: member.organizationId,
                  userId: member.userId,
                },
                workspaceId,
              ),
      })
      .from(member)
      .where(
        and(
          eq(member.userId, userId),
          eq(member.organizationId, organizationId),
          accountAllowsAccess(member),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

export const resolveWorkspaceMemberAccess = async (
  lookup: WorkspaceMemberLookup,
  db: WorkspaceMemberAuthorityDb,
): Promise<AccessibleWorkspace | null> =>
  (await resolveWorkspaceMemberAuthority(lookup, db))?.workspace ?? null;

type CurrentWorkspaceMemberPermissionOptions = WorkspaceMemberLookup & {
  db: Transaction;
  /** The strength the transaction's own writes need; `share` when omitted. */
  matterMode?: MatterHoldMode;
  permissions: PermissionInput;
};

/** What a member no longer has: the matter, or the role that allowed the action. */
type LostMemberAuthority = "matter" | "role";

const lostActiveWorkspaceMemberAuthority = async ({
  db,
  matterMode = "share",
  permissions,
  ...lookup
}: CurrentWorkspaceMemberPermissionOptions): Promise<LostMemberAuthority | null> => {
  const held = await holdMemberAccessOnTx(db, {
    organizationId: lookup.organizationId,
    userId: lookup.userId,
    workspaceIds: [lookup.workspaceId],
    matterMode,
  });
  if (
    held.type === "not-member" ||
    held.workspaceIds.at(0) !== lookup.workspaceId
  ) {
    return "matter";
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
  if (authority === null || !workspaceAcceptsWrites(workspace?.status)) {
    return "matter";
  }
  return isMemberRole(authority.role) &&
    hasCurrentMemberPermission(authority.role, permissions)
    ? null
    : "role";
};

/**
 * Recheck the authority a deferred member action needs now. Archived and
 * deleting matters cannot receive new model work or output publications.
 */
export const hasCurrentActiveWorkspaceMemberPermission = async (
  options: CurrentWorkspaceMemberPermissionOptions,
): Promise<boolean> =>
  (await lostActiveWorkspaceMemberAuthority(options)) === null;

/**
 * The same recheck for work that only reads matters, archived or not: those of
 * the matters the person may read now with `permissions`, in as many
 * statements for many matters as for one.
 */
export const readableMattersOfMember = async ({
  db,
  organizationId,
  permissions,
  userId,
  workspaceIds,
}: Omit<
  CurrentWorkspaceMemberPermissionOptions,
  "matterMode" | "workspaceId"
> & {
  workspaceIds: readonly SafeId<"workspace">[];
}): Promise<ReadonlySet<SafeId<"workspace">>> => {
  const held = await holdMemberAccessOnTx(db, {
    organizationId,
    userId,
    workspaceIds,
  });
  if (held.type === "not-member" || held.workspaceIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({
      id: workspaces.id,
      role: member.role,
      status: workspaces.status,
    })
    .from(member)
    .innerJoin(
      workspaces,
      and(
        inArray(workspaces.id, [...held.workspaceIds]),
        eq(workspaces.organizationId, member.organizationId),
      ),
    )
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        accountAllowsAccess(member),
      ),
    );
  return new Set(
    rows
      .filter(
        ({ role, status }) =>
          admitsWorkspaceStatus(status, "active-or-archived") &&
          isMemberRole(role) &&
          hasCurrentMemberPermission(role, permissions),
      )
      .map(({ id }) => id),
  );
};

export class CurrentWorkspaceMemberPermissionError extends TaggedError(
  "CurrentWorkspaceMemberPermissionError",
)<{ message: string; lost: LostMemberAuthority }> {}

export const requireCurrentActiveWorkspaceMemberPermission = async (
  options: CurrentWorkspaceMemberPermissionOptions,
): Promise<void> => {
  const lost = await lostActiveWorkspaceMemberAuthority(options);
  if (lost !== null) {
    abortTransaction(
      new CurrentWorkspaceMemberPermissionError({
        message:
          "The queued action requester is no longer authorized in this matter",
        lost,
      }),
    );
  }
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
