import { Result, TaggedError } from "better-result";
import { and, asc, count, eq, ne, sql } from "drizzle-orm";

// The constants come from the contract: the owner connection's import graph,
// which background workers share, stays clear of request-bound auditing.
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import {
  DEFAULT_ORGANIZATION_TWO_FACTOR_REQUIREMENT,
  TWO_FACTOR_SETTINGS_REFUSAL_CODE,
} from "@stll/api-contract/two-factor-policy";
import type {
  OrganizationTwoFactorRequirement,
  TwoFactorSettingsRefusalCode,
} from "@stll/api-contract/two-factor-policy";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { declareFingerprintFields } from "@stll/errors";

import {
  account,
  member,
  organizationTwoFactorPolicy,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import type { RootDatabase, Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockMemberAccessRow,
  lockTwoFactorRefusalAudit,
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { providerOfOrganization } from "@/api/lib/db/sso-access";
import { readSessionTwoFactorCoverage } from "@/api/lib/db/two-factor-access";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  withCurrentMemberRole,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * An organization's two-factor policy: requiring and lifting it, an
 * administrator's reset of a member's lost authenticator, and the audit of
 * every refusal. The decision itself lives in `two-factor-access.ts`.
 */

export class TwoFactorPolicyError extends TaggedError(
  "two_factor_policy_error",
)<{
  message: string;
  reason: TwoFactorSettingsRefusalCode;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type TwoFactorPolicyDb = Pick<
  RootDatabase,
  "select" | "insert" | "update" | "delete" | "execute" | "transaction"
>;

/** How many members without two-factor the settings page names. */
const TWO_FACTOR_UNPROTECTED_MEMBERS_SHOWN = 50;

/**
 * How each member stands against a requirement, for the settings page: set
 * up, covered when they sign in through the organization's SSO, or asked to
 * set it up at their next request.
 */
const MEMBER_TWO_FACTOR_STATUS = {
  enrolled: "enrolled",
  ssoIdentity: "sso_identity",
  notSetUp: "not_set_up",
} as const;
type MemberTwoFactorStatus =
  (typeof MEMBER_TWO_FACTOR_STATUS)[keyof typeof MEMBER_TWO_FACTOR_STATUS];

const memberHasVerifiedTwoFactor = sql<boolean>`(${user.twoFactorEnabled} and exists (
  select 1 from ${twoFactor}
  where ${twoFactor.userId} = ${member.userId}
    and ${twoFactor.verified}
))`;

const memberHasOrganizationSsoIdentity = sql<boolean>`exists (
  select 1 from ${account}
  where ${account.userId} = ${member.userId}
    and ${providerOfOrganization(account.ssoProviderId, member.organizationId)}
)`;

const memberStatusColumn = sql<MemberTwoFactorStatus>`case
  when ${memberHasVerifiedTwoFactor} then ${MEMBER_TWO_FACTOR_STATUS.enrolled}::text
  when ${memberHasOrganizationSsoIdentity} then ${MEMBER_TWO_FACTOR_STATUS.ssoIdentity}::text
  else ${MEMBER_TWO_FACTOR_STATUS.notSetUp}::text
end`;

export type OrganizationTwoFactorSettings = {
  requirement: OrganizationTwoFactorRequirement;
  memberCounts: Record<MemberTwoFactorStatus, number>;
  /**
   * Every member without two-factor or an SSO identity, by name; `null` when
   * there are more than `TWO_FACTOR_UNPROTECTED_MEMBERS_SHOWN`, which
   * `memberCounts` still counts.
   */
  membersNotSetUp:
    | {
        memberId: string;
        name: string;
        email: string;
        role: string;
      }[]
    | null;
};

const readRequirement = async (
  db: Pick<TwoFactorPolicyDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<OrganizationTwoFactorRequirement | undefined> =>
  (
    await db
      .select({ requirement: organizationTwoFactorPolicy.requirement })
      .from(organizationTwoFactorPolicy)
      .where(eq(organizationTwoFactorPolicy.organizationId, organizationId))
      .limit(1)
  ).at(0)?.requirement;

/**
 * The settings read the policy, the counts and the list in one snapshot, so
 * a member who sets up between them is never counted one way and listed the
 * other. Read only, so it holds no lock.
 */
const SETTINGS_SNAPSHOT = sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

const readSettingsSnapshot = async (
  db: Pick<TwoFactorPolicyDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<OrganizationTwoFactorSettings> => {
  const requirement =
    (await readRequirement(db, organizationId)) ??
    DEFAULT_ORGANIZATION_TWO_FACTOR_REQUIREMENT;
  const counts = await db
    .select({ status: memberStatusColumn, members: count() })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, organizationId))
    // By position: the status literals are bind parameters, so a repeated
    // expression would not match the selected one.
    .groupBy(sql`1`);
  const countOf = new Map(counts.map((row) => [row.status, row.members]));
  const memberCounts: Record<MemberTwoFactorStatus, number> = {
    enrolled: countOf.get(MEMBER_TWO_FACTOR_STATUS.enrolled) ?? 0,
    sso_identity: countOf.get(MEMBER_TWO_FACTOR_STATUS.ssoIdentity) ?? 0,
    not_set_up: countOf.get(MEMBER_TWO_FACTOR_STATUS.notSetUp) ?? 0,
  };
  const membersNotSetUp = await readBounded(
    db
      .select({
        memberId: member.id,
        name: user.name,
        email: user.email,
        role: member.role,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, organizationId),
          sql`${memberStatusColumn} = ${MEMBER_TWO_FACTOR_STATUS.notSetUp}`,
        ),
      )
      .orderBy(asc(user.name), asc(member.id)),
    TWO_FACTOR_UNPROTECTED_MEMBERS_SHOWN,
  );
  return {
    requirement,
    memberCounts,
    membersNotSetUp:
      membersNotSetUp.type === "complete" ? membersNotSetUp.rows : null,
  };
};

/** The policy and how the members stand against it. */
export const readOrganizationTwoFactorSettings = async (
  db: TwoFactorPolicyDb,
  organizationId: SafeId<"organization">,
): Promise<OrganizationTwoFactorSettings> =>
  await withAggregateTransaction(db, async (tx) => {
    await tx.execute(SETTINGS_SNAPSHOT);
    return await readSettingsSnapshot(tx, organizationId);
  });

/**
 * The administrator's role as it stands under the organization's lock, when
 * it still grants `permissions` through the credential the request was
 * admitted with; null once it no longer does. Their membership row is held
 * until the change commits, so a role change made meanwhile waits for it and
 * one committed first is the one decided on.
 */
export const lockPermittedActorRole = async (
  tx: Transaction,
  {
    organizationId,
    userId,
    memberRole,
    permissions,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    memberRole: AuthorizedMemberRole;
    permissions: Parameters<typeof hasMemberPermission>[1];
  },
): Promise<string | null> => {
  const membership = await lockMemberAccessRow({
    tx,
    organizationId,
    userId,
    mode: "share",
  });
  if (membership === undefined || !isMemberRole(membership.role)) {
    return null;
  }
  return hasMemberPermission(
    withCurrentMemberRole({
      authority: memberRole,
      role: membership.role,
      billingAccess: membership.billingAccess,
    }),
    permissions,
  )
    ? membership.role
    : null;
};

const actorNotPermitted = () =>
  Result.err(
    new TwoFactorPolicyError({
      message:
        "Your role in this organization no longer allows this change. Reload the page to see what you can do.",
      reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.actorNotPermitted,
    }),
  );

type UpdateRequirementParams = {
  organizationId: SafeId<"organization">;
  requirement: OrganizationTwoFactorRequirement;
  /**
   * The administrator making the change, the session they make it from, and
   * the authority the request was admitted with.
   */
  actor: {
    userId: SafeId<"user">;
    sessionId: string | null;
    memberRole: AuthorizedMemberRole;
  };
  /** Records the change in the organization's log, in the write's transaction. */
  recordAuditEvent: AuditRecorder;
};

export type TwoFactorRequirementChange = {
  requirement: OrganizationTwoFactorRequirement;
  previousRequirement: OrganizationTwoFactorRequirement;
};

/**
 * Requires or lifts two-factor. Requiring it first asks whether the
 * administrator's own session would keep the organization once it is
 * required (the same decision every request makes), under the
 * organization's lock, so no administrator can lock themselves out by
 * switching it on. Lifting it never locks anyone out.
 */
export const updateOrganizationTwoFactorRequirement = async (
  db: TwoFactorPolicyDb,
  {
    organizationId,
    requirement,
    actor,
    recordAuditEvent,
  }: UpdateRequirementParams,
): Promise<Result<TwoFactorRequirementChange, TwoFactorPolicyError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      // Not "update": a write that holds a member row and then inserts a
      // row naming the organization takes its key share, which this mode
      // admits, so holding the member rows below cannot deadlock with it.
      mode: "no key update",
    });
    const actorRole = await lockPermittedActorRole(tx, {
      organizationId,
      userId: actor.userId,
      memberRole: actor.memberRole,
      permissions: { organizationSettings: ["update"] },
    });
    if (actorRole === null) {
      return actorNotPermitted();
    }
    const current = await readRequirement(tx, organizationId);
    const previousRequirement =
      current ?? DEFAULT_ORGANIZATION_TWO_FACTOR_REQUIREMENT;
    if (requirement === "required" && previousRequirement !== "required") {
      const covered = await readSessionTwoFactorCoverage(tx, {
        organizationId,
        userId: actor.userId,
        sessionId: actor.sessionId,
      });
      if (!covered) {
        return Result.err(
          new TwoFactorPolicyError({
            message:
              "Set up two-factor authentication for your own account, or sign in through the organization's SSO, before requiring it",
            reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered,
          }),
        );
      }
    }
    if (current === undefined) {
      await tx
        .insert(organizationTwoFactorPolicy)
        .values({ organizationId, requirement });
    } else {
      const write = replayWrite(
        organizationTwoFactorPolicy,
        { requirement },
        {
          modifiedAt: {
            column: organizationTwoFactorPolicy.updatedAt,
            value: sql`now()`,
          },
        },
      );
      await tx
        .update(organizationTwoFactorPolicy)
        .set(write.set)
        .where(
          and(
            eq(organizationTwoFactorPolicy.organizationId, organizationId),
            write.setWhere,
          ),
        );
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      metadata: {
        setting: "two_factor_policy",
        requirement,
        previousRequirement,
      },
    });
    return Result.ok({ requirement, previousRequirement });
  });

