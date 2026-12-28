import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import {
  auditLogs,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpOAuthState,
  mcpUserConnections,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createApproveMcpAuthorizationHandler } from "@/api/handlers/mcp-connectors/approve-authorization";
import { createConnectMcpConnectorHandler } from "@/api/handlers/mcp-connectors/connect";
import { createMcpOAuthCallbackHandler } from "@/api/handlers/mcp-connectors/oauth-callback";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const MEMBER = ids.userA2;
const ISSUER = "https://sign-in.example.test";
const OTHER_ISSUER = "https://other-sign-in.example.test";
/** Under another domain; a sibling host of the server needs no approval. */
const TOKENS_ELSEWHERE = "https://tokens.example.org";
const MINUTE_MS = 60_000;

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type Connector = { id: SafeId<"mcpConnector">; slug: string; url: string };

const newConnector = async (
  oauthIssuer: string | null = ISSUER,
): Promise<Connector> => {
  const id = createSafeId<"mcpConnector">();
  const connector = {
    id,
    slug: `connector-${id}`,
    url: `https://tools.example.test/${id}`,
  };
  await database.insert(mcpConnectors).values({
    ...connector,
    organizationId: ids.orgA,
    displayName: "Register search",
    description: "",
    authType: "oauth2",
    oauthIssuer,
  });
  return connector;
};

type Published = {
  issuer?: string;
  /** Where the sign-in server exchanges tokens. */
  tokenOrigin?: string;
  resource?: string;
};

