import { panic } from "better-result";
import { and, eq, gt, inArray, isNull, ne, not, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgTable, PgUpdateSetSource } from "drizzle-orm/pg-core";

import { AUTH_CREDENTIAL_PROVIDER_ID } from "@stll/auth-model";

import { agentDelegation, agentRegistration } from "@/api/db/agent-auth-schema";
import {
  account as accountTable,
  apikey,
  member,
  oauthAccessToken,
  oauthConsent,
  oauthRefreshToken,
  session as sessionTable,
  verification,
} from "@/api/db/auth-schema";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import {
  desktopEditHandoffs,
  desktopEditSessions,
  folioCollabRoomTokens,
  mcpOAuthState,
  mcpUserConnections,
  mcpWebHandoff,
  pdfSigningSessions,
  sharepointConnections,
  sharepointOAuthState,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ApiKeyConfigId } from "@/api/lib/api-key-plugin-configs";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { DESKTOP_REGISTRY_KEY_CONFIG } from "@/api/lib/business-registries/desktop/config";
import { desktopRegistryKeyOrganizationScope } from "@/api/lib/business-registries/desktop/scope";
import { lockAccountRow, shareAccountRow } from "@/api/lib/db/account-row";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { liveSessionPredicate } from "@/api/lib/db/session-liveness";
import { sessionScopeAllowsOrganization } from "@/api/lib/db/sso-access";
import { releaseRevokedRunners } from "@/api/lib/desktop-runner/store";
import { limitTokenRevocations } from "@/api/lib/idempotency/owed-work";
import { MACHINE_API_KEY_CONFIG_ID } from "@/api/lib/machine-api-key-config";
import { machineApiKeyOrganizationScope } from "@/api/lib/machine-api-key-scope";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import {
  isSyntheticPrincipal,
  SYNTHETIC_SESSION_PREFIX,
} from "@/api/lib/synthetic-principal/constants";
import {
  desktopEditHandoffHeld,
  pdfSigningSessionHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

/** A statement that is awaited for its effect; no caller here reads the rows. */
type ExecutableWhereStep = {
  where: (condition: SQL | undefined) => PromiseLike<unknown>;
};

/**
 * The transaction shape this module needs, stated as a structural constraint
 * over the driver rather than as the production `Transaction` alias.
 *
 * Drizzle threads the driver's query-result type through every builder, so the
 * Bun SQL transaction production runs on and the PGlite transaction the
 * security tests run on are not assignable to one another, even though every
 * statement below is identical for both. Nothing here reads a query result, so
 * the driver genuinely is irrelevant; saying that in the type is what lets
 * these revocations be tested against real SQL instead of a mocked transaction,
 * which for a tenant-scoping predicate is the only test worth having.
 *
 * This is a constraint, not an escape hatch: the table and the `.set()` payload
 * stay fully typed, so a column typo or a wrong-table filter still fails to
 * compile.
 */
type AuthArtifactTransaction = {
  delete: (table: PgTable) => ExecutableWhereStep;
  update: <TTable extends PgTable>(
    table: TTable,
  ) => { set: (values: PgUpdateSetSource<TTable>) => ExecutableWhereStep };
};

type MemberCredentialScope = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * End the handoffs a departure keeps for a hold: the rows of `scope` its
 * delete left stay as the record, and their tokens open nothing.
 */
export const expireDesktopEditHandoffs = async (
  tx: Transaction,
  scope: SQL | undefined,
): Promise<void> => {
  const now = new Date();
  // audit: skip - the departure that calls this records the revocation.
  await tx
    .update(desktopEditHandoffs)
    .set({ expiresAt: now, updatedAt: now })
    .where(and(scope, gt(desktopEditHandoffs.expiresAt, now)));
};

type RevokeMemberCredentials = (
  tx: Transaction,
  scope: MemberCredentialScope,
) => Promise<void>;

const workspaceIdsForOrganization = (organizationId: SafeId<"organization">) =>
  sql`(select ${workspaces.id} from ${workspaces} where ${workspaces.organizationId} = ${organizationId})`;

/**
 * Which of a user's API keys belong to one organization, for every
 * configuration registered on the API key plugin. Total over the registered
 * configurations, so registering a new one does not compile until member
 * removal knows how to find that configuration's keys.
 *
 * Each predicate is its configuration's single tenant scope, shared with that
 * configuration's own revocation path: `apikey` denies the scoped `stella`
 * role, so these rows arrive with no RLS behind them and the `WHERE` clause is
 * the only tenant boundary there is.
 */
const API_KEY_ORGANIZATION_SCOPE = {
  [DESKTOP_REGISTRY_KEY_CONFIG]: desktopRegistryKeyOrganizationScope,
  [MACHINE_API_KEY_CONFIG_ID]: machineApiKeyOrganizationScope,
} as const satisfies Record<
  ApiKeyConfigId,
  (organizationId: SafeId<"organization">) => SQL | undefined
>;

/**
 * Every kind of credential a member can hold in an organization, and how
 * leaving that organization ends it. Membership removal runs all of them in
 * one transaction; none may rely on a verifier re-checking membership later,
 * because re-inviting the same person restores exactly that membership.
 */
const MEMBER_CREDENTIAL_REVOCATION = {
  mcpWebHandoff: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    // audit: skip - removeOrganizationMemberInTransaction records the parent membership event in this transaction.
    await tx
      .delete(mcpWebHandoff)
      .where(
        and(
          eq(mcpWebHandoff.userId, userId),
          eq(mcpWebHandoff.organizationId, organizationId),
        ),
      );
  },
  oauthAccessToken: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(oauthAccessToken)
      .where(
        and(
          eq(oauthAccessToken.userId, userId),
          eq(oauthAccessToken.referenceId, organizationId),
        ),
      );
  },
  oauthRefreshToken: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(oauthRefreshToken)
      .where(
        and(
          eq(oauthRefreshToken.userId, userId),
          eq(oauthRefreshToken.referenceId, organizationId),
        ),
      );
  },
  // Org-scoped consent grants end with the membership: leaving them behind
  // would keep the organization listed on the former member's connected-apps
  // page and let a client silently re-mint tokens on the next authorize.
  oauthConsent: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(oauthConsent)
      .where(
        and(
          eq(oauthConsent.userId, userId),
          eq(oauthConsent.referenceId, organizationId),
        ),
      );
  },
  // Deleting the session also ends every JWT access token minted under it:
  // the provider's introspection treats a token whose `sid` is gone as
  // inactive.
  session: async (tx, { organizationId, userId }: MemberCredentialScope) => {
    await tx
      .delete(sessionTable)
      .where(
        and(
          eq(sessionTable.userId, userId),
          eq(sessionTable.activeOrganizationId, organizationId),
        ),
      );
  },
  // auth.md agent registrations and delegations bound to this member in this
  // org: their access tokens are already gone above; drop the ceremony state
  // and the (iss,sub) delegation so a re-added member starts without a link.
  agentRegistration: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(agentRegistration)
      .where(
        and(
          eq(agentRegistration.boundUserId, userId),
          eq(agentRegistration.boundOrganizationId, organizationId),
        ),
      );
  },
  agentDelegation: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(agentDelegation)
      .where(
        and(
          eq(agentDelegation.userId, userId),
          eq(agentDelegation.organizationId, organizationId),
        ),
      );
  },
  mcpUserConnection: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await removeMcpConnections(tx, {
      scope: "member",
      organizationId,
      userId,
    });
  },
  mcpOAuthState: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    const ended = tx.$with("ended_mcp_oauth_states").as(
      tx
        .delete(mcpOAuthState)
        .where(
          and(
            eq(mcpOAuthState.organizationId, organizationId),
            eq(mcpOAuthState.userId, userId),
          ),
        )
        .returning({ connectorId: mcpOAuthState.connectorId }),
    );
    // After `mcpUserConnection`, whose tokens may wait for revocation: the same
    // statement limits how long they are kept.
    await limitTokenRevocations(tx.with(ended), {
      by: "member",
      organizationId,
      userId,
    });
  },
  sharepointConnection: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(sharepointConnections)
      .where(
        and(
          eq(sharepointConnections.organizationId, organizationId),
          eq(sharepointConnections.userId, userId),
        ),
      );
  },
  sharepointOAuthState: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(sharepointOAuthState)
      .where(
        and(
          eq(sharepointOAuthState.organizationId, organizationId),
          eq(sharepointOAuthState.userId, userId),
        ),
      );
  },
  desktopEditHandoff: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    const owned = and(
      eq(desktopEditHandoffs.createdBy, userId),
      inArray(
        desktopEditHandoffs.workspaceId,
        workspaceIdsForOrganization(organizationId),
      ),
    );
    await tx
      .delete(desktopEditHandoffs)
      .where(and(owned, not(desktopEditHandoffHeld)));
    await expireDesktopEditHandoffs(tx, owned);
  },
  desktopEditSession: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    const now = new Date();
    await tx
      .update(desktopEditSessions)
      .set({ closedAt: now, status: "expired", tokenExpiresAt: now })
      .where(
        and(
          eq(desktopEditSessions.createdBy, userId),
          lifecycleIs(desktopEditSessions.status, "open"),
          inArray(
            desktopEditSessions.workspaceId,
            workspaceIdsForOrganization(organizationId),
          ),
        ),
      );
  },
  pdfSigningSession: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    // A session a hold retains stays as the record of the signing. The removal
    // cancelled the open ones and expired their tokens, under the hold fence.
    await tx
      .delete(pdfSigningSessions)
      .where(
        and(
          eq(pdfSigningSessions.createdBy, userId),
          inArray(
            pdfSigningSessions.workspaceId,
            workspaceIdsForOrganization(organizationId),
          ),
          not(pdfSigningSessionHeld),
        ),
      );
  },
  folioCollabRoomToken: async (
    tx,
    { organizationId, userId }: MemberCredentialScope,
  ) => {
    await tx
      .delete(folioCollabRoomTokens)
      .where(
        and(
          eq(folioCollabRoomTokens.userId, userId),
          inArray(
            folioCollabRoomTokens.workspaceId,
            workspaceIdsForOrganization(organizationId),
          ),
        ),
      );
  },
  // API keys the departing member holds *in this organization*, under every
  // registered configuration.
  //
  // Disabled, not deleted, matching `handlers/api-keys/revoke.ts`: the row
  // carries the audit trail and the `start` prefix an operator needs to match
  // an exposed credential back to its key, and a deleted row takes both with
  // it. Every key verifier checks `enabled` before it looks at membership, so
  // a disabled key stays disabled across a re-invite. (Account deletion is the
  // one path that does delete these rows: there the owner is gone entirely.)
  //
  // The scope is both halves and must stay both halves: `referenceId` is the
  // owner (every configuration runs with `references: "user"`) and the
  // configuration's predicate is the organization. A member of two
  // organizations who leaves one keeps working in the other, so owner-only
  // would revoke keys in organizations they still belong to, and
  // organization-only would revoke their colleagues'.
  apiKey: async (tx, { organizationId, userId }: MemberCredentialScope) => {
    const organizationScopes = Object.values(API_KEY_ORGANIZATION_SCOPE).map(
      (scope) => scope(organizationId),
    );
    await tx
      .update(apikey)
      .set({ enabled: false, updatedAt: new Date() })
      .where(
        and(
          eq(apikey.referenceId, userId),
          anyOf(organizationScopes),
          // Already-revoked rows are left alone so `updated_at` keeps pointing
          // at the revocation that actually happened.
          eq(apikey.enabled, true),
        ),
      );
    // The member's desktop keys are revoked with the rest, and with them the
    // runner sockets they opened.
    await releaseRevokedRunners(tx, { userId, organizationId });
  },
} as const satisfies Record<string, RevokeMemberCredentials>;

