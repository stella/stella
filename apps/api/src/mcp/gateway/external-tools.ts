import type { CallToolResult } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { Temporal } from "@stll/time";

import {
  MCP_CONNECTION_WRITE_POLICY,
  MCP_RESPONSE_DISPOSITION,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import type { CachedMcpToolDefinition } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { LIMITS } from "@/api/lib/limits";
import { readCachedMcpTools } from "@/api/lib/mcp-upstream/cached-tools";
import {
  loadActiveMcpConnectionsForUser,
  proxyMcpToolCall,
  refreshCachedMcpToolsForConnection,
} from "@/api/lib/mcp-upstream/connections";
import type { LoadedMcpConnection } from "@/api/lib/mcp-upstream/connections";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import { McpGatewayLoadError } from "@/api/mcp/errors";
import {
  EXTERNAL_MCP_SCOPE,
  modeAllowsGatewayTools,
} from "@/api/mcp/gateway/mode-policy";
import { consumeMcpGatewayRateLimit } from "@/api/mcp/gateway/rate-limit";
import type { InternalToolErrorResult } from "@/api/mcp/tool-types";
import {
  MCP_INTERNAL_ERROR_HINT,
  serializeToolResult,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";

const mcpStructuredErrorResult = (
  args: Parameters<typeof structuredErrorResult>[0],
): CallToolResult => serializeToolResult(structuredErrorResult(args));

export type ExternalGatewayDependencies = {
  consumeMcpGatewayRateLimit: typeof consumeMcpGatewayRateLimit;
  loadActiveMcpConnectionsForUser: typeof loadActiveMcpConnectionsForUser;
  proxyMcpToolCall: typeof proxyMcpToolCall;
  refreshCachedMcpToolsForConnection: typeof refreshCachedMcpToolsForConnection;
};

const defaultDependencies: ExternalGatewayDependencies = {
  consumeMcpGatewayRateLimit,
  loadActiveMcpConnectionsForUser,
  proxyMcpToolCall,
  refreshCachedMcpToolsForConnection,
};

type GatewayConnectionToolRow = {
  cachedTools: CachedMcpToolDefinition[] | null;
  connectorId: typeof mcpConnectors.$inferSelect.id;
  displayName: string;
  slug: string;
  userConnectionId: typeof mcpUserConnections.$inferSelect.id;
  allowedTools: string[] | null;
};

export type ResolvedExternalMcpTool = {
  cachedTool: CachedMcpToolDefinition;
  connectorDisplayName: string;
  connectorSlug: string;
  connection: LoadedMcpConnection;
};

/**
 * Map a dynamic-gateway load fault to a retryable `internal_error` envelope, or
 * `null` when the error is not a load fault (the caller rethrows). Shared by the
 * external and skill dispatch paths so a transient backing-store outage answers
 * a `tools/call` with a retryable error instead of a non-retryable
 * `unknown_tool`. The underlying failure was captured at the load site.
 */
export const gatewayLoadErrorResult = (
  error: unknown,
): InternalToolErrorResult | null =>
  error instanceof McpGatewayLoadError
    ? structuredErrorResult({
        code: "internal_error",
        message: "MCP gateway tools are temporarily unavailable",
        retryable: true,
        hint: MCP_INTERNAL_ERROR_HINT,
      })
    : null;

export const listGatewayExternalMcpTools = async ({
  mode,
  context,
  dependencies = defaultDependencies,
}: {
  mode: McpMode;
  context: McpRequestResources;
  dependencies?: ExternalGatewayDependencies;
}): Promise<ResolvedExternalMcpTool[]> => {
  // Listing, exact lookup and invocation all enter here before connector I/O.
  if (
    !modeAllowsGatewayTools(mode) ||
    !context.grantedScopes.includes(EXTERNAL_MCP_SCOPE)
  ) {
    return [];
  }
  let cachedRows = await loadCachedGatewayToolRows({ context });
  if (cachedRows.length === 0) {
    return [];
  }

  if (
    await refreshMissingCachedTools({ context, rows: cachedRows, dependencies })
  ) {
    cachedRows = await loadCachedGatewayToolRows({ context });
  }

  const loadedConnections = await dependencies.loadActiveMcpConnectionsForUser({
    organizationId: context.organizationId,
    safeDb: context.safeDb,
    userId: context.userId,
  });
  if (loadedConnections.status !== "loaded") {
    return [];
  }
  const { connections } = loadedConnections;
  const connectionsById = new Map(
    connections.map((connection) => [connection.userConnectionId, connection]),
  );
  const tools: ResolvedExternalMcpTool[] = [];

  for (const row of cachedRows) {
    const connection = connectionsById.get(row.userConnectionId);
    if (!connection) {
      continue;
    }

    const allowedTools = row.allowedTools ? new Set(row.allowedTools) : null;
    for (const cachedTool of readCachedMcpTools(row.cachedTools)) {
      if (allowedTools && !allowedTools.has(cachedTool.rawName)) {
        continue;
      }
      // The MCP gateway enforces `read_only` directly by hiding and blocking
      // non-read-only tools. `ask_before_writing` is enforced on chat standing
      // grants; over the MCP gateway, external MCP clients own interactive
      // confirmation using the `readOnlyHint` annotations exposed by list-tools.
      if (
        connection.writePolicy === MCP_CONNECTION_WRITE_POLICY.readOnly &&
        cachedTool.readOnlyHint !== true
      ) {
        continue;
      }
      tools.push({
        cachedTool,
        connectorDisplayName: row.displayName,
        connectorSlug: row.slug,
        connection,
      });
    }
  }

  return tools;
};

export const resolveGatewayExternalMcpTool = async ({
  mode,
  context,
  toolName,
  dependencies = defaultDependencies,
}: {
  mode: McpMode;
  context: McpRequestResources;
  toolName: string;
  dependencies?: ExternalGatewayDependencies;
}): Promise<ResolvedExternalMcpTool | null> =>
  (await listGatewayExternalMcpTools({ context, mode, dependencies })).find(
    ({ cachedTool }) => cachedTool.exposedName === toolName,
  ) ?? null;

export const callGatewayExternalMcpTool = async ({
  mode,
  args,
  context,
  toolName,
  dependencies = defaultDependencies,
}: {
  mode: McpMode;
  args: Record<string, unknown>;
  context: McpRequestResources;
  toolName: string;
  dependencies?: ExternalGatewayDependencies;
}) => {
  let resolved: ResolvedExternalMcpTool | null;
  try {
    resolved = await resolveGatewayExternalMcpTool({
      mode,
      context,
      toolName,
      dependencies,
    });
  } catch (error) {
    // A load fault means we cannot tell whether the tool exists: answer with a
    // retryable error, never a definitive `unknown_tool`.
    const loadError = gatewayLoadErrorResult(error);
    if (loadError) {
      return serializeToolResult(loadError);
    }
    throw error;
  }
  if (!resolved) {
    return mcpStructuredErrorResult({
      code: "unknown_tool",
      message: `Unknown tool: ${toolName}`,
      hint: "Call tools/list for the tools available to this session.",
    });
  }

  const permit = context.thirdPartyOutboundPermit;
  if (permit === undefined) {
    return mcpStructuredErrorResult({
      code: "permission_denied",
      message:
        "This tool reaches a third-party service and runs only as a direct tool call",
      hint: "Call the tool directly instead of from a script.",
    });
  }

  const allowed = await dependencies.consumeMcpGatewayRateLimit({
    connectorSlug: resolved.connectorSlug,
    userId: context.userId,
  });
  if (!allowed) {
    await recordGatewayToolAudit({
      context,
      durationMs: 0,
      outcome: "rate_limited",
      resolved,
      toolKind: "external_mcp",
    });
    return mcpStructuredErrorResult({
      code: "rate_limited",
      message: "External MCP tool rate limit exceeded",
      retryable: true,
      hint: `Too many calls to this connector. Retry after up to ${LIMITS.mcpGatewayRateLimitWindowMs} ms.`,
    });
  }

  const startedAt = Temporal.Now.instant().epochMilliseconds;
  try {
    const result = await dependencies.proxyMcpToolCall({
      args,
      cachedTool: resolved.cachedTool,
      organizationId: context.organizationId,
      permit,
      row: resolved.connection,
      safeDb: context.safeDb,
      userId: context.userId,
    });
    await recordGatewayToolAudit({
      context,
      durationMs: Temporal.Now.instant().epochMilliseconds - startedAt,
      outcome: result.isError ? "error" : "success",
      resolved,
      toolKind: "external_mcp",
    });
    return result;
  } catch (error) {
    captureError(
      error,
      handlerErrorContext("gateway.callGatewayExternalMcpTool", {
        source: "mcp-gateway-external-call",
        connectorSlug: resolved.connectorSlug,
        toolName: resolved.cachedTool.rawName,
      }),
    );
    await recordGatewayToolAudit({
      context,
      durationMs: Temporal.Now.instant().epochMilliseconds - startedAt,
      outcome: "error",
      resolved,
      toolKind: "external_mcp",
    });
    return mcpStructuredErrorResult({
      code: "internal_error",
      message: "External MCP tool execution failed",
      hint: MCP_INTERNAL_ERROR_HINT,
    });
  }
};

const recordGatewayToolAudit = async ({
  context,
  durationMs,
  outcome,
  resolved,
  toolKind,
}: {
  context: McpRequestResources;
  durationMs: number;
  outcome: "error" | "rate_limited" | "success";
  resolved: ResolvedExternalMcpTool;
  toolKind: "external_mcp";
}) => {
  const recordAuditEvent = context.recordAuditEvent;

  const result = await context.safeDb(
    async (tx) =>
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.EXECUTE,
        resourceType: AUDIT_RESOURCE_TYPE.MCP_GATEWAY_TOOL,
        resourceId: resolved.connection.userConnectionId,
        workspaceId: null,
        metadata: {
          connectorSlug: resolved.connectorSlug,
          durationMs,
          exposedToolName: resolved.cachedTool.exposedName,
          outcome,
          toolKind,
          toolName: resolved.cachedTool.rawName,
        },
      }),
  );
  if (Result.isError(result)) {
    captureError(
      result.error,
      handlerErrorContext("gateway.recordGatewayToolAudit.result_error", {
        source: "mcp-gateway-external-audit",
      }),
    );
  }
};