/** What the connector's server publishes about its sign-in. */
const published =
  ({ issuer = ISSUER, tokenOrigin = issuer, resource }: Published = {}) =>
  async ({ rawMcpUrl }: { rawMcpUrl: string }) =>
    Result.ok({
      protectedResource: {
        resource: resource ?? rawMcpUrl,
        authorization_servers: [issuer],
      },
      authorizationServer: {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${tokenOrigin}/token`,
        client_id_metadata_document_supported: true,
      },
    });

const callerContext = (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization"> = ids.orgA,
) => ({
  scopedDb: NO_DB,
  safeDb: createSafeDb(database, [], organizationId, userId),
  session: { activeOrganizationId: organizationId },
  user: { id: userId },
  audit: createAuditRecorder({
    organizationId,
    workspaceId: null,
    userId,
    request: new Request("https://api.example.test/v1/mcp"),
    server: null,
  }),
});

const connect = async (
  { slug }: Connector,
  /** The sign-in server the catalogue names for the connector. */
  catalogueIssuer: string | null = null,
) => {
  const handler = createConnectMcpConnectorHandler({
    discoverMetadata: published(),
    curatedOAuthApproval: () =>
      catalogueIssuer === null
        ? null
        : { issuer: catalogueIssuer, endpointOrigins: [] },
  });
  return await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      ...callerContext(MEMBER),
      memberRole: sessionMemberRole("member"),
      params: { slug },
    }),
  );
};

/** Where a connect that needs no approval sends the person. */
const signInPage = async (connector: Connector) => {
  const answer = await connect(connector);
  return "type" in answer && answer.type === "oauth2"
    ? new URL(answer.authorizeUrl)
    : panic(`Expected a sign-in, got ${JSON.stringify(answer)}`);
};

type ApproveOptions = {
  role?: "admin" | "member";
  confirmedOrigins?: string[];
  /** Happens while the connector's server is being asked. */
  meanwhile?: () => Promise<unknown>;
};

const approve = async (
  { slug }: Connector,
  {
    role = "admin",
    confirmedOrigins = [ISSUER],
    meanwhile,
  }: ApproveOptions = {},
) => {
  const asked: string[] = [];
  const handler = createApproveMcpAuthorizationHandler(async (input) => {
    asked.push(input.rawMcpUrl);
    await meanwhile?.();
    return await published()(input);
  });
  const answer = await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      ...callerContext(ids.userAdmin),
      memberRole: sessionMemberRole(role),
      params: { slug },
      body: {
        confirmedIssuer: ISSUER,
        confirmedEndpointOrigins: confirmedOrigins,
      },
    }),
  );
  return { answer, asked };
};

type PendingOptions = {
  organizationId?: SafeId<"organization">;
  userId?: SafeId<"user">;
  ageMs?: number;
  resourceUrl?: string;
  authorizationServerUrl?: string;
};

/** A sign-in that was started and waits for the person to come back. */
const startedSignIn = async (
  connector: Connector,
  {
    organizationId = ids.orgA,
    userId = MEMBER,
    ageMs = 0,
    resourceUrl = connector.url,
    authorizationServerUrl = ISSUER,
  }: PendingOptions = {},
) => {
  const state = `state-${createSafeId<"mcpConnector">()}`;
  await database.insert(mcpOAuthState).values({
    state,
    organizationId,
    connectorId: connector.id,
    userId,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/mcp/oauth/callback",
    resourceUrl,
    authorizationServerUrl,
    createdAt: dbClock.fromNow(-ageMs),
  });
  return state;
};

/** `MEMBER` comes back from the sign-in; the page they are sent to. */
const comeBack = async (state: string | undefined, server: Published = {}) => {
  const handler = createMcpOAuthCallbackHandler(published(server));
  const answer: unknown = await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      ...callerContext(MEMBER),
      memberRole: sessionMemberRole("member"),
      query: { code: "auth-code", state },
    }),
  );
  if (!(answer instanceof Response)) {
    return panic(`Expected a redirect, got ${JSON.stringify(answer)}`);
  }
  const page = new URL(answer.headers.get("Location") ?? "");
  return {
    http: answer.status,
    status: page.searchParams.get("status"),
    reason: page.searchParams.get("reason"),
    slug: page.searchParams.get("slug"),
  };
};

const reviewOf = async ({ id }: Connector) =>
  await database
    .select({
      status: mcpConnectorAuthorizationReviews.status,
      observedIssuer: mcpConnectorAuthorizationReviews.observedIssuer,
      observedOrigins: mcpConnectorAuthorizationReviews.observedEndpointOrigins,
      approvedIssuer: mcpConnectorAuthorizationReviews.approvedIssuer,
      approvedOrigins: mcpConnectorAuthorizationReviews.approvedEndpointOrigins,
    })
    .from(mcpConnectorAuthorizationReviews)
    .where(eq(mcpConnectorAuthorizationReviews.connectorId, id));

const pendingOf = async ({ id }: Connector) =>
  await database
    .select({
      state: mcpOAuthState.state,
      userId: mcpOAuthState.userId,
      resourceUrl: mcpOAuthState.resourceUrl,
      authorizationServerUrl: mcpOAuthState.authorizationServerUrl,
    })
    .from(mcpOAuthState)
    .where(eq(mcpOAuthState.connectorId, id));

const connectionsOf = async ({ id }: Connector) =>
  await database
    .select({
      userId: mcpUserConnections.userId,
      status: mcpUserConnections.status,
    })
    .from(mcpUserConnections)
    .where(eq(mcpUserConnections.connectorId, id));

/** Where the request came from; the test's request says nothing about it. */
const NO_ORIGIN = { forwardedFor: null, ipAddress: null, userAgent: null };

/** What the organization's history says about the connector's approval. */
const historyOf = async ({ id }: Connector) => {
  const rows = await database
    .select({ userId: auditLogs.userId, metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.resourceType, "organization_settings"),
      ),
    );
  return rows.filter(({ metadata }) => metadata?.["connectorId"] === id);
};

const waitingFor = (issuer: string, origins: string[] = [issuer]) => ({
  status: "needs_reapproval" as const,
  observedIssuer: issuer,
  observedOrigins: origins,
  approvedIssuer: null,
  approvedOrigins: null,
});

const APPROVED = {
  status: "approved" as const,
  observedIssuer: ISSUER,
  observedOrigins: [ISSUER],
  approvedIssuer: ISSUER,
  approvedOrigins: [ISSUER],
};

const NEEDS_APPROVAL = {
  code: 409,
  response: { code: "mcp_authorization_approval_required" },
};

const storeReview = async (
  { id }: Connector,
  review: Partial<typeof mcpConnectorAuthorizationReviews.$inferInsert> = {},
) => {
  await database.insert(mcpConnectorAuthorizationReviews).values({
    organizationId: ids.orgA,
    connectorId: id,
    observedIssuer: ISSUER,
    observedEndpointOrigins: [ISSUER],
    ...review,
  });
};

describe("starting a sign-in", () => {
  test("waits for an administrator when the connector names another sign-in server, then goes on", async () => {
    const connector = await newConnector(OTHER_ISSUER);

    expect(await connect(connector)).toMatchObject(NEEDS_APPROVAL);
    expect(await reviewOf(connector)).toEqual([waitingFor(ISSUER)]);
    expect(await connectionsOf(connector)).toEqual([
      { userId: MEMBER, status: "needs_approval" },
    ]);
    expect(await pendingOf(connector)).toEqual([]);

    expect(await approve(connector)).toEqual({
      answer: { approved: true },
      asked: [connector.url],
    });
    expect(await reviewOf(connector)).toEqual([APPROVED]);
    const field = "mcpConnectorAuthorization";
    const { id: connectorId, slug } = connector;
    const history = await historyOf(connector);
    expect(history).toHaveLength(2);
    expect(history).toContainEqual({
      userId: MEMBER,
      metadata: {
        field,
        connectorId,
        status: "needs_reapproval",
        observedIssuer: ISSUER,
        ...NO_ORIGIN,
      },
    });
    expect(history).toContainEqual({
      userId: ids.userAdmin,
      metadata: { field, connectorId, slug, ...NO_ORIGIN },
    });

    expect(await connect(connector)).toMatchObject({ type: "oauth2" });
    expect(await pendingOf(connector)).toHaveLength(1);
  });

  test("waits for an administrator when the catalogue names another sign-in server", async () => {
    const connector = await newConnector(null);

    expect(await connect(connector, OTHER_ISSUER)).toMatchObject(
      NEEDS_APPROVAL,
    );
    expect(await reviewOf(connector)).toEqual([waitingFor(ISSUER)]);
    expect(await pendingOf(connector)).toEqual([]);

    const listed = await newConnector(null);
    expect(await connect(listed, ISSUER)).toMatchObject({ type: "oauth2" });
  });

  test("sends the person to the approved server and keeps only their latest attempt", async () => {
    const connector = await newConnector();

    const states: (string | null)[] = [];
    for (const _attempt of ["first", "again"]) {
      const url = await signInPage(connector);
      expect(url.origin).toBe(ISSUER);
      expect(url.searchParams.get("resource")).toBe(connector.url);
      states.push(url.searchParams.get("state"));
    }

    const [first, latest] = states;
    expect(first).not.toBe(latest);
    expect(await pendingOf(connector)).toEqual([
      {
        state: latest ?? "",
        userId: MEMBER,
        resourceUrl: connector.url,
        authorizationServerUrl: ISSUER,
      },
    ]);
    expect(await reviewOf(connector)).toEqual([]);
    expect(await historyOf(connector)).toEqual([]);
  });

  test("stays closed while a change to an approved server waits for an administrator", async () => {
    const connector = await newConnector();
    await storeReview(connector, {
      status: "needs_reapproval",
      approvedIssuer: ISSUER,
      approvedEndpointOrigins: [ISSUER],
    });

    expect(await connect(connector)).toMatchObject(NEEDS_APPROVAL);
    expect(await pendingOf(connector)).toEqual([]);
  });
});

describe("approving a sign-in server", () => {
  test("is refused without the right to change settings, before the server is asked", async () => {
    const connector = await newConnector(null);
    await storeReview(connector);

    const { answer, asked } = await approve(connector, { role: "member" });

    expect(answer).toMatchObject({ code: 403 });
    expect(asked).toEqual([]);
    expect(await reviewOf(connector)).toEqual([waitingFor(ISSUER)]);
    expect(await historyOf(connector)).toEqual([]);
  });

  test("covers only the addresses the administrator was shown", async () => {
    const connector = await newConnector(null);
    await storeReview(connector);

    for (const confirmedOrigins of [
      [TOKENS_ELSEWHERE],
      [],
      [ISSUER, TOKENS_ELSEWHERE],
    ]) {
      const { answer } = await approve(connector, { confirmedOrigins });
      expect(answer).toMatchObject(NEEDS_APPROVAL);
    }

    expect(await reviewOf(connector)).toEqual([waitingFor(ISSUER)]);
    expect(await historyOf(connector)).toEqual([]);
  });

  test("is refused when the request for approval changes while the server is asked", async () => {
    const connector = await newConnector(null);
    await storeReview(connector, {
      updatedAt: new Date("2026-11-02T08:30:00.000Z"),
    });

    const { answer, asked } = await approve(connector, {
      meanwhile: async () =>
        await database
          .update(mcpConnectorAuthorizationReviews)
          .set({ updatedAt: dbClock.fromNow(0) })
          .where(
            eq(mcpConnectorAuthorizationReviews.connectorId, connector.id),
          ),
    });

    expect(asked).toEqual([connector.url]);
    expect(answer).toMatchObject(NEEDS_APPROVAL);
    expect(await reviewOf(connector)).toEqual([waitingFor(ISSUER)]);
    expect(await historyOf(connector)).toEqual([]);
  });
});

/** The person is sent back with `reason`, unconnected; their attempt stays. */
const turnedBack = async (
  connector: Connector,
  {
    server,
    pending,
    reason,
    named = true,
  }: {
    server?: Published;
    pending?: PendingOptions;
    reason: string;
    /** Whether the page may name the connector. */
    named?: boolean;
  },
) => {
  const state = await startedSignIn(connector, pending);
  expect(await comeBack(state, server)).toEqual({
    http: 302,
    status: "error",
    reason,
    slug: named ? connector.slug : null,
  });
  expect((await pendingOf(connector)).map((row) => row.state)).toEqual([state]);
  expect(
    (await connectionsOf(connector)).filter(
      ({ status }) => status === "connected",
    ),
  ).toEqual([]);
};

/** Every approval holds; only the connector's own client is missing. */
const PASSED_APPROVAL = "missing-client";

describe("coming back from a sign-in", () => {
  test("works only for the person and organization that started it", async () => {
    for (const pending of [
      { userId: ids.userA1 },
      { userId: ids.userB1, organizationId: ids.orgB },
    ]) {
      await turnedBack(await newConnector(), {
        pending,
        reason: "expired-state",
        named: false,
      });
    }
    expect(await comeBack(undefined)).toEqual({
      http: 302,
      status: "error",
      reason: "missing-code",
      slug: null,
    });
  });

  test("is possible for ten minutes", async () => {
    await turnedBack(await newConnector(), {
      pending: { ageMs: 9 * MINUTE_MS },
      reason: PASSED_APPROVAL,
    });
    await turnedBack(await newConnector(), {
      pending: { ageMs: 11 * MINUTE_MS },
      reason: "expired-state",
      named: false,
    });
  });

  test("goes on only at the server and addresses the organization approved", async () => {
    const elsewhere = { tokenOrigin: TOKENS_ELSEWHERE };

    const unconfirmed = await newConnector();
    await turnedBack(unconfirmed, {
      server: elsewhere,
      reason: "invalid-secret",
    });
    expect(await reviewOf(unconfirmed)).toEqual([
      {
        ...waitingFor(ISSUER),
        observedOrigins: expect.arrayContaining([ISSUER, TOKENS_ELSEWHERE]),
      },
    ]);

    // The organization's approval counts before the connector's own server.
    const confirmed = await newConnector(OTHER_ISSUER);
    await storeReview(confirmed, {
      status: "approved",
      approvedIssuer: ISSUER,
      approvedEndpointOrigins: [ISSUER, TOKENS_ELSEWHERE],
    });
    await turnedBack(confirmed, { server: elsewhere, reason: PASSED_APPROVAL });
  });

  test("ends an attempt at a server the organization has since replaced, and keeps the approval", async () => {
    const connector = await newConnector();
    await storeReview(connector, {
      status: "approved",
      approvedIssuer: ISSUER,
      approvedEndpointOrigins: [ISSUER],
    });

    await turnedBack(connector, {
      pending: { authorizationServerUrl: OTHER_ISSUER },
      reason: "invalid-secret",
    });

    expect(await reviewOf(connector)).toEqual([APPROVED]);
  });

  test("waits for an administrator without an approved server or with a change waiting", async () => {
    const unapproved = await newConnector(null);
    await turnedBack(unapproved, { reason: "approval-required" });
    expect(await reviewOf(unapproved)).toEqual([waitingFor(ISSUER)]);

    // Also when the attempt was started for an address the connector had before.
    for (const pending of [
      {},
      { resourceUrl: "https://tools.example.test/other" },
    ]) {
      const changed = await newConnector();
      await storeReview(changed, { approvedIssuer: ISSUER });
      await turnedBack(changed, { pending, reason: "approval-required" });
    }
  });

  test("goes on only with the address the attempt was started for", async () => {
    const renamed = await newConnector();
    await turnedBack(renamed, {
      server: { resource: `${renamed.url}/` },
      reason: "invalid-secret",
    });
    expect(await reviewOf(renamed)).toEqual([]);

    const moved = await newConnector();
    await turnedBack(moved, {
      pending: { resourceUrl: "https://tools.example.test/other" },
      reason: "invalid-secret",
    });
    expect(await reviewOf(moved)).toMatchObject([
      { status: "needs_reapproval", observedIssuer: ISSUER },
    ]);
  });
});
