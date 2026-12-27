import { Result } from "better-result";
import { and, arrayContained, desc, eq, not, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  organization,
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
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";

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

/** Resolves the consent identity bound to the provider's user and organization. */
export const findOAuthGrantIdentity = async ({
  clientId,
  userId,
  referenceId,
}: FindOAuthGrantIdentityOptions) =>
  await rootDb
    .select({ id: oauthConsent.id })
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

/** What the person already granted the app in the session's organization. */
export const readHeldOAuthScopes = async ({
  clientId,
  session: { activeOrganizationId, userId },
}: {
  clientId: string;
  session: { activeOrganizationId?: string | null | undefined; userId: string };
}): Promise<string[]> => {
  if (!activeOrganizationId) {
    return [];
  }
  const rows = await rootDb
    .select({ scopes: oauthConsent.scopes })
    .from(oauthConsent)
    .where(
      and(
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, activeOrganizationId),
      ),
    )
    .limit(1);
  return rows.at(0)?.scopes ?? [];
};

/** Whether every one of the scopes is among those the person granted. */
const isCoveredBy = (scopes: readonly string[], granted: readonly string[]) => {
  const held = new Set(granted);
  return scopes.every((scope) => held.has(scope));
};

/**
 * Whether the person still grants the app everything an authorization code
 * reaches. stella's own agent clients skip consent and store none.
 */
export const isOAuthCodeCovered = async ({
  clientId,
  referenceId,
  scopes,
  userId,
}: FindOAuthGrantIdentityOptions & {
  scopes: readonly string[];
}): Promise<boolean> => {
  const rows = await rootDb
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
    .where(eq(oauthClient.clientId, clientId));
  return rows.some(
    ({ granted, skipConsent }) =>
      skipConsent === true ||
      (granted !== null && isCoveredBy(scopes, granted)),
  );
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
}: FindOAuthGrantIdentityOptions & { sessionId: string }) =>
  // audit: skip - grant provenance: records which session authorized the app grant for later token decisions; the grant and every refusal are audited by their owners.
  await rootDb
    .update(oauthConsent)
    .set({ grantingSessionId: sessionId })
    .where(
      and(
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.referenceId, referenceId),
      ),
    )
    .returning({ id: oauthConsent.id })
    .then((rows) => rows.at(0));

export type OAuthConnectionSummary = {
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
): Promise<Result<OAuthConnectionSummary[], HandlerError>> =>
  await Result.tryPromise({
    try: async () =>
      await rootDb
        .select({
          id: oauthConsent.id,
          clientId: oauthConsent.clientId,
          clientName: oauthClient.name,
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
const endOAuthGrant = async ({
  grant,
  recordGrantAuditEvent,
  successor,
  userId,
}: EndOAuthGrantOptions): Promise<OAuthGrant | null> =>
  await withAggregateTransaction(rootDb, async (tx) => {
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
  });

type ReplaceNarrowedOAuthGrantOptions = {
  clientId: string;
  /** What the app held before the answer; null when that is not known. */
  heldScopes: readonly string[] | null;
  keptScopes: string[];
  referenceId: SafeId<"organization">;
  request: Request;
  userId: SafeId<"user">;
};

/**
 * Makes a narrowed answer the whole of what the app has. The provider keeps
 * one consent row per app and organization and leaves the tokens of an
 * earlier, wider answer alive, so the row is replaced under a new identity and
 * everything issued under the old one ends. The code just issued names no
 * grant; it becomes a token of the new one. An answer that takes nothing away
 * ends nothing: the app's other sign-ins go on.
 */
export const replaceNarrowedOAuthGrant = async ({
  clientId,
  heldScopes,
  keptScopes,
  referenceId,
  request,
  userId,
}: ReplaceNarrowedOAuthGrantOptions) => {
  if (heldScopes !== null && isCoveredBy(heldScopes, keptScopes)) {
    // The stored answer can be narrower than a token issued before it.
    const wider = await rootDb
      .select({ id: oauthRefreshToken.id })
      .from(oauthRefreshToken)
      .where(
        and(
          eq(oauthRefreshToken.userId, userId),
          eq(oauthRefreshToken.clientId, clientId),
          eq(oauthRefreshToken.referenceId, referenceId),
          not(arrayContained(oauthRefreshToken.scopes, keptScopes)),
        ),
      )
      .limit(1);
    if (wider.length === 0) {
      return;
    }
  }
  await endOAuthGrant({
    grant: and(
      eq(oauthConsent.clientId, clientId),
      eq(oauthConsent.referenceId, referenceId),
      // Nothing ends for an answer the provider did not store, such as one it
      // sent back to sign in again first.
      eq(oauthConsent.scopes, keptScopes),
    ),
    recordGrantAuditEvent: async (tx) => {
      await createAuditRecorder({
        organizationId: referenceId,
        request,
        server: null,
        userId,
        workspaceId: null,
      })(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
        resourceId: clientId,
      });
    },
    successor: "renewed",
    userId,
  });
};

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
      const ended = await endOAuthGrant({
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
      });
      return ended === null ? null : { id: ended.id };
    },
    catch: (err) =>
      new HandlerError({
        status: 500,
        message: "Database operation failed",
        cause: err,
      }),
  });
