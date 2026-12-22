/**
 * Organization member capacity and per-member AI access.
 *
 * The database takes the tighter of the configured organization seat limit
 * and the effective usage policy. Self-managed keys exempt an organization
 * from the usage bound only. The `member_organization_capacity`
 * trigger enforces it inside every inserting transaction; the checks here
 * read the same bound, whatever `FEATURE_ORG_ACCESS_STATE` says, so a request
 * the trigger would stop is refused earlier with a readable error.
 *
 * While the flag is on, the same organizations admit only members holding a
 * seat assignment to AI work, whichever key pays for it.
 */

import { panic, Result } from "better-result";
import { and, count, eq, gt, sql } from "drizzle-orm";

import { SSO_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/sso-entry";

import {
  invitation,
  member,
  organization,
  organizationSsoPolicy,
} from "@/api/db/auth-schema";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  usageSeatAssignments,
} from "@/api/db/schema";
import type { USAGE_POLICY_PRICE_BASES } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { countOrganizationActiveSeats } from "@/api/lib/db/sso-provisioning";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isSyntheticPrincipal } from "@/api/lib/synthetic-principal/constants";

export const MEMBER_CAPACITY_REACHED_ERROR_CODE =
  "organization_member_capacity_reached";

export const ORGANIZATION_ACCESS_STATE_REQUIRED_ERROR_CODE =
  "organization_access_state_required";

const memberCapacityReachedError = () =>
  new HandlerError({
    code: MEMBER_CAPACITY_REACHED_ERROR_CODE,
    status: 409,
    message: "The organization has reached its member capacity",
  });

const organizationAccessStateRequiredError = () =>
  new HandlerError({
    code: ORGANIZATION_ACCESS_STATE_REQUIRED_ERROR_CODE,
    status: 409,
    message: "The organization access state is not ready",
  });

const readOrganizationAccessState = async (
  db: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
) =>
  (
    await db
      .select({ state: organizationAccessStates.state })
      .from(organizationAccessStates)
      .where(eq(organizationAccessStates.organizationId, organizationId))
      .limit(1)
  ).at(0)?.state;

/**
 * The organization's member capacity, or null when nothing bounds it: the
 * value the member insert trigger enforces. The capacity function executes
 * on the owner connection only.
 */
export const readOrganizationMemberCapacity = async (
  db: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
): Promise<number | null> => {
  const rows = await db
    .select({
      capacity: sql<
        number | null
      >`organization_member_capacity(${organization.id})`,
    })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return rows.at(0)?.capacity ?? null;
};

const countPendingInvitations = async (
  db: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
): Promise<number> => {
  const rows = await db
    .select({ value: count() })
    .from(invitation)
    .where(
      and(
        eq(invitation.organizationId, organizationId),
        eq(invitation.status, "pending"),
        // Expiry resolves against the database clock, as the plugin's own
        // pending-invitation read does against the process clock.
        gt(invitation.expiresAt, sql`now()`),
      ),
    );
  return rows.at(0)?.value ?? 0;
};

type MemberAdmission = {
  organizationId: SafeId<"organization">;
  /**
   * `invitation` counts pending invitations as places already taken, so an
   * organization cannot invite more people than it can admit; `membership`
   * admits one more member (the invitation being accepted is not counted).
   */
  kind: "invitation" | "membership";
};

/**
 * Whether one more invitation or member fits the organization's capacity.
 * Invitation and membership reads run on the owner connection (the
 * invitation table is not visible to the app role).
 */
export const checkMemberAdmission = async (
  db: Pick<Transaction, "select">,
  { organizationId, kind }: MemberAdmission,
): Promise<Result<void, HandlerError<409>>> => {
  if ((await readOrganizationAccessState(db, organizationId)) === undefined) {
    return Result.err(organizationAccessStateRequiredError());
  }
  const capacity = await readOrganizationMemberCapacity(db, organizationId);
  if (capacity === null) {
    return Result.ok(undefined);
  }
  const members = await countOrganizationActiveSeats(db, organizationId);
  const pending =
    kind === "invitation"
      ? await countPendingInvitations(db, organizationId)
      : 0;
  if (members + pending < capacity) {
    return Result.ok(undefined);
  }
  // The shared bound decides admission. Look up its source only to explain
  // a refusal, so a usage limit is never presented as an editable seat limit.
  const [policy] = await db
    .select({ seatLimit: organizationSsoPolicy.seatLimit })
    .from(organizationSsoPolicy)
    .where(eq(organizationSsoPolicy.organizationId, organizationId));
  if (policy?.seatLimit === capacity) {
    return Result.err(
      new HandlerError({
        code: SSO_SETTINGS_REFUSAL_CODE.seatLimitReached,
        status: 409,
        message:
          members < capacity
            ? "Organization seat limit reached. Revoke a pending invitation, remove a member or increase the seat limit."
            : "Organization seat limit reached. Remove a member or increase the seat limit.",
      }),
    );
  }
  return Result.err(memberCapacityReachedError());
};

