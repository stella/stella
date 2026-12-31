import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, mcpConnectors } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createMcpConnectorHandler } from "@/api/handlers/mcp-connectors/create-connector";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const OWN_ISSUER = "https://authorization.example.com";
const OUTSIDE_ISSUER = "https://authorization.example.net";
const OUTSIDE_TOKENS = "https://tokens.example.org";

let database: TestDatabase;
let ids: TestIds;
/** The server the administrator adds, on example.com. */
let url: string;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  url = `https://connector.example.com/${Bun.randomUUIDv7()}`;
});

afterAll(async () => {
  await releaseTestDb();
});

type AddOptions = {
  /** The sign-in the server names. */
  issuer?: string;
  endpointOrigins?: string[];
  confirmedIssuer?: string;
  confirmedEndpointOrigins?: string[];
};

/** Firm A's administrator adds the server; `probes` counts requests to it. */
const add = async ({
  issuer = OWN_ISSUER,
  endpointOrigins = [issuer],
  ...confirmed
}: AddOptions = {}) => {
  let probes = 0;
  const handler = createMcpConnectorHandler({
    probeServer: async () => {
      probes += 1;
      return Result.ok({
        authType: "oauth2",
        authorizationServerUrl: issuer,
        resourceUrl: url,
        scopes: [],
        endpointOrigins,
        endpointOriginsRequiringConfirmation: endpointOrigins.filter(
          (origin) => origin !== issuer,
        ),
      });
    },
    discoverIconUrl: async () => ({ status: "invalid-url" }),
  });
  const answer: unknown = await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: null,
        userId: ids.userAdmin,
        request: new Request("https://api.example.test/v1/mcp/connectors"),
        server: null,
      }),
      body: { url, displayName: "Example", ...confirmed },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, [], ids.orgA, ids.userAdmin),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
    }),
  );
  return { answer, probes };
};

const seedConnector = async (
  changes: Partial<typeof mcpConnectors.$inferInsert> = {},
) => {
  const id = createSafeId<"mcpConnector">();
  await database.insert(mcpConnectors).values({
    id,
    organizationId: ids.orgA,
    slug: `seeded-${id}`,
    displayName: "Already there",
    description: "",
    url,
    authType: "none",
    ...changes,
  });
  return id;
};

const storedConnectors = async () =>
  await database
    .select({
      slug: mcpConnectors.slug,
      url: mcpConnectors.url,
      isCurated: mcpConnectors.isCurated,
      issuer: mcpConnectors.oauthIssuer,
      confirmed: mcpConnectors.oauthConfirmedEndpointOrigins,
    })
    .from(mcpConnectors)
    .where(eq(mcpConnectors.organizationId, ids.orgA))
    .orderBy(mcpConnectors.slug);

const recordedConnectors = async () =>
  await database
    .select({ userId: auditLogs.userId, metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.action, AUDIT_ACTION.CREATE),
      ),
    );

const CREATED = expect.objectContaining({ type: "created" });

test("a sign-in within the server's own domain needs no confirmation, and the addition is recorded", async () => {
  expect(await add()).toEqual({ answer: CREATED, probes: 1 });

  expect(await storedConnectors()).toEqual([
    {
      slug: "example",
      url,
      isCurated: false,
      issuer: OWN_ISSUER,
      confirmed: null,
    },
  ]);
  expect(await recordedConnectors()).toEqual([
    {
      userId: ids.userAdmin,
      metadata: expect.objectContaining({
        field: "mcpConnector",
        slug: "example",
        url,
      }),
    },
  ]);
});

