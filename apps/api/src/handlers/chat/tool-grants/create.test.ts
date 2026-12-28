import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";

import {
  auditLogs,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  MCP_CONNECTION_WRITE_POLICY,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import readChatToolGrantCoverage from "@/api/handlers/chat/tool-grants/coverage";
import createChatToolGrant from "@/api/handlers/chat/tool-grants/create";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const OWNER = ids.userA1;
const COWORKER = ids.userA2;
const VIEWER = ids.userAdmin;

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const newThread = async () => {
  const threadId = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: OWNER,
    title: "Lease review",
  });
  return threadId;
};

const newSharedThread = async () => {
  const threadId = await newThread();
  const share = {
    threadId,
    organizationId: ids.orgA,
    invitedByUserId: OWNER,
    targetKind: "member" as const,
  };
  await database.insert(chatThreadShares).values([
    { ...share, userId: COWORKER, role: CHAT_THREAD_PARTICIPANT_ROLE.cowork },
    { ...share, userId: VIEWER, role: CHAT_THREAD_PARTICIPANT_ROLE.view },
  ]);
  return threadId;
};

type NewConnectionOptions = {
  slug: string;
  userId: SafeId<"user">;
  enabled?: boolean;
};

const newConnection = async ({
  slug,
  userId,
  enabled = true,
}: NewConnectionOptions) => {
  const connectorId = createSafeId<"mcpConnector">();
  await database.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug,
    displayName: slug,
    description: "",
    url: `https://${connectorId}.example.test`,
    authType: "oauth2",
  });
  await database.insert(mcpUserConnections).values({
    organizationId: ids.orgA,
    connectorId,
    userId,
    status: "connected",
    enabled,
    writePolicy: MCP_CONNECTION_WRITE_POLICY.allowWrites,
  });
  return connectorId;
};

type Grant = {
  scope: "conversation" | "always";
  threadId: SafeId<"chatThread">;
  toolName: string;
};

const requestOf = (userId: SafeId<"user">) => ({
  scopedDb: NO_DB,
  safeDb: createSafeDb(database, [], ids.orgA, userId),
  session: { activeOrganizationId: ids.orgA },
  user: { id: userId },
  memberRole: sessionMemberRole("member"),
});

const grant = async (userId: SafeId<"user">, body: Grant) =>
  await createChatToolGrant.handler(
    createTestHandlerContext<Parameters<typeof createChatToolGrant.handler>[0]>(
      {
        ...requestOf(userId),
        body,
        audit: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: null,
          userId,
          request: new Request("https://example.test/tool-grants"),
          server: null,
        }),
      },
    ),
  );

const coverage = async (
  userId: SafeId<"user">,
  query: Pick<Grant, "threadId" | "toolName">,
) =>
  await readChatToolGrantCoverage.handler(
    createTestHandlerContext<
      Parameters<typeof readChatToolGrantCoverage.handler>[0]
    >({ ...requestOf(userId), query, audit: NO_AUDIT }),
  );

/** What `userId` holds, and how many grants the history says they stored. */
const stored = async (userId: SafeId<"user">) => ({
  grants: await database
    .select({
      scope: chatToolGrants.scope,
      threadId: chatToolGrants.chatThreadId,
      toolName: chatToolGrants.toolName,
      connectorId: chatToolGrants.mcpConnectorId,
    })
    .from(chatToolGrants)
    .where(
      and(
        eq(chatToolGrants.organizationId, ids.orgA),
        eq(chatToolGrants.userId, userId),
      ),
    ),
  recorded: await database.$count(
    auditLogs,
    and(
      eq(auditLogs.organizationId, ids.orgA),
      eq(auditLogs.userId, userId),
      eq(auditLogs.action, AUDIT_ACTION.CREATE),
      eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_TOOL_GRANT),
    ),
  ),
});

