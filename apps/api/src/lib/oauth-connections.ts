import { Result } from "better-result";
import { and, arrayContains, arrayOverlaps, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  ACCOUNT_CAPABILITY_SCOPES,
  isAccountScope,
} from "@stll/api-contract/oauth-consent-scopes";

import {
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  organization,
  session,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { oauthGrantRevocations } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { revokeOAuthClientAuthArtifacts } from "@/api/lib/auth-artifacts";
import { ACCESS_TOKEN_EXPIRES_IN_SECONDS } from "@/api/lib/auth/access-token-lifetime";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { hasCompanyHistory } from "@/api/lib/db/sso-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

/**
 * Per /conventions-security ("Handlers must not import the root db
 * module"): `oauth_consent`, `oauth_client`, `oauth_access_token`, and
 * `oauth_refresh_token` all deny RLS-scoped access entirely (see
 * `denyStellaAccessPolicies` in `db/rls.ts`), so every query here runs on
 * `rootDb` and manually scopes to the caller's `userId`. Handlers only ever
 * reach this module through the narrow helpers below, never `rootDb`
 * directly.
 */

type FindOAuthGrantIdentityOptions = {
  clientId: string;
  userId: string;
  referenceId: string;
};

const grantedThroughCompany = ({
  sessionId,
  userId,
}: {
  sessionId: string | undefined;
  userId: SafeId<"user">;
}) =>
  sessionId === undefined
    ? sql<boolean>`false`
    : sql<boolean>`exists (select 1 from ${session}
    where ${session.id} = ${sessionId} and ${session.userId} = ${userId}
    and ${session.ssoProviderId} is not null)`;

/** Resolves the consent identity bound to the provider's user and organization. */
export const findOAuthGrantIdentity = async ({
  clientId,
  userId,
  referenceId,
  sessionId,
}: FindOAuthGrantIdentityOptions & { sessionId: string | undefined }) =>
  await rootDb
    .select({
      id: oauthConsent.id,
      company: grantedThroughCompany({
        sessionId,
        userId: brandPersistedUserId(userId),
      }),
    })
    .from(oauthConsent)
    .where(
      and(
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, referenceId),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));

export type HeldOAuthGrant = { id: string; scopes: string[] };

/** What the person already granted the app in the session's organization. */
export const readHeldOAuthGrant = async ({
  clientId,
  session: { activeOrganizationId, userId },
}: {
  clientId: string;
  session: { activeOrganizationId?: string | null | undefined; userId: string };
}): Promise<HeldOAuthGrant | null> => {
  if (!activeOrganizationId) {
    return null;
  }
  const rows = await rootDb
    .select({ id: oauthConsent.id, scopes: oauthConsent.scopes })
    .from(oauthConsent)
    .where(
      and(
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, activeOrganizationId),
      ),
    )
    .limit(1);
  return rows.at(0) ?? null;
};

/** Whether every one of the scopes is among those the person granted. */
export const isCoveredBy = (
  scopes: readonly string[],
  granted: readonly string[],
) => {
  const held = new Set(granted);
  return scopes.every((scope) => held.has(scope));
};

/** What the person grants the app now, and whether the app needs no consent. */
export const readOAuthCodeGrant = async ({
  clientId,
  referenceId,
  userId,
}: FindOAuthGrantIdentityOptions): Promise<{
  granted: string[] | null;
  skipConsent: boolean;
}> => {
  const client = await rootDb
    .select({
      granted: oauthConsent.scopes,
      skipConsent: oauthClient.skipConsent,
    })
    .from(oauthClient)
    .leftJoin(
      oauthConsent,
      and(
        eq(oauthConsent.clientId, oauthClient.clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, referenceId),
      ),
    )
    .where(eq(oauthClient.clientId, clientId))
    .limit(1)
    .then((rows) => rows.at(0));
  return {
    granted: client?.granted ?? null,
    skipConsent: client?.skipConsent === true,
  };
};

/**
 * Records the session a grant was just authorized from, so a token refreshed
 * after that session expired is still decided by the session that granted it.
 * Returns the grant's identity, as {@link findOAuthGrantIdentity} would.
 */