const ROLE_NAMES_BY_RANK: readonly string[] = ORGANIZATION_ROLE_NAMES;

/** Position in `ORGANIZATION_ROLE_NAMES` (owner first); -1 for an unknown role. */
const roleRank = (role: string): number => ROLE_NAMES_BY_RANK.indexOf(role);

type ResetMemberTwoFactorDb = {
  transaction: <Value>(
    run: (tx: Transaction) => Promise<Value>,
  ) => Promise<Value>;
};

type ResetMemberTwoFactorParams = {
  organizationId: SafeId<"organization">;
  memberId: string;
  /**
   * The administrator and the authority the request was admitted with; their
   * role is read again under the organization's lock.
   */
  actor: { userId: SafeId<"user">; memberRole: AuthorizedMemberRole };
  /**
   * Ends every session, key and token of the account, locking its row first
   * (`revokeAllUserDurableCredentials`). Passed in so this module stays out
   * of the owner connection's import graph.
   */
  revokeCredentials: (tx: Transaction, userId: SafeId<"user">) => Promise<void>;
  /** Records the reset in the organization's log, in the reset's transaction. */
  recordAuditEvent: AuditRecorder;
};

export type ResetMemberTwoFactorOutcome = {
  memberId: string;
  userId: SafeId<"user">;
};

