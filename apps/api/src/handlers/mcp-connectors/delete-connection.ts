import { Result } from "better-result";
import * as v from "valibot";

import { mcpConnectorRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { startOwedWork } from "@/api/lib/idempotency/owed-work";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import { tokenRevocationWork } from "@/api/lib/mcp-upstream/token-revocation-work";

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
        const rows = await removeMcpConnections(tx, {
          scope: "connection",
          connectionId: requestParams.connectionId,
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });
        const row = rows.at(0);
        if (row) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
            resourceId: row.connectionId,
            workspaceId: null,
            metadata: { connectorId: row.connectorId },
          });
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
    if (connection.revocation === "owed") {
      startOwedWork(tokenRevocationWork, {
        sourceId: connection.connectionId,
      });
    }

    return Result.ok({ id: connection.connectionId });
  },
);

export default deleteMcpConnection;
