import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import {
  member,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  organizationAiClientPolicy,
  session,
} from "@/api/db/auth-schema";
import * as root from "@/api/db/root";
import { accountAuditLogs, oauthGrantRevocations } from "@/api/db/schema";
import { authenticateLegalResolveToken } from "@/api/handlers/legal-resolve/authentication";
import { meRoute } from "@/api/handlers/me/routes";
import { getAuth } from "@/api/lib/auth";
import {
  getAuthEndpointUrl,
  getAuthIssuerUrl,
} from "@/api/lib/auth/auth-paths";
import { toSafeId } from "@/api/lib/branded-types";
import { resetLogSinkForTesting } from "@/api/lib/observability/logger";
import { resolveMachineApiKeySession } from "@/api/mcp/api-key-auth";
import { authenticateMcpRequest } from "@/api/mcp/auth";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  grantOAuthClient,
  isOAuthTokenActive,
  OAUTH_CONSENT_PAGE_PATH,
  refreshOAuthGrant,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import type {
  OAuthGrant,
  RegisteredOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  addMember,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import { startChatRun } from "@/api/tests/helpers/start-chat-run";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const routeServer = serveRoutesForTest(meRoute);
afterAll(async () => {
  await routeServer.stop();
  await releaseAgentAuthTestDb();
});

// Disconnecting a connected app from the settings page, through the real
// session-authenticated route, against grants minted by the real OAuth
// provider.

setDefaultTimeout(120_000);

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterEach(() => {
  mock.restore();
  resetLogSinkForTesting();
});

const BASE = "http://localhost";

const connectionsSchema = v.strictObject({
  aiClientAccess: v.picklist(["allowed", "not_allowed"]),
  connections: v.array(
    v.looseObject({
      id: v.string(),
      clientId: v.string(),
      brand: v.nullable(v.string()),
      verification: v.picklist(["verified", "unverified"]),
      returnTargets: v.array(v.string()),
      referenceId: v.nullable(v.string()),
    }),
  ),
});

const requestConnections = async (browser: HumanBrowser) =>
  await routeServer.fetch(
    new Request(`${BASE}/me/oauth-connections`, {
      headers: { cookie: browser.cookieHeader() },
    }),
  );
const readConnections = async (browser: HumanBrowser) => {
  const response = await requestConnections(browser);
  expect(response.status).toBe(200);
  return v.parse(connectionsSchema, await response.json());
};

const listConnections = async (browser: HumanBrowser) =>
  (await readConnections(browser)).connections;

const disconnect = async (browser: HumanBrowser, consentId: string) =>
  await routeServer.fetch(
    new Request(`${BASE}/me/oauth-connections/${consentId}`, {
      method: "DELETE",
      headers: { cookie: browser.cookieHeader() },
    }),
  );

const opensMcpContext = async (accessToken: string): Promise<boolean> => {
  const authenticated = await authenticateMcpRequest(accessToken, {
    resolveApiKeySession: resolveMachineApiKeySession,
  });
  if (authenticated.isErr()) {
    return false;
  }
  const resolved = await Result.tryPromise(
    async () =>
      await resolveMcpSessionContext(authenticated.value, {
        request: new Request(`${BASE}/mcp`, { method: "POST" }),
      }),
  );
  return resolved.isOk();
};

const opensLegalResolve = async (accessToken: string) =>
  (
    await authenticateLegalResolveToken(accessToken, { mode: "default" })
  ).isOk();

const signDelegatedUserToken = async (
  userId: string,
  organizationId: string,
): Promise<string> => {
  const issuedAt = Math.floor(Date.now() / 1000);
  return (
    await getAuth().api.signJWT({
      body: {
        payload: {
          sub: userId,
          org_id: organizationId,
          scope: "stella:read",
          aud: getMcpResourceUrl(),
          iss: getAuthIssuerUrl(),
          iat: issuedAt,
          exp: issuedAt + 600,
        },
      },
    })
  ).token;
};

type GrantState = {
  refreshTokenActive: boolean;
  storedAccessTokens: number;
  storedRefreshTokens: number;
  consents: number;
};

type ReadGrantStateOptions = {
  browser: HumanBrowser;
  client: RegisteredOAuthClient;
  grant: OAuthGrant;
  organizationId: string;
};

const readGrantState = async ({
  browser,
  client,
  grant,
  organizationId,
}: ReadGrantStateOptions): Promise<GrantState> => ({
  refreshTokenActive: await isOAuthTokenActive({
    client,
    token: grant.refreshToken,
    tokenTypeHint: "refresh_token",
  }),
  storedAccessTokens: await testDb.$count(
    oauthAccessToken,
    and(
      eq(oauthAccessToken.userId, browser.userId),
      eq(oauthAccessToken.clientId, client.clientId),
      eq(oauthAccessToken.referenceId, organizationId),
    ),
  ),
  storedRefreshTokens: await testDb.$count(
    oauthRefreshToken,
    and(
      eq(oauthRefreshToken.userId, browser.userId),
      eq(oauthRefreshToken.clientId, client.clientId),
      eq(oauthRefreshToken.referenceId, organizationId),
    ),
  ),
  consents: await testDb.$count(
    oauthConsent,
    and(
      eq(oauthConsent.userId, browser.userId),
      eq(oauthConsent.clientId, client.clientId),
      eq(oauthConsent.referenceId, organizationId),
    ),
  ),
});

describe("resource-bound OAuth refresh", () => {
  test.each(["original", "omitted"] as const)(
    "preserves offline access across repeated refreshes with %s scopes",
    async (scopeMode) => {
      const browser = await signInHuman(
        `refresh-${Bun.randomUUIDv7()}@stella.dev`,
      );
      const organization = await getAuth().api.createOrganization({
        body: { name: "Refresh", slug: `refresh-${Bun.randomUUIDv7()}` },
        headers: browser.headers(),
      });
      await browser.setActiveOrganization(organization.id);
      const client = await registerOAuthClient();
      let grant = await grantOAuthClient(browser, client);
      const requestedScope = grant.scope;
      expect(grant.scope.split(" ")).toContain("offline_access");
      for (let rotation = 0; rotation < 2; rotation += 1) {
        const response = await refreshOAuthGrant({
          client,
          refreshToken: grant.refreshToken,
          ...(scopeMode === "original" ? { scope: requestedScope } : {}),
        });
        expect(response.status, await response.clone().text()).toBe(200);
        const tokens = v.parse(
          v.looseObject({
            access_token: v.pipe(v.string(), v.minLength(1)),
            refresh_token: v.pipe(v.string(), v.minLength(1)),
            scope: v.string(),
          }),
          await response.json(),
        );
        expect(tokens.scope.split(" ")).toContain("offline_access");
        // The resource scopes granted at consent survive alongside it.
        expect(tokens.scope.split(" ").toSorted()).toEqual(
          requestedScope.split(" ").toSorted(),
        );
        grant = {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          scope: tokens.scope,
        };
      }
    },
  );

  test("keeps refreshing after the browser session that granted it ends", async () => {
    const browser = await signInHuman(
      `refresh-signout-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organization = await getAuth().api.createOrganization({
      body: { name: "Refresh", slug: `refresh-${Bun.randomUUIDv7()}` },
      headers: browser.headers(),
    });
    await browser.setActiveOrganization(organization.id);
    const client = await registerOAuthClient();
    const granted = await grantOAuthClient(browser, client);

    await getAuth().api.signOut({ headers: browser.headers() });

    // The browser session is gone; the offline refresh token must outlive it,
    // so a connected app keeps working without a new sign-in.
    expect(
      await testDb.$count(session, eq(session.userId, browser.userId)),
    ).toBe(0);
    let refreshToken = granted.refreshToken;
    for (let rotation = 0; rotation < 2; rotation += 1) {
      const response = await refreshOAuthGrant({ client, refreshToken });
      expect(response.status, await response.clone().text()).toBe(200);
      const tokens = v.parse(
        v.looseObject({
          access_token: v.pipe(v.string(), v.minLength(1)),
          refresh_token: v.pipe(v.string(), v.minLength(1)),
          scope: v.string(),
        }),
        await response.json(),
      );
      expect(tokens.scope.split(" ")).toContain("offline_access");
      refreshToken = tokens.refresh_token;
    }
  });
});

test("reports only the current member’s assistant access in the active organization", async () => {
  const owner = await signInHuman(`connections-owner-${unique()}@stella.dev`);
  const restricted = await createOrganization(owner, "restricted");
  const other = await createOrganization(owner, "other");
  const person = await signInHuman(`connections-member-${unique()}@stella.dev`);
  const admin = await signInHuman(`connections-admin-${unique()}@stella.dev`);
  await addMember(testDb, restricted.id, person.userId);
  await addMember(testDb, other.id, person.userId);
  await addMember(testDb, restricted.id, admin.userId);
  await testDb
    .update(member)
    .set({ role: "admin" })
    .where(
      and(
        eq(member.organizationId, restricted.id),
        eq(member.userId, admin.userId),
      ),
    );
  await testDb
    .insert(organizationAiClientPolicy)
    .values({ organizationId: restricted.id, mode: "allowed_members" });

  expect((await readConnections(person)).aiClientAccess).toBe("allowed");
  await person.setActiveOrganization(restricted.id);
  expect((await readConnections(person)).aiClientAccess).toBe("not_allowed");
  await admin.setActiveOrganization(restricted.id);
  expect((await readConnections(admin)).aiClientAccess).toBe("allowed");
  await person.setActiveOrganization(other.id);
  expect((await readConnections(person)).aiClientAccess).toBe("allowed");
});

test("returns an error without a decision when the assistant policy cannot be read", async () => {
  const person = await signInHuman(`connections-read-${unique()}@stella.dev`);
  const organization = await createOrganization(person, "unreadable");
  await person.setActiveOrganization(organization.id);
  const read = spyOn(root, "readGrantAiClientAccess").mockRejectedValueOnce(
    new Error("Unavailable"),
  );
  const response = await requestConnections(person);
  expect(read).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(500);
  const body: unknown = await response.json();
  expect(body).not.toHaveProperty("aiClientAccess");
  expect(body).not.toHaveProperty("connections");
});

describe("disconnecting a connected app", () => {
  test("refuses generic consent deletion and revokes the grant through stella disconnect", async () => {
    const browser = await signInHuman(
      `disconnect-owner-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organization = await getAuth().api.createOrganization({
      body: {
        name: "Disconnect owner",
        slug: `disconnect-owner-${Bun.randomUUIDv7()}`,
      },
      headers: browser.headers(),
    });
    await browser.setActiveOrganization(organization.id);
    const client = await registerOAuthClient();
    const grant = await grantOAuthClient(browser, client);
    const connection = (await listConnections(browser)).find(
      ({ clientId }) => clientId === client.clientId,
    );
    if (!connection) {
      throw new Error("The granted connection is not listed");
    }

    const genericDeleteResponse = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("oauth2/delete-consent"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: browser.cookieHeader(),
        },
        body: JSON.stringify({ id: connection.id }),
      }),
    );

    expect(genericDeleteResponse.status).toBe(404);
    expect(await opensMcpContext(grant.accessToken)).toBe(true);
    expect((await disconnect(browser, connection.id)).status).toBe(200);
    expect(await opensMcpContext(grant.accessToken)).toBe(false);
    expect(
      await testDb.$count(
        oauthGrantRevocations,
        and(
          eq(oauthGrantRevocations.organizationId, organization.id),
          eq(oauthGrantRevocations.userId, browser.userId),
          eq(oauthGrantRevocations.oauthClientId, client.clientId),
        ),
      ),
    ).toBe(1);
  });

  test.each([
    { entry: "MCP", opensSession: opensMcpContext },
    { entry: "legal-resolve", opensSession: opensLegalResolve },
  ])("applies connected-app admission to $entry", async ({ opensSession }) => {
    const auth = getAuth();
    const owner = await signInHuman(
      `revocation-owner-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organization = await auth.api.createOrganization({
      body: {
        name: "Revocation",
        slug: `revocation-${Bun.randomUUIDv7()}`,
      },
      headers: owner.headers(),
    });
    await owner.setActiveOrganization(organization.id);

    const other = await signInHuman(
      `revocation-member-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const invitation = await auth.api.createInvitation({
      body: {
        email: other.email,
        organizationId: organization.id,
        role: "admin",
      },
      headers: owner.headers(),
    });
    await auth.api.acceptInvitation({
      body: { invitationId: invitation.id },
      headers: other.headers(),
    });
    await other.setActiveOrganization(organization.id);

    const disconnectedClient = await registerOAuthClient();
    const keptClient = await registerOAuthClient();
    const disconnectedGrant = await grantOAuthClient(owner, disconnectedClient);
    const keptGrant = await grantOAuthClient(owner, keptClient);
    const otherUserGrant = await grantOAuthClient(other, disconnectedClient);
    const delegatedToken = await signDelegatedUserToken(
      owner.userId,
      organization.id,
    );
    const agentRun = await startChatRun(testDb, {
      owner: {
        userId: toSafeId<"user">(owner.userId),
        organizationId: toSafeId<"organization">(organization.id),
      },
    });

    expect(
      await testDb.$count(
        oauthGrantRevocations,
        and(
          eq(oauthGrantRevocations.organizationId, organization.id),
          eq(oauthGrantRevocations.userId, owner.userId),
          eq(oauthGrantRevocations.oauthClientId, disconnectedClient.clientId),
        ),
      ),
    ).toBe(0);
    expect(await opensSession(disconnectedGrant.accessToken)).toBe(true);
    const connection = (await listConnections(owner)).find(
      ({ clientId }) => clientId === disconnectedClient.clientId,
    );
    if (!connection) {
      throw new Error("The granted connection is not listed");
    }
    expect((await disconnect(owner, connection.id)).status).toBe(200);

    expect(await opensSession(disconnectedGrant.accessToken)).toBe(false);
    const revocation = (
      await testDb
        .select({ revokedAt: oauthGrantRevocations.revokedAt })
        .from(oauthGrantRevocations)
        .where(
          and(
            eq(oauthGrantRevocations.organizationId, organization.id),
            eq(oauthGrantRevocations.userId, owner.userId),
            eq(
              oauthGrantRevocations.oauthClientId,
              disconnectedClient.clientId,
            ),
          ),
        )
        .limit(1)
    ).at(0);
    if (!revocation) {
      throw new Error("The disconnected grant must have a revocation");
    }
    const issuedAt = Math.floor(revocation.revokedAt.getTime() / 1000);
    for (const offset of [0, 5, 6]) {
      const token = await auth.api.signJWT({
        body: {
          payload: {
            sub: owner.userId,
            org_id: organization.id,
            client_id: disconnectedClient.clientId,
            scope: "stella:read",
            aud: getMcpResourceUrl(),
            iss: getAuthIssuerUrl(),
            iat: issuedAt + offset,
            exp: issuedAt + 600,
          },
        },
      });
      expect(await opensSession(token.token)).toBe(offset === 6);
    }

    expect(await opensSession(keptGrant.accessToken)).toBe(true);
    expect(await opensSession(otherUserGrant.accessToken)).toBe(true);
    expect(await opensSession(delegatedToken)).toBe(true);
    expect(await opensSession(agentRun.token)).toBe(true);

    const reconnectedGrant = await grantOAuthClient(owner, disconnectedClient);
    expect(await opensSession(reconnectedGrant.accessToken)).toBe(true);

    const reconnectedConnection = (await listConnections(owner)).find(
      ({ clientId }) => clientId === disconnectedClient.clientId,
    );
    if (!reconnectedConnection) {
      throw new Error("The reconnected grant is not listed");
    }
    expect((await disconnect(owner, reconnectedConnection.id)).status).toBe(
      200,
    );

    expect(await opensSession(disconnectedGrant.accessToken)).toBe(false);
    expect(await opensSession(reconnectedGrant.accessToken)).toBe(false);

    const thirdGrant = await grantOAuthClient(owner, disconnectedClient);
    expect(await opensSession(thirdGrant.accessToken)).toBe(true);
  });

  test("ends that grant's tokens and consent and leaves the user's other connected apps working", async () => {
    const browser = await signInHuman(
      `connections-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organization = await getAuth().api.createOrganization({
      body: { name: "Connections", slug: `connections-${Bun.randomUUIDv7()}` },
      headers: browser.headers(),
    });
    await browser.setActiveOrganization(organization.id);
    const disconnectedClient = await registerOAuthClient();
    const keptClient = await registerOAuthClient();
    const disconnectedGrant = await grantOAuthClient(
      browser,
      disconnectedClient,
    );
    const keptGrant = await grantOAuthClient(browser, keptClient);

    const disconnectedState = {
      browser,
      client: disconnectedClient,
      grant: disconnectedGrant,
      organizationId: organization.id,
    };
    const keptState = {
      browser,
      client: keptClient,
      grant: keptGrant,
      organizationId: organization.id,
    };
    const live = {
      refreshTokenActive: true,
      storedAccessTokens: 0,
      storedRefreshTokens: 1,
      consents: 1,
    } satisfies GrantState;
    // Both grants have to be live first, and the standing consent has to let
    // the app through without asking, or the assertions below would pass
    // without the disconnect reaching them.
    expect(await readGrantState(disconnectedState)).toEqual(live);
    expect(await readGrantState(keptState)).toEqual(live);
    expect(
      (await authorizeOAuthClient(browser, disconnectedClient)).redirect
        .pathname,
    ).not.toBe(OAUTH_CONSENT_PAGE_PATH);

    const connection = (await listConnections(browser)).find(
      ({ clientId }) => clientId === disconnectedClient.clientId,
    );
    if (!connection) {
      throw new Error("The granted connection is not listed");
    }
    const response = await disconnect(browser, connection.id);
    expect(response.status, await response.clone().text()).toBe(200);

    expect(await readGrantState(disconnectedState)).toEqual({
      refreshTokenActive: false,
      storedAccessTokens: 0,
      storedRefreshTokens: 0,
      consents: 0,
    });
    const telemetry = installRecordingLogger();
    expect(
      (
        await refreshOAuthGrant({
          client: disconnectedClient,
          refreshToken: disconnectedGrant.refreshToken,
        })
      ).ok,
    ).toBe(false);
    const refusals = telemetry.records.filter(
      ({ message }) => message === "auth.request_refused",
    );
    expect(refusals).toHaveLength(1);
    expect(refusals.at(0)?.attributes).toMatchObject({
      "oauth.refusal_reason": "unknown_token",
      "oauth.client_id": disconnectedClient.clientId,
      "oauth.grant_family": "none",
    });
    expect(JSON.stringify(refusals)).not.toContain(
      disconnectedGrant.refreshToken,
    );
    if (disconnectedClient.clientSecret !== undefined) {
      expect(JSON.stringify(refusals)).not.toContain(
        disconnectedClient.clientSecret,
      );
    }
    telemetry.restore();
    expect(
      (await listConnections(browser)).map(({ clientId }) => clientId),
    ).toEqual([keptClient.clientId]);
    // Without the consent, authorizing again asks the user rather than issuing
    // a code on the old approval.
    expect(
      (await authorizeOAuthClient(browser, disconnectedClient)).redirect
        .pathname,
    ).toBe(OAUTH_CONSENT_PAGE_PATH);

    expect(await readGrantState(keptState)).toEqual(live);
    expect(
      (
        await refreshOAuthGrant({
          client: keptClient,
          refreshToken: keptGrant.refreshToken,
        })
      ).ok,
    ).toBe(true);
  });

  test("lists a verified product separately from a connection with the same display name", async () => {
    const browser = await signInHuman(
      `connection-brands-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const hosted = await registerOAuthClient(undefined, "none", {
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
    });
    const other = await registerOAuthClient(undefined, "none", {
      clientName: "Claude",
      redirectUri: "https://claude.ai.example.com/api/mcp/auth_callback",
    });
    const shared = await registerOAuthClient(undefined, "none", {
      clientName: "Shared connector",
      redirectUri:
        "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
    });
    const several = await registerOAuthClient();
    const unknown = await registerOAuthClient();
    await testDb
      .update(oauthClient)
      .set({
        redirectUris: [
          "https://example.com/return?language=en",
          "https://example.com/another",
          "https://app.example.org/callback",
          "example-app://login/callback",
          "example-app://account/callback",
        ],
      })
      .where(eq(oauthClient.clientId, several.clientId));
    await testDb
      .update(oauthClient)
      .set({ redirectUris: [] })
      .where(eq(oauthClient.clientId, unknown.clientId));
    const createdAt = new Date(createTestClock().now());
    await testDb.insert(oauthConsent).values(
      [hosted, other, shared, several, unknown].map(({ clientId }) => ({
        id: Bun.randomUUIDv7(),
        clientId,
        userId: browser.userId,
        referenceId: null,
        scopes: ["openid"],
        createdAt,
        updatedAt: createdAt,
      })),
    );

    const separate = await signInHuman(
      `connections-separate-${unique()}@stella.dev`,
    );
    expect(await listConnections(separate)).toEqual([]);
    const connections = await listConnections(browser);
    expect(connections).toHaveLength(5);
    for (const [client, brand, verification, returnTargets] of [
      [hosted, "claude", "verified", ["claude.ai"]],
      [other, null, "unverified", ["claude.ai.example.com"]],
      [shared, null, "verified", ["teams.microsoft.com"]],
      [
        several,
        null,
        "unverified",
        ["example.com", "app.example.org", "example-app:"],
      ],
      [unknown, null, "unverified", []],
    ] as const) {
      expect(connections).toContainEqual(
        expect.objectContaining({
          clientId: client.clientId,
          brand,
          verification,
          returnTargets,
        }),
      );
    }
    for (const connection of connections) {
      expect(Object.keys(connection).toSorted()).toEqual([
        "brand",
        "clientIcon",
        "clientId",
        "clientName",
        "clientUri",
        "createdAt",
        "id",
        "organizationName",
        "referenceId",
        "returnTargets",
        "scopes",
        "verification",
      ]);
    }
  });

  test("records a disconnect without an organization in account history", async () => {
    const browser = await signInHuman(
      `account-connection-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const client = await registerOAuthClient();
    const consentId = Bun.randomUUIDv7();
    await testDb.insert(oauthConsent).values({
      id: consentId,
      clientId: client.clientId,
      userId: browser.userId,
      referenceId: null,
      scopes: ["openid"],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect((await disconnect(browser, consentId)).status).toBe(200);
    const events = await testDb
      .select({
        type: accountAuditLogs.eventType,
        resourceId: accountAuditLogs.resourceId,
      })
      .from(accountAuditLogs)
      .where(eq(accountAuditLogs.userId, browser.userId));
    expect(events).toContainEqual({
      type: "account.oauth_connection.disconnected",
      resourceId: client.clientId,
    });
    expect(
      await testDb.$count(
        oauthGrantRevocations,
        eq(oauthGrantRevocations.userId, browser.userId),
      ),
    ).toBe(0);
  });

  test("refuses to disconnect another user's connection", async () => {
    const owner = await signInHuman(
      `connections-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const other = await signInHuman(
      `connections-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organization = await getAuth().api.createOrganization({
      body: { name: "Owner firm", slug: `connections-${Bun.randomUUIDv7()}` },
      headers: owner.headers(),
    });
    await owner.setActiveOrganization(organization.id);
    const client = await registerOAuthClient();
    const grant = await grantOAuthClient(owner, client);
    const connection = (await listConnections(owner)).at(0);
    if (!connection) {
      throw new Error("The granted connection is not listed");
    }

    expect((await disconnect(other, connection.id)).status).toBe(404);
    expect(
      await readGrantState({
        browser: owner,
        client,
        grant,
        organizationId: organization.id,
      }),
    ).toEqual({
      refreshTokenActive: true,
      storedAccessTokens: 0,
      storedRefreshTokens: 1,
      consents: 1,
    });
  });
});
