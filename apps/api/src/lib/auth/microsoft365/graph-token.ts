import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { sharepointConnections } from "@/api/db/schema";
import type { SharepointConnectionStatus } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  capabilityEnabled,
  consentedScopes,
  delegatedScopes,
  grantedCapabilities,
  scopeSet,
  SHAREPOINT_POLICY_COLUMNS,
} from "@/api/lib/auth/microsoft365/capabilities";
import {
  decryptSharepointSecret,
  encryptSharepointSecret,
} from "@/api/lib/auth/microsoft365/crypto";
import {
  getSharepointOAuthConfig,
  refreshSharepointAccessToken,
  tokenExpiresAt,
} from "@/api/lib/auth/microsoft365/graph-oauth";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import {
  lockSharepointPolicy,
  readLockedSharepointPolicy,
} from "@/api/lib/db/sharepoint-policy-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AccessToken } from "@/api/lib/secret-brands";

// Refresh before Graph can observe expiry mid-request.
const TOKEN_EXPIRY_BUFFER_MS = 60_000;

/** Whether a token that ends at `expiresAt` may end before its request does. */
export const expiresSoon = (expiresAt: Date): boolean =>
  expiresAt.getTime() - Temporal.Now.instant().epochMilliseconds <=
  TOKEN_EXPIRY_BUFFER_MS;

const TOKEN_COLLABORATORS = {
  getSharepointOAuthConfig,
  refreshAccessToken: refreshSharepointAccessToken,
};

const CAPABILITY_REFUSAL = {
  missing: {
    message: "Microsoft capability missing",
    writeHint:
      "Reconnect the Microsoft account in stella's SharePoint settings and grant file write access.",
  },
  disabled: {
    message: "Microsoft capability is not enabled",
    writeHint:
      "Ask an organization administrator to allow SharePoint file writes.",
  },
} as const;

/**
 * A token that cannot carry `capability`: the member has not granted it, or
 * the organization has it turned off. A refused file write names its code
 * and the step that allows it.
 */
const capabilityRefused = (
  capability: Microsoft365Capability,
  reason: keyof typeof CAPABILITY_REFUSAL,
): HandlerError<403> => {
  const { message, writeHint } = CAPABILITY_REFUSAL[reason];
  return capability === "files.readwrite"
    ? new HandlerError({
        status: 403,
        code: SHAREPOINT_REFUSAL_CODE.writeNotGranted,
        message,
        hint: writeHint,
      })
    : new HandlerError({ status: 403, message });
};

/** Columns `ensureSharepointAccessToken` needs from a connection row. */
export type SharepointConnectionTokens = {
  id: SafeId<"sharepointConnection">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  accessTokenEncrypted: Buffer;
  accessTokenIv: Buffer;
  refreshTokenEncrypted: Buffer | null;
  refreshTokenIv: Buffer | null;
  expiresAt: Date | null;
  status: SharepointConnectionStatus;
  scope: string | null;
};

const connectionChangedError = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "SharePoint connection changed while the request ran",
    hint: "Try again.",
    retryable: true,
  });

const reconnectRequiredError = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
    message: "SharePoint connection must be reconnected",
    hint: "Reconnect the Microsoft account in stella's SharePoint settings.",
  });

/**
 * Whether a refused token asks the member to reconnect. Read from the code:
 * a connection that changed while the request ran is a 409 too, and works on
 * the next try.
 */
export const isReconnectRequired = (error: unknown) =>
  HandlerError.is(error) &&
  error.code === SHAREPOINT_REFUSAL_CODE.reconnectRequired;

/**
 * Flags the connection for reconnect, but only while it still holds the
 * access token of the snapshot that could not be renewed: a reconnect or
 * refresh that replaced the tokens in the meantime must not be undone by a
 * late failure of the old grant.
 */
const markReconnectRequired = async ({
  connection,
  safeDb,
  recordAuditEvent,
}: {
  connection: SharepointConnectionTokens;
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
}) =>
  await safeDb(
    async (tx) =>
      await transition({
        tx,
        spec: TRANSITIONS.sharepointConnections,
        id: connection.id,
        options: {
          from: ["connected"],
          to: "reconnect_required",
          fence: connection.accessTokenEncrypted,
          set: { updatedAt: new Date() },
        },
        recordTransitionAuditEvent: async (auditTx) => {
          await recordAuditEvent(auditTx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: connection.organizationId,
            workspaceId: null,
            metadata: {
              operation: "sharepoint_reconnect_required",
              connectionUserId: connection.userId,
            },
          });
        },
      }),
  );

