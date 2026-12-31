import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";

import {
  chatToolGrants,
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
  owedWork,
} from "@/api/db/schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { revokeOrganizationMemberAuthArtifacts } from "@/api/lib/auth-artifacts";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { defineOwedWork, drainOwedWork } from "@/api/lib/idempotency/owed-work";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import { removeMcpConnector } from "@/api/lib/mcp-upstream/connector-removal";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const AUTHORIZATION_SERVER = "https://auth.example.test";

const remove = async (options: Parameters<typeof removeMcpConnector>[1]) =>
  await withAggregateTransaction(
    executeRowsDatabase(testDb),
    async (tx) => await removeMcpConnector(tx, options),
  );

let testDb: TestDatabase;
let ids: TestIds;

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

beforeEach(async () => {
  // Organizations, people and matters of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterEach(async () => {
  await testDb.delete(owedWork);
});

afterAll(async () => {
  await releaseTestDb();
});

const connector = async (organizationId: SafeId<"organization">) => {
  const id = createSafeId<"mcpConnector">();
  const slug = `registry-${id}`;
  await testDb.insert(mcpConnectors).values({
    id,
    slug,
    organizationId,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "oauth2",
    oauthIssuer: AUTHORIZATION_SERVER,
  });
  await testDb.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId,
    connectorId: id,
    authorizationServerUrl: AUTHORIZATION_SERVER,
    clientId: "client",
    registrationResponse: {},
  });
  return { id, slug };
};

const connect = async (
  connectorId: SafeId<"mcpConnector">,
  organizationId: SafeId<"organization">,
  userId: string,
) => {
  const id = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id,
    organizationId,
    connectorId,
    userId,
    status: "connected",
    accessTokenEncrypted: Buffer.from([1, 2]),
    accessTokenIv: Buffer.from([3]),
    authorizationServerUrl: AUTHORIZATION_SERVER,
  });
  return id;
};

test("a removed connector leaves every member's tokens for revocation, once", async () => {
  const removed = await connector(ids.orgA);
  const kept = await connector(ids.orgA);
  const connections = [
    await connect(removed.id, ids.orgA, ids.userA1),
    await connect(removed.id, ids.orgA, ids.userA2),
  ];
  const other = await connect(kept.id, ids.orgA, ids.userA1);
  const audited: Parameters<AuditRecorder>[1][] = [];

  const answer = await withLostCommitEffects(
    async () =>
      await remove({
        organizationId: ids.orgA,
        slug: removed.slug,
        recordAuditEvent: async (_tx, event) => {
          audited.push(event);
          await Promise.resolve();
        },
      }),
  );

  expect(answer).toEqual({ slug: removed.slug });
  // Each member's connection has an entry of its own beside the connector's.
  expect(
    audited
      .flat()
      .map((event) => event.resourceId)
      .toSorted(),
  ).toEqual([...connections, ids.orgA].toSorted());
  expect(
    await testDb.$count(mcpConnectors, eq(mcpConnectors.id, removed.id)),
  ).toBe(0);
  expect(
    await testDb
      .select({ id: mcpUserConnections.id })
      .from(mcpUserConnections)
      .where(eq(mcpUserConnections.organizationId, ids.orgA)),
  ).toEqual([{ id: other }]);
  expect(
    await testDb.$count(
      owedWork,
      sql`${owedWork.keepUntil} BETWEEN now() + interval '23 hours' AND now() + interval '24 hours'`,
    ),
  ).toBe(connections.length);

  const asked: string[] = [];
  const works = {
    ...OWED_WORKS,
    mcp_token_revocation: defineOwedWork(
      "mcp_token_revocation",
      async ({ payload }) => {
        expect(payload.authorization).toMatchObject({
          connectorUrl: "https://mcp.example.test",
          connectorIssuer: AUTHORIZATION_SERVER,
          clientId: "client",
        });
        asked.push(payload.connectionId);
        return await Promise.resolve(Result.ok());
      },
    ),
  };
  // The first run already finds the rows due.
  for (let run = 0; run < 2; run += 1) {
    // db-await-in-loop: the second run finds nothing left
    await drainOwedWork({
      db: executeRowsDatabase(testDb),
      works,
      limit: 20,
      signal: new AbortController().signal,
    });
  }
  expect(asked.toSorted()).toEqual(connections.toSorted());
  expect(await testDb.$count(owedWork)).toBe(0);
});

test("a removed connector takes every member's stored choices for it along", async () => {
  const removed = await connector(ids.orgA);
  const kept = await connector(ids.orgA);
  await connect(removed.id, ids.orgA, ids.userA1);
  // The second member has no connection to it.
  await testDb.insert(chatToolGrants).values(
    [
      { userId: ids.userA1, mcpConnectorId: removed.id },
      { userId: ids.userA2, mcpConnectorId: removed.id },
      { userId: ids.userA1, mcpConnectorId: kept.id },
    ].map((choice) => ({
      ...choice,
      organizationId: ids.orgA,
      scope: "always" as const,
    })),
  );

  await withLostCommitEffects(
    async () =>
      await remove({
        organizationId: ids.orgA,
        slug: removed.slug,
        recordAuditEvent: async () => await Promise.resolve(),
      }),
  );

  expect(
    await testDb
      .select({
        userId: chatToolGrants.userId,
        connectorId: chatToolGrants.mcpConnectorId,
      })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.organizationId, ids.orgA)),
  ).toEqual([{ userId: ids.userA1, connectorId: kept.id }]);
});

