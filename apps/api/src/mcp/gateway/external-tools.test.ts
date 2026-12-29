import { Result } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import type { CachedMcpToolDefinition } from "@/api/db/schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { LoadedMcpConnection } from "@/api/lib/mcp-upstream/connections";
import { MCP_MODES } from "@/api/mcp/constants";
import { McpGatewayLoadError } from "@/api/mcp/errors";
import {
  callGatewayExternalMcpTool,
  listGatewayExternalMcpTools,
} from "@/api/mcp/gateway/external-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const loadActiveMcpConnectionsForUserMock = mock();
const refreshCachedMcpToolsForConnectionMock = mock(async () => undefined);
const proxyMcpToolCallMock = mock();
const consumeMcpGatewayRateLimitMock = mock(async () => true);

const dependencies = {
  consumeMcpGatewayRateLimit: consumeMcpGatewayRateLimitMock,
  loadActiveMcpConnectionsForUser: loadActiveMcpConnectionsForUserMock,
  proxyMcpToolCall: proxyMcpToolCallMock,
  refreshCachedMcpToolsForConnection: refreshCachedMcpToolsForConnectionMock,
};

type ToolErrorEnvelope = {
  error: { code: string; retryable: boolean };
};

type GatewayConnectionToolRow = {
  allowedTools: string[] | null;
  cachedTools: CachedMcpToolDefinition[] | null;
  connectorId: SafeId<"mcpConnector">;
  displayName: string;
  slug: string;
  userConnectionId: SafeId<"mcpUserConnection">;
};

const connectionId = toSafeId<"mcpUserConnection">("conn_1");
const connectorId = toSafeId<"mcpConnector">("connector_1");
const cachedTool = {
  exposedName: "mcp__registry__lookup",
  inputSchema: { type: "object", properties: {} },
  rawName: "lookup",
} satisfies CachedMcpToolDefinition;

const row = ({
  cachedTools,
}: {
  cachedTools: CachedMcpToolDefinition[] | null;
}): GatewayConnectionToolRow => ({
  allowedTools: null,
  cachedTools,
  connectorId,
  displayName: "Registry",
  slug: "registry",
  userConnectionId: connectionId,
});

const activeConnection = {
  responseDisposition: "normal",
  writePolicy: "ask_before_writing",
  account: "1",
  accountRevision: 1,
  allowedTools: null,
  connectorId,
  description: "Registry connector",
  displayName: "Registry",
  slug: "registry",
  type: "none",
  url: "https://mcp.example.test",
  userConnectionId: connectionId,
} satisfies LoadedMcpConnection;

const createSelectBuilder = (rowBatches: GatewayConnectionToolRow[][]) => {
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    limit: async () => rowBatches.shift() ?? [],
    orderBy: () => builder,
    where: () => builder,
  };
  return builder;
};