/** A usable token and the ciphertext it is stored under, which names it. */
export type UsableSharepointToken = {
  accessToken: AccessToken;
  accessTokenEncrypted: Buffer;
  /** Null when Microsoft did not say. */
  expiresAt: Date | null;
};

/**
 * What one pass over a snapshot of the connection found: a usable token, or
 * that the stored row may no longer be the snapshot, because a simultaneous
 * refresh or reconnect replaced the grant or this pass flagged it.
 */
const TOKEN_PASS = { token: "token", stale: "stale" } as const;
type TokenPass =
  | { type: typeof TOKEN_PASS.token; token: UsableSharepointToken }
  | { type: typeof TOKEN_PASS.stale };

type TokenOptions = {
  connection: SharepointConnectionTokens;
  safeDb: SafeDb;
  capability: Microsoft365Capability;
  permit: ThirdPartyOutboundPermit;
  recordAuditEvent: AuditRecorder;
  /** A token Graph refused: the grant is renewed while it still stores it. */
  refused?: UsableSharepointToken | undefined;
  signal?: AbortSignal | undefined;
};

const refreshStoredSharepointAccessToken = async (
  {
    connection,
    safeDb,
    capability,
    permit,
    recordAuditEvent,
    requestedScope,
    signal,
  }: TokenOptions & { requestedScope: string },
  collaborators = TOKEN_COLLABORATORS,
): Promise<
  Result<TokenPass, HandlerError<403 | 409 | 500 | 502> | SafeDbError>
> =>
  await Result.gen(async function* () {
    if (!connection.refreshTokenEncrypted || !connection.refreshTokenIv) {
      yield* Result.await(
        markReconnectRequired({ connection, safeDb, recordAuditEvent }),
      );
      return Result.ok({ type: TOKEN_PASS.stale });
    }

    const config = collaborators.getSharepointOAuthConfig();
    if (Result.isError(config)) {
      return Result.err(config.error);
    }

    const refreshToken = yield* Result.await(
      decryptSharepointSecret({
        purpose: "sharepoint_refresh_token",
        ciphertext: connection.refreshTokenEncrypted,
        iv: connection.refreshTokenIv,
        organizationId: connection.organizationId,
        userId: connection.userId,
      }),
    );

    const refreshed = await collaborators.refreshAccessToken({
      clientId: config.value.clientId,
      clientSecret: config.value.clientSecret,
      permit,
      refreshToken,
      scope: requestedScope,
      signal,
      tenantId: config.value.tenantId,
    });

    if (Result.isError(refreshed)) {
      // Only Microsoft refusing the grant needs the member to reconnect; an
      // outage or throttling leaves the connection for a later try. The flag
      // is fenced on this snapshot's token, so a simultaneous refresh that
      // already stored a newer grant keeps it, and the caller reads it again.
      if (signal?.aborted || refreshed.error.status !== 409) {
        return Result.err(refreshed.error);
      }
      yield* Result.await(
        markReconnectRequired({ connection, safeDb, recordAuditEvent }),
      );
      return Result.ok({ type: TOKEN_PASS.stale });
    }

    const token = refreshed.value;
    const expiresAt = tokenExpiresAt(token);
    const encryptedAccess = await encryptSharepointSecret({
      purpose: "sharepoint_access_token",
      secret: token.access_token,
      organizationId: connection.organizationId,
      userId: connection.userId,
    });
    const encryptedRefresh = token.refresh_token
      ? await encryptSharepointSecret({
          purpose: "sharepoint_refresh_token",
          secret: token.refresh_token,
          organizationId: connection.organizationId,
          userId: connection.userId,
        })
      : null;

    const stored = yield* Result.await(
      safeDb(async (tx) => {
        // A refresh cannot overwrite a newer grant or return a token after
        // the connection was removed during the external Graph round trip.
        // Serialize with a selective policy change before storing any scope.
        const currentPolicy = await lockSharepointPolicy({
          tx,
          organizationId: connection.organizationId,
          recordAuditEvent,
        });
        const scope = consentedScopes({
          providerScope: token.scope,
          requestedScope,
          policy: currentPolicy,
        });
        const rows = await tx
          .update(sharepointConnections)
          .set({
            accessTokenEncrypted: encryptedAccess.ciphertext,
            accessTokenIv: encryptedAccess.iv,
            ...(encryptedRefresh
              ? {
                  refreshTokenEncrypted: encryptedRefresh.ciphertext,
                  refreshTokenIv: encryptedRefresh.iv,
                }
              : {}),
            tokenType: token.token_type ?? "Bearer",
            scope,
            expiresAt,
            lastUsedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(sharepointConnections.id, connection.id),
              eq(
                sharepointConnections.organizationId,
                connection.organizationId,
              ),
              eq(sharepointConnections.userId, connection.userId),
              eq(sharepointConnections.status, "connected"),
              eq(
                sharepointConnections.accessTokenEncrypted,
                connection.accessTokenEncrypted,
              ),
            ),
          )
          .returning({ id: sharepointConnections.id });
        if (
          rows.length > 0 &&
          JSON.stringify(scopeSet(connection.scope)) !==
            JSON.stringify(scopeSet(scope))
        ) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: connection.organizationId,
            workspaceId: null,
            metadata: {
              operation: "sharepoint_refresh_scope_change",
              connectionUserId: connection.userId,
              oldScopes: scopeSet(connection.scope),
              newScopes: scopeSet(scope),
              grantedCapabilities: grantedCapabilities(scope),
            },
          });
        }
        return {
          updated: rows.length > 0,
          capabilityGranted: grantedCapabilities(scope).includes(capability),
        };
      }),
    );
    if (!stored.updated) {
      return Result.ok({ type: TOKEN_PASS.stale });
    }
    if (!stored.capabilityGranted) {
      return Result.err(capabilityRefused(capability, "missing"));
    }

    // Re-decrypt what we just stored so the returned value is minted through
    // the single brand boundary, rather than casting the raw string here.
    const accessToken = yield* Result.await(
      decryptSharepointSecret({
        purpose: "sharepoint_access_token",
        ciphertext: encryptedAccess.ciphertext,
        iv: encryptedAccess.iv,
        organizationId: connection.organizationId,
        userId: connection.userId,
      }),
    );
    return Result.ok({
      type: TOKEN_PASS.token,
      token: {
        accessToken,
        accessTokenEncrypted: encryptedAccess.ciphertext,
        expiresAt,
      },
    });
  });

