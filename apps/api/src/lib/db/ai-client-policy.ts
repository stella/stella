import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

// The constants come from the contract: the owner connection's import graph,
// which background workers share, stays clear of request-bound auditing.
import {
  AI_CLIENT_SETTINGS_REFUSAL_CODE,
  DEFAULT_ORGANIZATION_AI_CLIENT_ACCESS_MODE,
} from "@stll/api-contract/ai-client-access";
import type {
  AiClientSettingsRefusalCode,
  OrganizationAiClientAccessMode,
} from "@stll/api-contract/ai-client-access";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { declareFingerprintFields } from "@stll/errors";
import { isOrganizationManagementRole } from "@stll/permissions";

import {
  apikey,
  member,
  oauthAccessToken,
  oauthConsent,
  oauthRefreshToken,
  organizationAiClientPolicy,
} from "@/api/db/auth-schema";
import { oauthGrantRevocations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import {
  memberNotAllowedAiClients,
  memberRefusedAiClients,
} from "@/api/lib/db/ai-client-access";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded } from "@/api/lib/db/read-bounded";
import { lockPermittedActorRole } from "@/api/lib/db/two-factor-policy";
import type { TwoFactorPolicyDb } from "@/api/lib/db/two-factor-policy";
import { LIMITS } from "@/api/lib/limits";
import { machineApiKeyOrganizationScope } from "@/api/lib/machine-api-key-scope";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { typedPgArray } from "@/api/lib/search/sql";
import { isRecord } from "@/api/lib/type-guards";

/**
 * An organization's AI assistant policy: who may connect one, which members
 * an owner or admin allowed, and ending the connections of members the
 * policy stops allowing. The decision itself lives in `ai-client-access.ts`.
 */

