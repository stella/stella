import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import path from "node:path";

import {
  MCP_RESPONSE_DISPOSITION,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { saveChatSecretForFuture } from "@/api/handlers/chat/chat-secrets";
import { createSafeId } from "@/api/lib/branded-types";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

const seedConnector = async () => {
  const id = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id,
    slug: `registry-${id}`,
    organizationId: ids.orgA,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "none",
  });
  return id;
};

describe("the account a member's connection holds", () => {
  test("keeps the connection's id and gets a new revision each time it is connected", async () => {
    const connectorId = await seedConnector();
    const connect = async () =>
      await testDb.transaction(async (tx) => {
        await saveChatSecretForFuture({
          connectorId,
          encrypted: { ciphertext: Buffer.from([1]), iv: Buffer.alloc(12, 1) },
          organizationId: ids.orgA,
          targetUrl: "https://mcp.example.test",
          tx: testTransaction(tx),
          userId: ids.userA1,
        });
      });
    const stored = async () =>
      await testDb
        .select({
          id: mcpUserConnections.id,
          revision: mcpUserConnections.accountRevision,
        })
        .from(mcpUserConnections)
        .where(eq(mcpUserConnections.connectorId, connectorId));

    await connect();
    const id = (await stored()).at(0)?.id ?? panic("The member is connected");
    expect(await stored()).toEqual([{ id, revision: 1 }]);
    await connect();
    expect(await stored()).toEqual([{ id, revision: 2 }]);
    // A refused write leaves the account the connection holds.
    await testDb
      .update(mcpUserConnections)
      .set({ responseDisposition: MCP_RESPONSE_DISPOSITION.normal })
      .where(eq(mcpUserConnections.id, id));
    const refused = await Promise.allSettled([connect()]);
    expect(refused.map(({ status }) => status)).toEqual(["rejected"]);
    expect(await stored()).toEqual([{ id, revision: 2 }]);
  });

  test("gets a new revision wherever a member connects", async () => {
    const root = path.resolve(import.meta.dir, "../..");
    const writers: Record<string, { inserts: number; revisions: number }> = {};
    for await (const file of new Bun.Glob("**/*.ts").scan(root)) {
      if (file.startsWith("tests/") || file.endsWith(".test.ts")) {
        continue;
      }
      const source = await Bun.file(path.join(root, file)).text();
      const inserts = [
        ...source.matchAll(/\.insert\(\s*mcpUserConnections\b/gu),
      ].length;
      if (inserts > 0) {
        writers[file] = {
          inserts,
          revisions: [
            ...source.matchAll(/accountRevision: nextMcpAccountRevision\(\)/gu),
          ].length,
        };
      }
    }
    const once = { inserts: 1, revisions: 1 };
    expect(writers).toEqual({
      "handlers/chat/chat-secrets.ts": once,
      "handlers/mcp-connectors/connect.ts": once,
      "handlers/mcp-connectors/create-connection.ts": once,
      "handlers/mcp-connectors/oauth-callback.ts": once,
      // Marks a connection that waits for a review; it holds no account.
      "lib/mcp-upstream/authorization-review.ts": { inserts: 1, revisions: 0 },
    });
  });
});
