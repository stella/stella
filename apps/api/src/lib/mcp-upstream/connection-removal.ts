import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import { MCP_RESPONSE_DISPOSITION, mcpUserConnections } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  limitTokenRevocations,
  OWED_WORK_FIRST_TRY,
  oweWork,
} from "@/api/lib/idempotency/owed-work";

/** The columns a removal returns, so exactly the tokens it removed are revoked. */
export const REMOVED_MCP_CONNECTION_FIELDS = {
  responseDisposition: mcpUserConnections.responseDisposition,
  userConnectionId: mcpUserConnections.id,
  connectorId: mcpUserConnections.connectorId,
  accessTokenEncrypted: mcpUserConnections.accessTokenEncrypted,
  accessTokenIv: mcpUserConnections.accessTokenIv,
  refreshTokenEncrypted: mcpUserConnections.refreshTokenEncrypted,
  refreshTokenIv: mcpUserConnections.refreshTokenIv,
  staticTokenEncrypted: mcpUserConnections.staticTokenEncrypted,
  staticTokenIv: mcpUserConnections.staticTokenIv,
  expiresAt: mcpUserConnections.expiresAt,
  oauthResourceUrl: mcpUserConnections.resourceUrl,
  oauthAuthorizationServerUrl: mcpUserConnections.authorizationServerUrl,
} as const;

export type McpConnectionRemoval =
  /** A person disconnects one tool. */
  | {
      scope: "connection";
      connectionId: SafeId<"mcpUserConnection">;
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
    }
  /** A person leaves an organization. */
  | {
      scope: "member";
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
    }
  /** A person's account is deleted. */
  | { scope: "account"; userId: SafeId<"user"> };

const removedConnections = (removal: McpConnectionRemoval) => {
  const own = eq(mcpUserConnections.userId, removal.userId);
  switch (removal.scope) {
    case "connection":
      return and(
        own,
        eq(mcpUserConnections.organizationId, removal.organizationId),
        eq(mcpUserConnections.id, removal.connectionId),
      );
    case "member":
      return and(
        own,
        eq(mcpUserConnections.organizationId, removal.organizationId),
      );
    case "account":
      return own;
    default:
      removal satisfies never;
      return panic("Unhandled connection removal");
  }
};

const toText = (bytes: Buffer | null) => bytes?.toString("base64") ?? null;

type RemovedMcpConnection = {
  connectionId: SafeId<"mcpUserConnection">;
  connectorId: SafeId<"mcpConnector">;
  /** `owed` when the connection held a token its provider can take back. */
  revocation: "owed" | "none";
};

/**
 * Removes a person's connections and records their tokens, still encrypted,
 * for revocation (`tokenRevocationWork`). A disconnect starts that work itself
 * after its commit. Otherwise the next `owedWork.run` does, and the tokens,
 * with those already waiting, are kept for a limited time.
 */
export const removeMcpConnections = async (
  tx: Pick<Transaction, "delete" | "insert" | "update">,
  removal: McpConnectionRemoval,
): Promise<RemovedMcpConnection[]> => {
  // audit: skip - the caller audits the disconnect, the departure or the account's deletion.
  const rows = await tx
    .delete(mcpUserConnections)
    .where(removedConnections(removal))
    .returning({
      ...REMOVED_MCP_CONNECTION_FIELDS,
      organizationId: mcpUserConnections.organizationId,
    });
  const removed: RemovedMcpConnection[] = [];
  for (const row of rows) {
    const { userConnectionId: connectionId, connectorId } = row;
    const revocable =
      row.responseDisposition === MCP_RESPONSE_DISPOSITION.normal &&
      row.accessTokenEncrypted !== null;
    removed.push({
      connectionId,
      connectorId,
      revocation: revocable ? "owed" : "none",
    });
    if (!revocable) {
      continue;
    }
    // db-await-in-loop: one row for each of a person's few connections
    await oweWork(
      tx,
      {
        kind: "mcp_token_revocation",
        sourceId: connectionId,
        organizationId: row.organizationId,
        payload: {
          userId: removal.userId,
          connectionId,
          connectorId,
          accessTokenEncrypted: toText(row.accessTokenEncrypted),
          accessTokenIv: toText(row.accessTokenIv),
          refreshTokenEncrypted: toText(row.refreshTokenEncrypted),
          refreshTokenIv: toText(row.refreshTokenIv),
          resourceUrl: row.oauthResourceUrl,
          authorizationServerUrl: row.oauthAuthorizationServerUrl,
        },
      },
      removal.scope === "connection"
        ? OWED_WORK_FIRST_TRY.caller
        : OWED_WORK_FIRST_TRY.task,
    );
  }
  if (removal.scope !== "connection") {
    await limitTokenRevocations(tx, {
      userId: removal.userId,
      organizationId:
        removal.scope === "member" ? removal.organizationId : null,
    });
  }
  return removed;
};