/** Tables whose credential rows are revoked by the registry above. */
export const memberCredentialRevocationTables = {
  mcpWebHandoff,
  oauthAccessToken,
  oauthRefreshToken,
  oauthConsent,
  session: sessionTable,
  agentRegistration,
  agentDelegation,
  mcpUserConnection: mcpUserConnections,
  mcpOAuthState,
  sharepointConnection: sharepointConnections,
  sharepointOAuthState,
  desktopEditHandoff: desktopEditHandoffs,
  desktopEditSession: desktopEditSessions,
  pdfSigningSession: pdfSigningSessions,
  folioCollabRoomToken: folioCollabRoomTokens,
  apiKey: apikey,
} as const satisfies Record<keyof typeof MEMBER_CREDENTIAL_REVOCATION, PgTable>;

/**
 * End every credential one member holds in one organization. Runs inside the
 * caller's transaction so the membership row and its credentials go together.
 */
export const revokeOrganizationMemberAuthArtifacts = async (
  tx: Transaction,
  scope: MemberCredentialScope,
): Promise<void> => {
  for (const revoke of Object.values(MEMBER_CREDENTIAL_REVOCATION)) {
    await revoke(tx, scope);
  }
};

type RemoveOrganizationMemberScope = MemberCredentialScope & {
  memberId: string;
};