export const recordOAuthGrantingSession = async ({
  clientId,
  userId,
  referenceId,
  sessionId,
  requiredScopes,
}: FindOAuthGrantIdentityOptions & {
  sessionId: string;
  requiredScopes: readonly string[];
}) =>
  // audit: skip - grant provenance: records which session authorized the app grant for later token decisions; the grant and every refusal are audited by their owners.
  await rootDb
    .update(oauthConsent)
    .set({ grantingSessionId: sessionId })
    .where(
      and(
        requiredScopes.length > 0
          ? arrayContains(oauthConsent.scopes, [...requiredScopes])
          : undefined,
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, referenceId),
      ),
    )
    .returning({
      id: oauthConsent.id,
      scopes: oauthConsent.scopes,
      company: grantedThroughCompany({
        sessionId,
        userId: brandPersistedUserId(userId),
      }),
    })
    .then((rows) => rows.at(0));

type OAuthConnectionRow = {
  redirectUris: string[];
  clientDiscoveryId: string | null;
  id: string;
  clientId: string;
  clientName: string | null;
  clientIcon: string | null;
  clientUri: string | null;
  scopes: string[];
  createdAt: Date;
  referenceId: string | null;
  organizationName: string | null;
};

/**
 * Lists the session user's authorized OAuth clients ("connected apps") in
 * one round-trip: joins `oauth_consent` with `oauth_client` for display
 * data and left-joins `organization` to resolve `referenceId` (the
 * organization a grant is scoped to, when present) to a name.
 */
export const listOAuthConnectionsForUser = async (
  userId: SafeId<"user">,
): Promise<Result<OAuthConnectionRow[], HandlerError>> =>
  await Result.tryPromise({
    try: async () =>
      await rootDb
        .select({
          id: oauthConsent.id,
          clientId: oauthConsent.clientId,
          clientName: oauthClient.name,
          redirectUris: oauthClient.redirectUris,
          clientDiscoveryId: oauthClient.clientDiscoveryId,
          clientIcon: oauthClient.icon,
          clientUri: oauthClient.uri,
          scopes: oauthConsent.scopes,
          createdAt: oauthConsent.createdAt,
          referenceId: oauthConsent.referenceId,
          organizationName: organization.name,
        })
        .from(oauthConsent)
        .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
        .leftJoin(organization, eq(organization.id, oauthConsent.referenceId))
        .where(eq(oauthConsent.userId, userId))
        // Newest grants first so the cap always keeps the most recent
        // connections visible; exceeding it is pathological (every row
        // requires an explicit user consent), so no pagination envelope.
        .orderBy(desc(oauthConsent.createdAt))
        .limit(LIMITS.oauthConnectionsPageSizeMax),
    catch: (err) =>
      new HandlerError({
        status: 500,
        message: "Database query failed",
        cause: err,
      }),
  });

type OAuthGrant = typeof oauthConsent.$inferSelect;

type EndOAuthGrantOptions = {
  /** Which of the user's grants ends. */
  grant: SQL | undefined;
  recordGrantAuditEvent: (tx: Transaction, ended: OAuthGrant) => Promise<void>;
  /** Whether the same permissions are granted again under a new identity. */
  successor: "none" | "renewed";
  userId: SafeId<"user">;
};

/**
 * Ends one of the user's grants in a single transaction: the consent row, the
 * tokens stored under it, and through the revocation the signed access tokens
 * that still name it. Returns `null` when the user has no such grant.
 */