const createContext = (
  rowBatches: GatewayConnectionToolRow[][],
): AuthorizedMcpRequestContext => {
  const tx = {
    select: () => createSelectBuilder(rowBatches),
  };
  const scopedDb: ScopedDb = async <T>(
    callback: (transaction: Transaction) => Promise<T>,
  ) => await callback(transactionDouble(tx));
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async (callback) =>
    Result.ok(await callback(transactionDouble(tx)));

  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: ["stella:external_mcps"],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    recordAuditEvent: asTestRaw<AuditRecorder>(async () => undefined),
    safeDb,
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

/** Context whose backing-store read always fails (transient DB outage). */
const createFailingContext = (): AuthorizedMcpRequestContext => {
  const base = createContext([]);
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async () =>
    Result.err(new DatabaseError({ message: "connection refused" }));
  return { ...base, safeDb };
};

describe("external MCP gateway tools", () => {
  beforeEach(() => {
    loadActiveMcpConnectionsForUserMock.mockReset();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [activeConnection],
    });
    proxyMcpToolCallMock.mockReset();
    refreshCachedMcpToolsForConnectionMock.mockReset();
    refreshCachedMcpToolsForConnectionMock.mockResolvedValue(undefined);
    consumeMcpGatewayRateLimitMock.mockReset();
    consumeMcpGatewayRateLimitMock.mockResolvedValue(true);
  });

  for (const mode of MCP_MODES) {
    for (const grantedScopes of [[], ["stella:external_mcps"]]) {
      if (mode === "advanced" && grantedScopes.length > 0) {
        continue;
      }
      test(`skips connector I/O in ${mode} with ${grantedScopes.length} grants`, async () => {
        const context = { ...createFailingContext(), grantedScopes };
        expect(
          await listGatewayExternalMcpTools({ context, mode, dependencies }),
        ).toEqual([]);
        const result = await callGatewayExternalMcpTool({
          args: {},
          context,
          mode,
          toolName: cachedTool.exposedName,
          dependencies,
        });
        const item = result.content.at(0);
        const parsed: ToolErrorEnvelope | undefined =
          item?.type === "text" ? JSON.parse(item.text) : undefined;
        expect(parsed?.error.code).toBe("unknown_tool");
        expect(loadActiveMcpConnectionsForUserMock).not.toHaveBeenCalled();
        expect(refreshCachedMcpToolsForConnectionMock).not.toHaveBeenCalled();
        expect(consumeMcpGatewayRateLimitMock).not.toHaveBeenCalled();
        expect(proxyMcpToolCallMock).not.toHaveBeenCalled();
      });
    }
  }

  test("refreshes missing cached tools before exposing existing connections", async () => {
    const context = createContext([
      [row({ cachedTools: null })],
      [row({ cachedTools: [cachedTool] })],
    ]);

    const tools = await listGatewayExternalMcpTools({
      mode: "advanced",
      context,
      dependencies,
    });

    expect(refreshCachedMcpToolsForConnectionMock).toHaveBeenCalledWith({
      connectionId,
      organizationId: context.organizationId,
      permit: context.thirdPartyOutboundPermit,
      safeDb: context.safeDb,
      userId: context.userId,
    });
    expect(tools).toHaveLength(1);
    expect(tools.at(0)?.cachedTool.rawName).toBe("lookup");
    expect(tools.at(0)?.connection).toEqual(activeConnection);
  });

  test("keeps uncached tools unavailable for a context without request authority", async () => {
    const context = {
      ...createContext([[row({ cachedTools: null })]]),
      thirdPartyOutboundPermit: undefined,
    };
    expect(
      await listGatewayExternalMcpTools({
        mode: "advanced",
        context,
        dependencies,
      }),
    ).toEqual([]);
    expect(refreshCachedMcpToolsForConnectionMock).not.toHaveBeenCalled();
  });

  test("propagates a backing-store load fault instead of shrinking to an empty list", async () => {
    const context = createFailingContext();

    // A DB outage must not be mistaken for "no connectors": the loader throws a
    // distinct fault so tools/list fails loudly rather than silently dropping
    // every external tool.
    // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
    // type-aware lint; capture the rejection explicitly instead.
    const rejection: unknown = await listGatewayExternalMcpTools({
      mode: "advanced",
      context,
      dependencies,
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(McpGatewayLoadError);
  });

  test("answers a call with a retryable internal_error, not unknown_tool, when the load fails", async () => {
    const context = createFailingContext();

    const result = await callGatewayExternalMcpTool({
      mode: "advanced",
      args: {},
      context,
      toolName: "mcp__registry__lookup",
      dependencies,
    });

    const item = result.content.at(0);
    const parsed: ToolErrorEnvelope | undefined =
      item?.type === "text" ? JSON.parse(item.text) : undefined;
    expect(parsed?.error.code).toBe("internal_error");
    expect(parsed?.error.retryable).toBe(true);
    expect(parsed?.error.code).not.toBe("unknown_tool");
    expect(result.isError).toBe(true);
  });

  test("charges the user and connector budget before proxying a call", async () => {
    const callOrder: string[] = [];
    consumeMcpGatewayRateLimitMock.mockImplementation(async () => {
      callOrder.push("consume");
      return true;
    });
    proxyMcpToolCallMock.mockImplementation(async () => {
      callOrder.push("proxy");
      return { content: [] };
    });
    const context = createContext([[row({ cachedTools: [cachedTool] })]]);

    await callGatewayExternalMcpTool({
      mode: "advanced",
      args: {},
      context,
      toolName: "mcp__registry__lookup",
      dependencies,
    });

    expect(consumeMcpGatewayRateLimitMock).toHaveBeenCalledWith({
      connectorSlug: "registry",
      userId: context.userId,
    });
    expect(proxyMcpToolCallMock).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["consume", "proxy"]);
  });

  test("refuses a call over the gateway budget without reaching the connector", async () => {
    consumeMcpGatewayRateLimitMock.mockResolvedValue(false);
    const context = createContext([[row({ cachedTools: [cachedTool] })]]);

    const result = await callGatewayExternalMcpTool({
      mode: "advanced",
      args: {},
      context,
      toolName: "mcp__registry__lookup",
      dependencies,
    });

    const item = result.content.at(0);
    const parsed: ToolErrorEnvelope | undefined =
      item?.type === "text" ? JSON.parse(item.text) : undefined;
    expect(parsed?.error.code).toBe("rate_limited");
    expect(parsed?.error.retryable).toBe(true);
    expect(result.isError).toBe(true);
    expect(proxyMcpToolCallMock).not.toHaveBeenCalled();
  });

  test("read_only writePolicy hides and blocks non-read-only tools in the gateway", async () => {
    const readTool = {
      exposedName: "mcp__registry__lookup",
      inputSchema: { type: "object", properties: {} },
      rawName: "lookup",
      readOnlyHint: true,
    } satisfies CachedMcpToolDefinition;
    const writeTool = {
      exposedName: "mcp__registry__delete",
      inputSchema: { type: "object", properties: {} },
      rawName: "delete",
      readOnlyHint: false,
    } satisfies CachedMcpToolDefinition;
    const unannotatedTool = {
      exposedName: "mcp__registry__unknown",
      inputSchema: { type: "object", properties: {} },
      rawName: "unknown",
    } satisfies CachedMcpToolDefinition;

    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [{ ...activeConnection, writePolicy: "read_only" }],
    });

    const listContext = createContext([
      [row({ cachedTools: [readTool, writeTool, unannotatedTool] })],
    ]);
    const listed = await listGatewayExternalMcpTools({
      mode: "advanced",
      context: listContext,
      dependencies,
    });
    expect(listed.map((t) => t.cachedTool.exposedName)).toEqual([
      "mcp__registry__lookup",
    ]);

    const callContext = createContext([
      [row({ cachedTools: [readTool, writeTool, unannotatedTool] })],
    ]);
    const callResult = await callGatewayExternalMcpTool({
      mode: "advanced",
      args: {},
      context: callContext,
      toolName: "mcp__registry__delete",
      dependencies,
    });
    const item = callResult.content.at(0);
    const parsed: ToolErrorEnvelope | undefined =
      item?.type === "text" ? JSON.parse(item.text) : undefined;
    expect(parsed?.error.code).toBe("unknown_tool");
    expect(proxyMcpToolCallMock).not.toHaveBeenCalled();
  });
});
