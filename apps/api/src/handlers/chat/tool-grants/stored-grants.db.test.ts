import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  MCP_CONNECTION_WRITE_POLICY,
  MCP_RESPONSE_DISPOSITION,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpOAuthState,
  mcpUserConnections,
} from "@/api/db/schema";
import type {
  CachedMcpToolDefinition,
  McpConnectionWritePolicy,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import getWaitingCallInput from "@/api/handlers/chat/waiting-call-input";
import deleteMcpConnection from "@/api/handlers/mcp-connectors/delete-connection";
import { saveOAuthConnection } from "@/api/handlers/mcp-connectors/oauth-callback";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readChatToolGrantCoverage from "./coverage";
import createChatToolGrant from "./create";

const SEARCH = "mcp__acme__search";
const CREATE = "mcp__acme__create";

let testDb: TestDatabase;
let ids: TestIds;

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

beforeEach(async () => {
  // Organizations and people of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(releaseTestDb);

const memberDb = (userId: SafeId<"user">) =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, userId));

const newThread = async (ownerId: SafeId<"user"> = ids.userA1) => {
  const id = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id,
    organizationId: ids.orgA,
    userId: ownerId,
    title: "Contract review",
  });
  return id;
};

/** A colleague's conversation, shared with the person asking. */
const sharedThread = async (role: "cowork" | "view") => {
  const threadId = await newThread(ids.userA2);
  await testDb.insert(chatThreadShares).values({
    threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA1,
    role,
    invitedByUserId: ids.userA2,
  });
  return threadId;
};

type Tool = Pick<
  CachedMcpToolDefinition,
  "exposedName" | "rawName" | "readOnlyHint"
>;

type Connection = typeof mcpUserConnections.$inferInsert;

type ConnectOptions = {
  slug?: string;
  organizationId?: SafeId<"organization">;
  userId?: SafeId<"user">;
  enabled?: boolean;
  fields?: Partial<Connection>;
  writePolicy?: McpConnectionWritePolicy;
  tools?: Tool[] | null;
};

/** A connector, and one person's connection to it. */
const connect = async ({
  slug = "acme",
  organizationId = ids.orgA,
  userId = ids.userA1,
  enabled = true,
  fields = {},
  writePolicy = MCP_CONNECTION_WRITE_POLICY.allowWrites,
  tools = null,
}: ConnectOptions = {}) => {
  const connectorId = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    slug,
    organizationId,
    displayName: slug,
    description: "",
    url: "https://mcp.example.test",
    authType: "none",
  });
  await testDb.insert(mcpUserConnections).values({
    organizationId,
    connectorId,
    userId,
    status: "connected",
    enabled,
    writePolicy,
    cachedTools:
      tools?.map((tool) => ({ ...tool, inputSchema: { type: "object" } })) ??
      null,
    ...fields,
  });
  return connectorId;
};

type AllowOptions = {
  threadId: SafeId<"chatThread">;
  toolName: string;
  scope?: "conversation" | "always";
  safeDb?: SafeDb;
};

const createGrant = async ({
  threadId,
  toolName,
  scope = "conversation",
  safeDb = memberDb(ids.userA1),
}: AllowOptions) => {
  const request = new Request("https://api.example.test/v1/chat/tool-grants", {
    method: "POST",
  });
  return await createChatToolGrant.handler(
    createTestHandlerContext<Parameters<typeof createChatToolGrant.handler>[0]>(
      {
        audit: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: null,
          userId: ids.userA1,
          request,
          server: null,
        }),
        body: { scope, threadId, toolName },
        request,
        safeDb,
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      },
    ),
  );
};

/** Asks for a grant; answers what the person sees and every row it changed. */
const allow = async (options: AllowOptions) =>
  await changedRows(testDb, { act: async () => await createGrant(options) });

const isCovered = async (
  threadId: SafeId<"chatThread">,
  toolName: string,
  userId = ids.userA1,
) =>
  await readChatToolGrantCoverage.handler(
    createTestHandlerContext<
      Parameters<typeof readChatToolGrantCoverage.handler>[0]
    >({
      audit: NO_AUDIT,
      query: { threadId, toolName },
      request: new Request(
        "https://api.example.test/v1/chat/tool-grants/coverage",
      ),
      safeDb: memberDb(userId),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
    }),
  );

const YES = { covered: true };
const NO = { covered: false };