const endOAuthGrant = async (
  tx: Transaction,
  { grant, recordGrantAuditEvent, successor, userId }: EndOAuthGrantOptions,
): Promise<OAuthGrant | null> => {
  const deleted = await tx
    .delete(oauthConsent)
    .where(and(eq(oauthConsent.userId, userId), grant))
    .returning();
  const ended = deleted.at(0);
  if (ended === undefined) {
    return null;
  }
  const { clientId, id, referenceId } = ended;
  await revokeOAuthClientAuthArtifacts(tx, { userId, clientId, referenceId });

  const revokedAt = new Date();
  await tx
    .delete(oauthGrantRevocations)
    .where(
      and(
        eq(oauthGrantRevocations.userId, userId),
        sql`${oauthGrantRevocations.revokedAt} < CURRENT_TIMESTAMP - ${ACCESS_TOKEN_EXPIRES_IN_SECONDS} * INTERVAL '1 second'`,
      ),
    );
  if (referenceId) {
    await tx
      .insert(oauthGrantRevocations)
      .values({
        organizationId: referenceId,
        userId,
        oauthClientId: clientId,
        grantId: id,
        revokedAt,
      })
      .onConflictDoNothing({
        target: [
          oauthGrantRevocations.organizationId,
          oauthGrantRevocations.userId,
          oauthGrantRevocations.oauthClientId,
          oauthGrantRevocations.grantId,
        ],
      });
  }

  if (successor === "renewed") {
    await tx
      .insert(oauthConsent)
      .values({ ...ended, id: Bun.randomUUIDv7(), grantingSessionId: null });
  }
  await recordGrantAuditEvent(tx, ended);
  return ended;
};

/**
 * Whether a token of the app reaches one of the scopes. An earlier release
 * could store an answer narrower than the tokens issued before it.
 */
const hasRefreshTokenReaching = async (
  tx: Transaction,
  {
    clientId,
    referenceId,
    scopes,
    userId,
  }: FindOAuthGrantIdentityOptions & { scopes: string[] },
): Promise<boolean> => {
  if (scopes.length === 0) {
    return false;
  }
  const reaching = await tx
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        eq(oauthRefreshToken.clientId, clientId),
        eq(oauthRefreshToken.referenceId, referenceId),
        arrayOverlaps(oauthRefreshToken.scopes, scopes),
      ),
    )
    .limit(1);
  return reaching.length > 0;
};

type SettleAnsweredOAuthGrantOptions = {
  independent: boolean;
  clientId: string;
  /** What the app asked for and the person left off. */
  declinedScopes: readonly string[];
  /** What the app held before the answer. */
  held: HeldOAuthGrant | null;
  /** What the answer grants, as the provider stored it. */
  keptScopes: string[];
  referenceId: SafeId<"organization">;
  request: Request;
  userId: SafeId<"user">;
};

/**
 * Settles what the app has after an answer. The provider keeps one consent
 * row per app and organization, writes each answer over it and leaves the
 * tokens of earlier ones alive.
 *
 * Declining something the app had makes the answer the whole of what it has:
 * the row is replaced under a new identity and everything issued under the
 * old one ends. The code just issued names no grant; it becomes a token of
 * the new one. Any other answer ends nothing, so the row goes on naming what
 * the app still has beside what it asked for this time.
 */
const settleAnsweredOAuthGrant = async (
  tx: Transaction,
  {
    clientId,
    declinedScopes,
    independent,
    held,
    keptScopes,
    referenceId,
    request,
    userId,
  }: SettleAnsweredOAuthGrantOptions,
) => {
  const declined = new Set(declinedScopes);
  // An answer the provider did not store changes nothing, such as one it sent
  // back to sign in again first.
  const answered = and(
    eq(oauthConsent.clientId, clientId),
    eq(oauthConsent.userId, userId),
    eq(oauthConsent.referenceId, referenceId),
    eq(oauthConsent.scopes, keptScopes),
  );
  // Only an explicit independent answer can certify account permissions.
  // Read before stamping: a prior unproven grant with company history needs
  // a new identity so its earlier credentials do not inherit this approval.
  const approve = independent && keptScopes.some(isAccountScope);
  const rotate =
    approve &&
    held !== null &&
    (held.scopes.some(isAccountScope) ||
      (await hasRefreshTokenReaching(tx, {
        clientId,
        referenceId,
        userId,
        scopes: [...ACCOUNT_CAPABILITY_SCOPES],
      }))) &&
    (
      await tx
        .select({
          rotate: sql<boolean>`(${oauthConsent.independentAt} is null and ${hasCompanyHistory({ userId })})`,
        })
        .from(oauthConsent)
        .where(and(eq(oauthConsent.id, held.id), answered))
        .limit(1)
    ).at(0)?.rotate;
  const endsAccess =
    rotate ||
    held?.scopes.some((scope) => declined.has(scope)) ||
    (await hasRefreshTokenReaching(tx, {
      clientId,
      referenceId,
      scopes: [...declined],
      userId,
    }));
  const recordAuditEvent = createAuditRecorder({
    organizationId: referenceId,
    request,
    server: null,
    userId,
    workspaceId: null,
  });
  const update = {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
    resourceId: clientId,
  } as const;
  if (approve) {
    const [approved] = await tx
      .update(oauthConsent)
      .set({ independentAt: sql`CURRENT_TIMESTAMP` })
      .where(answered)
      .returning({ id: oauthConsent.id });
    if (approved) {
      await recordAuditEvent(tx, update);
    }
  }
  if (!endsAccess) {
    // Keep earlier devices' grants, but never offer their account permissions
    // as part of the current organization-only approval.
    if (held === null) {
      return;
    }
    const previous = held.scopes.filter(
      (scope) => independent || !isAccountScope(scope),
    );
    if (!isCoveredBy(previous, keptScopes)) {
      const [updated] = await tx
        .update(oauthConsent)
        .set({ scopes: [...new Set([...keptScopes, ...previous])] })
        .where(
          and(
            // Not one granted anew after a disconnect in between.
            eq(oauthConsent.id, held.id),
            eq(oauthConsent.userId, userId),
            answered,
          ),
        )
        .returning({ id: oauthConsent.id });
      if (updated) {
        await recordAuditEvent(tx, update);
      }
    }
    return;
  }
  await endOAuthGrant(tx, {
    grant: answered,
    recordGrantAuditEvent: async (auditTx) => {
      await recordAuditEvent(auditTx, update);
    },
    successor: "renewed",
    userId,
  });
};