/** The caller's transaction commits membership and credential cleanup together. */
export const removeOrganizationMemberWithAuthArtifacts = async (
  tx: Transaction,
  { memberId, organizationId, userId }: RemoveOrganizationMemberScope,
): Promise<void> => {
  await tx
    .delete(member)
    .where(
      and(
        eq(member.id, memberId),
        eq(member.organizationId, organizationId),
        eq(member.userId, userId),
      ),
    );
  await revokeOrganizationMemberAuthArtifacts(tx, { organizationId, userId });
};

type RevokeOAuthClientAuthArtifactsOptions = {
  userId: SafeId<"user">;
  clientId: string;
  /**
   * The consent's organization scope. Token revocation matches it exactly:
   * an org-scoped grant only revokes that organization's tokens, and a
   * `null` (org-unscoped) grant only revokes tokens that carry no
   * organization, so sibling grants of the same client stay intact.
   */
  referenceId: string | null;
};

/**
 * Revokes every OAuth token one client holds for one user under one grant
 * (per-consent disconnect from the connections settings page). Unlike
 * `revokeOrganizationMemberAuthArtifacts` this must NOT touch `session`
 * rows: disconnecting an OAuth app ends that app's access, not the
 * user's own web sessions.
 *
 * Access tokens are verified as JWTs; the disconnect caller also records the
 * grant revocation that the existing MCP client-registration read checks.
 * Deleting the refresh token guarantees the grant cannot be renewed.
 */