const acquireFromSnapshot = async (
  {
    connection,
    safeDb,
    capability,
    permit,
    recordAuditEvent,
    refused,
    signal,
  }: TokenOptions,
  collaborators: typeof TOKEN_COLLABORATORS,
): Promise<
  Result<TokenPass, HandlerError<403 | 409 | 500 | 502> | SafeDbError>
> =>
  await Result.gen(async function* () {
    if (connection.status !== "connected") {
      return Result.err(reconnectRequiredError());
    }
    if (connection.scope === null) {
      // Older rows lack evidence of the provider's grant. Keep their tokens
      // encrypted at rest, but require explicit consent before another read.
      yield* Result.await(
        markReconnectRequired({ connection, safeDb, recordAuditEvent }),
      );
      return Result.err(reconnectRequiredError());
    }
    if (!grantedCapabilities(connection.scope).includes(capability)) {
      return Result.err(capabilityRefused(capability, "missing"));
    }
    const policy = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: connection.organizationId } },
          columns: SHAREPOINT_POLICY_COLUMNS,
        }),
      ),
    );
    if (!capabilityEnabled(policy, capability)) {
      return Result.err(capabilityRefused(capability, "disabled"));
    }
    const requestedScope = delegatedScopes({
      requested: [],
      grantedScope: connection.scope,
      policy,
    });
    const stillValid =
      connection.expiresAt !== null &&
      !expiresSoon(connection.expiresAt) &&
      refused?.accessTokenEncrypted.equals(connection.accessTokenEncrypted) !==
        true;

    if (stillValid) {
      // A consent replacement can race the caller's connection read. Check
      // the current grant and ciphertext under the same settings-then-token
      // lock order as connect, refresh, and organization revocation.
      const admission = yield* Result.await(
        safeDb(async (tx) => {
          const currentPolicy = await readLockedSharepointPolicy({
            tx,
            organizationId: connection.organizationId,
            mode: "share",
          });
          if (!capabilityEnabled(currentPolicy, capability)) {
            return "denied" as const;
          }
          const lock = await withAggregateLock({
            aggregate: "sharepointConnection",
            id: {
              id: connection.id,
              organizationId: connection.organizationId,
            },
            mode: "share",
            tx,
          });
          if (lock.status === "missing") {
            return "stale" as const;
          }
          if (lock.status !== "locked") {
            return panic("Blocking SharePoint token acquisition returned busy");
          }
          const current = (
            await tx
              .select({
                accessTokenEncrypted:
                  sharepointConnections.accessTokenEncrypted,
                accessTokenIv: sharepointConnections.accessTokenIv,
                expiresAt: sharepointConnections.expiresAt,
                scope: sharepointConnections.scope,
                status: sharepointConnections.status,
              })
              .from(sharepointConnections)
              .where(
                and(
                  eq(sharepointConnections.id, connection.id),
                  eq(
                    sharepointConnections.organizationId,
                    connection.organizationId,
                  ),
                  eq(sharepointConnections.userId, connection.userId),
                ),
              )
              .limit(1)
          ).at(0);
          return current?.status === "connected" &&
            current.scope === connection.scope &&
            current.expiresAt?.getTime() === connection.expiresAt?.getTime() &&
            current.accessTokenEncrypted.equals(
              connection.accessTokenEncrypted,
            ) &&
            current.accessTokenIv.equals(connection.accessTokenIv)
            ? ("current" as const)
            : ("stale" as const);
        }),
      );
      if (admission === "denied") {
        return Result.err(capabilityRefused(capability, "disabled"));
      }
      if (admission === "stale") {
        return Result.ok({ type: TOKEN_PASS.stale });
      }
      const accessToken = yield* Result.await(
        decryptSharepointSecret({
          purpose: "sharepoint_access_token",
          ciphertext: connection.accessTokenEncrypted,
          iv: connection.accessTokenIv,
          organizationId: connection.organizationId,
          userId: connection.userId,
        }),
      );
      return Result.ok({
        type: TOKEN_PASS.token,
        token: {
          accessToken,
          accessTokenEncrypted: connection.accessTokenEncrypted,
          expiresAt: connection.expiresAt,
        },
      });
    }

    return await refreshStoredSharepointAccessToken(
      {
        connection,
        safeDb,
        capability,
        permit,
        recordAuditEvent,
        requestedScope,
        signal,
      },
      collaborators,
    );
  });