test("a sign-in elsewhere is added only once exactly it is confirmed", async () => {
  const server = {
    issuer: OUTSIDE_ISSUER,
    endpointOrigins: [OUTSIDE_ISSUER, OUTSIDE_TOKENS],
  };
  const confirmation = {
    confirmedIssuer: OUTSIDE_ISSUER,
    confirmedEndpointOrigins: server.endpointOrigins,
  };
  for (const other of [
    {},
    { ...confirmation, confirmedIssuer: "https://authorization.example.org" },
    { ...confirmation, confirmedEndpointOrigins: [OUTSIDE_ISSUER] },
    {
      ...confirmation,
      confirmedEndpointOrigins: [OUTSIDE_ISSUER, "https://other.example.org"],
    },
  ]) {
    expect((await add({ ...server, ...other })).answer).toEqual({
      type: "confirmation_required",
      ...server,
    });
  }
  expect(await storedConnectors()).toEqual([]);
  expect(await recordedConnectors()).toEqual([]);

  expect((await add({ ...server, ...confirmation })).answer).toEqual(CREATED);
  expect(await storedConnectors()).toMatchObject([
    { issuer: OUTSIDE_ISSUER, confirmed: server.endpointOrigins },
  ]);
  expect(await recordedConnectors()).toMatchObject([
    { userId: ids.userAdmin, metadata: { field: "mcpConnector", url } },
  ]);
});

test.each([
  {
    outside: "only the sign-in",
    issuer: OUTSIDE_ISSUER,
    endpointOrigins: [OUTSIDE_ISSUER],
  },
  {
    outside: "only the exchange of tokens",
    issuer: OWN_ISSUER,
    endpointOrigins: [OWN_ISSUER, OUTSIDE_TOKENS],
  },
])(
  "$outside outside the server's domain is enough to need confirmation",
  async ({ issuer, ...server }) => {
    const endpointOrigins = [...server.endpointOrigins];
    expect((await add({ issuer, endpointOrigins })).answer).toEqual({
      type: "confirmation_required",
      issuer,
      endpointOrigins,
    });
    expect(await storedConnectors()).toEqual([]);
  },
);

test("a server is added once, whatever another organization has added", async () => {
  await seedConnector({ organizationId: ids.orgB });
  expect((await add()).answer).toEqual(CREATED);

  const again = {
    answer: expect.objectContaining({
      code: 409,
      response: { message: "MCP connector already exists: Example" },
    }),
    probes: 0,
  };
  expect(await add()).toEqual(again);
  url = `${url}/`;
  expect(await add()).toEqual(again);
  expect(await storedConnectors()).toHaveLength(1);

  // The catalogue belongs to every organization, so its entry goes again.
  url = `https://catalogue.example.com/${Bun.randomUUIDv7()}`;
  const catalogued = await seedConnector({ organizationId: null });
  try {
    expect(await add()).toEqual({
      answer: expect.objectContaining({ code: 409 }),
      probes: 0,
    });
  } finally {
    await database
      .delete(mcpConnectors)
      .where(eq(mcpConnectors.id, catalogued));
  }
});

test("an address name already in use gets the next free one", async () => {
  await seedConnector({ slug: "example", url: "https://first.example.com" });
  await seedConnector({
    slug: "example-2",
    url: "https://foreign.example.com",
    organizationId: ids.orgB,
  });

  expect((await add()).answer).toEqual(CREATED);
  expect((await storedConnectors()).map(({ slug }) => slug)).toEqual([
    "example",
    "example-2",
  ]);
});

test("an organization at its limit adds no further server", async () => {
  await database.insert(mcpConnectors).values(
    Array.from({ length: LIMITS.mcpCustomConnectorsPerOrgMax }, (_, index) => ({
      id: createSafeId<"mcpConnector">(),
      organizationId: ids.orgA,
      slug: `seeded-${index}`,
      displayName: "Already there",
      description: "",
      url: `https://seeded.example.com/${index}`,
      authType: "none" as const,
    })),
  );

  expect(await add()).toEqual({
    answer: expect.objectContaining({
      code: 409,
      response: {
        message: `MCP connector limit reached (${LIMITS.mcpCustomConnectorsPerOrgMax})`,
      },
    }),
    probes: 0,
  });
  expect(await storedConnectors()).toHaveLength(
    LIMITS.mcpCustomConnectorsPerOrgMax,
  );
});
