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

import type { SafeDb } from "@/api/db/safe-db";
import {
  MCP_RESPONSE_DISPOSITION,
  mcpConnectors,
  mcpOAuthState,
  mcpUserConnections,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { saveChatSecretForFuture } from "@/api/handlers/chat/chat-secrets";
import connectMcpConnector from "@/api/handlers/mcp-connectors/connect";
import createMcpConnection from "@/api/handlers/mcp-connectors/create-connection";
import { saveOAuthConnection } from "@/api/handlers/mcp-connectors/oauth-callback";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { mcpAccountOf } from "@/api/lib/mcp-upstream/account-revision";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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

const CONNECTOR_URL = "https://mcp.example.test";
const ISSUER = "https://auth.example.test";

type AuthType = typeof mcpConnectors.$inferInsert.authType;
type Connector = { id: SafeId<"mcpConnector">; slug: string };

const seedConnector = async (authType: AuthType): Promise<Connector> => {
  const id = createSafeId<"mcpConnector">();
  const slug = `registry-${id}`;
  await testDb.insert(mcpConnectors).values({
    id,
    slug,
    organizationId: ids.orgA,
    displayName: "Registry",
    description: "",
    url: CONNECTOR_URL,
    authType,
  });
  return { id, slug };
};

const callerContext = () => ({
  audit: NO_AUDIT,
  memberRole: sessionMemberRole("member"),
  safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
});

const saveSecret = async ({ id }: Connector) => {
  await testDb.transaction(async (tx) => {
    await saveChatSecretForFuture({
      connectorId: id,
      encrypted: { ciphertext: Buffer.from([1]), iv: Buffer.alloc(12, 1) },
      organizationId: ids.orgA,
      targetUrl: CONNECTOR_URL,
      tx: testTransaction(tx),
      userId: ids.userA1,
    });
  });
};

/** How a member connects, by the file that stores the connection. */
const CONNECTS: Record<
  string,
  { authType: AuthType; connect: (connector: Connector) => Promise<unknown> }
> = {
  "handlers/chat/chat-secrets.ts": { authType: "none", connect: saveSecret },
  "handlers/mcp-connectors/connect.ts": {
    authType: "none",
    connect: async ({ slug }) =>
      await connectMcpConnector.handler(
        createTestHandlerContext<
          Parameters<typeof connectMcpConnector.handler>[0]
        >({ ...callerContext(), params: { slug } }),
      ),
  },
  "handlers/mcp-connectors/create-connection.ts": {
    authType: "bearer",
    connect: async ({ slug }) =>
      await createMcpConnection.handler(
        createTestHandlerContext<
          Parameters<typeof createMcpConnection.handler>[0]
        >({
          ...callerContext(),
          audit: auditRecorderDouble(),
          body: { connectorSlug: slug, token: "token" },
        }),
      ),
  },
  "handlers/mcp-connectors/oauth-callback.ts": {
    authType: "oauth2",
    connect: async ({ id, slug }) => {
      const state = `state-${Bun.randomUUIDv7()}`;
      await testDb.insert(mcpOAuthState).values({
        state,
        organizationId: ids.orgA,
        connectorId: id,
        userId: ids.userA1,
        codeVerifier: "verifier",
        redirectUri: "https://api.example.test/callback",
        resourceUrl: CONNECTOR_URL,
        authorizationServerUrl: ISSUER,
      });
      const saved = await saveOAuthConnection({
        safeDb: asTestRaw<SafeDb>(callerContext().safeDb),
        recordAuditEvent: auditRecorderDouble(),
        pending: {
          authorizationServerUrl: ISSUER,
          connectorId: id,
          organizationId: ids.orgA,
          resourceUrl: CONNECTOR_URL,
        },
        state,
        connectorSlug: slug,
        userId: ids.userA1,
        token: { access_token: "access" },
      });
      return saved.unwrap();
    },
  },
};

const storedConnections = async ({ id }: Connector) => {
  const rows = await testDb
    .select({
      id: mcpUserConnections.id,
      revision: mcpUserConnections.accountRevision,
      accountCredentialIv: mcpUserConnections.accountCredentialIv,
      accessTokenIv: mcpUserConnections.accessTokenIv,
      staticTokenIv: mcpUserConnections.staticTokenIv,
    })
    .from(mcpUserConnections)
    .where(eq(mcpUserConnections.connectorId, id));
  return rows.map(({ id: connectionId, revision, ...credential }) => ({
    account: mcpAccountOf({ ...credential, accountRevision: revision }),
    id: connectionId,
    revision,
  }));
};

const IV = Buffer.alloc(12, 1);
const OTHER_IV = Buffer.alloc(12, 2);

test("a credential its writer did not name is another account's for as long as it is stored", () => {
  const account = (
    accountCredentialIv: Buffer | null,
    credential: { accessTokenIv?: Buffer; staticTokenIv?: Buffer },
  ) =>
    mcpAccountOf({
      accountCredentialIv,
      accountRevision: 1,
      accessTokenIv: null,
      staticTokenIv: null,
      ...credential,
    });
  for (const kind of ["accessTokenIv", "staticTokenIv"] as const) {
    expect(account(IV, { [kind]: Buffer.from(IV) })).toBe("1");
    const unnamed = [
      account(null, { [kind]: IV }),
      account(IV, { [kind]: OTHER_IV }),
    ];
    expect(new Set([...unnamed, "1"]).size).toBe(3);
    expect(account(OTHER_IV, { [kind]: IV })).toBe(unnamed[0] ?? "");
  }
  expect(account(null, {})).toBe("1");
  expect(account(IV, {})).not.toBe("1");
});

describe("the account a member's connection holds", () => {
  test.each(Object.entries(CONNECTS))(
    "gets a new revision each time %s connects it, under the same id",
    async (_file, { authType, connect }) => {
      const connector = await seedConnector(authType);
      await connect(connector);
      const id =
        (await storedConnections(connector)).at(0)?.id ??
        panic("The member is connected");
      expect(await storedConnections(connector)).toEqual([
        { account: "1", id, revision: 1 },
      ]);
      await connect(connector);
      expect(await storedConnections(connector)).toEqual([
        { account: "2", id, revision: 2 },
      ]);
      await connect(connector);
      expect(await storedConnections(connector)).toEqual([
        { account: "3", id, revision: 3 },
      ]);
    },
  );

  test("stays when the write that would replace it is refused", async () => {
    const connector = await seedConnector("none");
    await saveSecret(connector);
    const stored = await storedConnections(connector);
    await testDb
      .update(mcpUserConnections)
      .set({ responseDisposition: MCP_RESPONSE_DISPOSITION.normal })
      .where(eq(mcpUserConnections.connectorId, connector.id));
    const refused = await Promise.allSettled([saveSecret(connector)]);
    expect(refused.map(({ status }) => status)).toEqual(["rejected"]);
    expect(await storedConnections(connector)).toEqual(stored);
  });

  test("is connected nowhere else", async () => {
    const root = path.resolve(import.meta.dir, "../..");
    const writers: string[] = [];
    for await (const file of new Bun.Glob("**/*.ts").scan(root)) {
      if (file.startsWith("tests/") || file.endsWith(".test.ts")) {
        continue;
      }
      const source = await Bun.file(path.join(root, file)).text();
      if (/\.insert\(\s*mcpUserConnections\b/u.test(source)) {
        writers.push(file);
      }
    }
    expect(writers.toSorted()).toEqual(
      [
        ...Object.keys(CONNECTS),
        // Marks a connection that waits for a review; it holds no account.
        "lib/mcp-upstream/authorization-review.ts",
      ].toSorted(),
    );
  });
});
