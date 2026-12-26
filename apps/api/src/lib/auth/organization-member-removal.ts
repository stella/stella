import { APIError } from "better-auth/api";
import { Result, UnhandledException } from "better-result";

import { ORGANIZATION_LEAVE_REFUSAL_CODE } from "@stll/api-contract/error";

import {
  countOrgOwners,
  readOrgMembership,
  removeOrgMember,
} from "@/api/db/root";
import type { SafeId } from "@/api/lib/branded-types";
import { databaseConstraintRefusal } from "@/api/lib/db/constraint-refusals";
import { endRunsWithoutAccessSoon } from "@/api/lib/desktop-runner/access-ended";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import {
  mapMembershipInvariantError,
  OWNER_REQUIRED_ERROR_CODE,
  ownerRequiredError,
} from "@/api/lib/membership-role-invariants";
import { announceContactSetChanged } from "@/api/lib/resource-realtime";
import { revokeUserSseAccess } from "@/api/lib/sse";

/**
 * Refuses a change that would take the organization's only owner. Two owners
 * changing at once both pass this read; the database constraint refuses the
 * second commit.
 */
export const refuseLastOwnerChange = async (
  organizationId: SafeId<"organization">,
  role: string,
): Promise<Result<void, APIError>> => {
  if (role === "owner" && (await countOrgOwners(organizationId)) <= 1) {
    return Result.err(ownerRequiredError());
  }
  return Result.ok();
};

type EndedMembership = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * What follows a committed membership end, whether an administrator removed
 * the member or the member left. The caller announces the changed member list.
 */
export const completeMembershipEnd = async ({
  organizationId,
  userId,
}: EndedMembership): Promise<void> => {
  // The notification stream is authorized once at connect time, so it would
  // outlive the membership. It closes before the announcement below.
  await revokeUserSseAccess(userId, organizationId);
  endRunsWithoutAccessSoon({ organizationId, userId });
  // The removal cleared the member's attorney assignments on contacts.
  announceContactSetChanged(organizationId);
};

const leaveFailure = (error: unknown): HandlerError | UnhandledException => {
  if (HandlerError.is(error)) {
    return error;
  }
  const refusal = mapMembershipInvariantError(error);
  if (
    refusal instanceof APIError &&
    refusal.body?.code === OWNER_REQUIRED_ERROR_CODE
  ) {
    return new HandlerError({
      cause: error,
      status: 400,
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.onlyOwner,
      message:
        "You are the only owner. Make another member an owner before you leave.",
    });
  }
  if (
    refusal instanceof APIError &&
    refusal.body?.["error"] ===
      ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth
  ) {
    return new HandlerError({
      cause: error,
      status: 400,
      code: ORGANIZATION_LEAVE_REFUSAL_CODE.timerInLockedMonth,
      message:
        "Your running timer is in a locked month. Ask an administrator to unlock that month before you leave.",
    });
  }
  return (
    databaseConstraintRefusal(error) ?? new UnhandledException({ cause: error })
  );
};

type LeaveOrganizationOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The browser session the member leaves from; it stays signed in. */
  sessionId: string;
};

/** Ends the caller's own membership the way removing a member does. */
export const leaveOrganization = async ({
  organizationId,
  userId,
  sessionId,
}: LeaveOrganizationOptions): Promise<
  Result<void, HandlerError | UnhandledException>
> => {
  const membership = await Result.tryPromise(
    async () => await readOrgMembership({ organizationId, userId }),
  );
  if (Result.isError(membership)) {
    return Result.err(membership.error);
  }
  if (membership.value === undefined) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "You are no longer a member of this organization.",
      }),
    );
  }
  const { id: memberId, role } = membership.value;
  const departure = await Result.tryPromise({
    try: async () => {
      const ownerChange = await refuseLastOwnerChange(organizationId, role);
      if (Result.isError(ownerChange)) {
        return Result.err(leaveFailure(ownerChange.error));
      }
      await removeOrgMember({
        removal: {
          organizationId,
          memberId,
          userId,
          actor: { type: "leaving-member", userId, sessionId },
        },
        removeInTransaction: removeOrganizationMemberInTransaction,
      });
      return Result.ok();
    },
    catch: leaveFailure,
  });
  if (Result.isError(departure)) {
    return Result.err(departure.error);
  }
  if (Result.isError(departure.value)) {
    return Result.err(departure.value.error);
  }
  await completeMembershipEnd({ organizationId, userId });
  return Result.ok();
};