/** `attempt` is refused with `code` and leaves nothing behind for `userId`. */
const refused = async (
  userId: SafeId<"user">,
  { code, ...body }: Grant & { code: 404 | 409 },
) => {
  const before = await stored(userId);
  expect(await grant(userId, body)).toMatchObject({ code });
  expect(await stored(userId)).toEqual(before);
};

describe("a standing approval for a chat tool", () => {
  test("in a shared thread belongs to the co-worker who gave it, and a viewer gives none", async () => {
    const threadId = await newSharedThread();
    const elsewhere = await newSharedThread();
    const web = { threadId, toolName: "web_search" };

    await refused(VIEWER, { code: 404, scope: "conversation", ...web });
    const before = await stored(COWORKER);
    expect(
      await grant(COWORKER, { scope: "conversation", ...web }),
    ).toMatchObject({ created: true });

    const after = await stored(COWORKER);
    expect(after.recorded).toBe(before.recorded + 1);
    expect(after.grants).toContainEqual({
      scope: "conversation",
      threadId,
      toolName: "web_search",
      connectorId: null,
    });
    expect(await coverage(COWORKER, web)).toEqual({ covered: true });
    expect(await coverage(OWNER, web)).toEqual({ covered: false });
    expect(await coverage(VIEWER, web)).toEqual({ covered: false });
    expect(await coverage(COWORKER, { ...web, threadId: elsewhere })).toEqual({
      covered: false,
    });
  });

  test("needs a conversation the person takes part in", async () => {
    await refused(COWORKER, {
      code: 404,
      scope: "always",
      threadId: await newThread(),
      toolName: "web_search",
    });
  });

  test("is refused for a tool that asks every time, and one stored anyway covers nothing", async () => {
    const threadId = await newThread();
    for (const toolName of ["use_connector_secret", "read_document"]) {
      await refused(OWNER, { code: 409, scope: "always", threadId, toolName });
    }
    const toolName = "use_connector_secret";
    await database.insert(chatToolGrants).values({
      organizationId: ids.orgA,
      userId: OWNER,
      scope: "always",
      toolName,
    });
    expect(await coverage(OWNER, { threadId, toolName })).toEqual({
      covered: false,
    });
  });

  test("for an external tool covers its connector in every conversation", async () => {
    const connectorId = await newConnection({ slug: "acme", userId: OWNER });
    const threadId = await newThread();
    expect(
      await grant(OWNER, {
        scope: "always",
        threadId,
        toolName: "mcp__acme__search",
      }),
    ).toMatchObject({
      created: true,
      mcpConnectorId: connectorId,
      toolName: null,
    });
    expect((await stored(OWNER)).grants).toContainEqual({
      scope: "always",
      threadId: null,
      toolName: null,
      connectorId,
    });
    expect(
      await coverage(OWNER, {
        threadId: await newThread(),
        toolName: "mcp__acme__fetch",
      }),
    ).toEqual({ covered: true });
  });

  test("for an external tool stops covering once a second connector goes by the same name", async () => {
    const threadId = await newThread();
    const tool = { threadId, toolName: "mcp__case_files__search" };
    await newConnection({ slug: "case-files", userId: OWNER });
    await grant(OWNER, { scope: "always", ...tool });
    expect(await coverage(OWNER, tool)).toEqual({ covered: true });

    await newConnection({ slug: "case_files", userId: OWNER });
    expect(await coverage(OWNER, tool)).toEqual({ covered: false });
  });

  test("needs the person's own connector, switched on and the only one of its name", async () => {
    await newConnection({ slug: "colleague", userId: COWORKER });
    await newConnection({ slug: "paused", userId: OWNER, enabled: false });
    await newConnection({ slug: "acme-docs", userId: OWNER });
    await newConnection({ slug: "acme_docs", userId: OWNER });
    const threadId = await newThread();
    for (const slug of ["unknown", "colleague", "paused", "acme_docs"]) {
      await refused(OWNER, {
        code: 409,
        scope: "always",
        threadId,
        toolName: `mcp__${slug}__search`,
      });
    }
  });
});