/**
 * The recovery path for a member who lost their authenticator and has no
 * recovery code: an administrator removes the account's two-factor, which
 * also signs the account out everywhere and ends its keys and app tokens,
 * so a lost device holds nothing. The member then signs in with an email
 * code and sets two-factor up again before the organization admits them.
 *
 * It changes the account itself, so it is allowed only for an account that
 * belongs to this organization alone: an administrator of one organization
 * never weakens the sign-in another organization relies on. Never one's
 * own (that goes through account security, with an email code), and never
 * a member whose role outranks the administrator's.
 */
export const resetMemberTwoFactor = async (
  db: ResetMemberTwoFactorDb,
  {
    organizationId,
    memberId,
    actor,
    revokeCredentials,
    recordAuditEvent,
  }: ResetMemberTwoFactorParams,
): Promise<Result<ResetMemberTwoFactorOutcome, TwoFactorPolicyError>> =>
  await withAggregateTransaction(db, async (tx) => {
    const memberNotFound = () =>
      Result.err(
        new TwoFactorPolicyError({
          message: "Member not found",
          reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotFound,
        }),
      );
    // The account's lock ranks before the organization's, so the member's
    // account is found first and both are locked in that order; the member
    // row is then read again under both.
    const targetAccount = (
      await tx
        .select({ userId: member.userId })
        .from(member)
        .where(
          and(
            eq(member.id, memberId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1)
    ).at(0);
    if (targetAccount === undefined) {
      return memberNotFound();
    }
    await withAggregateLock({
      tx,
      aggregate: "account",
      id: brandPersistedUserId(targetAccount.userId),
      mode: "no key update",
    });
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      // Not "update": a write that holds a member row and then inserts a
      // row naming the organization takes its key share, which this mode
      // admits, so holding the member rows below cannot deadlock with it.
      mode: "no key update",
    });
    const target = (
      await tx
        .select({
          userId: member.userId,
          role: member.role,
          name: user.name,
          email: user.email,
          // sql-perf-allow: bounded by one member row read by primary key; two_factor is read by its unique user_id index
          enrolled: sql<boolean>`(${user.twoFactorEnabled} or exists (
            select 1 from ${twoFactor} where ${twoFactor.userId} = ${member.userId}
          ))`,
        })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(
          and(
            eq(member.id, memberId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1)
    ).at(0);
    if (target === undefined || target.userId !== targetAccount.userId) {
      return memberNotFound();
    }
    if (target.userId === actor.userId) {
      return Result.err(
        new TwoFactorPolicyError({
          message:
            "Change your own two-factor authentication in your account security settings",
          reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.ownTwoFactorReset,
        }),
      );
    }
    const actorRole = await lockPermittedActorRole(tx, {
      organizationId,
      userId: actor.userId,
      memberRole: actor.memberRole,
      permissions: { member: ["update"] },
    });
    if (actorRole === null) {
      return actorNotPermitted();
    }
    // The member's role as it stands now: a promotion that commits first is
    // seen, and one still on its way waits for the reset.
    const targetRole = (
      await lockMemberAccessRow({
        tx,
        organizationId,
        userId: brandPersistedUserId(target.userId),
        mode: "share",
      })
    )?.role;
    if (targetRole === undefined) {
      return memberNotFound();
    }
    const actorRank = roleRank(actorRole);
    const targetRank = roleRank(targetRole);
    if (actorRank === -1 || targetRank === -1 || targetRank < actorRank) {
      return Result.err(
        new TwoFactorPolicyError({
          message: "This member's role outranks yours",
          reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberRoleOutranks,
        }),
      );
    }
    const otherMemberships = await tx
      .select({ organizationId: member.organizationId })
      .from(member)
      .where(
        and(
          eq(member.userId, target.userId),
          ne(member.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (otherMemberships.length > 0) {
      return Result.err(
        new TwoFactorPolicyError({
          message:
            "This person also belongs to another organization, so their two-factor authentication cannot be reset here",
          reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberInOtherOrganizations,
        }),
      );
    }
    if (!target.enrolled) {
      return Result.err(
        new TwoFactorPolicyError({
          message: "This member has no two-factor authentication to reset",
          reason: TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotEnrolled,
        }),
      );
    }
    const userId = brandPersistedUserId(target.userId);
    // Sessions, keys and tokens first: they lock the account row, which
    // keeps a concurrent sign-in from minting a session the reset misses.
    await revokeCredentials(tx, userId);
    await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
    const write = replayWrite(
      user,
      { twoFactorEnabled: false },
      { modifiedAt: { column: user.updatedAt, value: sql`now()` } },
    );
    await tx
      .update(user)
      .set(write.set)
      .where(
        and(
          eq(user.id, userId),
          write.setWhere,
          sql`exists (
            select 1 from ${member}
            where ${member.userId} = ${user.id}
              and ${member.organizationId} = ${organizationId}
          )`,
        ),
      );
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.TWO_FACTOR_RESET,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      // The entry names whose two-factor was removed, in the log and its
      // export alike, as the member read when it was removed.
      changes: {
        deleted: {
          old: { memberId, name: target.name, email: target.email },
          new: null,
        },
      },
      metadata: {
        setting: "two_factor_policy",
        memberId,
        targetUserId: userId,
      },
    });
    return Result.ok({ memberId, userId });
  });

/** One refusal audit per member, organization and surface in this window. */
const TWO_FACTOR_REFUSAL_AUDIT_WINDOW_SECONDS = 15 * 60;

export type TwoFactorRefusal = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /**
   * Where the refusal happened: a member route, MCP, the organization
   * endpoints, an OAuth grant, or another credential boundary.
   */
  surface:
    | "route"
    | "mcp"
    | "organization_endpoint"
    | "oauth_grant"
    | "credential_lookup";
  /** What the caller presented. */
  credential: "session" | "app_token" | "credential" | "server";
};

/**
 * Records that the organization refused a member for two-factor. A client
 * that keeps retrying is recorded once per window (concurrent refusals
 * wait for each other), so the log shows every member and surface that was
 * blocked without one row per request. `recordAuditEvent` describes the
 * request or server work that was refused.
 */
export const recordTwoFactorRefusalAudit = async (
  db: TwoFactorPolicyDb,
  {
    refusal: { organizationId, userId, surface, credential },
    recordAuditEvent,
  }: { refusal: TwoFactorRefusal; recordAuditEvent: AuditRecorder },
): Promise<void> =>
  await withAggregateTransaction(db, async (tx) => {
    await lockTwoFactorRefusalAudit(tx, { organizationId, userId, surface });
    // The window is measured on the database clock the rows are stamped by.
    const recent = await tx
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.userId, userId),
          sql`${auditLogs.createdAt} > now() - make_interval(secs => ${TWO_FACTOR_REFUSAL_AUDIT_WINDOW_SECONDS})`,
          eq(auditLogs.action, AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED),
          sql`${auditLogs.metadata} ->> 'surface' = ${surface}`,
        ),
      )
      .limit(1);
    if (recent.length > 0) {
      return;
    }
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      metadata: { setting: "two_factor_policy", surface, credential },
    });
  });
