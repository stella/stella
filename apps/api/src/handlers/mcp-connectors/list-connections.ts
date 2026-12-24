import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import type { CachedMcpToolDefinition } from "@/api/db/schema";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { LIMITS } from "@/api/lib/limits";
import { readCachedMcpTools } from "@/api/lib/mcp-upstream/cached-tools";
import { connectionSuppliesTools } from "@/api/lib/mcp-upstream/connections";
import { namespaceMcpToolName } from "@/api/lib/mcp-upstream/namespace";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "mcp_transport" },
  access: "read",
} satisfies HandlerConfig;

/**
 * Exposed tool names whose cached MCP annotations unambiguously declare
 * `readOnlyHint: true`. Fails closed on collisions: if any cached tool sharing
 * a namespaced name is not read-only, that name is excluded.
 */
const readOnlyExposedToolNamesForConnection = ({
  cachedTools,
  connectorSlug,
}: {
  cachedTools: CachedMcpToolDefinition[] | null;
  connectorSlug: string;
}): string[] => {
  const statusByName = new Map<string, boolean>();
  for (const cached of readCachedMcpTools(cachedTools)) {
    const isReadOnly = cached.readOnlyHint === true;
    const names = new Set([
      cached.exposedName,
      namespaceMcpToolName({ connectorSlug, toolName: cached.rawName }),
    ]);
    for (const name of names) {
      const prev = statusByName.get(name);
      statusByName.set(
        name,
        prev === undefined ? isReadOnly : prev && isReadOnly,
      );
    }
  }
  return Array.from(statusByName.entries())
    .filter(([, isReadOnly]) => isReadOnly)
    .map(([name]) => name);
};

const listMcpConnections = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: mcpUserConnections.id,
            connectorId: mcpUserConnections.connectorId,
            connectorSlug: mcpConnectors.slug,
            responseDisposition: mcpUserConnections.responseDisposition,
            writePolicy: mcpUserConnections.writePolicy,
            cachedTools: mcpUserConnections.cachedTools,
            status: mcpUserConnections.status,
            enabled: mcpUserConnections.enabled,
            suppliesTools: connectionSuppliesTools,
            scope: mcpUserConnections.scope,
            expiresAt: mcpUserConnections.expiresAt,
            lastUsedAt: mcpUserConnections.lastUsedAt,
            createdAt: mcpUserConnections.createdAt,
            updatedAt: mcpUserConnections.updatedAt,
          })
          .from(mcpUserConnections)
          .innerJoin(
            mcpConnectors,
            eq(mcpConnectors.id, mcpUserConnections.connectorId),
          )
          .leftJoin(
            mcpConnectorAuthorizationReviews,
            and(
              eq(
                mcpConnectorAuthorizationReviews.connectorId,
                mcpUserConnections.connectorId,
              ),
              eq(
                mcpConnectorAuthorizationReviews.organizationId,
                mcpUserConnections.organizationId,
              ),
            ),
          )
          .where(
            and(
              eq(
                mcpUserConnections.organizationId,
                session.activeOrganizationId,
              ),
              eq(mcpUserConnections.userId, user.id),
            ),
          )
          .limit(LIMITS.mcpConnectionsPageSizeMax),
      ),
    );

    const connections = rows.map(({ cachedTools, ...connection }) => ({
      ...connection,
      readOnlyExposedToolNames: readOnlyExposedToolNamesForConnection({
        cachedTools,
        connectorSlug: connection.connectorSlug,
      }),
    }));

    return Result.ok({ connections });
  },
);

export default listMcpConnections;