export const revokeOAuthClientAuthArtifacts = async (
  tx: Transaction,
  { userId, clientId, referenceId }: RevokeOAuthClientAuthArtifactsOptions,
): Promise<void> => {
  await tx
    .delete(oauthAccessToken)
    .where(
      and(
        eq(oauthAccessToken.userId, userId),
        eq(oauthAccessToken.clientId, clientId),
        referenceId
          ? eq(oauthAccessToken.referenceId, referenceId)
          : isNull(oauthAccessToken.referenceId),
      ),
    );

  await tx
    .delete(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        eq(oauthRefreshToken.clientId, clientId),
        referenceId
          ? eq(oauthRefreshToken.referenceId, referenceId)
          : isNull(oauthRefreshToken.referenceId),
      ),
    );
};

type SessionRevocationDatabase = {
  delete: (table: typeof sessionTable) => ExecutableWhereStep;
};

type UserSessionRevocationOptions = {
  sessionId: string;
  userId: SafeId<"user">;
};

export const revokeUserSessionById = async (
  db: SessionRevocationDatabase,
  { sessionId, userId }: UserSessionRevocationOptions,
): Promise<void> => {
  await db
    .delete(sessionTable)
    .where(
      and(eq(sessionTable.id, sessionId), eq(sessionTable.userId, userId)),
    );
};

/**
 * Ends every web session a user holds, across all organizations. Account
 * deletion only: the user row is soft-deleted, so the `session` cascade on
 * `user` never fires and the rows have to go explicitly.
 */
export const revokeAllUserSessions = async (
  tx: AuthArtifactTransaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await tx.delete(sessionTable).where(eq(sessionTable.userId, userId));
};

/**
 * Disables every API key a user holds across organizations and key
 * configurations. Access reset keeps the user row, so its cascade cannot end
 * credentials that may have been issued by the account controller being
 * displaced.
 */
export const revokeAllUserApiKeys = async (
  tx: AuthArtifactTransaction,
  userId: SafeId<"user">,
): Promise<void> => {
  // audit: skip - the enclosing account recovery or deletion records revocation
  await tx
    .update(apikey)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(apikey.referenceId, userId), eq(apikey.enabled, true)));
  await releaseRevokedRunners(tx, { userId });
};

/**
 * Revokes every OAuth access and refresh token a user holds, across all
 * clients and organizations. Account deletion and confirmed access recovery
 * use this account-wide boundary; per-grant and per-membership revocation stay
 * on the scoped helpers above.
 */
export const revokeAllUserOAuthTokens = async (
  tx: AuthArtifactTransaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId));
};

type RevokeDedicatedSessionsOptions = {
  tx: Pick<Transaction, "delete">;
  userId: SafeId<"user">;
  recordAuditEvent: (counts: {
    deletedSessions: number;
    deletedRoomTokens: number;
  }) => Promise<void>;
};

