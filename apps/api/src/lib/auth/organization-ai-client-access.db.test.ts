import { panic, Result } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
  AI_CLIENT_SETTINGS_REFUSAL_CODE,
} from "@stll/api-contract/ai-client-access";
import type { OrganizationAiClientAccessMode } from "@stll/api-contract/ai-client-access";
import { AUDIT_ACTION } from "@stll/api-contract/audit-log";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import {
  apikey,
  member,
  oauthConsent,
  oauthRefreshToken,
} from "@/api/db/auth-schema";
import {
  readOrgAiClientSettings,
  setOrgMemberAiClientAccess,
  updateOrgAiClientMode,
} from "@/api/db/root";
import { auditLogs, oauthGrantRevocations } from "@/api/db/schema";
import { env } from "@/api/env";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { getAuth } from "@/api/lib/auth";
import {
  getAiClientPolicyExemptClientIds,
  mcpCredentialAiClientLookup,
} from "@/api/lib/auth/ai-client-connection";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type { AdmittedMcpSession } from "@/api/lib/auth/oauth-grant-admission";
import { toSafeId } from "@/api/lib/branded-types";
import { DESKTOP_REGISTRY_KEY_CONFIG } from "@/api/lib/business-registries/desktop/config";
import { defineEndpoint } from "@/api/lib/endpoints";
import { MACHINE_API_KEY_CONFIG_ID } from "@/api/lib/machine-api-key-config";
import { isMemberRole } from "@/api/lib/member-roles";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { authenticateMcpRequest } from "@/api/mcp/auth";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import {
  McpAuthenticationError,
  McpOrganizationAccessError,
} from "@/api/mcp/errors";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { verifyWithLocalJwks } from "@/api/tests/helpers/local-jwks";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  consentOAuthClient,
  exchangeOAuthCode,
  grantOAuthClient,
  refreshOAuthGrant,
  registerOAuthClient,
  requestOAuthCodeExchange,
} from "@/api/tests/helpers/oauth-grant";
import type { RegisteredOAuthClient } from "@/api/tests/helpers/oauth-grant";
import {
  addMember,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: the tests walk the policy through its states with real sign-ins,
// OAuth grants, refreshes and MCP requests on an in-process database.
setDefaultTimeout(180_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const memberRowOf = async (organizationId: string, userId: string) =>
  (
    await testDb
      .select({ id: member.id, role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
  ).at(0) ?? panic("the fixture member is missing");

/** The authority a request is admitted with: the person's role as it stands. */
const actorOf = async (organizationId: string, person: HumanBrowser) => {
  const { role } = await memberRowOf(organizationId, person.userId);
  return {
    userId: person.userId,
    memberRole: sessionMemberRole(
      isMemberRole(role) ? role : panic(`unknown fixture role ${role}`),
    ),
  };
};

/** The recorder a handler hands the policy writes, for this administrator. */
const recorderOf = (organizationId: string, person: HumanBrowser) =>
  createAuditRecorder({
    organizationId: toSafeId<"organization">(organizationId),
    workspaceId: null,
    userId: person.userId,
    request: new Request(
      "http://localhost/v1/organization-settings/ai-clients",
    ),
    server: null,
  });

const setModeAs = async (
  organizationId: string,
  person: HumanBrowser,
  mode: OrganizationAiClientAccessMode,
) =>
  await updateOrgAiClientMode({
    organizationId: toSafeId<"organization">(organizationId),
    mode,
    actor: await actorOf(organizationId, person),
    exemptClientIds: getAiClientPolicyExemptClientIds(),
    recordAuditEvent: recorderOf(organizationId, person),
  });

const allowAs = async (
  organizationId: string,
  person: HumanBrowser,
  target: HumanBrowser,
  allowed: boolean,
) =>
  await setOrgMemberAiClientAccess({
    organizationId: toSafeId<"organization">(organizationId),
    memberId: (await memberRowOf(organizationId, target.userId)).id,
    allowed,
    actor: await actorOf(organizationId, person),
    exemptClientIds: getAiClientPolicyExemptClientIds(),
    recordAuditEvent: recorderOf(organizationId, person),
  });

type Grant = { client: RegisteredOAuthClient; refreshToken: string };

const accessTokenOf = (body: unknown): string =>
  typeof body === "object" &&
  body !== null &&
  "access_token" in body &&
  typeof body.access_token === "string"
    ? body.access_token
    : panic("the token response carried no access token");

/**
 * Refresh the grant; on success the grant holds the rotated refresh token
 * and the new access token is returned.
 */
const refresh = async (
  grant: Grant,
): Promise<{ status: number; body: unknown; accessToken: string | null }> => {
  const response = await refreshOAuthGrant(grant);
  const body: unknown = await response.json();
  if (!response.ok) {
    return { status: response.status, body, accessToken: null };
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "refresh_token" in body &&
    typeof body.refresh_token === "string"
  ) {
    grant.refreshToken = body.refresh_token;
  }
  return { status: response.status, body, accessToken: accessTokenOf(body) };
};

/** An MCP request made with an app's signed access token, through the real token check. */
const mcpWithToken = async (accessToken: string) => {
  const authenticated = await authenticateMcpRequest(accessToken, {
    verifyToken: await verifyWithLocalJwks(),
    resolveApiKeySession: async () => panic("an app's token is not an API key"),
  });
  if (Result.isError(authenticated)) {
    return authenticated;
  }
  return await Result.tryPromise({
    try: async () =>
      await resolveMcpSessionContext(authenticated.value, {
        request: new Request("https://harbrook.example/mcp"),
      }),
    catch: (cause) => cause,
  });
};

/** An MCP request made with any credential the session names. */
const mcpWithCredential = async (
  organizationId: string,
  person: HumanBrowser,
  credential: AdmittedMcpSession["credential"],
) =>
  await Result.tryPromise({
    try: async () =>
      await resolveMcpSessionContext(
        {
          userId: person.userId,
          organizationId,
          scopes: [],
          ...(credential === undefined ? {} : { credential }),
        },
        { request: new Request("https://harbrook.example/mcp") },
      ),
    catch: (cause) => cause,
  });

const refusedAtMcp = (outcome: Result<unknown, unknown>) =>
  Result.isError(outcome) &&
  outcome.error instanceof McpOrganizationAccessError &&
  outcome.error.refusal === AI_CLIENT_ACCESS_NOT_ALLOWED_CODE &&
  outcome.error.message === AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE;

const personalKey = (): AdmittedMcpSession["credential"] => ({
  type: "personal_api_key",
  id: `key_${unique()}`,
  name: "harbrook research key",
  permissions: { workspace: ["read"] },
});

const consentInfo = async (person: HumanBrowser, clientId: string) => {
  const url = new URL(getAuthEndpointUrl("oauth2/consent-info"));
  url.searchParams.set("client_id", clientId);
  const response = await sendAuthRequest(
    getAuth(),
    new Request(url.toString(), { headers: person.headers() }),
  );
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "aiClientAccess" in body
    ? body.aiClientAccess
    : panic("the consent info carried no AI assistant decision");
};

const grantsOf = async (organizationId: string, userId: string) => ({
  consents: (
    await testDb
      .select({ id: oauthConsent.id })
      .from(oauthConsent)
      .where(
        and(
          eq(oauthConsent.referenceId, organizationId),
          eq(oauthConsent.userId, userId),
        ),
      )
  ).length,
  refreshTokens: (
    await testDb
      .select({ id: oauthRefreshToken.id })
      .from(oauthRefreshToken)
      .where(
        and(
          eq(oauthRefreshToken.referenceId, organizationId),
          eq(oauthRefreshToken.userId, userId),
        ),
      )
  ).length,
});

/**
 * A stored API key: an MCP key (personal or machine) is the machine-key
 * configuration naming its organization; a desktop key is stella's own app.
 */
const insertApiKey = async ({
  organizationId,
  userId,
  config,
}: {
  organizationId: string;
  userId: string;
  config: "personal" | "machine" | "desktop";
}) => {
  const id = `key_${unique()}`;
  await testDb.insert(apikey).values({
    id,
    configId:
      config === "desktop"
        ? DESKTOP_REGISTRY_KEY_CONFIG
        : MACHINE_API_KEY_CONFIG_ID,
    name: "harbrook key",
    key: `digest_${unique()}`,
    referenceId: userId,
    metadata: JSON.stringify(
      config === "desktop"
        ? { organizationId, purpose: DESKTOP_REGISTRY_KEY_CONFIG }
        : { organizationId, kind: config },
    ),
  });
  return id;
};

const keyEnabled = async (id: string) =>
  (
    await testDb
      .select({ enabled: apikey.enabled })
      .from(apikey)
      .where(eq(apikey.id, id))
  ).at(0)?.enabled ?? panic("the fixture key is missing");

const policyAudits = async (organizationId: string) =>
  (
    await testDb
      .select({
        action: auditLogs.action,
        userId: auditLogs.userId,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(
        eq(auditLogs.organizationId, toSafeId<"organization">(organizationId)),
      )
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
  ).filter(
    ({ action }) =>
      action === AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED ||
      action === AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
  );

/** The AI assistant refusals recorded for one member, by where they happened. */
const refusalAudits = async (organizationId: string, userId: string) =>
  (
    await testDb
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(
            auditLogs.organizationId,
            toSafeId<"organization">(organizationId),
          ),
          eq(auditLogs.userId, toSafeId<"user">(userId)),
          eq(auditLogs.action, AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED),
        ),
      )
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
  ).map(({ metadata }) => metadata);

describe("an organization's AI assistant policy", () => {
  test("refuses members it does not allow at every surface an assistant reaches, and ends their connections", async () => {
    const owner = await signInHuman(`ai-owner-${unique()}@harbrook.example`);
    const organization = await createOrganization(owner, "harbrook");
    const organizationId = organization.id;
    const associate = await signInHuman(
      `ai-associate-${unique()}@harbrook.example`,
    );
    const partner = await signInHuman(
      `ai-partner-${unique()}@harbrook.example`,
    );
    const admin = await signInHuman(`ai-admin-${unique()}@harbrook.example`);
    for (const person of [associate, partner, admin]) {
      await addMember(testDb, organizationId, person.userId);
    }
    await testDb
      .update(member)
      .set({ role: "admin" })
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, admin.userId),
        ),
      );
    for (const person of [owner, associate, partner, admin]) {
      await person.setActiveOrganization(organizationId);
    }

    // The web app's own member routes never ask the policy.
    const server = serveForTest(
      createHttpApp({
        middleware: [errorBoundary],
        routes: [
          ...routes({
            "/product": {
              GET: defineEndpoint.member({ effect: "read" }, () => ({
                served: true,
              })),
            },
          }),
        ],
      }),
    );

    try {
      // Every member, by default: each one connects, refreshes and calls
      // the MCP server as before.
      expect(
        await readOrgAiClientSettings({
          organizationId: toSafeId<"organization">(organizationId),
          exemptClientIds: getAiClientPolicyExemptClientIds(),
        }),
      ).toEqual({
        mode: "all_members",
        allowedMemberIds: [],
        membersToDisconnect: 0,
      });
      const grants = new Map<HumanBrowser, Grant>();
      for (const person of [owner, associate, partner, admin]) {
        const client = await registerOAuthClient();
        expect(await consentInfo(person, client.clientId)).toBe("allowed");
        grants.set(person, {
          client,
          refreshToken: (await grantOAuthClient(person, client)).refreshToken,
        });
      }
      const grantOf = (person: HumanBrowser) =>
        grants.get(person) ?? panic("the fixture has no grant for this person");
      for (const person of [owner, associate, partner, admin]) {
        const refreshed = await refresh(grantOf(person));
        expect(refreshed.status).toBe(200);
        expect(
          Result.isOk(
            await mcpWithToken(refreshed.accessToken ?? panic("no token")),
          ),
        ).toBe(true);
      }
      const associateRefreshToken = grantOf(associate).refreshToken;

      // A member cannot change the policy.
      const memberAttempt = await setModeAs(
        organizationId,
        associate,
        "allowed_members",
      );
      expect(Result.isError(memberAttempt) && memberAttempt.error.reason).toBe(
        AI_CLIENT_SETTINGS_REFUSAL_CODE.actorNotPermitted,
      );

      // The partner is allowed before the organization limits it; the
      // allowance is kept, and changes nothing while every member may.
      expect(
        Result.isOk(await allowAs(organizationId, owner, partner, true)),
      ).toBe(true);

      // Before the switch, the page can say whom it would disconnect: the
      // associate alone (the partner is allowed, owner and admin always are).
      expect(
        (
          await readOrgAiClientSettings({
            organizationId: toSafeId<"organization">(organizationId),
            exemptClientIds: getAiClientPolicyExemptClientIds(),
          })
        ).membersToDisconnect,
      ).toBe(1);

      // Only allowed members: the associate's connection ends in the same
      // change; the partner's, the owner's and the admin's stay.
      const limited = await setModeAs(organizationId, owner, "allowed_members");
      expect(limited).toMatchObject({
        value: {
          mode: "allowed_members",
          previousMode: "all_members",
          // The grant and the token its refresh rotated in.
          revoked: { connections: 1, refreshTokens: 2, apiKeys: 0 },
        },
      });
      expect(await grantsOf(organizationId, associate.userId)).toEqual({
        consents: 0,
        refreshTokens: 0,
      });
      expect(
        await testDb
          .select({ clientId: oauthGrantRevocations.oauthClientId })
          .from(oauthGrantRevocations)
          .where(
            and(
              eq(oauthGrantRevocations.organizationId, organizationId),
              eq(oauthGrantRevocations.userId, associate.userId),
            ),
          ),
      ).toEqual([{ clientId: grantOf(associate).client.clientId }]);

      // The associate's old refresh token no longer renews anything.
      const stale = await refreshOAuthGrant({
        client: grantOf(associate).client,
        refreshToken: associateRefreshToken,
      });
      expect(stale.ok).toBe(false);

      // The associate is refused before consent, at consent, and at the MCP
      // server by app token and by API key, each with the next step.
      const freshClient = await registerOAuthClient();
      expect(await consentInfo(associate, freshClient.clientId)).toBe(
        "not_allowed",
      );
      const consentStart = await authorizeOAuthClient(associate, freshClient);
      expect(
        String(
          await rejectionOf(
            consentOAuthClient({
              browser: associate,
              consentPage: consentStart.redirect,
            }),
          ),
        ),
      ).toContain(AI_CLIENT_ACCESS_NOT_ALLOWED_CODE);
      expect(
        refusedAtMcp(
          await mcpWithCredential(organizationId, associate, personalKey()),
        ),
      ).toBe(true);
      expect(
        refusedAtMcp(
          await mcpWithCredential(organizationId, associate, undefined),
        ),
      ).toBe(true);
      // Each refusal is in the organization's log once per surface and
      // window, however often the assistant retries.
      expect(
        refusedAtMcp(
          await mcpWithCredential(organizationId, associate, personalKey()),
        ),
      ).toBe(true);
      expect(await refusalAudits(organizationId, associate.userId)).toEqual([
        expect.objectContaining({
          setting: "ai_client_policy",
          surface: "oauth_grant",
          credential: "session",
        }),
        expect.objectContaining({
          setting: "ai_client_policy",
          surface: "mcp",
          credential: "credential",
        }),
      ]);

      // The owner, the admin and the allowed partner keep connecting,
      // refreshing and calling the MCP server.
      for (const person of [owner, admin, partner]) {
        const refreshed = await refresh(grantOf(person));
        expect(refreshed.status).toBe(200);
        expect(
          Result.isOk(
            await mcpWithToken(refreshed.accessToken ?? panic("no token")),
          ),
        ).toBe(true);
        expect(
          refusedAtMcp(
            await mcpWithCredential(organizationId, person, personalKey()),
          ),
        ).toBe(false);
        expect(
          await consentInfo(person, (await registerOAuthClient()).clientId),
        ).toBe("allowed");
      }

      // stella's own surfaces are never asked: the web app's member routes
      // and an agent run acting for the associate stay open.
      const productRoute = await server.fetch("http://localhost/product", {
        headers: associate.headers(),
      });
      expect(productRoute.status).toBe(200);
      const agentRun = {
        type: "agent_run",
        runId: Bun.randomUUIDv7(),
      } as const;
      expect(mcpCredentialAiClientLookup(agentRun)).toBe("not_ai_client");
      expect(
        Result.isOk(
          await mcpWithCredential(organizationId, associate, agentRun),
        ),
      ).toBe(true);

      // Allowed: the associate connects again, refreshes and calls the MCP
      // server; the token the policy ended stays ended.
      expect(
        Result.isOk(await allowAs(organizationId, owner, associate, true)),
      ).toBe(true);
      expect(await consentInfo(associate, freshClient.clientId)).toBe(
        "allowed",
      );
      const reconnected: Grant = {
        client: freshClient,
        refreshToken: (await grantOAuthClient(associate, freshClient))
          .refreshToken,
      };
      const reconnectedRefresh = await refresh(reconnected);
      expect(reconnectedRefresh.status).toBe(200);
      expect(
        Result.isOk(
          await mcpWithToken(
            reconnectedRefresh.accessToken ?? panic("no token"),
          ),
        ),
      ).toBe(true);
      const tokenBeforeDenial =
        reconnectedRefresh.accessToken ?? panic("no token");
      const refreshTokenBeforeDenial = reconnected.refreshToken;
      expect(
        (
          await refreshOAuthGrant({
            client: grantOf(associate).client,
            refreshToken: associateRefreshToken,
          })
        ).ok,
      ).toBe(false);

      // Turned off again: the connection ends in the same change, its old
      // refresh token fails, and the access token it already holds is
      // refused at the MCP server.
      const denied = await allowAs(organizationId, owner, associate, false);
      expect(denied).toMatchObject({
        value: {
          allowed: false,
          // The grant and the token its refresh rotated in.
          revoked: { connections: 1, refreshTokens: 2, apiKeys: 0 },
        },
      });
      const refused = await refreshOAuthGrant({
        client: freshClient,
        refreshToken: refreshTokenBeforeDenial,
      });
      expect(refused.ok).toBe(false);
      // The grant's revocation refuses the token as no longer valid.
      const afterDenial = await mcpWithToken(tokenBeforeDenial);
      expect(
        Result.isError(afterDenial) &&
          afterDenial.error instanceof McpAuthenticationError,
      ).toBe(true);

      // A refresh token the revocation missed is still refused at the
      // token endpoint, with the next step.
      expect(
        Result.isOk(await allowAs(organizationId, owner, associate, true)),
      ).toBe(true);
      const survivor: Grant = {
        client: freshClient,
        refreshToken: (await grantOAuthClient(associate, freshClient))
          .refreshToken,
      };
      await testDb
        .update(member)
        .set({ aiClientAccess: false })
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, associate.userId),
          ),
        );
      const refusedRefresh = await refresh(survivor);
      expect(refusedRefresh).toMatchObject({
        status: 400,
        body: {
          error: "invalid_grant",
          error_description: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
          refusal: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
        },
      });

      // So is the code an authorization issues on a consent the revocation
      // missed: the exchange refuses it, with the next step.
      const direct = await authorizeOAuthClient(associate, freshClient);
      expect(direct.redirect.pathname).toBe("/oauth/callback");
      const refusedExchange = await requestOAuthCodeExchange({
        client: freshClient,
        codeVerifier: direct.codeVerifier,
        redirect: direct.redirect,
      });
      expect(refusedExchange.status).toBe(400);
      expect(await refusedExchange.json()).toMatchObject({
        error: "invalid_grant",
        error_description: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
        refusal: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
      });
      // The token refusals share the consent refusal's row: one per
      // member and surface in the window, however often a client retries.
      expect(
        (await refusalAudits(organizationId, associate.userId)).filter(
          (metadata) => metadata?.["surface"] === "oauth_grant",
        ),
      ).toHaveLength(1);

      // Demoted from admin, a member nobody allowed loses their assistants
      // with the role change itself, recorded with the administrator.
      expect(await grantsOf(organizationId, admin.userId)).toEqual({
        consents: 1,
        // The grant and the two tokens its refreshes rotated in.
        refreshTokens: 3,
      });
      const demotion = await getAuth().api.updateMemberRole({
        body: {
          organizationId,
          memberId: (await memberRowOf(organizationId, admin.userId)).id,
          role: "member",
        },
        headers: owner.headers(),
        asResponse: true,
      });
      expect(demotion.status).toBe(200);
      expect(await grantsOf(organizationId, admin.userId)).toEqual({
        consents: 0,
        refreshTokens: 0,
      });
      expect((await refresh(grantOf(admin))).status).toBe(400);
      expect((await policyAudits(organizationId)).at(-1)).toEqual({
        action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
        userId: owner.userId,
        metadata: {
          setting: "ai_client_member_access",
          cause: "role_changed",
          memberId: (await memberRowOf(organizationId, admin.userId)).id,
          endedConnections: 1,
          endedRefreshTokens: 3,
          endedApiKeys: 0,
        },
      });

      // Every member again: the associate connects without being allowed,
      // nothing is ended, and the stored allowances read back.
      const reopened = await setModeAs(organizationId, owner, "all_members");
      expect(reopened).toMatchObject({
        value: {
          mode: "all_members",
          previousMode: "allowed_members",
          revoked: { connections: 0, refreshTokens: 0, apiKeys: 0 },
        },
      });
      // The refused grant stays ended; a new one renews as before.
      expect((await refresh(survivor)).status).toBe(400);
      const reauthorized = await authorizeOAuthClient(associate, freshClient);
      const reopenedGrant: Grant = {
        client: freshClient,
        refreshToken: (
          await exchangeOAuthCode({
            client: freshClient,
            codeVerifier: reauthorized.codeVerifier,
            redirect: reauthorized.redirect,
          })
        ).refreshToken,
      };
      expect((await refresh(reopenedGrant)).status).toBe(200);
      expect(
        await readOrgAiClientSettings({
          organizationId: toSafeId<"organization">(organizationId),
          exemptClientIds: getAiClientPolicyExemptClientIds(),
        }),
      ).toEqual({
        mode: "all_members",
        allowedMemberIds: [
          (await memberRowOf(organizationId, partner.userId)).id,
        ],
        // The associate connected again and is not allowed.
        membersToDisconnect: 1,
      });

      // Each change is in the organization's log, with the administrator.
      expect(await policyAudits(organizationId)).toEqual([
        {
          action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({
            memberId: (await memberRowOf(organizationId, partner.userId)).id,
            endedConnections: 0,
          }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({
            mode: "allowed_members",
            previousMode: "all_members",
            endedConnections: 1,
            endedRefreshTokens: 2,
          }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({ endedConnections: 0 }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({ endedConnections: 1 }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({ endedConnections: 0 }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({
            cause: "role_changed",
            endedConnections: 1,
          }),
        },
        {
          action: AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED,
          userId: owner.userId,
          metadata: expect.objectContaining({
            mode: "all_members",
            previousMode: "allowed_members",
            endedConnections: 0,
          }),
        },
      ]);
    } finally {
      await server.stop();
    }
  });

  test("names a member outside the organization instead of changing anyone", async () => {
    const owner = await signInHuman(`ai-owner-${unique()}@harbrook.example`);
    const organization = await createOrganization(owner, "harbrook");
    const outsider = await signInHuman(
      `ai-outsider-${unique()}@harbrook.example`,
    );
    const elsewhere = await createOrganization(outsider, "elsewhere");
    const outsiderMemberId = (await memberRowOf(elsewhere.id, outsider.userId))
      .id;
    const outcome = await setOrgMemberAiClientAccess({
      organizationId: toSafeId<"organization">(organization.id),
      memberId: outsiderMemberId,
      allowed: true,
      actor: await actorOf(organization.id, owner),
      exemptClientIds: getAiClientPolicyExemptClientIds(),
      recordAuditEvent: recorderOf(organization.id, owner),
    });
    expect(Result.isError(outcome) && outcome.error.reason).toBe(
      AI_CLIENT_SETTINGS_REFUSAL_CODE.memberNotFound,
    );
    expect(
      (
        await testDb
          .select({ allowed: member.aiClientAccess })
          .from(member)
          .where(eq(member.id, outsiderMemberId))
      ).at(0)?.allowed,
    ).toBe(false);
  });

  test("disables the MCP API keys of members it refuses, and counts members who hold only keys", async () => {
    const owner = await signInHuman(`ai-owner-${unique()}@harbrook.example`);
    const organization = await createOrganization(owner, "harbrook");
    const organizationId = organization.id;
    const elsewhere = await createOrganization(owner, "elsewhere");
    const associate = await signInHuman(
      `ai-associate-${unique()}@harbrook.example`,
    );
    const partner = await signInHuman(
      `ai-partner-${unique()}@harbrook.example`,
    );
    const admin = await signInHuman(`ai-admin-${unique()}@harbrook.example`);
    for (const person of [associate, partner, admin]) {
      await addMember(testDb, organizationId, person.userId);
    }
    await addMember(testDb, elsewhere.id, associate.userId);
    await testDb
      .update(member)
      .set({ role: "admin" })
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, admin.userId),
        ),
      );
    // The associate holds only API keys: a personal MCP key, a desktop key
    // (stella's own app) and an MCP key for another organization.
    const associateKey = await insertApiKey({
      organizationId,
      userId: associate.userId,
      config: "personal",
    });
    const desktopKey = await insertApiKey({
      organizationId,
      userId: associate.userId,
      config: "desktop",
    });
    const elsewhereKey = await insertApiKey({
      organizationId: elsewhere.id,
      userId: associate.userId,
      config: "personal",
    });
    const partnerKey = await insertApiKey({
      organizationId,
      userId: partner.userId,
      config: "personal",
    });
    const adminKey = await insertApiKey({
      organizationId,
      userId: admin.userId,
      config: "machine",
    });
    const settings = async () =>
      await readOrgAiClientSettings({
        organizationId: toSafeId<"organization">(organizationId),
        exemptClientIds: getAiClientPolicyExemptClientIds(),
      });

    // Limiting access would disconnect the associate and the partner, who
    // hold only keys; the admin is always allowed.
    expect((await settings()).membersToDisconnect).toBe(2);
    expect(
      Result.isOk(await allowAs(organizationId, owner, partner, true)),
    ).toBe(true);
    expect((await settings()).membersToDisconnect).toBe(1);

    // Switching mode disables the associate's key for this organization
    // only, and says so.
    const limited = await setModeAs(organizationId, owner, "allowed_members");
    expect(Result.isOk(limited) && limited.value.revoked).toEqual({
      connections: 0,
      refreshTokens: 0,
      apiKeys: 1,
    });
    expect(await keyEnabled(associateKey)).toBe(false);
    expect(await keyEnabled(desktopKey)).toBe(true);
    expect(await keyEnabled(elsewhereKey)).toBe(true);
    expect(await keyEnabled(partnerKey)).toBe(true);
    expect((await policyAudits(organizationId)).at(-1)?.metadata).toMatchObject(
      { endedApiKeys: 1 },
    );
    expect((await settings()).membersToDisconnect).toBe(0);

    // Allowing the associate again does not revive the disabled key.
    expect(
      Result.isOk(await allowAs(organizationId, owner, associate, true)),
    ).toBe(true);
    expect(await keyEnabled(associateKey)).toBe(false);

    // Disallowing one member disables theirs.
    const disallowed = await allowAs(organizationId, owner, partner, false);
    expect(Result.isOk(disallowed) && disallowed.value.revoked.apiKeys).toBe(1);
    expect(await keyEnabled(partnerKey)).toBe(false);

    // So does a demotion that leaves a member not allowed.
    const demotion = await getAuth().api.updateMemberRole({
      body: {
        organizationId,
        memberId: (await memberRowOf(organizationId, admin.userId)).id,
        role: "member",
      },
      headers: owner.headers(),
      asResponse: true,
    });
    expect(demotion.status).toBe(200);
    expect(await keyEnabled(adminKey)).toBe(false);
    expect((await policyAudits(organizationId)).at(-1)?.metadata).toMatchObject(
      { cause: "role_changed", endedApiKeys: 1 },
    );
  });
});
