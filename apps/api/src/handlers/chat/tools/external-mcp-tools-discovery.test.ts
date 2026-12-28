import type { AnyServerTool } from "@tanstack/ai";
import type { MCPClient } from "@tanstack/ai-mcp";
import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as v from "valibot";

import { loadExternalMcpToolsForUser } from "@/api/handlers/chat/tools/external-mcp-tools";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { connectorAccountOf } from "@/api/lib/chat/placeholder-origins";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { createMcpClientForConnection } from "@/api/lib/mcp-upstream/connections";
import type { LoadedMcpConnection } from "@/api/lib/mcp-upstream/connections";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { createConnectorServer } from "@/api/tests/helpers/connector-server";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const flushMicrotasks = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
};

const loadActiveMcpConnectionsForUserMock = mock();
const createMcpClientForConnectionMock = mock();
const withTimeoutMock =
  mock<
    (
      operation: () => Promise<unknown>,
      opts: { label: string; timeoutMs: number },
    ) => Promise<unknown>
  >();

const dependencies = asTestRaw<
  NonNullable<Parameters<typeof loadExternalMcpToolsForUser>[0]["dependencies"]>
>({
  createMcpClientForConnection: createMcpClientForConnectionMock,
  loadActiveMcpConnectionsForUser: loadActiveMcpConnectionsForUserMock,
  withTimeout: withTimeoutMock,
});

const loadExternalMcpToolsForUserForTest = async (
  input: Omit<
    Parameters<typeof loadExternalMcpToolsForUser>[0],
    "dependencies" | "permit"
  >,
) =>
  await loadExternalMcpToolsForUser({
    ...input,
    permit: grantThirdPartyOutboundPermit(),
    dependencies,
  });

const orgId = toSafeId<"organization">("org-test");
const userId = toSafeId<"user">("user-test");
const stubSafeDb = () => {
  throw new Error("safeDb stub must not be called");
};

type FakeMcpClient = {
  close: ReturnType<typeof mock<() => Promise<void>>>;
  getDiscoverResult: MCPClient["getDiscoverResult"];
  tools: ReturnType<typeof mock<() => Promise<AnyServerTool[]>>>;
};

const buildRow = (): LoadedMcpConnection => ({
  responseDisposition: "normal",
  writePolicy: "ask_before_writing",
  allowedTools: null,
  connectorId: toSafeId<"mcpConnector">("connector-test"),
  description: "Test connector",
  displayName: "Test Connector",
  slug: "test-connector",
  type: "none",
  url: "https://mcp.example.test",
  accountRevision: 1,
  userConnectionId: toSafeId<"mcpUserConnection">("connection-test"),
});

const buildFakeClient = (
  overrides: Partial<FakeMcpClient> = {},
): FakeMcpClient => ({
  close: mock(async () => undefined),
  getDiscoverResult: () => undefined,
  tools: mock(async () => []),
  ...overrides,
});

const createDeferred = <T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} => {
  let resolveDeferred!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveDeferred = resolve;
  });
  return { promise, resolve: resolveDeferred };
};

// SAFETY: test double — the fake client's `close`/`tools` cover the only
// members `loadConnectorTools` exercises; the rest of the `MCPClient`
// surface (resources, prompts, callTool, ...) is intentionally
// unimplemented.
const asMcpClient = (client: FakeMcpClient): MCPClient =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double; MCPClient's full surface isn't exercised by loadConnectorTools
  client as unknown as MCPClient;

const passThroughTimeout = async (
  operation: () => Promise<unknown>,
): Promise<unknown> => await operation();

// The real capture path runs; only the sink is in memory, and installing per
// test clears its repeat-suppression window.
let analytics: RecordingAnalytics;
let metricLines: string[] = [];

const metricLineSchema = v.record(v.string(), v.unknown());

/** The recorded loads, without the time each one took. */
const recordedLoads = () =>
  metricLines
    .map((line) => v.parse(metricLineSchema, JSON.parse(line)))
    .filter(({ event }) => event === "chat.connector.load")
    .map(({ durationMs, ...load }) => {
      expect(durationMs).toBeGreaterThanOrEqual(0);
      return load;
    });

beforeEach(() => {
  analytics = installRecordingAnalytics();
  metricLines = [];
  setMetricLineSinkForTesting((line) => {
    metricLines.push(line);
  });
  loadActiveMcpConnectionsForUserMock.mockReset();
  createMcpClientForConnectionMock.mockReset();
  withTimeoutMock.mockReset();
  withTimeoutMock.mockImplementation(passThroughTimeout);
});

afterEach(() => {
  analytics.restore();
  resetMetricLineSinkForTesting();
});