/** The one grant, and the one audit entry that says so. */
const storedGrant = (grant: Record<string, unknown>) => ({
  audit_logs: [
    {
      type: "inserted",
      row: expect.objectContaining({
        action: "create",
        organization_id: ids.orgA,
        resource_type: "chat_tool_grant",
        user_id: ids.userA1,
      }),
    },
  ],
  chat_tool_grants: [
    {
      type: "inserted",
      row: expect.objectContaining({
        organization_id: ids.orgA,
        user_id: ids.userA1,
        ...grant,
      }),
    },
  ],
});

test("allowing a built-in tool in one conversation covers that tool there, for that person", async () => {
  const threadId = await sharedThread("cowork");
  expect(await isCovered(threadId, "web_search")).toEqual(NO);

  const { changes, result } = await allow({ threadId, toolName: "web_search" });

  expect(result).toMatchObject({ created: true, toolName: "web_search" });
  const stored: unknown = changes;
  expect(stored).toEqual(
    storedGrant({
      chat_thread_id: threadId,
      mcp_connector_id: null,
      scope: "conversation",
      tool_name: "web_search",
    }),
  );
  expect(await isCovered(threadId, "web_search")).toEqual(YES);
  expect(await isCovered(threadId, "fetch_url")).toEqual(NO);
  expect(await isCovered(await newThread(), "web_search")).toEqual(NO);
  expect(await isCovered(threadId, "web_search", ids.userA2)).toEqual(NO);
});

test("always allowing a connector's tool covers that connector in every conversation", async () => {
  const connectorId = await connect();
  await connect({ slug: "other" });

  const { changes, result } = await allow({
    threadId: await newThread(),
    toolName: SEARCH,
    scope: "always",
  });

  expect(result).toMatchObject({ created: true, mcpConnectorId: connectorId });
  const stored: unknown = changes;
  expect(stored).toEqual(
    storedGrant({
      chat_thread_id: null,
      mcp_connector_id: connectorId,
      scope: "always",
      tool_name: null,
    }),
  );
  const elsewhere = await newThread();
  expect(await isCovered(elsewhere, SEARCH)).toEqual(YES);
  expect(await isCovered(elsewhere, CREATE)).toEqual(YES);
  expect(await isCovered(elsewhere, "mcp__other__search")).toEqual(NO);
  expect(await isCovered(elsewhere, "web_search")).toEqual(NO);
});

test.each(["use_connector_secret", "read_document"])(
  "%s can never be allowed in advance",
  async (toolName) => {
    const threadId = await newThread();

    const { changes, result } = await allow({
      threadId,
      toolName,
      scope: "always",
    });

    expect(result).toMatchObject({ code: 409 });
    expect(changes).toEqual({});

    // Nor does a grant stored earlier answer for it.
    await testDb.insert(chatToolGrants).values({
      organizationId: ids.orgA,
      userId: ids.userA1,
      scope: "always",
      toolName,
    });
    expect(await isCovered(threadId, toolName)).toEqual(NO);
  },
);

test("a tool cannot be allowed in a conversation the person may not write in", async () => {
  for (const threadId of [
    await newThread(ids.userA2),
    await sharedThread("view"),
    createSafeId<"chatThread">(),
  ]) {
    const { changes, result } = await allow({
      threadId,
      toolName: "web_search",
    });
    expect(result).toMatchObject({ code: 404 });
    expect(changes).toEqual({});
  }
});

test("losing the right to write in a conversation while allowing a tool there stores no grant", async () => {
  const threadId = await sharedThread("cowork");
  const cut = actBeforeStatement(testDb, {
    matches: (statement) =>
      statement.includes("chat_threads") && /for update/iu.test(statement),
    act: async (database) =>
      await database
        .update(chatThreadShares)
        .set({ role: "view" })
        .where(eq(chatThreadShares.threadId, threadId)),
  });

  const result = await createGrant({
    threadId,
    toolName: "web_search",
    // The change is another person's, so it runs without this one's policies.
    safeDb: safeDbFromScoped(transactionScopedDb(cut.database)),
  });

  expect(cut.acted()).toBe(true);
  expect(result).toMatchObject({ code: 404 });
  expect(
    await testDb
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.chatThreadId, threadId)),
  ).toEqual([]);
});

