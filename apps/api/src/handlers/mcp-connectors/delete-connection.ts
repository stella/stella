import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { mcpUserConnections } from "@/api/db/schema";
import { mcpConnectorRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { DELETED_MCP_CONNECTION_CREDENTIAL_FIELDS } from "@/api/lib/mcp-upstream/connections";
import {
  revocationPayload,
  tokenRevocationWork,
} from "@/api/lib/mcp-upstream/token-revocation-work";

const routeParams = v.object({
  connectionId: resourceIdSchema("mcpUserConnection"),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { integration: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: mcpConnectorRealtimeUpdates,
  mcp: { type: "internal", reason: "mcp_transport" },
  params: routeParams,
} satisfies HandlerConfig;

const deleteMcpConnection = createSafeRootHandler(
  config,
  async function* ({
    params: requestParams,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx
          .delete(mcpUserConnections)
          .where(
            and(
              eq(mcpUserConnections.id, requestParams.connectionId),
              eq(
                mcpUserConnections.organizationId,
                session.activeOrganizationId,
              ),
              eq(mcpUserConnections.userId, user.id),
            ),
          )
          // The delete returns the credentials it removed, so revocation
          // uses exactly those, even if a reconnect raced the disconnect.
          .returning(DELETED_MCP_CONNECTION_CREDENTIAL_FIELDS);
        const row = rows.at(0);
        if (row) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
            resourceId: row.userConnectionId,
            workspaceId: null,
            metadata: { connectorId: row.connectorId },
          });
          const payload = revocationPayload(row, user.id);
          if (payload !== null) {
            await oweWork(tx, {
              kind: "mcp_token_revocation",
              sourceId: row.userConnectionId,
              organizationId: session.activeOrganizationId,
              payload,
            });
          }
        }
        return rows;
      }),
    );

    const connection = deleted.at(0);
    if (!connection) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "MCP connection not found",
        }),
      );
    }

    // The local disconnect is final here; the provider's answer changes nothing.
    if (revocationPayload(connection, user.id) !== null) {
      startOwedWork(tokenRevocationWork, {
        sourceId: connection.userConnectionId,
      });
    }

    return Result.ok({ id: connection.userConnectionId });
  },
);

export default deleteMcpConnection;
