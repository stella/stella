import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  workspaceAcceptsWrites,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import type { PermissionInput } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import type { SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  withCurrentMemberRole,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type OrganizationReplayAuthorizationOptions = {
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
};

/** For creates whose entire resource scope is the caller's organization. */
export const authorizeOrganizationReplay = async ({
  scopedDb,
  session,
  user,
}: OrganizationReplayAuthorizationOptions) =>
  await scopedDb(async (tx) => {
    const membership = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, session.activeOrganizationId),
          eq(member.userId, user.id),
        ),
      )
      .limit(1);
    if (membership.length === 0) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Organization membership required",
        }),
      );
    }
    return Result.ok(undefined);
  });

type MatterReplayAuthorizationOptions = {
  getWorkspaceAccess: (
    workspaceId: SafeId<"workspace">,
  ) => Promise<{ status: WorkspaceStatus } | null>;
  workspaceId: SafeId<"workspace">;
  /** The refusal the handler gives for a matter out of the caller's reach. */
  refusal: HandlerError;
};

/** For organization creates that read from one matter named in the request. */
export const authorizeMatterReplay = async ({
  getWorkspaceAccess,
  workspaceId,
  refusal,
}: MatterReplayAuthorizationOptions) => {
  const workspace = await getWorkspaceAccess(workspaceId);
  return workspaceAcceptsWrites(workspace?.status)
    ? Result.ok(undefined)
    : Result.err(refusal);
};

/**
 * For organization creates whose request also names matters or their documents:
 * `check` repeats the handler's own access checks. It runs before the receipt
 * is looked up, so a refusal never says whether the key was used.
 */
export const authorizeOrganizationReplayWith =
  <Context extends OrganizationReplayAuthorizationOptions>(
    check: (
      context: Context,
    ) => Promise<Result<unknown, HandlerError | SafeDbError>>,
  ) =>
  async (
    context: Context,
  ): Promise<Result<void, HandlerError | SafeDbError>> => {
    const membership = await authorizeOrganizationReplay(context);
    return membership.isErr()
      ? membership
      : (await check(context)).map(() => undefined);
  };

type OrganizationPermissionReplayOptions =
  OrganizationReplayAuthorizationOptions & {
    memberRole: AuthorizedMemberRole;
  };

type CurrentMember = { tx: Transaction; memberRole: AuthorizedMemberRole };

/**
 * Replays spend the credential against the member's current organization role.
 * `check` reads what else the request needs in the same transaction, with that
 * role, while the member's row is locked.
 */
export const authorizeOrganizationPermissionReplayWith = async <T>(
  { scopedDb, session, user, memberRole }: OrganizationPermissionReplayOptions,
  permissions: PermissionInput,
  check: (current: CurrentMember) => Promise<Result<T, HandlerError>>,
): Promise<Result<T, HandlerError>> =>
  await scopedDb(async (tx) => {
    const current = await lockMemberAccessRow({
      tx,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      mode: "share",
    });
    if (current !== undefined && isMemberRole(current.role)) {
      const currentRole = withCurrentMemberRole({
        authority: memberRole,
        role: current.role,
        billingAccess: current.billingAccess,
      });
      if (hasMemberPermission(currentRole, permissions)) {
        return await check({ tx, memberRole: currentRole });
      }
    }
    return Result.err(
      new HandlerError({
        status: 403,
        message: "Organization permission required",
      }),
    );
  });

export const authorizeOrganizationPermissionReplay = async (
  options: OrganizationPermissionReplayOptions,
  permissions: PermissionInput,
) =>
  await authorizeOrganizationPermissionReplayWith(
    options,
    permissions,
    async () => await Promise.resolve(Result.ok(undefined)),
  );