test("a catalogue connector's tool cannot be allowed on a connection made in another firm", async () => {
  // Every firm sees the catalogue, and its names are taken once for all.
  const slug = `cat${Bun.randomUUIDv7().slice(-8)}`;
  const toolName = `mcp__${slug}__search`;
  const connectorId = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    slug,
    organizationId: null,
    isCurated: true,
    displayName: slug,
    description: "",
    url: "https://mcp.example.test",
    authType: "none",
  });
  try {
    const threadId = await newThread();
    const connectIn = async (organizationId: SafeId<"organization">) => {
      await testDb.insert(mcpUserConnections).values({
        organizationId,
        connectorId,
        userId: ids.userA1,
        status: "connected",
        writePolicy: MCP_CONNECTION_WRITE_POLICY.allowWrites,
      });
    };

    await connectIn(ids.orgB);
    const { changes, result } = await allow({ threadId, toolName });
    expect(result).toMatchObject({ code: 409 });
    expect(changes).toEqual({});

    await connectIn(ids.orgA);
    expect(await createGrant({ threadId, toolName })).toMatchObject({
      created: true,
      mcpConnectorId: connectorId,
    });
  } finally {
    await testDb.delete(mcpConnectors).where(eq(mcpConnectors.id, connectorId));
  }
});

test.each([
  { connection: "switched off", options: () => ({ enabled: false }) },
  { connection: "a colleague's", options: () => ({ userId: ids.userA2 }) },
  {
    connection: "waiting for its sign-in",
    options: () => ({ fields: { status: "needs_approval" as const } }),
  },
  {
    connection: "signed out",
    options: () => ({ fields: { status: "needs_reauth" as const } }),
  },
  {
    connection: "one that only receives answers",
    options: () => ({
      fields: {
        responseDisposition: MCP_RESPONSE_DISPOSITION.receiptOnly,
        responseTargetUrl: "https://mcp.example.test",
        staticTokenEncrypted: Buffer.from("token"),
        staticTokenIv: Buffer.from("iv"),
      },
    }),
  },
])(
  "a connector's tool cannot be allowed when the only connection is $connection",
  async ({ options }) => {
    await connect(options());

    const { changes, result } = await allow({
      threadId: await newThread(),
      toolName: SEARCH,
    });

    expect(result).toMatchObject({ code: 409 });
    expect(changes).toEqual({});
  },
);

test("a tool whose name two connectors could own is neither allowed nor covered", async () => {
  await connect({ slug: "acme-docs" });
  const toolName = "mcp__acme_docs__search";
  const threadId = await newThread();
  await allow({ threadId, toolName, scope: "always" });
  expect(await isCovered(threadId, toolName)).toEqual(YES);

  await connect({ slug: "acme_docs" });

  expect(await isCovered(threadId, toolName)).toEqual(NO);
  const { changes, result } = await allow({ threadId, toolName });
  expect(result).toMatchObject({ code: 409 });
  expect(changes).toEqual({});
});

test("while a connection asks before writing, only tools known to read can be allowed", async () => {
  await connect({
    writePolicy: MCP_CONNECTION_WRITE_POLICY.askBeforeWriting,
    tools: [
      { exposedName: SEARCH, rawName: "search", readOnlyHint: true },
      { exposedName: CREATE, rawName: "create", readOnlyHint: false },
      { exposedName: "mcp__acme__list", rawName: "list" },
      // Two upstream names that read as one: the reading one alone is not enough.
      {
        exposedName: "mcp__acme__get_item__a1b2",
        rawName: "get.item",
        readOnlyHint: true,
      },
      {
        exposedName: "mcp__acme__get_item__c3d4",
        rawName: "get_item",
        readOnlyHint: false,
      },
    ],
  });
  const threadId = await newThread();
  await allow({ threadId, toolName: SEARCH, scope: "always" });

  expect(await isCovered(threadId, SEARCH)).toEqual(YES);
  for (const toolName of [
    CREATE,
    "mcp__acme__list",
    "mcp__acme__get_item",
    "mcp__acme__never_listed",
  ]) {
    expect(await isCovered(threadId, toolName)).toEqual(NO);
    const { changes, result } = await allow({ threadId, toolName });
    expect(result).toMatchObject({ code: 409 });
    expect(changes).toEqual({});
  }
});

test("a connection that asks before writing and has not listed its tools allows none", async () => {
  await connect({ writePolicy: MCP_CONNECTION_WRITE_POLICY.askBeforeWriting });

  const { changes, result } = await allow({
    threadId: await newThread(),
    toolName: SEARCH,
  });

  expect(result).toMatchObject({ code: 409 });
  expect(changes).toEqual({});
});

