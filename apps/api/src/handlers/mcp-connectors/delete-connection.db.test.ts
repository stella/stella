import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
  owedWork,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deletesFrom, insertsInto } from "@/api/tests/helpers/intercept-client";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTransactionJournal } from "@/api/tests/helpers/transaction-journal";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import deleteMcpConnection from "./delete-connection";

const AUTHORIZATION_SERVER = "https://auth.example.test";
const CONNECTOR_URL = "https://mcp.example.test";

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

/** Every connection and client has credentials of its own. */
const tokenOf = (connectionId: string) => `token of ${connectionId}`;
const clientSecretOf = (connectorId: string) => `client of ${connectorId}`;

const connect = async (
  connectorId: SafeId<"mcpConnector">,
  {
    accessToken,
    organizationId = ids.orgA,
    userId = ids.userA1,
  }: {
    accessToken?: string | null;
    organizationId?: SafeId<"organization">;
    userId?: SafeId<"user">;
  } = {},
) => {
  const id = createSafeId<"mcpUserConnection">();
  const token = accessToken === undefined ? tokenOf(id) : accessToken;
  await testDb.insert(mcpUserConnections).values({
    id,
    organizationId,
    connectorId,
    userId,
    status: "connected",
    accessTokenEncrypted: token === null ? null : Buffer.from(token),
    accessTokenIv: token === null ? null : Buffer.from("iv"),
    authorizationServerUrl: AUTHORIZATION_SERVER,
  });
  return id;
};

const addConnector = async (organizationId: SafeId<"organization">) => {
  const id = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id,
    slug: `registry-${id}`,
    organizationId,
    displayName: "Registry",
    description: "",
    url: CONNECTOR_URL,
    authType: "oauth2",
    oauthIssuer: AUTHORIZATION_SERVER,
  });
  await testDb.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId,
    connectorId: id,
    authorizationServerUrl: AUTHORIZATION_SERVER,
    clientId: "client",
    clientSecretEncrypted: Buffer.from(clientSecretOf(id)),
    clientSecretIv: Buffer.from("iv"),
    registrationResponse: {},
  });
  return id;
};

/** How a payload carries stored bytes. */
const base64 = (stored: string) => Buffer.from(stored).toString("base64");

/**
 * A connector whose connections a wider delete would also reach: a
 * colleague's to the same tool, and the same person's to another tool and in
 * another organization.
 */
const seedConnector = async () => {
  const connectorId = await addConnector(ids.orgA);
  const otherConnectorId = await addConnector(ids.orgA);
  const colleagues = await connect(connectorId, { userId: ids.userA2 });
  await connect(otherConnectorId);
  const elsewhere = await connect(await addConnector(ids.orgB), {
    organizationId: ids.orgB,
  });
  return {
    connectorId,
    outOfReach: [colleagues, elsewhere],
    neighbors: [ids.userA2, otherConnectorId, ids.orgB],
  };
};