/** Ends the fixed dedicated sessions as part of the control transaction. */
export const revokeMonitoringSessions = async ({
  tx,
  userId,
  recordAuditEvent,
}: RevokeDedicatedSessionsOptions) => {
  if (!isSyntheticPrincipal({ userId })) {
    panic("Monitoring session cleanup requires its dedicated user");
  }
  const removedRoomTokens = await tx
    .delete(folioCollabRoomTokens)
    .where(eq(folioCollabRoomTokens.userId, userId))
    .returning({ id: folioCollabRoomTokens.id });
  const removed = await tx
    .delete(sessionTable)
    .where(
      and(
        eq(sessionTable.userId, userId),
        sql`${sessionTable.id} LIKE ${sql.raw(`'${SYNTHETIC_SESSION_PREFIX}%'`)}`,
      ),
    )
    .returning({ id: sessionTable.id });
  const counts = {
    deletedSessions: removed.length,
    deletedRoomTokens: removedRoomTokens.length,
  };
  await recordAuditEvent(counts);
  return counts;
};

// The account row is the credential fence. Issuers share it and require a
// live session; account-wide revocation locks it and ends the sessions in the
// same transaction. A credential issued by a displaced session therefore
// either commits before the sweep, which revokes it, or finds its session
// gone.

type HoldLiveSessionCredentialFenceOptions = {
  organizationId: SafeId<"organization"> | null;
  userId: SafeId<"user">;
  /** The issuing browser session; a credential without one cannot issue. */
  sessionId: string | null;
};

type HoldGrantCredentialFenceOptions = HoldLiveSessionCredentialFenceOptions & {
  /** The provider grant a token continues; its earlier tokens prove it. */
  grantId: string | null;
};

const isSessionLive = async (
  tx: Transaction,
  {
    userId,
    sessionId,
    organizationId,
  }: HoldLiveSessionCredentialFenceOptions & { sessionId: string },
) => {
  const [live] = await tx
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(
      and(
        eq(sessionTable.id, sessionId),
        eq(sessionTable.userId, userId),
        // The one liveness rule: expiry, the absolute cap and handoff limits.
        liveSessionPredicate(new Date(), sessionTable),
        organizationId === null
          ? and(
              isNull(sessionTable.ssoProviderId),
              isNull(sessionTable.originConsentId),
            )
          : sessionScopeAllowsOrganization(organizationId),
      ),
    )
    .limit(1);
  return live !== undefined;
};

const hasGrantToken = async (
  tx: Transaction,
  { userId, grantId }: { userId: SafeId<"user">; grantId: string },
) => {
  const [earlier] = await tx
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        eq(oauthRefreshToken.authorizationCodeId, grantId),
      ),
    )
    .limit(1);
  return earlier !== undefined;
};

/**
 * Proof that a transaction holds the account's credential fence for a live
 * issuing session. Only `hold` creates one, so a credential can be written
 * only by code that took the fence first.
 */
export class CredentialIssuanceFence {
  readonly tx: Transaction;
  readonly userId: SafeId<"user">;

  private constructor(tx: Transaction, userId: SafeId<"user">) {
    this.tx = tx;
    this.userId = userId;
  }

  /** The fence, or null when the issuing session is not live under it. */
  static async hold(
    tx: Transaction,
    {
      userId,
      sessionId,
      organizationId,
    }: HoldLiveSessionCredentialFenceOptions & {
      organizationId: SafeId<"organization">;
    },
  ): Promise<CredentialIssuanceFence | null> {
    if (sessionId === null) {
      return null;
    }
    await shareAccountRow(tx, userId);
    return (await isSessionLive(tx, { userId, sessionId, organizationId }))
      ? new CredentialIssuanceFence(tx, userId)
      : null;
  }