describe("loadExternalMcpToolsForUser client lifecycle", () => {
  test("keeps the discovered client usable for long-running tool execution", async () => {
    const row = buildRow();
    const fakeClient = buildFakeClient();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [row],
    });
    createMcpClientForConnectionMock.mockResolvedValue({
      status: "connected",
      accountRevision: 1,
      client: asMcpClient(fakeClient),
    });

    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });

    expect(fakeClient.tools).toHaveBeenCalledWith({
      callToolTimeoutMs: 5 * 60_000,
    });
    await loaded.close();
  });

  test("closes the MCP client when discovery fails after the client is created", async () => {
    const row = buildRow();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [row],
    });

    const fakeClient = buildFakeClient({
      tools: mock(async () => {
        throw new Error("upstream tools() call failed");
      }),
    });
    createMcpClientForConnectionMock.mockResolvedValue({
      status: "connected",
      accountRevision: 1,
      client: asMcpClient(fakeClient),
    });

    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });

    expect(loaded.connectors).toEqual([]);
    expect(fakeClient.close).toHaveBeenCalledTimes(1);
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "Error",
        connectorSlug: "test-connector",
        source: "external-mcp-tools",
      },
    ]);

    // The whole-load `close()` never learned about this client (discovery
    // discarded it before returning), so it must not double-close.
    await loaded.close();
    expect(fakeClient.close).toHaveBeenCalledTimes(1);
  });

  test("closes the MCP client when it settles late after a discovery timeout", async () => {
    const row = buildRow();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [row],
    });

    const clientCreation = createDeferred<{
      status: "connected";
      accountRevision: number;
      client: MCPClient;
    }>();
    const closeCalled = createDeferred<undefined>();
    const fakeClient = buildFakeClient({
      close: mock(async () => {
        closeCalled.resolve(undefined);
      }),
    });
    createMcpClientForConnectionMock.mockReturnValue(clientCreation.promise);

    withTimeoutMock.mockImplementation(async (operation, opts) => {
      // Mirrors the real `withTimeout`: the timer wins the race and the
      // caller moves on, but the still-running `operation()` (the
      // `discovery` promise) is left to settle on its own.
      void operation();
      throw new TimeoutError({
        message: `${opts.label} exceeded ${opts.timeoutMs}ms`,
        label: opts.label,
        timeoutMs: opts.timeoutMs, // timeout: error payload copied from the caller, not a deadline
      });
    });

    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });

    // The connector is discarded immediately: the caller never sees this
    // client, so it can only be closed by the abandoned-discovery path.
    expect(loaded.connectors).toEqual([]);
    expect(fakeClient.close).not.toHaveBeenCalled();

    // Discovery settles well after the timeout already gave up on it.
    clientCreation.resolve({
      status: "connected",
      accountRevision: 1,
      client: asMcpClient(fakeClient),
    });
    await closeCalled.promise;

    expect(fakeClient.close).toHaveBeenCalledTimes(1);
  });

  test("closes the MCP client immediately on timeout when the client was already created and tools() is the hung step", async () => {
    const row = buildRow();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [row],
    });

    // Never resolves — simulates `client.tools()` (not client creation)
    // being the step that hangs past the aggregate discovery timeout.
    const hangingTools = createDeferred<never[]>();
    const fakeClient = buildFakeClient({
      tools: mock(async () => await hangingTools.promise),
    });
    createMcpClientForConnectionMock.mockResolvedValue({
      status: "connected",
      accountRevision: 1,
      client: asMcpClient(fakeClient),
    });

    withTimeoutMock.mockImplementation(async (operation, opts) => {
      // Mirrors the real `withTimeout`, but flushes microtasks first so the
      // still-running `discovery` promise has a chance to resolve
      // `createMcpClientForConnection` (already-resolved) and assign its
      // closure's `client` variable before hanging on `client.tools()` —
      // otherwise this test could not distinguish "client known" from
      // "client not yet created" at the moment the timeout fires.
      void operation();
      await flushMicrotasks();
      throw new TimeoutError({
        message: `${opts.label} exceeded ${opts.timeoutMs}ms`,
        label: opts.label,
        timeoutMs: opts.timeoutMs, // timeout: error payload copied from the caller, not a deadline
      });
    });

    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });

    expect(loaded.connectors).toEqual([]);
    // The client was already known when the timeout fired, so it is closed
    // right away — the fix does not wait for the permanently-hung
    // `tools()` call to settle before closing the leaked client/sockets.
    expect(fakeClient.close).toHaveBeenCalledTimes(1);
    expect(recordedLoads()).toEqual([
      {
        event: "chat.connector.load",
        protocol: "legacy",
        outcome: "timed_out",
        requests: 0,
      },
    ]);
  });
});

