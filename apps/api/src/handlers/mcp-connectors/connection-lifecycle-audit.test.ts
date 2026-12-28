import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, mcpConnectors, mcpUserConnections } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createMcpConnection from "@/api/handlers/mcp-connectors/create-connection";
import deleteMcpConnection from "@/api/handlers/mcp-connectors/delete-connection";
import updateMcpConnection from "@/api/handlers/mcp-connectors/update-connection";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const MEMBER = ids.userA2;
const COLLEAGUE = ids.userA1;
const STATIC_TOKEN = "static-token-value";

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const newConnector = async () => {
  const connectorId = createSafeId<"mcpConnector">();
  const connectorSlug = `registry-${connectorId}`;
  await database.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug: connectorSlug,
    displayName: "Registry",
    description: "",
    url: "https://connector.example.test/mcp",
    authType: "bearer",
  });
  return { connectorId, connectorSlug };
};

const connectedAs = async (userId: SafeId<"user">) => {
  const { connectorId } = await newConnector();
  const connectionId = createSafeId<"mcpUserConnection">();
  await database.insert(mcpUserConnections).values({
    id: connectionId,
    organizationId: ids.orgA,
    connectorId,
    userId,
    status: "connected",
    enabled: true,
    writePolicy: "ask_before_writing",
  });
  return { connectionId, connectorId };
};

const memberDb = () =>
  asTestRaw<SafeDb>(createSafeDb(database, [], ids.orgA, MEMBER));

const caller = (safeDb: SafeDb = memberDb()) => ({
  scopedDb: NO_DB,
  safeDb,
  session: { activeOrganizationId: ids.orgA },
  user: { id: MEMBER },
  memberRole: sessionMemberRole("member"),
  audit: createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: MEMBER,
    request: new Request("https://api.example.test/v1/mcp/connections"),
    server: null,
  }),
});

type UpdateContext = Parameters<typeof updateMcpConnection.handler>[0];

const update = async (
  connectionId: SafeId<"mcpUserConnection">,
  body: UpdateContext["body"],
) =>
  await updateMcpConnection.handler(
    createTestHandlerContext<UpdateContext>({
      ...caller(),
      params: { connectionId },
      body,
    }),
  );

const remove = async (connectionId: SafeId<"mcpUserConnection">) =>
  await deleteMcpConnection.handler(
    createTestHandlerContext<Parameters<typeof deleteMcpConnection.handler>[0]>(
      { ...caller(), params: { connectionId } },
    ),
  );

const historyOf = async (connectionId: SafeId<"mcpUserConnection">) =>
  await database
    .select({
      userId: auditLogs.userId,
      action: auditLogs.action,
      resourceType: auditLogs.resourceType,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, connectionId));

const stored = async (connectionId: SafeId<"mcpUserConnection">) =>
  await database
    .select({
      enabled: mcpUserConnections.enabled,
      writePolicy: mcpUserConnections.writePolicy,
    })
    .from(mcpUserConnections)
    .where(eq(mcpUserConnections.id, connectionId));

/** Where the request came from; the test's request says nothing about it. */
const NO_ORIGIN = { forwardedFor: null, ipAddress: null, userAgent: null };

const entry = (action: string, metadata: Record<string, unknown>) => ({
  userId: MEMBER,
  action,
  resourceType: AUDIT_RESOURCE_TYPE.MCP_CONNECTION,
  metadata: { ...metadata, ...NO_ORIGIN },
});

test("connecting with a token is recorded, and the token is readable nowhere", async () => {
  const { connectorId, connectorSlug } = await newConnector();
  const db = memberDb();
  let calls = 0;
  // Only the connector lookup and the save reach the database: the refresh
  // that follows finds no connection, so it never calls the connector.
  const safeDb: SafeDb = async (run, retry) => {
    calls += 1;
    return calls > 2
      ? Result.err(new DatabaseError({ message: "Connection lost" }))
      : await db(run, retry);
  };

  const answer: unknown = await createMcpConnection.handler(
    createTestHandlerContext<Parameters<typeof createMcpConnection.handler>[0]>(
      { ...caller(safeDb), body: { connectorSlug, token: STATIC_TOKEN } },
    ),
  );

  const connections = await database
    .select()
    .from(mcpUserConnections)
    .where(eq(mcpUserConnections.connectorId, connectorId));
  expect(connections).toMatchObject([{ userId: MEMBER, status: "connected" }]);
  const [connection] = connections;
  expect(answer).toEqual({ id: connection?.id, status: "connected" });
  const secret = Buffer.from(connection?.staticTokenEncrypted ?? []);
  expect(secret.byteLength).toBeGreaterThan(0);
  expect(secret.includes(STATIC_TOKEN)).toBe(false);

  const history = connection ? await historyOf(connection.id) : [];
  expect(history).toEqual([
    entry(AUDIT_ACTION.CREATE, {
      connectorId,
      connectorSlug,
      credential: "static_token",
    }),
  ]);
});

test("changing what a connection may write and switching it off are recorded with the new value", async () => {
  const { connectionId, connectorId } = await connectedAs(MEMBER);

  expect(await update(connectionId, { writePolicy: "read_only" })).toEqual({
    id: connectionId,
    enabled: true,
    status: "connected",
    writePolicy: "read_only",
  });
  expect(await update(connectionId, { enabled: false })).toEqual({
    id: connectionId,
    enabled: false,
    status: "connected",
    writePolicy: "read_only",
  });

  expect(await stored(connectionId)).toEqual([
    { enabled: false, writePolicy: "read_only" },
  ]);
  const history = await historyOf(connectionId);
  expect(history).toHaveLength(2);
  expect(history).toContainEqual(
    entry(AUDIT_ACTION.UPDATE, {
      connectorId,
      enabled: false,
      operation: "set_enabled",
    }),
  );
  expect(history).toContainEqual(
    entry(AUDIT_ACTION.UPDATE, {
      connectorId,
      writePolicy: "read_only",
      operation: "set_write_policy",
    }),
  );
});

test("disconnecting removes the connection and is recorded", async () => {
  const { connectionId, connectorId } = await connectedAs(MEMBER);

  expect(await remove(connectionId)).toEqual({ id: connectionId });

  expect(await stored(connectionId)).toEqual([]);
  expect(await historyOf(connectionId)).toEqual([
    entry(AUDIT_ACTION.DELETE, { connectorId }),
  ]);
});

test("a colleague's connection cannot be changed or removed, and nothing is recorded", async () => {
  const { connectionId } = await connectedAs(COLLEAGUE);
  const before = await stored(connectionId);
  expect(before).toHaveLength(1);

  expect(await update(connectionId, { enabled: false })).toMatchObject({
    code: 404,
  });
  expect(await remove(connectionId)).toMatchObject({ code: 404 });

  expect(await stored(connectionId)).toEqual(before);
  expect(await historyOf(connectionId)).toEqual([]);
});