const disconnect = async (
  connectionId: SafeId<"mcpUserConnection">,
  database: TestDatabase = testDb,
) => {
  const request = new Request(
    `https://api.example.test/v1/mcp/connections/${connectionId}`,
    { method: "DELETE" },
  );
  // The provider is asked after the commit, which `owed-work.db.test.ts` runs.
  return await withLostCommitEffects(
    async () =>
      await deleteMcpConnection.handler(
        createTestHandlerContext<
          Parameters<typeof deleteMcpConnection.handler>[0]
        >({
          audit: createAuditRecorder({
            organizationId: ids.orgA,
            workspaceId: null,
            userId: ids.userA1,
            request,
            server: null,
          }),
          params: { connectionId },
          request,
          safeDb: asTestRaw<SafeDb>(
            createSafeDb(database, [], ids.orgA, ids.userA1),
          ),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      ),
  );
};

/** The connection's row gone, and the audit entry that says so. */
const removalOf = (connectionId: SafeId<"mcpUserConnection">) => ({
  audit_logs: [
    {
      type: "inserted" as const,
      row: expect.objectContaining({
        action: "delete",
        organization_id: ids.orgA,
        resource_id: connectionId,
        resource_type: "mcp_connection",
        user_id: ids.userA1,
      }),
    },
  ],
  mcp_user_connections: [
    {
      type: "deleted" as const,
      row: expect.objectContaining({ id: connectionId }),
    },
  ],
});

test("a disconnect removes one connection and owes its tokens' revocation, still encrypted, in one transaction", async () => {
  const { connectorId, neighbors } = await seedConnector();
  const connectionId = await connect(connectorId);
  const journal = createTransactionJournal();

  const { changes, result } = await changedRows(testDb, {
    neighbors,
    act: async () => await disconnect(connectionId, journal.watch(testDb)),
  });

  expect(result).toEqual({ id: connectionId });
  expect(changes).toEqual({
    ...removalOf(connectionId),
    owed_work: [
      {
        type: "inserted",
        row: {
          attempts: 0,
          keep_until: null,
          kind: "mcp_token_revocation",
          organization_id: ids.orgA,
          run_at: expect.any(String),
          source_id: connectionId,
          payload: {
            userId: ids.userA1,
            connectionId,
            connectorId,
            accessTokenEncrypted: base64(tokenOf(connectionId)),
            accessTokenIv: base64("iv"),
            refreshTokenEncrypted: null,
            refreshTokenIv: null,
            authorization: {
              connectorUrl: CONNECTOR_URL,
              authorizationServerUrl: AUTHORIZATION_SERVER,
              connectorIssuer: AUTHORIZATION_SERVER,
              connectorConfirmedEndpointOrigins: null,
              reviewApprovedIssuer: null,
              reviewApprovedEndpointOrigins: null,
              clientId: "client",
              clientSecretEncrypted: base64(clientSecretOf(connectorId)),
              clientSecretIv: base64("iv"),
            },
          },
        },
      },
    ],
  });
  expect(journal.history()).toEqual([
    "begin",
    "delete mcp_user_connections",
    "insert audit_logs",
    "insert owed_work",
    "delete chat_tool_grants",
    "commit",
  ]);
});

test("a disconnect whose owed revocation cannot be stored keeps the connection", async () => {
  const { connectorId } = await seedConnector();
  const connectionId = await connect(connectorId);
  const cut = actBeforeStatement(testDb, {
    matches: insertsInto(owedWork),
    act: async () => await Promise.reject(new TypeError("cut")),
  });

  const { changes, result } = await changedRows(testDb, {
    act: async () => await disconnect(connectionId, cut.database),
  });

  expect(cut.acted()).toBe(true);
  expect(result).toMatchObject({ code: 500 });
  expect(changes).toEqual({});
});

test("a connection without an access token owes no revocation", async () => {
  const { connectorId, neighbors } = await seedConnector();
  const connectionId = await connect(connectorId, { accessToken: null });

  const { changes, result } = await changedRows(testDb, {
    neighbors,
    act: async () => await disconnect(connectionId),
  });

  expect(result).toEqual({ id: connectionId });
  expect(changes).toEqual(removalOf(connectionId));
});

test("the token owed for revocation is the one stored when the connection goes", async () => {
  const { connectorId, neighbors } = await seedConnector();
  const connectionId = await connect(connectorId);
  const refreshed = actBeforeStatement(testDb, {
    matches: deletesFrom(mcpUserConnections),
    act: async (database) =>
      await database
        .update(mcpUserConnections)
        .set({ accessTokenEncrypted: Buffer.from("refreshed") })
        .where(eq(mcpUserConnections.id, connectionId)),
  });

  const { changes } = await changedRows(testDb, {
    neighbors,
    act: async () => await disconnect(connectionId, refreshed.database),
  });

  expect(refreshed.acted()).toBe(true);
  expect(changes).toMatchObject({
    owed_work: [
      { row: { payload: { accessTokenEncrypted: base64("refreshed") } } },
    ],
  });
});

test("an unknown connection, a colleague's, or one in another organization is not found and nothing changes", async () => {
  const { outOfReach } = await seedConnector();

  for (const connectionId of [
    createSafeId<"mcpUserConnection">(),
    ...outOfReach,
  ]) {
    // db-await-in-loop: each refusal is compared on its own.
    const { changes, result } = await changedRows(testDb, {
      act: async () => await disconnect(connectionId),
    });
    expect(result).toMatchObject({ code: 404 });
    expect(changes).toEqual({});
  }
});
