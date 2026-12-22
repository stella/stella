import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  MCP_CONNECTION_WRITE_POLICIES,
  mcpUserConnections,
} from "@/api/db/schema";
import { mcpConnectorRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const routeParams = v.object({
  connectionId: resourceIdSchema("mcpUserConnection"),
});

const requestBody = v.pipe(
  v.object({
    enabled: v.optional(v.boolean()),
    writePolicy: v.optional(v.picklist(MCP_CONNECTION_WRITE_POLICIES)),
  }),
  v.check(
    (input) => input.enabled !== undefined || input.writePolicy !== undefined,
    "At least one of enabled or writePolicy must be provided",
  ),
);

const config = {
  effect: "write",
  contract: "patch",
  permissions: { integration: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: mcpConnectorRealtimeUpdates,
  mcp: { type: "internal", reason: "mcp_transport" },
  params: routeParams,
  body: requestBody,
} satisfies HandlerConfig;

const resolveUpdateOperation = (body: {
  enabled?: boolean | undefined;
  writePolicy?: string | undefined;
}): "set_enabled" | "set_write_policy" | "update_connection" => {
  if (body.enabled !== undefined && body.writePolicy === undefined) {
    return "set_enabled";
  }
  if (body.writePolicy !== undefined && body.enabled === undefined) {
    return "set_write_policy";
  }
  return "update_connection";
};

const updateMcpConnection = createSafeRootHandler(
  config,
  async function* ({
    body,
    params: requestParams,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const operation = resolveUpdateOperation(body);
    const updated = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx
          .update(mcpUserConnections)
          .set({
            ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
            ...(body.writePolicy === undefined
              ? {}
              : { writePolicy: body.writePolicy }),
            updatedAt: new Date(),
          })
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
          .returning({
            id: mcpUserConnections.id,
            connectorId: mcpUserConnections.connectorId,
            enabled: mcpUserConnections.enabled,
            status: mcpUserConnections.status,
            writePolicy: mcpUserConnections.writePolicy,
          });
        const row = rows.at(0);
        if (row) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
            resourceId: row.id,
            workspaceId: null,
            metadata: {
              connectorId: row.connectorId,
              ...(body.enabled === undefined ? {} : { enabled: row.enabled }),
              ...(body.writePolicy === undefined
                ? {}
                : { writePolicy: row.writePolicy }),
              operation,
            },
          });
        }
        return rows;
      }),
    );

    const connection = updated.at(0);
    if (!connection) {
      return Result.err(
        new HandlerError({ status: 404, message: "MCP connection not found" }),
      );
    }

    return Result.ok({
      id: connection.id,
      enabled: connection.enabled,
      status: connection.status,
      writePolicy: connection.writePolicy,
    });
  },
);

export default updateMcpConnection;