/** Own the consent row, any token changes and their audit as one grant write. */
export const writeAnsweredOAuthGrant = async <T>(
  answer: SettleAnsweredOAuthGrantOptions,
  writeConsent: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await withAggregateTransaction(rootDb, async (tx) => {
    const stored = await writeConsent(tx);
    await settleAnsweredOAuthGrant(tx, answer);
    return stored;
  });

export type DisconnectedOAuthConnection = {
  id: string;
};

/**
 * Disconnects one OAuth grant. The better-auth `delete-consent` endpoint
 * only removes the consent row and leaves any issued refresh token valid
 * for up to 30 days, so this instead runs a single transaction that:
 *  1. deletes the `oauth_consent` row, scoped to `id` AND `userId` (a
 *     consent owned by another user is invisible, returns `null`);
 *  2. revokes every `oauth_access_token` and `oauth_refresh_token` issued
 *     to that client for that user, further scoped by `referenceId` when
 *     the consent had one (an org-scoped grant only revokes that org's
 *     tokens).
 *
 * Returns `null` when no matching consent exists for this user (the
 * handler turns that into a 404 without revealing whether the id belongs
 * to someone else).
 */
type DisconnectOAuthConnectionOptions = {
  consentId: string;
  request: Request;
  userId: SafeId<"user">;
};

export const disconnectOAuthConnectionForUser = async ({
  consentId,
  request,
  userId,
}: DisconnectOAuthConnectionOptions): Promise<
  Result<DisconnectedOAuthConnection | null, HandlerError>
> =>
  await Result.tryPromise({
    try: async () => {
      const ended = await withAggregateTransaction(
        rootDb,
        async (transaction) =>
          await endOAuthGrant(transaction, {
            grant: eq(oauthConsent.id, consentId),
            recordGrantAuditEvent: async (tx, { clientId, referenceId }) => {
              if (referenceId) {
                await createAuditRecorder({
                  organizationId: brandPersistedOrganizationId(referenceId),
                  request,
                  server: null,
                  userId,
                  workspaceId: null,
                })(tx, {
                  action: AUDIT_ACTION.DELETE,
                  resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
                  resourceId: clientId,
                });
                return;
              }
              await createAuditRecorder({
                account: { userId },
                request,
                server: null,
              })(tx, {
                type: "account.oauth_connection.disconnected",
                resourceId: clientId,
              });
            },
            successor: "none",
            userId,
          }),
      );
      return ended === null ? null : { id: ended.id };
    },
    catch: (err) =>
      new HandlerError({
        status: 500,
        message: "Database operation failed",
        cause: err,
      }),
  });
