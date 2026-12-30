import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import {
  chatToolGrants,
  MCP_RESPONSE_DISPOSITION,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import {
  limitTokenRevocations,
  OWED_WORK_FIRST_TRY,
  type OwedWorkInput,
  type OwedWorkPayload,
  oweWorkRows,
  takeTokenRevocations,
} from "@/api/lib/idempotency/owed-work";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

type McpConnectionRemoval =
  /** A person disconnects one tool. */
  | {
      scope: "connection";
      connectionId: SafeId<"mcpUserConnection">;
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
      recordAuditEvent: AuditRecorder;
    }
  /** A person leaves an organization, which has its own audit entry. */
  | {
      scope: "member";
      organizationId: SafeId<"organization">;
      userId: SafeId<"user">;
    }
  /** A person's account is deleted, which has its own audit entry. */
  | { scope: "account"; userId: SafeId<"user"> }
  /** An organization removes a connector. */
  | {
      scope: "connector";
      connectorId: SafeId<"mcpConnector">;
      organizationId: SafeId<"organization">;
      recordAuditEvent: AuditRecorder;
    };

const removedConnections = (removal: McpConnectionRemoval) => {
  switch (removal.scope) {
    case "connection":
      return and(
        eq(mcpUserConnections.userId, removal.userId),
        eq(mcpUserConnections.organizationId, removal.organizationId),
        eq(mcpUserConnections.id, removal.connectionId),
      );
    case "member":
      return and(
        eq(mcpUserConnections.userId, removal.userId),
        eq(mcpUserConnections.organizationId, removal.organizationId),
      );
    case "account":
      return eq(mcpUserConnections.userId, removal.userId);
    case "connector":
      return and(
        eq(mcpUserConnections.connectorId, removal.connectorId),
        eq(mcpUserConnections.organizationId, removal.organizationId),
      );
    default:
      removal satisfies never;
      return panic("Unhandled connection removal");
  }
};

type McpUserConnectionRow = typeof mcpUserConnections.$inferSelect;
type McpConnectorRow = typeof mcpConnectors.$inferSelect;
type McpReviewRow = typeof mcpConnectorAuthorizationReviews.$inferSelect;

/** A deleted connection with what its provider accepted, as it stands now. */
type DeletedConnection = Pick<
  McpUserConnectionRow,
  | "accessTokenEncrypted"
  | "accessTokenIv"
  | "authorizationServerUrl"
  | "connectorId"
  | "id"
  | "organizationId"
  | "refreshTokenEncrypted"
  | "refreshTokenIv"
  | "responseDisposition"
  | "userId"
> & {
  connectorUrl: McpConnectorRow["url"] | null;
  connectorAuthType: McpConnectorRow["authType"] | null;
  connectorIssuer: McpConnectorRow["oauthIssuer"];
  connectorConfirmedEndpointOrigins: McpConnectorRow["oauthConfirmedEndpointOrigins"];
  reviewApprovedIssuer: McpReviewRow["approvedIssuer"];
  reviewApprovedEndpointOrigins: McpReviewRow["approvedEndpointOrigins"];
};

const clientKey = (
  row: Pick<DeletedConnection, "connectorId" | "organizationId">,
  authorizationServerUrl: string | null,
) =>
  JSON.stringify([row.organizationId, row.connectorId, authorizationServerUrl]);

/** The clients the connections that held a token were authorized with. */
const readClients = async (
  tx: Pick<Transaction, "select">,
  deleted: readonly DeletedConnection[],
) => {
  const authorized = deleted.filter(
    (row) =>
      row.accessTokenEncrypted !== null && row.authorizationServerUrl !== null,
  );
  // A client belongs to one authorization server, so that is part of its key.
  const clients =
    authorized.length === 0
      ? []
      : await tx
          .select({
            connectorId: mcpOAuthClients.connectorId,
            organizationId: mcpOAuthClients.organizationId,
            authorizationServerUrl: mcpOAuthClients.authorizationServerUrl,
            clientId: mcpOAuthClients.clientId,
            clientSecretEncrypted: mcpOAuthClients.clientSecretEncrypted,
            clientSecretIv: mcpOAuthClients.clientSecretIv,
          })
          .from(mcpOAuthClients)
          .where(
            and(
              inArray(mcpOAuthClients.organizationId, [
                ...new Set(authorized.map((row) => row.organizationId)),
              ]),
              inArray(mcpOAuthClients.connectorId, [
                ...new Set(authorized.map((row) => row.connectorId)),
              ]),
            ),
          );
  return new Map(
    clients.map((row) => [clientKey(row, row.authorizationServerUrl), row]),
  );
};

type Clients = Awaited<ReturnType<typeof readClients>>;

export type TokenRevocation = OwedWorkPayload<"mcp_token_revocation">;

const toText = (bytes: Buffer | null) => bytes?.toString("base64") ?? null;

/** What a provider needs to take the tokens back; null when it holds none. */
const tokenRevocation = (
  row: DeletedConnection,
  clients: Clients,
): TokenRevocation | null => {
  const accessTokenEncrypted = toText(row.accessTokenEncrypted);
  const accessTokenIv = toText(row.accessTokenIv);
  const client = clients.get(clientKey(row, row.authorizationServerUrl));
  if (
    row.responseDisposition !== MCP_RESPONSE_DISPOSITION.normal ||
    row.connectorAuthType !== "oauth2" ||
    row.connectorUrl === null ||
    accessTokenEncrypted === null ||
    accessTokenIv === null ||
    row.authorizationServerUrl === null ||
    client === undefined
  ) {
    return null;
  }
  return {
    userId: brandPersistedUserId(row.userId),
    connectionId: row.id,
    connectorId: row.connectorId,
    accessTokenEncrypted,
    accessTokenIv,
    refreshTokenEncrypted: toText(row.refreshTokenEncrypted),
    refreshTokenIv: toText(row.refreshTokenIv),
    authorization: {
      connectorUrl: row.connectorUrl,
      authorizationServerUrl: row.authorizationServerUrl,
      connectorIssuer: row.connectorIssuer,
      connectorConfirmedEndpointOrigins: row.connectorConfirmedEndpointOrigins,
      reviewApprovedIssuer: row.reviewApprovedIssuer,
      reviewApprovedEndpointOrigins: row.reviewApprovedEndpointOrigins,
      clientId: client.clientId,
      clientSecretEncrypted: toText(client.clientSecretEncrypted),
      clientSecretIv: toText(client.clientSecretIv),
    },
  };
};

type RemovedMcpConnection = {
  connectionId: SafeId<"mcpUserConnection">;
  connectorId: SafeId<"mcpConnector">;
  /** `owed` when the connection held a token its provider can take back. */
  revocation: "owed" | "none";
};

type DeletedMcpConnections = {
  removed: RemovedMcpConnection[];
  /** The tokens their providers can take back. */
  owed: Extract<OwedWorkInput, { kind: "mcp_token_revocation" }>[];
};

const deleteMcpConnections = async (
  tx: Transaction,
  where: SQL,
  /** Null when the act that removes the connections has its own entry. */
  recordAuditEvent: AuditRecorder | null,
): Promise<DeletedMcpConnections> => {
  const removed: DeletedMcpConnections["removed"] = [];
  const owed: DeletedMcpConnections["owed"] = [];
  const deleted = tx.$with("deleted_mcp_connections").as(
    tx.delete(mcpUserConnections).where(where).returning({
      id: mcpUserConnections.id,
      connectorId: mcpUserConnections.connectorId,
      organizationId: mcpUserConnections.organizationId,
      userId: mcpUserConnections.userId,
      responseDisposition: mcpUserConnections.responseDisposition,
      accessTokenEncrypted: mcpUserConnections.accessTokenEncrypted,
      accessTokenIv: mcpUserConnections.accessTokenIv,
      refreshTokenEncrypted: mcpUserConnections.refreshTokenEncrypted,
      refreshTokenIv: mcpUserConnections.refreshTokenIv,
      authorizationServerUrl: mcpUserConnections.authorizationServerUrl,
    }),
  );
  // Each join meets a unique key, so every connection stays one row.
  const rows = await tx
    .with(deleted)
    .select({
      id: deleted.id,
      connectorId: deleted.connectorId,
      organizationId: deleted.organizationId,
      userId: deleted.userId,
      responseDisposition: deleted.responseDisposition,
      accessTokenEncrypted: deleted.accessTokenEncrypted,
      accessTokenIv: deleted.accessTokenIv,
      refreshTokenEncrypted: deleted.refreshTokenEncrypted,
      refreshTokenIv: deleted.refreshTokenIv,
      authorizationServerUrl: deleted.authorizationServerUrl,
      connectorUrl: mcpConnectors.url,
      connectorAuthType: mcpConnectors.authType,
      connectorIssuer: mcpConnectors.oauthIssuer,
      connectorConfirmedEndpointOrigins:
        mcpConnectors.oauthConfirmedEndpointOrigins,
      reviewApprovedIssuer: mcpConnectorAuthorizationReviews.approvedIssuer,
      reviewApprovedEndpointOrigins:
        mcpConnectorAuthorizationReviews.approvedEndpointOrigins,
    })
    .from(deleted)
    .leftJoin(mcpConnectors, eq(mcpConnectors.id, deleted.connectorId))
    .leftJoin(
      mcpConnectorAuthorizationReviews,
      and(
        eq(
          mcpConnectorAuthorizationReviews.organizationId,
          deleted.organizationId,
        ),
        eq(mcpConnectorAuthorizationReviews.connectorId, deleted.connectorId),
      ),
    );
  const clients = await readClients(tx, rows);
  for (const row of rows) {
    const payload = tokenRevocation(row, clients);
    removed.push({
      connectionId: row.id,
      connectorId: row.connectorId,
      revocation: payload === null ? "none" : "owed",
    });
    if (payload !== null) {
      owed.push({
        kind: "mcp_token_revocation",
        sourceId: row.id,
        organizationId: row.organizationId,
        payload,
      });
    }
  }
  if (recordAuditEvent !== null && removed.length > 0) {
    await recordAuditEvent(
      tx,
      removed.map(({ connectionId, connectorId }) => ({
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
        resourceId: connectionId,
        workspaceId: null,
        metadata: { connectorId },
      })),
    );
  }
  return { removed, owed };
};

/**
 * Removes a deleted organization's connections. Nothing of the organization
 * outlives it, so no work is recorded: the caller gets the tokens, those
 * already waiting for revocation included, for one attempt after its commit.
 */
export const removeOrganizationMcpConnections = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<TokenRevocation[]> => {
  const waiting = await takeTokenRevocations(tx, organizationId);
  const { owed } = await deleteMcpConnections(
    tx,
    eq(mcpUserConnections.organizationId, organizationId),
    null,
  );
  return [...waiting, ...owed.map(({ payload }) => payload)];
};

/**
 * Removes what the person allowed for a connector they disconnect. The other
 * removals reach these rows by their own way: a departing member's and a
 * deleted account's stored choices all go, and a connector's go with its row.
 */
const removeStoredChoices = async (
  tx: Transaction,
  {
    connectorIds,
    organizationId,
    recordAuditEvent,
    userId,
  }: {
    connectorIds: SafeId<"mcpConnector">[];
    organizationId: SafeId<"organization">;
    recordAuditEvent: AuditRecorder;
    userId: SafeId<"user">;
  },
) => {
  if (connectorIds.length === 0) {
    return;
  }
  const removed = await tx
    .delete(chatToolGrants)
    .where(
      and(
        eq(chatToolGrants.organizationId, organizationId),
        eq(chatToolGrants.userId, userId),
        inArray(chatToolGrants.mcpConnectorId, connectorIds),
      ),
    )
    .returning({
      id: chatToolGrants.id,
      scope: chatToolGrants.scope,
      toolName: chatToolGrants.toolName,
      mcpConnectorId: chatToolGrants.mcpConnectorId,
    });
  if (removed.length === 0) {
    return;
  }
  await recordAuditEvent(
    tx,
    removed.map(({ id, mcpConnectorId, scope, toolName }) => ({
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_TOOL_GRANT,
      resourceId: id,
      workspaceId: null,
      metadata: { mcpConnectorId, scope, toolName },
    })),
  );
};

/**
 * Removes connections and records their tokens, still encrypted, for
 * revocation (`tokenRevocationWork`). A disconnect starts that work itself
 * after its commit. Otherwise the next `owedWork.run` does, and the tokens,
 * with those already waiting, are kept for a limited time. For a member who
 * leaves, `MEMBER_CREDENTIAL_REVOCATION` sets that time in the next statement.
 */
export const removeMcpConnections = async (
  tx: Transaction,
  removal: McpConnectionRemoval,
): Promise<RemovedMcpConnection[]> => {
  if (removal.scope === "connection") {
    // Storing a choice holds this lock while it reads the connection, so a
    // choice is stored before the removal below or not at all.
    await withAggregateLock({
      tx,
      aggregate: "chatToolGrants",
      id: { organizationId: removal.organizationId, userId: removal.userId },
    });
  }
  const { removed, owed } = await deleteMcpConnections(
    tx,
    // Without a condition the delete would reach every connection.
    removedConnections(removal) ?? panic("A removal names its connections"),
    removal.scope === "connection" || removal.scope === "connector"
      ? removal.recordAuditEvent
      : null,
  );
  await oweWorkRows(
    tx,
    owed,
    removal.scope === "connection"
      ? OWED_WORK_FIRST_TRY.caller
      : OWED_WORK_FIRST_TRY.task,
  );
  switch (removal.scope) {
    case "connection":
      await removeStoredChoices(tx, {
        connectorIds: removed.map(({ connectorId }) => connectorId),
        organizationId: removal.organizationId,
        recordAuditEvent: removal.recordAuditEvent,
        userId: removal.userId,
      });
      break;
    case "member":
      break;
    case "account":
      await limitTokenRevocations(tx, {
        by: "account",
        userId: removal.userId,
      });
      break;
    case "connector":
      await limitTokenRevocations(tx, {
        by: "connector",
        connectorId: removal.connectorId,
        organizationId: removal.organizationId,
      });
      break;
    default:
      removal satisfies never;
      return panic("Unhandled connection removal");
  }
  return removed;
};