test("a connector's tool cannot be allowed while the connector is held for review", async () => {
  const connectorId = await connect();
  await testDb.insert(mcpConnectorAuthorizationReviews).values({
    organizationId: ids.orgA,
    connectorId,
    observedIssuer: "https://auth.example.test",
  });

  const { changes, result } = await allow({
    threadId: await newThread(),
    toolName: SEARCH,
  });

  expect(result).toMatchObject({ code: 409 });
  expect(changes).toEqual({});
});

test("the card of a connector held for review is told that nothing can be allowed", async () => {
  const connectorId = await connect({ tools: TOOLS });
  const threadId = await newThread();
  expect(await coversOnCard(threadId, SEARCH)).toEqual({
    type: "none",
    grantCovers: "everything",
  });
  await testDb.insert(mcpConnectorAuthorizationReviews).values({
    organizationId: ids.orgA,
    connectorId,
    observedIssuer: "https://auth.example.test",
  });
  expect(await coversOnCard(threadId, SEARCH)).toEqual({
    type: "none",
    grantCovers: "nothing",
  });
});

const connectionOf = async (connectorId: SafeId<"mcpConnector">) => {
  const rows = await testDb
    .select({ id: mcpUserConnections.id })
    .from(mcpUserConnections)
    .where(
      and(
        eq(mcpUserConnections.connectorId, connectorId),
        eq(mcpUserConnections.userId, ids.userA1),
      ),
    );
  return rows.at(0)?.id ?? panic("The person has no connection");
};

const disconnect = async (connectorId: SafeId<"mcpConnector">) => {
  const connectionId = await connectionOf(connectorId);
  const request = new Request(
    `https://api.example.test/v1/mcp/connections/${connectionId}`,
    { method: "DELETE" },
  );
  return await deleteMcpConnection.handler(
    createTestHandlerContext<Parameters<typeof deleteMcpConnection.handler>[0]>(
      {
        audit: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: null,
          userId: ids.userA1,
          request,
          server: null,
        }),
        params: { connectionId },
        request,
        safeDb: memberDb(ids.userA1),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      },
    ),
  );
};

test("disconnecting a connector removes what the person allowed for it, and nothing else", async () => {
  const connectorId = await connect();
  const otherConnectorId = await connect({ slug: "other" });
  const threadId = await newThread();
  await createGrant({ threadId, toolName: SEARCH, scope: "always" });
  await createGrant({ threadId, toolName: CREATE });
  await createGrant({ threadId, toolName: "web_search", scope: "always" });
  await createGrant({ threadId, toolName: "mcp__other__search" });
  // A colleague's choice for the same connector, and the same person's in
  // another organization.
  await testDb.insert(mcpUserConnections).values({
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA2,
    status: "connected",
  });
  const elsewhere = await connect({ organizationId: ids.orgB });
  await testDb.insert(chatToolGrants).values([
    {
      organizationId: ids.orgA,
      userId: ids.userA2,
      scope: "always",
      mcpConnectorId: connectorId,
    },
    {
      organizationId: ids.orgB,
      userId: ids.userA1,
      scope: "always",
      mcpConnectorId: elsewhere,
    },
  ]);
  const connectionId = await connectionOf(connectorId);

  const { changes, result } = await changedRows(testDb, {
    neighbors: [ids.userA2, otherConnectorId, ids.orgB, "web_search"],
    act: async () => await disconnect(connectorId),
  });

  expect(result).toEqual({ id: connectionId });
  const removed: unknown = changes;
  expect(removed).toEqual({
    audit_logs: expect.arrayContaining(
      [
        { resource_type: "mcp_connection" },
        {
          resource_type: "chat_tool_grant",
          metadata: expect.objectContaining({ scope: "always" }),
        },
        {
          resource_type: "chat_tool_grant",
          metadata: expect.objectContaining({ scope: "conversation" }),
        },
      ].map((entry) => ({
        type: "inserted",
        row: expect.objectContaining({
          action: "delete",
          organization_id: ids.orgA,
          user_id: ids.userA1,
          ...entry,
        }),
      })),
    ),
    chat_tool_grants: expect.arrayContaining(
      ["always", "conversation"].map((scope) => ({
        type: "deleted",
        row: expect.objectContaining({
          mcp_connector_id: connectorId,
          organization_id: ids.orgA,
          scope,
          user_id: ids.userA1,
        }),
      })),
    ),
    mcp_user_connections: [
      {
        type: "deleted",
        row: expect.objectContaining({ id: connectionId }),
      },
    ],
  });
  expect(changes["audit_logs"]).toHaveLength(3);
  expect(changes["chat_tool_grants"]).toHaveLength(2);

  await testDb.insert(mcpUserConnections).values({
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
    writePolicy: MCP_CONNECTION_WRITE_POLICY.allowWrites,
  });
  expect(await isCovered(threadId, SEARCH)).toEqual(NO);
});