  /**
   * The fence for a token a provider grant issues: the grant's session is
   * live, or an earlier token of the same grant survives. Account-wide
   * revocation deletes both under this fence, so a refresh that rotated before
   * a reset cannot insert its successor after it. An organization-scoped
   * token also needs the membership, held against removal, which deletes the
   * membership before the organization's tokens.
   */
  static async holdForGrant(
    tx: Transaction,
    {
      userId,
      sessionId,
      grantId,
      organizationId,
    }: HoldGrantCredentialFenceOptions,
  ): Promise<CredentialIssuanceFence | null> {
    if (sessionId === null && grantId === null) {
      return null;
    }
    await shareAccountRow(tx, userId);
    const authorized =
      (sessionId !== null &&
        (await isSessionLive(tx, { userId, sessionId, organizationId }))) ||
      (grantId !== null && (await hasGrantToken(tx, { userId, grantId })));
    if (!authorized) {
      return null;
    }
    if (organizationId !== null) {
      // The member row, keyed by person and organization.
      const membership = await withAggregateLock({
        aggregate: "desktopMembership",
        id: { organizationId, userId },
        mode: "key share",
        tx,
      });
      if (membership.status === "missing") {
        return null;
      }
    }
    return new CredentialIssuanceFence(tx, userId);
  }
}

/**
 * Better Auth's pending second-factor sign-in: a `2fa-<random>` verification
 * row whose value is the user id, with its attempt counter under
 * `2fa-attempts-<identifier>`. Completing the challenge creates a session.
 */
const PENDING_TWO_FACTOR_PREFIX = "2fa-";
const PENDING_TWO_FACTOR_ATTEMPTS_PREFIX = "2fa-attempts-";

/** Whether a verification identifier is a pending second-factor sign-in. */
export const isPendingTwoFactorSignIn = (identifier: string): boolean =>
  identifier.startsWith(PENDING_TWO_FACTOR_PREFIX) &&
  !identifier.startsWith(PENDING_TWO_FACTOR_ATTEMPTS_PREFIX);

/**
 * Where a pending second-factor sign-in records the linked account its first
 * factor authenticated through, so completing it is held to that account.
 */
export const secondFactorProviderIdentifier = (grantIdentifier: string) =>
  `second-factor-provider-${grantIdentifier}`;

/**
 * Removes every second-factor challenge a user's earlier first-factor sign-in
 * left pending, so finishing one cannot create a session after recovery.
 */
const revokeAllUserPendingTwoFactorSignIns = async (
  tx: Pick<Transaction, "select" | "delete">,
  userId: SafeId<"user">,
): Promise<void> => {
  const pending = await tx
    .select({ identifier: verification.identifier })
    .from(verification)
    .where(
      and(
        sql`starts_with(${verification.identifier}, ${PENDING_TWO_FACTOR_PREFIX})`,
        sql`not starts_with(${verification.identifier}, ${PENDING_TWO_FACTOR_ATTEMPTS_PREFIX})`,
        eq(verification.value, userId),
      ),
    );
  if (pending.length === 0) {
    return;
  }
  const identifiers = pending.flatMap(({ identifier }) => [
    identifier,
    `${PENDING_TWO_FACTOR_ATTEMPTS_PREFIX}${identifier}`,
    secondFactorProviderIdentifier(identifier),
  ]);
  // audit: skip - the enclosing account recovery records revocation
  await tx
    .delete(verification)
    .where(inArray(verification.identifier, identifiers));
};

type ProviderAccountRevocation = {
  userId: SafeId<"user">;
  /** The provider whose own sign-in confirmed the address, if one did. */
  keepProviderId: string | undefined;
};

/**
 * Disconnects every sign-in identity of an account except the provider that
 * confirmed its address. A password is not an identity and stays.
 */
export const revokeUserProviderAccounts = async (
  tx: Transaction,
  { userId, keepProviderId }: ProviderAccountRevocation,
): Promise<void> => {
  const removed = await tx
    .delete(accountTable)
    .where(
      and(
        eq(accountTable.userId, userId),
        ne(accountTable.providerId, AUTH_CREDENTIAL_PROVIDER_ID),
        keepProviderId === undefined
          ? undefined
          : ne(accountTable.providerId, keepProviderId),
      ),
    )
    .returning({ id: accountTable.id });
  if (removed.length === 0) {
    return;
  }
  await createBackgroundAuditRecorder({ account: { userId } })(
    tx,
    removed.map(({ id }) => ({
      type: "account.sign_in_method.disconnected",
      resourceId: id,
    })),
  );
};

/** Ends every session and durable credential an account holds before recovery. */
export const revokeAllUserDurableCredentials = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  await lockAccountRow(tx, userId);
  await revokeAllUserPendingTwoFactorSignIns(tx, userId);
  await revokeAllUserSessions(tx, userId);
  await revokeAllUserApiKeys(tx, userId);
  await revokeAllUserOAuthTokens(tx, userId);
};