/**
 * The connection as stored now, if it still belongs to the snapshot's
 * organization and user. A plain read: the pass that follows admits its
 * token under the settings-then-token locks, as every pass does.
 */
const readCurrentConnection = async ({
  connection,
  safeDb,
}: Pick<TokenOptions, "connection" | "safeDb">): Promise<
  Result<SharepointConnectionTokens | undefined, SafeDbError>
> =>
  (
    await safeDb((tx) =>
      tx
        .select({
          accessTokenEncrypted: sharepointConnections.accessTokenEncrypted,
          accessTokenIv: sharepointConnections.accessTokenIv,
          refreshTokenEncrypted: sharepointConnections.refreshTokenEncrypted,
          refreshTokenIv: sharepointConnections.refreshTokenIv,
          expiresAt: sharepointConnections.expiresAt,
          status: sharepointConnections.status,
          scope: sharepointConnections.scope,
        })
        .from(sharepointConnections)
        .where(
          and(
            eq(sharepointConnections.id, connection.id),
            eq(sharepointConnections.organizationId, connection.organizationId),
            eq(sharepointConnections.userId, connection.userId),
          ),
        )
        .limit(1),
    )
  ).map((rows) => {
    const row = rows.at(0);
    return (
      row && {
        ...row,
        id: connection.id,
        organizationId: connection.organizationId,
        userId: connection.userId,
      }
    );
  });

/**
 * A token for `capability` from the member's stored grant. When a
 * simultaneous refresh or reconnect replaced the grant this request read (the
 * file picker and the background link check renew together), the request
 * goes on with the grant that won, under the same checks; it asks for a
 * reconnect only when the stored row is gone or flagged.
 */
export const acquireSharepointAccessToken = async (
  options: TokenOptions,
  collaborators = TOKEN_COLLABORATORS,
): Promise<
  Result<
    UsableSharepointToken,
    HandlerError<403 | 409 | 500 | 502> | SafeDbError
  >
> =>
  await Result.gen(async function* () {
    const first = yield* Result.await(
      acquireFromSnapshot(options, collaborators),
    );
    if (first.type === TOKEN_PASS.token) {
      return Result.ok(first.token);
    }

    const current = yield* Result.await(readCurrentConnection(options));
    if (current?.status !== "connected") {
      return Result.err(reconnectRequiredError());
    }
    const retry = yield* Result.await(
      acquireFromSnapshot({ ...options, connection: current }, collaborators),
    );
    if (retry.type === TOKEN_PASS.token) {
      return Result.ok(retry.token);
    }

    // A second stale result can mean a revoked grant or another winning
    // refresh. Distinguish them without starting a third Microsoft request.
    const latest = yield* Result.await(readCurrentConnection(options));
    return Result.err(
      latest?.status === "connected"
        ? connectionChangedError()
        : reconnectRequiredError(),
    );
  });

export const ensureSharepointAccessToken = async (
  options: TokenOptions,
  collaborators = TOKEN_COLLABORATORS,
): Promise<
  Result<AccessToken, HandlerError<403 | 409 | 500 | 502> | SafeDbError>
> =>
  (await acquireSharepointAccessToken(options, collaborators)).map(
    ({ accessToken }) => accessToken,
  );