export const MEMBER_CAPACITY_BELOW_MEMBERS_ERROR_CODE =
  "organization_member_capacity_below_members";

const memberCapacityBelowMembersError = () =>
  new HandlerError({
    code: MEMBER_CAPACITY_BELOW_MEMBERS_ERROR_CODE,
    status: 409,
    message:
      "The organization has more members than this change would allow. " +
      "Remove members first.",
  });

/**
 * The usage-policy part of the member capacity, before applying the
 * independent organization seat limit. A
 * per-seat policy is bounded by its seats, a flat policy without a member
 * bound bounds nothing.
 */
export const memberCapacityOf = ({
  maxMembers,
  priceBasis,
  seats,
}: {
  maxMembers: number | null;
  priceBasis: (typeof USAGE_POLICY_PRICE_BASES)[number];
  seats: number;
}): number | null => {
  switch (priceBasis) {
    case "per_seat":
      return maxMembers === null ? seats : Math.min(maxMembers, seats);
    case "flat":
      return maxMembers;
    default: {
      priceBasis satisfies never;
      return panic(`Unhandled price basis: ${String(priceBasis)}`);
    }
  }
};

/**
 * Refuses moving the organization to a capacity below its current member
 * count: a seat reduction or a policy with a lower member bound waits until
 * members leave, and no member is ever removed to make room. An organization
 * whose recorded state keeps it unbounded is not refused, and neither is a
 * capacity of null (a policy without a member bound).
 */
export const checkMemberCapacityChange = async (
  db: Pick<Transaction, "select">,
  {
    organizationId,
    nextCapacity,
  }: {
    organizationId: SafeId<"organization">;
    nextCapacity: number | null;
  },
): Promise<Result<void, HandlerError<409>>> => {
  if (nextCapacity === null) {
    return Result.ok(undefined);
  }
  const accessState = await readOrganizationAccessState(db, organizationId);
  if (accessState === undefined) {
    return Result.err(organizationAccessStateRequiredError());
  }
  if (accessState === ORGANIZATION_ACCESS_STATE.selfManagedKeys) {
    return Result.ok(undefined);
  }
  const members = await countOrganizationActiveSeats(db, organizationId);
  return members > nextCapacity
    ? Result.err(memberCapacityBelowMembersError())
    : Result.ok(undefined);
};

/**
 * Whether the user may run AI work in the organization. In an organization
 * with a member capacity (see above), only a member holding a seat
 * assignment may, whether the organization's own key or the instance
 * provider would serve the work; anyone else is refused rather than served
 * from the organization's shared pool. The monitoring principal is not
 * admitted. Current organization membership is always required; turning the
 * flag off skips only the seat-policy query.
 */
export type MemberAIAccessDecision = {
  allowed: boolean;
  /** Whether the member holds a seat assignment, or `null` when not queried. */
  assigned: boolean | null;
};

export const resolveMemberAIAccess = async (
  db: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): Promise<MemberAIAccessDecision> => {
  if (isSyntheticPrincipal({ organizationId, userId })) {
    return { allowed: false, assigned: null };
  }
  if (!isDeploymentFeatureEnabled("FEATURE_ORG_ACCESS_STATE")) {
    const currentMember = (
      await db
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        )
        .limit(1)
    ).at(0);
    return { allowed: currentMember !== undefined, assigned: null };
  }
  const rows = await db
    .select({
      accessState: organizationAccessStates.state,
      assignmentId: usageSeatAssignments.id,
      // Seats are a paid-plan concept: the free floor bounds the
      // organization's budget, not who may spend it, so members kept
      // after a downgrade keep AI access.
      requiresAssignment: sql<boolean>`${organizationAccessStates.state} <> ${ORGANIZATION_ACCESS_STATE.selfManagedKeys} AND exists (select 1 from organization_effective_policy(${organizationAccessStates.organizationId}) ep where (ep.price_basis = 'per_seat' or ep.max_members is not null) and ep.policy_kind <> 'free')`,
    })
    .from(member)
    .leftJoin(
      organizationAccessStates,
      eq(organizationAccessStates.organizationId, member.organizationId),
    )
    .leftJoin(
      usageSeatAssignments,
      and(
        eq(
          usageSeatAssignments.organizationId,
          organizationAccessStates.organizationId,
        ),
        eq(usageSeatAssignments.userId, member.userId),
      ),
    )
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(1);
  const row = rows.at(0);
  const assigned = row !== undefined && row.assignmentId !== null;
  return {
    allowed:
      row !== undefined &&
      row.accessState !== null &&
      (!row.requiresAssignment || assigned),
    assigned,
  };
};

export const memberMayUseAI = async (
  db: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): Promise<boolean> =>
  (await resolveMemberAIAccess(db, organizationId, userId)).allowed;