test("signing in again to a connection that expired keeps what the person allowed", async () => {
  const connectorId = await connect();
  const threadId = await newThread();
  await createGrant({ threadId, toolName: SEARCH, scope: "always" });
  const connectionId = await connectionOf(connectorId);
  await testDb
    .update(mcpUserConnections)
    .set({ status: "needs_reauth" })
    .where(eq(mcpUserConnections.id, connectionId));
  expect(await isCovered(threadId, SEARCH)).toEqual(NO);
  const pending = {
    authorizationServerUrl: "https://auth.example.test",
    connectorId,
    organizationId: ids.orgA,
    resourceUrl: "https://mcp.example.test",
  };
  const state = `state-${Bun.randomUUIDv7()}`;
  await testDb.insert(mcpOAuthState).values({
    ...pending,
    state,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/callback",
  });

  const saved = await saveOAuthConnection({
    safeDb: memberDb(ids.userA1),
    recordAuditEvent: auditRecorderDouble(),
    pending,
    state,
    connectorSlug: "acme",
    userId: ids.userA1,
    token: { access_token: "access" },
  });

  expect(Result.isOk(saved)).toBe(true);
  expect(await connectionOf(connectorId)).toBe(connectionId);
  expect(await isCovered(threadId, SEARCH)).toEqual(YES);
});

/** What the card of a call to `toolName` is told a standing answer covers. */
const coversOnCard = async (
  threadId: SafeId<"chatThread">,
  toolName: string | undefined,
  userId: SafeId<"user"> = ids.userA1,
) => {
  const answer = await getWaitingCallInput.handler(
    createTestHandlerContext<Parameters<typeof getWaitingCallInput.handler>[0]>(
      {
        audit: NO_AUDIT,
        params: { threadId, toolCallId: "call-1" },
        query: { toolName },
        safeDb: memberDb(userId),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: userId },
      },
    ),
  );
  return answer;
};

const TOOLS = [
  { exposedName: SEARCH, rawName: "search", readOnlyHint: true },
  { exposedName: CREATE, rawName: "create" },
];

test.each([
  [MCP_CONNECTION_WRITE_POLICY.allowWrites, SEARCH, "everything"],
  [MCP_CONNECTION_WRITE_POLICY.allowWrites, CREATE, "everything"],
  [MCP_CONNECTION_WRITE_POLICY.askBeforeWriting, SEARCH, "reading"],
  [MCP_CONNECTION_WRITE_POLICY.askBeforeWriting, CREATE, "nothing"],
  [MCP_CONNECTION_WRITE_POLICY.readOnly, SEARCH, "reading"],
  [MCP_CONNECTION_WRITE_POLICY.readOnly, CREATE, "nothing"],
] as const)(
  "with %s, the card of %s is told %s, and a grant is stored exactly where it covers something",
  async (writePolicy, toolName, grantCovers) => {
    await connect({ writePolicy, tools: TOOLS });
    const threadId = await newThread();
    expect(await coversOnCard(threadId, toolName)).toEqual({
      type: "none",
      grantCovers,
    });
    await createGrant({ threadId, toolName });
    const stored = await testDb
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.userId, ids.userA1));
    expect(stored).toHaveLength(grantCovers === "nothing" ? 0 : 1);
  },
);

test("the card is told only of the reader's own, enabled connection", async () => {
  const threadId = await newThread();
  await connect({ userId: ids.userA2, tools: TOOLS });
  await connect({ slug: "paused", enabled: false });
  for (const toolName of [SEARCH, "mcp__paused__search", "web_search"]) {
    expect(await coversOnCard(threadId, toolName)).toEqual({
      type: "none",
      grantCovers: "nothing",
    });
  }
  expect(await coversOnCard(threadId, SEARCH, ids.userA2)).toEqual({
    type: "none",
    grantCovers: "everything",
  });
  // A request that names no tool is answered as before.
  expect(await coversOnCard(threadId, undefined)).toEqual({ type: "none" });
});
