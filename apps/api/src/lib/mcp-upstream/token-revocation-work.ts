import { panic, Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import { MCP_RESPONSE_DISPOSITION, mcpUserConnections } from "@/api/db/schema";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import {
  defineOwedWork,
  limitDeletedAccountRevocations,
  type OwedWorkPayload,
  oweWork,
  startOwedWork,
} from "@/api/lib/idempotency/owed-work";
import {
  DELETED_MCP_CONNECTION_CREDENTIAL_FIELDS,
  type DeletedMcpConnectionCredentials,
  revocableMcpConnectionFromDeleted,
} from "@/api/lib/mcp-upstream/connections";
import { revokeMcpConnectionTokens } from "@/api/lib/mcp-upstream/revocation";
import { createRootSafeDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

type Payload = OwedWorkPayload<"mcp_token_revocation">;

const toText = (bytes: Buffer | null) => bytes?.toString("base64") ?? null;
const toBytes = (text: string | null) =>
  text === null ? null : Buffer.from(text, "base64");

/**
 * The tokens a removed connection leaves at the provider, still encrypted;
 * null when it holds none a provider could take back.
 */
export const revocationPayload = (
  deleted: DeletedMcpConnectionCredentials,
  userId: SafeId<"user">,
): Payload | null => {
  if (
    deleted.responseDisposition !== MCP_RESPONSE_DISPOSITION.normal ||
    deleted.accessTokenEncrypted === null
  ) {
    return null;
  }
  return {
    userId,
    connectionId: deleted.userConnectionId,
    connectorId: deleted.connectorId,
    accessTokenEncrypted: toText(deleted.accessTokenEncrypted),
    accessTokenIv: toText(deleted.accessTokenIv),
    refreshTokenEncrypted: toText(deleted.refreshTokenEncrypted),
    refreshTokenIv: toText(deleted.refreshTokenIv),
    resourceUrl: deleted.oauthResourceUrl,
    authorizationServerUrl: deleted.oauthAuthorizationServerUrl,
  };
};

const deletedConnection = (
  payload: Payload,
): DeletedMcpConnectionCredentials => ({
  // Any other disposition owes no revocation (`revocationPayload`).
  responseDisposition: MCP_RESPONSE_DISPOSITION.normal,
  userConnectionId: payload.connectionId,
  connectorId: payload.connectorId,
  accessTokenEncrypted: toBytes(payload.accessTokenEncrypted),
  accessTokenIv: toBytes(payload.accessTokenIv),
  refreshTokenEncrypted: toBytes(payload.refreshTokenEncrypted),
  refreshTokenIv: toBytes(payload.refreshTokenIv),
  staticTokenEncrypted: null,
  staticTokenIv: null,
  expiresAt: null,
  oauthResourceUrl: payload.resourceUrl,
  oauthAuthorizationServerUrl: payload.authorizationServerUrl,
});

class TokenRevocationError extends TaggedError("TokenRevocationError")<{
  message: string;
  cause: unknown;
}> {}

const defaultDependencies = {
  createRootSafeDb,
  revocableMcpConnectionFromDeleted,
  revokeMcpConnectionTokens,
};
export type TokenRevocationDependencies = typeof defaultDependencies;

/**
 * Asks the provider to revoke a removed connection's tokens. Asking again for
 * a token it already revoked is answered as revoked (RFC 7009, 2.2).
 */
export const createTokenRevocationWork = (
  dependencies: TokenRevocationDependencies = defaultDependencies,
) =>
  defineOwedWork("mcp_token_revocation", async (owed) => {
    const { payload } = owed;
    const { userId } = payload;
    const resolved = await dependencies.revocableMcpConnectionFromDeleted({
      deleted: deletedConnection(payload),
      organizationId: owed.organizationId,
      safeDb: dependencies.createRootSafeDb({
        organizationId: owed.organizationId,
        userId,
        workspaceIds: [],
      }),
    });
    if (Result.isError(resolved)) {
      return resolved;
    }
    if (resolved.value === null) {
      return Result.ok();
    }
    const outcome = await dependencies.revokeMcpConnectionTokens({
      connection: resolved.value,
      organizationId: owed.organizationId,
      permit: grantThirdPartyOutboundPermit(),
      userId,
    });
    switch (outcome.type) {
      case "skipped":
        return Result.ok();
      case "discovery_failed":
        return Result.err(
          new TokenRevocationError({
            message: "The provider's metadata could not be read",
            cause: outcome.error,
          }),
        );
      case "attempted": {
        const [failure] = outcome.failed;
        return failure === undefined
          ? Result.ok()
          : Result.err(
              new TokenRevocationError({
                message: `The provider did not revoke the ${failure.tokenType}`,
                cause: failure.error,
              }),
            );
      }
      default:
        outcome satisfies never;
        return panic("Unhandled token revocation outcome");
    }
  });

export const tokenRevocationWork = createTokenRevocationWork();

/**
 * Removes a deleted account's connections and records their tokens for
 * revocation, like a disconnect does. These and the ones already waiting are
 * kept for a limited time.
 */
export const removeDeletedAccountConnections = async (
  tx: Pick<Transaction, "delete" | "insert" | "update">,
  currentUserId: string,
): Promise<void> => {
  // audit: skip - the account's deletion is audited as a whole.
  const removed = await tx
    .delete(mcpUserConnections)
    .where(eq(mcpUserConnections.userId, currentUserId))
    .returning({
      ...DELETED_MCP_CONNECTION_CREDENTIAL_FIELDS,
      organizationId: mcpUserConnections.organizationId,
    });
  for (const connection of removed) {
    const payload = revocationPayload(
      connection,
      brandPersistedUserId(currentUserId),
    );
    if (payload === null) {
      continue;
    }
    const sourceId = connection.userConnectionId;
    // db-await-in-loop: one row for each of a person's few connections
    await oweWork(tx, {
      kind: "mcp_token_revocation",
      sourceId,
      organizationId: connection.organizationId,
      payload,
    });
    startOwedWork(tokenRevocationWork, { sourceId });
  }
  await limitDeletedAccountRevocations(tx, currentUserId);
};
