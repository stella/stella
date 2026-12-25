import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  workspaceAcceptsWrites,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import type { PermissionInput } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import type { SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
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

/** A check of the handler, run before its stored answer: a refusal stands, a failed read is ours. */
export const replayCheckError = (
  error: HandlerError | SafeDbError,
): HandlerError =>
  HandlerError.is(error)
    ? error
    : new HandlerError({
        status: 500,
        message: "Internal server error",
        cause: error,
      });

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
  async (context: Context): Promise<Result<void, HandlerError>> => {
    const membership = await authorizeOrganizationReplay(context);
    return membership.isErr()
      ? membership
      : (await check(context)).map(() => undefined).mapError(replayCheckError);
  };

type OrganizationPermissionReplayOptions =
  OrganizationReplayAuthorizationOptions & {
    memberRole: AuthorizedMemberRole;
  };

/** Replays spend the credential against the member's current organization role. */
export const authorizeOrganizationPermissionReplay = async (
  { scopedDb, session, user, memberRole }: OrganizationPermissionReplayOptions,
  permissions: PermissionInput,
) =>
  await scopedDb(async (tx) => {
    const current = await lockMemberAccessRow({
      tx,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      mode: "share",
    });
    if (
      current === undefined ||
      !isMemberRole(current.role) ||
      !hasMemberPermission(
        withCurrentMemberRole({
          authority: memberRole,
          role: current.role,
          billingAccess: current.billingAccess,
        }),
        permissions,
      )
    ) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Organization permission required",
        }),
      );
    }
    return Result.ok(undefined);
  });
