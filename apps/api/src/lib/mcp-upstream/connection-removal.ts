import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import {
  MCP_RESPONSE_DISPOSITION,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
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

type RemovedRow = Pick<
  typeof mcpUserConnections.$inferSelect,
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
>;

const unique = <T>(values: readonly T[]) => [...new Set(values)];

const authorizationKey = (
  row: Pick<RemovedRow, "connectorId" | "organizationId">,
  authorizationServerUrl: string | null,
) =>
  JSON.stringify([row.organizationId, row.connectorId, authorizationServerUrl]);

/** What the removed connections' providers accepted, as it stands now. */
const readAuthorizations = async (
  tx: Pick<Transaction, "select">,
  removed: readonly RemovedRow[],
) => {
  const connectorIds = unique(removed.map(({ connectorId }) => connectorId));
  const organizationIds = unique(removed.map((row) => row.organizationId));
  const connectors = await tx
    .select({
      id: mcpConnectors.id,
      url: mcpConnectors.url,
      authType: mcpConnectors.authType,
      issuer: mcpConnectors.oauthIssuer,
      confirmedEndpointOrigins: mcpConnectors.oauthConfirmedEndpointOrigins,
    })
    .from(mcpConnectors)
    .where(inArray(mcpConnectors.id, connectorIds));
  const reviews = await tx
    .select({
      connectorId: mcpConnectorAuthorizationReviews.connectorId,
      organizationId: mcpConnectorAuthorizationReviews.organizationId,
      approvedIssuer: mcpConnectorAuthorizationReviews.approvedIssuer,
      approvedEndpointOrigins:
        mcpConnectorAuthorizationReviews.approvedEndpointOrigins,
    })
    .from(mcpConnectorAuthorizationReviews)
    .where(
      and(
        inArray(
          mcpConnectorAuthorizationReviews.organizationId,
          organizationIds,
        ),
        inArray(mcpConnectorAuthorizationReviews.connectorId, connectorIds),
      ),
    );
  // A client belongs to one authorization server, so that is part of its key.
  const clients = await tx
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
        inArray(mcpOAuthClients.organizationId, organizationIds),
        inArray(mcpOAuthClients.connectorId, connectorIds),
      ),
    );
  return {
    connectors: new Map(connectors.map((row) => [row.id, row])),
    reviews: new Map(reviews.map((row) => [authorizationKey(row, null), row])),
    clients: new Map(
      clients.map((row) => [
        authorizationKey(row, row.authorizationServerUrl),
        row,
      ]),
    ),
  };
};

type Authorizations = Awaited<ReturnType<typeof readAuthorizations>>;

export type TokenRevocation = OwedWorkPayload<"mcp_token_revocation">;

const toText = (bytes: Buffer | null) => bytes?.toString("base64") ?? null;

/** What a provider needs to take the tokens back; null when it holds none. */
const tokenRevocation = (
  row: RemovedRow,
  { connectors, reviews, clients }: Authorizations,
): TokenRevocation | null => {
  const accessTokenEncrypted = toText(row.accessTokenEncrypted);
  const accessTokenIv = toText(row.accessTokenIv);
  const connector = connectors.get(row.connectorId);
  const review = reviews.get(authorizationKey(row, null));
  const client = clients.get(authorizationKey(row, row.authorizationServerUrl));
  if (
    row.responseDisposition !== MCP_RESPONSE_DISPOSITION.normal ||
    connector?.authType !== "oauth2" ||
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
      connectorUrl: connector.url,
      authorizationServerUrl: row.authorizationServerUrl,
      connectorIssuer: connector.issuer,
      connectorConfirmedEndpointOrigins: connector.confirmedEndpointOrigins,
      reviewApprovedIssuer: review?.approvedIssuer ?? null,
      reviewApprovedEndpointOrigins: review?.approvedEndpointOrigins ?? null,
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
  const rows = await tx.delete(mcpUserConnections).where(where).returning({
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
  });
  if (rows.length > 0) {
    const authorizations = await readAuthorizations(tx, rows);
    for (const row of rows) {
      const payload = tokenRevocation(row, authorizations);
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
 * Removes connections and records their tokens, still encrypted, for
 * revocation (`tokenRevocationWork`). A disconnect starts that work itself
 * after its commit. Otherwise the next `owedWork.run` does, and the tokens,
 * with those already waiting, are kept for a limited time.
 */
export const removeMcpConnections = async (
  tx: Transaction,
  removal: McpConnectionRemoval,
): Promise<RemovedMcpConnection[]> => {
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
      break;
    case "account":
      await limitTokenRevocations(tx, {
        by: "account",
        userId: removal.userId,
      });
      break;
    case "member":
      await limitTokenRevocations(tx, {
        by: "member",
        userId: removal.userId,
        organizationId: removal.organizationId,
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