describe("loadExternalMcpToolsForUser across connectors", () => {
  test("discovers every connector at once and keeps the listing's order", async () => {
    const first: LoadedMcpConnection = {
      ...buildRow(),
      connectorId: toSafeId<"mcpConnector">("connector-first"),
      slug: "first",
      accountRevision: 1,
      userConnectionId: toSafeId<"mcpUserConnection">("connection-first"),
    };
    const second: LoadedMcpConnection = {
      ...buildRow(),
      connectorId: toSafeId<"mcpConnector">("connector-second"),
      slug: "second",
      accountRevision: 1,
      userConnectionId: toSafeId<"mcpUserConnection">("connection-second"),
    };
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [first, second],
    });
    // The first connector answers only once the second has started, so a
    // discovery that waited for one connector before the next never settles.
    const secondStarted = createDeferred<undefined>();
    createMcpClientForConnectionMock.mockImplementation(
      async ({ row }: { row: LoadedMcpConnection }) => {
        if (row.slug === "first") {
          await secondStarted.promise;
        } else {
          secondStarted.resolve(undefined);
        }
        return {
          status: "connected" as const,
          accountRevision: row.accountRevision,
          client: asMcpClient(
            buildFakeClient({
              tools: mock(async (): Promise<AnyServerTool[]> => [
                {
                  name: "lookup",
                  description: "Look up one record",
                  __toolSide: "server",
                  inputSchema: { type: "object", properties: {} },
                },
              ]),
            }),
          ),
        };
      },
    );

    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });

    expect(loaded.connectors.map((connector) => connector.slug)).toEqual([
      "first",
      "second",
    ]);
    const names = ["mcp__first__lookup", "mcp__second__lookup"];
    expect(Object.keys(loaded.tools.toMap())).toEqual(names);
    const sourceTools = await loaded.source.tools();
    expect(sourceTools.map((tool) => tool.name)).toEqual(names);
    for (const tool of sourceTools) {
      expect(loaded.tools.toMap()[tool.name]).toBe(tool);
    }
    await loaded.close();
  });
});

describe("loadExternalMcpToolsForUser for a member who connects again", () => {
  test("names the account whose credential the client uses", async () => {
    const row = buildRow();
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [row],
    });
    createMcpClientForConnectionMock.mockResolvedValue({
      status: "connected",
      accountRevision: 2,
      client: asMcpClient(
        buildFakeClient({
          tools: mock(async (): Promise<AnyServerTool[]> => [
            {
              name: "lookup",
              description: "Look up one record",
              __toolSide: "server",
              inputSchema: { type: "object", properties: {} },
            },
          ]),
        }),
      ),
    });
    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });
    expect([...loaded.source.accounts.values()]).toEqual([
      connectorAccountOf({ ...row, accountRevision: 2 }),
    ]);
    await loaded.close();
  });
});

describe("loadExternalMcpToolsForUser against a connector's server", () => {
  const loadFrom = async (
    options: Parameters<typeof createConnectorServer>[0],
  ) => {
    const server = createConnectorServer(options);
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [buildRow()],
    });
    createMcpClientForConnectionMock.mockImplementation(
      async (input: Parameters<typeof createMcpClientForConnection>[0]) =>
        await createMcpClientForConnection({
          ...input,
          outboundFetch: server.outboundFetch,
        }),
    );
    const loaded = await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: asTestRaw(async () => await Promise.resolve(Result.ok([]))),
      userId,
    });
    return { loaded, server };
  };

  test("ends the server's session when listing its tools fails", async () => {
    const { loaded, server } = await loadFrom({
      protocol: "older",
      sessionId: "session-1",
      failingMethod: "tools/list",
    });
    expect(loaded.connectors).toEqual([]);
    await flushMicrotasks();
    expect(server.sessionEnds).toHaveLength(1);

    await loaded.close();
    await flushMicrotasks();
    expect(server.sessionEnds).toHaveLength(1);
  });

  test.each([
    {
      server: { protocol: "older", sessionId: "session-1" },
      load: { protocol: "legacy", outcome: "loaded", requests: 5 },
    },
    {
      server: { protocol: "newer" },
      load: { protocol: "modern", outcome: "loaded", requests: 2 },
    },
    {
      server: { protocol: "older", failingMethod: "tools/list" },
      load: { protocol: "legacy", outcome: "failed", requests: 5 },
    },
    {
      // The request that ends the session is not part of the load.
      server: {
        protocol: "older",
        failingMethod: "notifications/initialized",
        sessionId: "session-1",
      },
      load: { protocol: "unknown", outcome: "failed", requests: 3 },
    },
    {
      server: { protocol: "older", failingMethod: "initialize" },
      load: { protocol: "unknown", outcome: "failed", requests: 2 },
    },
  ] as const)("records the load: $load", async ({ load, server: options }) => {
    const { loaded } = await loadFrom(options);
    // The exact record: anything that names the connector would show here.
    expect(recordedLoads()).toEqual([
      { event: "chat.connector.load", ...load },
    ]);
    await loaded.close();
  });

  test("records a connector the member has no usable credential for", async () => {
    loadActiveMcpConnectionsForUserMock.mockResolvedValue({
      status: "loaded",
      connections: [buildRow()],
    });
    createMcpClientForConnectionMock.mockResolvedValue({
      status: "unavailable",
    });
    await loadExternalMcpToolsForUserForTest({
      nullUnionStrategy: "json-schema",
      organizationId: orgId,
      safeDb: stubSafeDb,
      userId,
    });
    expect(recordedLoads()).toEqual([
      {
        event: "chat.connector.load",
        protocol: "unknown",
        outcome: "skipped",
        requests: 0,
      },
    ]);
  });
});