const refreshMissingCachedTools = async ({
  context,
  rows,
  dependencies,
}: {
  context: McpRequestResources;
  rows: readonly GatewayConnectionToolRow[];
  dependencies: ExternalGatewayDependencies;
}): Promise<boolean> => {
  const permit = context.thirdPartyOutboundPermit;
  if (permit === undefined) {
    return false;
  }

  const missingRows = rows.filter((row) => row.cachedTools === null);
  if (missingRows.length === 0) {
    return false;
  }

  // db-await-in-loop: per-connector upstream discovery drives each refresh; no cross-connection batch exists
  await Promise.all(
    missingRows.map(
      async (row) =>
        await dependencies.refreshCachedMcpToolsForConnection({
          connectionId: row.userConnectionId,
          organizationId: context.organizationId,
          permit,
          safeDb: context.safeDb,
          userId: context.userId,
        }),
    ),
  );

  return true;
};

const loadCachedGatewayToolRows = async ({
  context,
}: {
  context: McpRequestResources;
}): Promise<GatewayConnectionToolRow[]> => {
  const rows = await context.safeDb((tx) =>
    tx
      .select({
        userConnectionId: mcpUserConnections.id,
        connectorId: mcpConnectors.id,
        slug: mcpConnectors.slug,
        displayName: mcpConnectors.displayName,
        allowedTools: mcpConnectors.allowedTools,
        cachedTools: mcpUserConnections.cachedTools,
      })
      .from(mcpUserConnections)
      .innerJoin(
        mcpConnectors,
        eq(mcpConnectors.id, mcpUserConnections.connectorId),
      )
      .where(
        and(
          eq(mcpUserConnections.organizationId, context.organizationId),
          eq(mcpUserConnections.userId, context.userId),
          eq(mcpUserConnections.enabled, true),
          eq(mcpUserConnections.status, "connected"),
          eq(
            mcpUserConnections.responseDisposition,
            MCP_RESPONSE_DISPOSITION.normal,
          ),
        ),
      )
      .orderBy(asc(mcpUserConnections.createdAt), asc(mcpUserConnections.id))
      .limit(LIMITS.mcpGatewayConnectorsMax),
  );

  if (Result.isError(rows)) {
    captureError(
      rows.error,
      handlerErrorContext("gateway.loadCachedGatewayToolRows.rows_error", {
        source: "mcp-gateway-external-list",
      }),
    );
    // Propagate the load fault as a distinct state: returning `[]` here would
    // make a transient DB outage indistinguishable from "no connectors", so a
    // `tools/call` would answer `unknown_tool` and `tools/list` would silently
    // shrink. Callers map this to a retryable error / a loud list failure.
    throw new McpGatewayLoadError({
      message: "Failed to load MCP gateway connectors",
      cause: rows.error,
    });
  }

  return rows.value;
};