test("a member who leaves limits their tokens, those already waiting included", async () => {
  const first = await connector(ids.orgA);
  const second = await connector(ids.orgA);
  const elsewhere = await connector(ids.orgB);
  const userId = toSafeId<"user">(ids.userA1);
  const waiting = await connect(first.id, ids.orgA, ids.userA1);
  const colleague = await connect(first.id, ids.orgA, ids.userA2);
  const foreign = await connect(elsewhere.id, ids.orgB, ids.userA1);
  for (const connection of [
    { connectionId: waiting, organizationId: ids.orgA, userId },
    {
      connectionId: colleague,
      organizationId: ids.orgA,
      userId: toSafeId<"user">(ids.userA2),
    },
    { connectionId: foreign, organizationId: ids.orgB, userId },
  ]) {
    // db-await-in-loop: each person disconnects in a transaction of their own
    await testDb.transaction(async (tx) => {
      await removeMcpConnections(testTransaction(tx), {
        scope: "connection",
        recordAuditEvent: async () => await Promise.resolve(),
        ...connection,
      });
    });
  }
  const held = await connect(second.id, ids.orgA, ids.userA1);

  await testDb.transaction(async (tx) => {
    await revokeOrganizationMemberAuthArtifacts(testTransaction(tx), {
      organizationId: ids.orgA,
      userId,
    });
  });

  const limited = await testDb
    .select({ connectionId: owedWork.sourceId })
    .from(owedWork)
    .where(
      sql`${owedWork.keepUntil} BETWEEN now() + interval '23 hours' AND now() + interval '24 hours'`,
    );
  expect(limited.map((row) => row.connectionId).toSorted()).toEqual(
    [waiting, held].toSorted(),
  );
  const unlimited = await testDb
    .select({ connectionId: owedWork.sourceId })
    .from(owedWork)
    .where(isNull(owedWork.keepUntil));
  expect(unlimited.map((row) => row.connectionId).toSorted()).toEqual(
    [colleague, foreign].toSorted(),
  );
});

test("a removed connector's tokens leave when their time is up", async () => {
  const removed = await connector(ids.orgA);
  await connect(removed.id, ids.orgA, ids.userA1);
  await remove({
    organizationId: ids.orgA,
    slug: removed.slug,
    recordAuditEvent: async () => await Promise.resolve(),
  });
  expect(await testDb.$count(owedWork)).toBe(1);
  await testDb
    .update(owedWork)
    .set({ keepUntil: sql`now() - interval '1 second'` });

  let asked = 0;
  await drainOwedWork({
    db: executeRowsDatabase(testDb),
    works: {
      ...OWED_WORKS,
      mcp_token_revocation: defineOwedWork("mcp_token_revocation", async () => {
        asked += 1;
        return await Promise.resolve(Result.ok());
      }),
    },
    limit: 20,
    signal: new AbortController().signal,
  });

  expect(asked).toBe(0);
  expect(await testDb.$count(owedWork)).toBe(0);
});

test("a connector of another organization is not found and nothing is removed", async () => {
  const foreign = await connector(ids.orgB);
  const connection = await connect(foreign.id, ids.orgB, ids.userA1);

  const answer = await remove({
    organizationId: ids.orgA,
    slug: foreign.slug,
    recordAuditEvent: async () => await Promise.resolve(),
  });

  expect(answer).toBeNull();
  expect(
    await testDb.$count(
      mcpUserConnections,
      and(
        eq(mcpUserConnections.id, connection),
        eq(mcpUserConnections.organizationId, ids.orgB),
      ),
    ),
  ).toBe(1);
  expect(await testDb.$count(owedWork)).toBe(0);
});

// A row of these tables takes connections along when it is deleted, so its
// deletion goes through the module that hands their tokens over first.
const CASCADES_TO_CONNECTIONS = [
  // Only `removeMcpConnector` deletes one (`mcp-connector-removal`).
  "mcp_connectors",
  // Only `completeOrganizationDeletion` deletes one; it takes the tokens out.
  "organization",
  // An account is anonymized, never deleted; its deletion removes the connections.
  "user",
];

test("every cascade that reaches a connection is accounted for", async () => {
  const { rows } = await testDb.execute<{ parent: string }>(sql`
    WITH RECURSIVE reaching (parent) AS (
      SELECT 'public.mcp_user_connections'::regclass::oid
      UNION
      SELECT c.confrelid
      FROM pg_catalog.pg_constraint c
      JOIN reaching ON c.conrelid = reaching.parent
      WHERE c.contype = 'f' AND c.confdeltype = 'c'
    )
    SELECT t.relname AS parent
    FROM reaching
    JOIN pg_catalog.pg_class t ON t.oid = reaching.parent
    WHERE t.relname <> 'mcp_user_connections'
    ORDER BY t.relname
  `);

  expect(rows.map(({ parent }) => parent)).toEqual(CASCADES_TO_CONNECTIONS);
});