export class AiClientPolicyError extends TaggedError("ai_client_policy_error")<{
  message: string;
  reason: AiClientSettingsRefusalCode;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type AiClientPolicyDb = TwoFactorPolicyDb;

export type OrganizationAiClientSettings = {
  mode: OrganizationAiClientAccessMode;
  /**
   * The members an owner or admin allowed. Owners and admins are always
   * allowed and are listed only when their flag is set; a membership is
   * bounded by the organization's membership limit.
   */
  allowedMemberIds: string[];
  /**
   * How many members allowing only selected members would disconnect now:
   * members neither an owner or admin nor allowed who hold a connection of
   * an AI assistant to this organization.
   */
  membersToDisconnect: number;
};

const readMode = async (
  db: Pick<AiClientPolicyDb, "select">,
  organizationId: SafeId<"organization">,
): Promise<OrganizationAiClientAccessMode | undefined> =>
  (
    await db
      .select({ mode: organizationAiClientPolicy.mode })
      .from(organizationAiClientPolicy)
      .where(eq(organizationAiClientPolicy.organizationId, organizationId))
      .limit(1)
  ).at(0)?.mode;

/** The policy and the members allowed under it, in one snapshot. */
export const readOrganizationAiClientSettings = async (
  db: AiClientPolicyDb,
  {
    organizationId,
    exemptClientIds,
  }: {
    organizationId: SafeId<"organization">;
    exemptClientIds: readonly string[];
  },
): Promise<OrganizationAiClientSettings> =>
  await withAggregateTransaction(db, async (tx) => {
    await tx.execute(
      sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`,
    );
    const mode =
      (await readMode(tx, organizationId)) ??
      DEFAULT_ORGANIZATION_AI_CLIENT_ACCESS_MODE;
    // Every member of the organization at most: membership is capped there.
    const allowedRead = await readBounded(
      tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(eq(member.organizationId, organizationId), member.aiClientAccess),
        )
        .orderBy(asc(member.id)),
      LIMITS.organizationMembersCount,
    );
    const allowed =
      allowedRead.type === "complete"
        ? allowedRead.rows
        : panic("An organization holds more members than its member limit");
    const spared = typedPgArray(exemptClientIds, "text");
    const [disconnected] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          memberNotAllowedAiClients,
          // sql-perf-allow: bounded by the organization's members (at most LIMITS.organizationMembersCount); each probe reads oauth_consent_user_id_idx or oauth_refresh_token_user_id_idx
          sql`(exists (
            select 1 from ${oauthConsent}
            where ${oauthConsent.referenceId} = ${organizationId}
              and ${oauthConsent.userId} = ${member.userId}
              and not (${oauthConsent.clientId} = any(${spared}))
          ) or exists (
            select 1 from ${oauthRefreshToken}
            where ${oauthRefreshToken.referenceId} = ${organizationId}
              and ${oauthRefreshToken.userId} = ${member.userId}
              and not (${oauthRefreshToken.clientId} = any(${spared}))
          ) or exists (
            select 1 from ${apikey}
            where ${apikey.referenceId} = ${member.userId}
              and ${apiKeysOf(organizationId)}
              and ${apikey.enabled}
          ))`,
        ),
      );
    return {
      mode,
      allowedMemberIds: allowed.map(({ id }) => id),
      membersToDisconnect: disconnected?.count ?? 0,
    };
  });

/** What ending a set of members' assistants removed, for the audit entry. */
export type RevokedAiClientConnections = {
  /** Apps the members had connected (consents), each now disconnected. */
  connections: number;
  /** Refresh tokens that can no longer renew a connection. */
  refreshTokens: number;
  /**
   * The members' API keys for this organization's MCP server, disabled like
   * a removed member's: allowing the member again does not revive them.
   */
  apiKeys: number;
};

const NOTHING_REVOKED: RevokedAiClientConnections = {
  connections: 0,
  refreshTokens: 0,
  apiKeys: 0,
};

const revokedAny = ({
  connections,
  refreshTokens,
  apiKeys,
}: RevokedAiClientConnections): boolean =>
  connections + refreshTokens + apiKeys > 0;

/**
 * What an admin is told was disconnected: each app connection and each API
 * key, the two ways an assistant reaches the organization.
 */
export const disconnectedCount = ({
  connections,
  apiKeys,
}: RevokedAiClientConnections): number => connections + apiKeys;

/** The counts every audit entry of an ending records. */
const endedCounts = (revoked: RevokedAiClientConnections) => ({
  endedConnections: revoked.connections,
  endedRefreshTokens: revoked.refreshTokens,
  endedApiKeys: revoked.apiKeys,
});

/**
 * The organization's MCP API keys (personal and machine), the configuration's
 * own tenant scope. stella's desktop keys are another configuration and stay.
 */
const apiKeysOf = (organizationId: SafeId<"organization">): SQL =>
  machineApiKeyOrganizationScope(organizationId) ?? sql`false`;

/**
 * Ends every connection a third-party app holds for the selected members in
 * this organization, in the caller's transaction: the consents, the access
 * and refresh tokens, and a grant revocation per consent so a signed access
 * token the app still holds is refused even before it expires. stella's own
 * app surfaces (`exemptClientIds`) keep theirs. `members` is a condition on the
 * organization's `member` rows.
 */
const revokeMembersAiClients = async (
  tx: Transaction,
  {
    organizationId,
    members,
    exemptClientIds,
  }: {
    organizationId: SafeId<"organization">;
    members: SQL;
    exemptClientIds: readonly string[];
  },
): Promise<RevokedAiClientConnections> => {
  const spared = typedPgArray(exemptClientIds, "text");
  // audit: skip — the policy or member change that ends these connections records them, with their counts, in this transaction
  const rows = await tx.execute(sql`
    with refused as (
      select ${member.userId} as user_id from ${member}
      where ${member.organizationId} = ${organizationId}
        and ${members}
    ),
    ended_consents as (
      delete from ${oauthConsent}
      where ${oauthConsent.referenceId} = ${organizationId}
        and ${oauthConsent.userId} in (select user_id from refused)
        and not (${oauthConsent.clientId} = any(${spared}))
      returning ${oauthConsent.id} as id, ${oauthConsent.userId} as user_id,
        ${oauthConsent.clientId} as client_id
    ),
    ended_refresh_tokens as (
      delete from ${oauthRefreshToken}
      where ${oauthRefreshToken.referenceId} = ${organizationId}
        and ${oauthRefreshToken.userId} in (select user_id from refused)
        and not (${oauthRefreshToken.clientId} = any(${spared}))
      returning 1
    ),
    ended_access_tokens as (
      delete from ${oauthAccessToken}
      where ${oauthAccessToken.referenceId} = ${organizationId}
        and ${oauthAccessToken.userId} in (select user_id from refused)
        and not (${oauthAccessToken.clientId} = any(${spared}))
      returning 1
    ),

    revoked as (
      insert into ${oauthGrantRevocations}
        (organization_id, user_id, oauth_client_id, grant_id, revoked_at)
      select ${organizationId}, user_id, client_id, id, now()
      from ended_consents
      on conflict do nothing
      returning 1
    )
    select
      (select count(*) from ended_consents)::int as connections,
      (select count(*) from ended_refresh_tokens)::int as refresh_tokens,
      (select count(*) from ended_access_tokens)::int as access_tokens,
      (select count(*) from revoked)::int as revocations
  `);
  const row = executedRows(rows).at(0);
  const count = (column: string) => {
    const value = isRecord(row) ? row[column] : undefined;
    return typeof value === "number" ? value : 0;
  };
  // Disabled, not deleted, as for a removed member: the row keeps the prefix
  // an operator matches an exposed key by, and a disabled key stays disabled
  // when the member is allowed again.
  const disable = replayWrite(
    apikey,
    { enabled: false },
    { modifiedAt: { column: apikey.updatedAt, value: sql`now()` } },
  );
  // audit: skip — the policy or member change that ends these keys records them, with their counts, in this transaction
  const endedKeys = await tx
    .update(apikey)
    .set(disable.set)
    .where(
      and(
        disable.setWhere,
        apiKeysOf(organizationId),
        inArray(
          apikey.referenceId,
          tx
            .select({ userId: member.userId })
            .from(member)
            .where(and(eq(member.organizationId, organizationId), members)),
        ),
      ),
    )
    .returning({ id: apikey.id });
  return {
    connections: count("connections"),
    refreshTokens: count("refresh_tokens"),
    apiKeys: endedKeys.length,
  };
};

const actorNotPermitted = () =>
  Result.err(
    new AiClientPolicyError({
      message:
        "Your role in this organization no longer allows this change. Reload the page to see what you can do.",
      reason: AI_CLIENT_SETTINGS_REFUSAL_CODE.actorNotPermitted,
    }),
  );

type PolicyActor = {
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
};

type PolicyWriteParams = {
  organizationId: SafeId<"organization">;
  /** The administrator and the authority the request was admitted with. */
  actor: PolicyActor;
  /** stella's own apps on this deployment, whose connections are never ended. */
  exemptClientIds: readonly string[];
  /** Records the change in the organization's log, in the write's transaction. */
  recordAuditEvent: AuditRecorder;
};

/**
 * Serialises every change of the policy and of members' allowances on the
 * organization, and decides the administrator under it with their role as
 * it stands. Both writes go through it, so a member allowed or refused while
 * the organization switches mode is decided after the switch.
 */
const withPolicyLock = async <Value>(
  db: AiClientPolicyDb,
  {
    organizationId,
    actor,
  }: Pick<PolicyWriteParams, "organizationId" | "actor">,
  run: (tx: Transaction) => Promise<Result<Value, AiClientPolicyError>>,
): Promise<Result<Value, AiClientPolicyError>> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      // As the two-factor policy: a write that holds a member row and then
      // inserts a row naming the organization takes its key share, which
      // this mode admits.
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
    return await run(tx);
  });

export type AiClientModeChange = {
  mode: OrganizationAiClientAccessMode;
  previousMode: OrganizationAiClientAccessMode;
  revoked: RevokedAiClientConnections;
};

/**
 * Lets every member connect AI assistants, or only selected members.
 * Switching to selected members ends, in the same transaction, the
 * connections of every member it no longer allows. Owners and admins are
 * always allowed, so no administrator is locked out.
 */
export const updateOrganizationAiClientMode = async (
  db: AiClientPolicyDb,
  {
    mode,
    ...params
  }: PolicyWriteParams & { mode: OrganizationAiClientAccessMode },
): Promise<Result<AiClientModeChange, AiClientPolicyError>> =>
  await withPolicyLock(db, params, async (tx) => {
    const { organizationId, exemptClientIds, recordAuditEvent } = params;
    const current = await readMode(tx, organizationId);
    const previousMode = current ?? DEFAULT_ORGANIZATION_AI_CLIENT_ACCESS_MODE;
    if (current === undefined) {
      await tx
        .insert(organizationAiClientPolicy)
        .values({ organizationId, mode });
    } else {
      const write = replayWrite(
        organizationAiClientPolicy,
        { mode },
        {
          modifiedAt: {
            column: organizationAiClientPolicy.updatedAt,
            value: sql`now()`,
          },
        },
      );
      await tx
        .update(organizationAiClientPolicy)
        .set(write.set)
        .where(
          and(
            eq(organizationAiClientPolicy.organizationId, organizationId),
            write.setWhere,
          ),
        );
    }
    // Read after the write, so the condition sees the mode just stored.
    const revoked =
      mode === "allowed_members"
        ? await revokeMembersAiClients(tx, {
            organizationId,
            members: memberRefusedAiClients(organizationId),
            exemptClientIds,
          })
        : NOTHING_REVOKED;
    if (previousMode !== mode || revokedAny(revoked)) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        changes: { aiClientAccessMode: { old: previousMode, new: mode } },
        metadata: {
          setting: "ai_client_policy",
          mode,
          previousMode,
          ...endedCounts(revoked),
        },
      });
    }
    return Result.ok({ mode, previousMode, revoked });
  });

export type MemberAiClientAccessChange = {
  memberId: string;
  allowed: boolean;
  revoked: RevokedAiClientConnections;
};

/**
 * Allows one member to connect AI assistants, or takes it away. Taking it
 * away while the organization allows only selected members ends that
 * member's connections in the same transaction; an owner or admin keeps
 * theirs, since the role always allows them.
 */
export const setMemberAiClientAccess = async (
  db: AiClientPolicyDb,
  {
    memberId,
    allowed,
    ...params
  }: PolicyWriteParams & { memberId: string; allowed: boolean },
): Promise<Result<MemberAiClientAccessChange, AiClientPolicyError>> =>
  await withPolicyLock(db, params, async (tx) => {
    const { organizationId, exemptClientIds, recordAuditEvent } = params;
    // Every write of the flag holds the organization's lock taken above, so
    // the row read here is the one the update below replaces.
    const target = (
      await tx
        .select({
          id: member.id,
          role: member.role,
          aiClientAccess: member.aiClientAccess,
        })
        .from(member)
        .where(
          and(
            eq(member.id, memberId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1)
    ).at(0);
    if (target === undefined) {
      return Result.err(
        new AiClientPolicyError({
          message:
            "This member is not in the organization. Reload the members list.",
          reason: AI_CLIENT_SETTINGS_REFUSAL_CODE.memberNotFound,
        }),
      );
    }
    if (target.aiClientAccess !== allowed) {
      const write = replayWrite(member, { aiClientAccess: allowed });
      await tx
        .update(member)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            eq(member.id, target.id),
            eq(member.organizationId, organizationId),
          ),
        );
    }
    const revoked =
      !allowed && !isOrganizationManagementRole(target.role)
        ? await revokeMembersAiClients(tx, {
            organizationId,
            members: sql`${member.id} = ${target.id} and ${memberRefusedAiClients(organizationId)}`,
            exemptClientIds,
          })
        : NOTHING_REVOKED;
    if (target.aiClientAccess !== allowed || revokedAny(revoked)) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        changes: {
          aiClientAccess: { old: target.aiClientAccess, new: allowed },
        },
        metadata: {
          setting: "ai_client_member_access",
          memberId: target.id,
          ...endedCounts(revoked),
        },
      });
    }
    return Result.ok({ memberId: target.id, allowed, revoked });
  });

/**
 * After a member's role changed: when the organization allows only selected
 * members and the new role leaves the member refused (an admin demoted to a
 * member nobody allowed), their AI assistant connections end, in this
 * transaction and audited, as if an administrator had disallowed them. A
 * role change that leaves them allowed ends nothing and records nothing.
 * The role is read again under the organization's lock, so a change that
 * raced it is decided by the role that stands.
 */
export const endAiClientsAfterRoleChange = async (
  db: AiClientPolicyDb,
  {
    organizationId,
    memberId,
    previousRole,
    exemptClientIds,
    recordAuditEvent,
  }: {
    organizationId: SafeId<"organization">;
    memberId: string;
    previousRole: string;
    exemptClientIds: readonly string[];
    recordAuditEvent: AuditRecorder;
  },
): Promise<RevokedAiClientConnections> =>
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateLock({
      tx,
      aggregate: "organization",
      id: organizationId,
      mode: "no key update",
    });
    const target = (
      await tx
        .select({ id: member.id, role: member.role })
        .from(member)
        .where(
          and(
            eq(member.id, memberId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1)
    ).at(0);
    if (target === undefined || isOrganizationManagementRole(target.role)) {
      return NOTHING_REVOKED;
    }
    const revoked = await revokeMembersAiClients(tx, {
      organizationId,
      members: sql`${member.id} = ${target.id} and ${memberRefusedAiClients(organizationId)}`,
      exemptClientIds,
    });
    if (revokedAny(revoked)) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        changes: { role: { old: previousRole, new: target.role } },
        metadata: {
          setting: "ai_client_member_access",
          cause: "role_changed",
          memberId: target.id,
          ...endedCounts(revoked),
        },
      });
    }
    return revoked;
  });
