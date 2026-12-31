import { symmetricEncrypt } from "better-auth/crypto";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { AUDIT_ACTION } from "@stll/api-contract/audit-log";
import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";
import {
  TWO_FACTOR_ACCESS_STATUS,
  TWO_FACTOR_SETTINGS_REFUSAL_CODE,
  TWO_FACTOR_SETUP_REQUIRED_CODE,
} from "@stll/api-contract/two-factor-policy";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import {
  member,
  oauthConsent,
  session,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import {
  readGrantTwoFactorAccess,
  readLiveSessionTwoFactorAccess,
  readOrgTwoFactorSettings,
  resetOrgMemberTwoFactor,
  updateOrgTwoFactorRequirement,
} from "@/api/db/root";
import {
  auditLogs,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  userProfessionalUseAcceptances,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import resetMemberTwoFactor from "@/api/handlers/organization-settings/two-factor/reset-member";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createAuditRecorder } from "@/api/lib/audit-log";
import {
  getAuth,
  resolveUserRealtimeAuthorization,
  resolveWorkspaceRealtimeAudience,
} from "@/api/lib/auth";
import { revokeAllUserDurableCredentials } from "@/api/lib/auth-artifacts";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { TWO_FACTOR_SETUP_REQUIRED_MESSAGE } from "@/api/lib/auth/organization-grant-guard";
import { recordTwoFactorRefusal } from "@/api/lib/auth/organization-refusal-audit";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { twoFactorAccessColumn } from "@/api/lib/db/two-factor-access";
import { defineEndpoint } from "@/api/lib/endpoints";
import { isMemberRole } from "@/api/lib/member-roles";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { authenticateMcpRequest } from "@/api/mcp/auth";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { McpOrganizationAccessError } from "@/api/mcp/errors";
import { admittedOAuthCredentialForTest } from "@/api/tests/helpers/admitted-oauth-credential";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  signInHuman,
  signInHumanWithSecondFactor,
} from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  grantOAuthClient,
  refreshOAuthGrant,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import {
  addMember,
  createIdentityProvider,
  createOrganization,
  registerProvider,
  sessionOf,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { readTwoFactorAccessOf } from "@/api/tests/helpers/two-factor-access";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: the tests walk a requirement through its states with real
// sign-ins, second factors, OAuth grants and refreshes on an in-process
// database.
setDefaultTimeout(180_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

type Enrollment = {
  totp: () => Promise<string>;
  backupCode: () => Promise<string>;
};

/**
 * Give an account a verified authenticator app and one recovery code, stored
 * as the two-factor plugin stores them after enrollment.
 */
const enroll = async (userId: string): Promise<Enrollment> => {
  const key = (await getAuth().$context).secretConfig;
  const secret = `org-two-factor-${unique()}`;
  const recoveryCode = `${unique().slice(0, 5)}-${unique().slice(0, 5)}`;
  await testDb.insert(twoFactor).values({
    id: Bun.randomUUIDv7(),
    userId,
    secret: await symmetricEncrypt({ key, data: secret }),
    backupCodes: await symmetricEncrypt({
      key,
      data: JSON.stringify([recoveryCode]),
    }),
    verified: true,
  });
  await testDb
    .update(user)
    .set({ twoFactorEnabled: true })
    .where(eq(user.id, userId));
  return {
    totp: async () =>
      (await getAuth().api.generateTOTP({ body: { secret } })).code,
    backupCode: async () => recoveryCode,
  };
};

const acceptProfessionalUse = async (userId: string) => {
  await testDb.insert(userProfessionalUseAcceptances).values({
    userId,
    statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
    termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
    source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
  });
};

const setRole = async (
  organizationId: string,
  userId: string,
  role: "admin" | "member",
) => {
  await testDb
    .update(member)
    .set({ role })
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    );
};

const memberIdOf = async (organizationId: string, userId: string) =>
  (
    await testDb
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
  ).at(0)?.id ?? panic("the fixture member is missing");

const sessionIdOf = async (person: HumanBrowser) =>
  (await sessionOf(person.cookieHeader()))?.session.id ?? null;

/** The authority a request is admitted with: the person's role as it stands. */
const admittedAuthority = async (organizationId: string, userId: string) => {
  const role =
    (
      await testDb
        .select({ role: member.role })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        )
        .limit(1)
    ).at(0)?.role ?? panic("the fixture member is missing");
  return sessionMemberRole(
    isMemberRole(role) ? role : panic(`unknown fixture role ${role}`),
  );
};

const requireAs = async (
  organizationId: string,
  person: HumanBrowser,
  requirement: "optional" | "required",
  {
    appToken = false,
    memberRole,
  }: { appToken?: boolean; memberRole?: AuthorizedMemberRole } = {},
) =>
  await updateOrgTwoFactorRequirement({
    organizationId: toSafeId<"organization">(organizationId),
    requirement,
    actor: {
      userId: person.userId,
      sessionId: appToken ? null : await sessionIdOf(person),
      memberRole:
        memberRole ?? (await admittedAuthority(organizationId, person.userId)),
    },
    recordAuditEvent: recorderOf(organizationId, person.userId),
  });

/** The recorder a handler hands the policy writes, for this administrator. */
const recorderOf = (organizationId: string, userId: SafeId<"user">) =>
  createAuditRecorder({
    organizationId: toSafeId<"organization">(organizationId),
    workspaceId: null,
    userId,
    request: new Request(
      "http://localhost/v1/organization-settings/two-factor",
    ),
    server: null,
  });

/** The organization's two-factor setting changes and resets, oldest first. */
const settingAudits = async (organizationId: string) =>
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
    ({ action, metadata }) =>
      action !== AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED &&
      metadata?.["setting"] === "two_factor_policy",
  );

const refusalAudits = async (organizationId: string, userId: string) =>
  await testDb
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, toSafeId<"organization">(organizationId)),
        eq(auditLogs.userId, userId),
        eq(auditLogs.action, AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED),
      ),
    );

type Surfaces = {
  /** A member route of the product. */
  memberRoute: number;
  /** The organization plugin's member list for the organization. */
  organizationMembers: number;
  /** A refresh of the person's existing OAuth grant. */
  grantRefresh: number;
  /** Whether the person's user-channel stream still receives events. */
  userStream: boolean;
  /** Whether the person's matter stream still receives events. */
  matterStream: boolean;
  /** What the account's own status route tells the client to do. */
  status: string;
};

const admitted = (status: string): Surfaces => ({
  memberRoute: 200,
  organizationMembers: 200,
  grantRefresh: 200,
  userStream: true,
  matterStream: true,
  status,
});

const refused: Surfaces = {
  memberRoute: 403,
  organizationMembers: 403,
  grantRefresh: 400,
  userStream: false,
  matterStream: false,
  status: TWO_FACTOR_ACCESS_STATUS.setupRequired,
};

describe("an organization's two-factor requirement", () => {
  test("holds every surface to one decision and admits each member once covered", async () => {
    const idp = await createIdentityProvider();
    const ownerEmail = `two-factor-owner-${unique()}@stella.dev`;
    const firstOwnerSession = await signInHuman(ownerEmail);
    const organization = await createOrganization(firstOwnerSession, "tfa");
    const ownerFactor = await enroll(firstOwnerSession.userId);
    const owner = await signInHumanWithSecondFactor(ownerEmail, {
      kind: "totp",
      code: ownerFactor.totp,
    });
    const personEmail = `two-factor-person-${unique()}@stella.dev`;
    const person = await signInHuman(personEmail);
    await addMember(testDb, organization.id, person.userId);
    const domain = `tfa-${unique()}.test`;
    const provider = await registerProvider(testDb, organization.id, [domain]);
    const ssoEmail = `sso-${unique()}@${domain}`;
    const ssoPerson = signedInBrowser(
      await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(`tfa-${unique()}`, ssoEmail),
      ),
    );
    await addMember(testDb, organization.id, ssoPerson.userId);
    await acceptProfessionalUse(ssoPerson.userId);
    for (const browser of [owner, person, ssoPerson]) {
      await browser.setActiveOrganization(organization.id);
    }

    const matterId = toSafeId<"workspace">(Bun.randomUUIDv7());
    await testDb.insert(workspaces).values({
      id: matterId,
      organizationId: toSafeId<"organization">(organization.id),
      clientId: null,
      name: "Two-factor matter",
      reference: `TFA-${unique()}`,
    });
    await testDb.insert(workspaceMembers).values(
      [owner.userId, person.userId, ssoPerson.userId].map((userId) => ({
        id: toSafeId<"workspaceMember">(Bun.randomUUIDv7()),
        workspaceId: matterId,
        userId,
      })),
    );

    // Each person's grant is minted while the organization does not yet
    // require two-factor.
    const grants = new Map<
      HumanBrowser,
      {
        client: Awaited<ReturnType<typeof registerOAuthClient>>;
        refreshToken: string;
      }
    >();
    for (const browser of [owner, person, ssoPerson]) {
      const client = await registerOAuthClient();
      grants.set(browser, {
        client,
        refreshToken: (await grantOAuthClient(browser, client)).refreshToken,
      });
    }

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
    /** The body of the latest refused refresh, read by the assertions. */
    let refusedRefresh: unknown = null;
    const surfaces = async (browser: HumanBrowser): Promise<Surfaces> => {
      const sessionId =
        (await sessionIdOf(browser)) ?? panic("the person's session ended");
      const memberRoute = await server.fetch("http://localhost/product", {
        headers: browser.headers(),
      });
      if (memberRoute.status === 403) {
        // The refusal says what to do next.
        expect(await memberRoute.json()).toEqual({
          code: TWO_FACTOR_SETUP_REQUIRED_CODE,
          message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
        });
      }
      const listUrl = new URL(getAuthEndpointUrl("organization/list-members"));
      listUrl.searchParams.set("organizationId", organization.id);
      const organizationMembers = await sendAuthRequest(
        getAuth(),
        new Request(listUrl.toString(), { headers: browser.headers() }),
      );
      if (organizationMembers.status === 403) {
        expect(await organizationMembers.json()).toMatchObject({
          code: TWO_FACTOR_SETUP_REQUIRED_CODE,
        });
      }
      const grant =
        grants.get(browser) ??
        panic("the fixture has no grant for this person");
      const refreshed = await refreshOAuthGrant(grant);
      if (refreshed.status === 400) {
        refusedRefresh = await refreshed.clone().json();
      }
      if (refreshed.ok) {
        const body: unknown = await refreshed.json();
        if (
          typeof body === "object" &&
          body !== null &&
          "refresh_token" in body &&
          typeof body.refresh_token === "string"
        ) {
          grant.refreshToken = body.refresh_token;
        }
      }
      const userAudience = await resolveUserRealtimeAuthorization(
        {
          organizationId: toSafeId<"organization">(organization.id),
          sessionIds: [sessionId],
          userId: browser.userId,
        },
        testDb,
      );
      const matterAudience = await resolveWorkspaceRealtimeAudience(
        { sessionIds: [sessionId], workspaceId: matterId },
        testDb,
      );
      const access =
        (await readTwoFactorAccessOf(browser.headers())) ??
        panic("Expected a live session while checking organization access");
      return {
        memberRoute: memberRoute.status,
        organizationMembers: organizationMembers.status,
        grantRefresh: refreshed.status,
        userStream: userAudience.liveSessionIds.has(sessionId),
        matterStream: matterAudience.has(sessionId),
        status: access.status,
      };
    };

    try {
      // Optional: everyone is admitted everywhere.
      for (const browser of [owner, person, ssoPerson]) {
        expect(await surfaces(browser)).toEqual(
          admitted(TWO_FACTOR_ACCESS_STATUS.notRequired),
        );
      }

      // Required: the enrolled owner and the organization's own SSO session
      // stay in; the person without a second factor is held everywhere.
      expect(
        Result.isOk(await requireAs(organization.id, owner, "required")),
      ).toBe(true);
      expect(await surfaces(owner)).toEqual(
        admitted(TWO_FACTOR_ACCESS_STATUS.enrolled),
      );
      expect(await surfaces(ssoPerson)).toEqual(
        admitted(TWO_FACTOR_ACCESS_STATUS.ssoCovered),
      );
      expect(await surfaces(person)).toEqual(refused);
      // The refused refresh ends the grant with the OAuth error and says
      // what to do next, naming the refusal for a client that branches on it.
      expect(refusedRefresh).toEqual({
        error: "invalid_grant",
        error_description: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
        refusal: TWO_FACTOR_SETUP_REQUIRED_CODE,
      });

      // A verified authenticator row alone does not count: the account's
      // own two-factor flag must be set too, even while another member of
      // the organization (the owner) has theirs set.
      const unflaggedFactor = Bun.randomUUIDv7();
      await testDb.insert(twoFactor).values({
        id: unflaggedFactor,
        userId: person.userId,
        secret: `unflagged-${unique()}`,
        backupCodes: `unflagged-${unique()}`,
        verified: true,
      });
      expect(await surfaces(person)).toEqual(refused);
      await testDb.delete(twoFactor).where(eq(twoFactor.id, unflaggedFactor));

      // An app's token is covered by the organization's single sign-on only
      // through the session that granted it: the same member's grant from an
      // email sign-in, or one naming no session, is refused, though the
      // account holds the organization's identity.
      const ssoEmailSession = await signInHuman(ssoEmail);
      const appTokenContext = async (grantSessionId: string | null) =>
        await Result.tryPromise({
          try: async () =>
            await resolveMcpSessionContext(
              {
                userId: ssoPerson.userId,
                organizationId: organization.id,
                scopes: [],
                credential: {
                  ...(await admittedOAuthCredentialForTest(
                    `two-factor-app-${unique()}`,
                  )),
                  ...(grantSessionId === null ? {} : { grantSessionId }),
                },
              },
              { request: new Request("https://example.test/mcp") },
            ),
          catch: (cause) => cause,
        });
      const refusedAppToken = (outcome: Result<unknown, unknown>) =>
        Result.isError(outcome) &&
        outcome.error instanceof McpOrganizationAccessError &&
        outcome.error.message === TWO_FACTOR_SETUP_REQUIRED_MESSAGE;
      expect(
        Result.isOk(await appTokenContext(await sessionIdOf(ssoPerson))),
      ).toBe(true);
      expect(
        refusedAppToken(
          await appTokenContext(await sessionIdOf(ssoEmailSession)),
        ),
      ).toBe(true);
      expect(refusedAppToken(await appTokenContext(null))).toBe(true);

      // A new grant cannot be minted around the requirement.
      expect(
        String(
          await rejectionOf(
            grantOAuthClient(person, await registerOAuthClient()),
          ),
        ),
      ).toContain(TWO_FACTOR_SETUP_REQUIRED_CODE);
      // An API key or app token of the same person is refused with the same
      // next step.
      const mcpRefusal = await Result.tryPromise({
        try: async () =>
          await resolveMcpSessionContext(
            {
              userId: person.userId,
              organizationId: organization.id,
              scopes: [],
              credential: {
                type: "personal_api_key",
                id: `key_${unique()}`,
                name: "fixture",
                permissions: { workspace: ["read"] },
              },
            },
            { request: new Request("https://example.test/mcp") },
          ),
        catch: (cause) => cause,
      });
      expect(Result.isError(mcpRefusal)).toBe(true);
      if (Result.isError(mcpRefusal)) {
        expect(mcpRefusal.error).toBeInstanceOf(McpOrganizationAccessError);
        expect(mcpRefusal.error).toMatchObject({
          message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
          refusal: "two_factor_setup_required",
        });
      }

      // Recovery stays open: the held session still lists its organizations
      // and is never signed out.
      const listed = await sendAuthRequest(
        getAuth(),
        new Request(getAuthEndpointUrl("organization/list"), {
          headers: person.headers(),
        }),
      );
      expect(listed.status).toBe(200);
      expect(await sessionIdOf(person)).not.toBeNull();

      // Every block is audited, once per surface in a window.
      expect(await surfaces(person)).toEqual(refused);
      const audits = await refusalAudits(organization.id, person.userId);
      const surfacesAudited = audits
        .map(({ metadata }) => String(metadata?.["surface"]))
        .toSorted();
      expect(surfacesAudited).toEqual([...new Set(surfacesAudited)].toSorted());
      expect(surfacesAudited).toEqual(
        expect.arrayContaining([
          "mcp",
          "oauth_grant",
          "organization_endpoint",
          "route",
        ]),
      );

      // The settings name who has not set it up, and read back after reload.
      const settings = await readOrgTwoFactorSettings(
        toSafeId<"organization">(organization.id),
      );
      expect(settings.requirement).toBe("required");
      expect(settings.membersNotSetUp?.map(({ email }) => email)).toEqual([
        personEmail,
      ]);

      // The person sets up an authenticator app: the session they hold is
      // admitted at once, and the refused grant stays ended.
      const personFactor = await enroll(person.userId);
      expect(await surfaces(person)).toEqual({
        ...admitted(TWO_FACTOR_ACCESS_STATUS.enrolled),
        grantRefresh: 400,
      });
      // A recovery code signs them in on a new device.
      const recovered = await signInHumanWithSecondFactor(personEmail, {
        kind: "backup",
        code: personFactor.backupCode,
      });
      await recovered.setActiveOrganization(organization.id);
      const recoveredClient = await registerOAuthClient();
      grants.set(recovered, {
        client: recoveredClient,
        refreshToken: (await grantOAuthClient(recovered, recoveredClient))
          .refreshToken,
      });
      expect(await surfaces(recovered)).toEqual(
        admitted(TWO_FACTOR_ACCESS_STATUS.enrolled),
      );
      expect(
        (
          await readOrgTwoFactorSettings(
            toSafeId<"organization">(organization.id),
          )
        ).membersNotSetUp,
      ).toEqual([]);

      // Optional again: everyone is admitted.
      const relaxed = await requireAs(organization.id, owner, "optional");
      expect(relaxed).toMatchObject({
        value: { requirement: "optional", previousRequirement: "required" },
      });
      expect(await surfaces(ssoPerson)).toEqual(
        admitted(TWO_FACTOR_ACCESS_STATUS.notRequired),
      );

      // An app's token refreshed after the browser session that granted it
      // expired names no session. Its grant still records that session, so
      // the organization's single sign-on keeps covering the token, decided
      // from the token itself at the MCP boundary.
      expect(
        Result.isOk(await requireAs(organization.id, owner, "required")),
      ).toBe(true);
      const ssoGrant =
        grants.get(ssoPerson) ??
        panic("the fixture has no grant for this person");
      const grantingSessionId =
        (await sessionIdOf(ssoPerson)) ?? panic("the person's session ended");
      await testDb
        .update(session)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(eq(session.id, grantingSessionId));
      const afterExpiry = await refreshOAuthGrant(ssoGrant);
      expect(afterExpiry.status).toBe(200);
      const refreshedBody: unknown = await afterExpiry.json();
      const accessToken =
        typeof refreshedBody === "object" &&
        refreshedBody !== null &&
        "access_token" in refreshedBody &&
        typeof refreshedBody.access_token === "string"
          ? refreshedBody.access_token
          : panic("the refresh returned no access token");
      const tokenClaims: unknown = JSON.parse(
        Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString(),
      );
      expect(tokenClaims).not.toHaveProperty("sid");
      const tokenAtMcp = async () => {
        const authenticated = await authenticateMcpRequest(accessToken, {
          resolveApiKeySession: async () =>
            panic("an app's token is not an API key"),
        });
        if (Result.isError(authenticated)) {
          return authenticated;
        }
        return await Result.tryPromise({
          try: async () =>
            await resolveMcpSessionContext(authenticated.value, {
              request: new Request("https://example.test/mcp"),
            }),
          catch: (cause) => cause,
        });
      };
      expect(Result.isOk(await tokenAtMcp())).toBe(true);
      // A grant whose recorded session is not the organization's single
      // sign-on, or that records none, is not covered by it.
      const grantRow = and(
        eq(oauthConsent.clientId, ssoGrant.client.clientId),
        eq(oauthConsent.userId, ssoPerson.userId),
      );
      await testDb
        .update(oauthConsent)
        .set({ grantingSessionId: await sessionIdOf(ssoEmailSession) })
        .where(grantRow);
      expect(refusedAppToken(await tokenAtMcp())).toBe(true);
      await testDb
        .update(oauthConsent)
        .set({ grantingSessionId: null })
        .where(grantRow);
      expect(refusedAppToken(await tokenAtMcp())).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("single sign-on covers the session it created, and an app by the session its token names", async () => {
    const owner = await signInHuman(`sso-cover-owner-${unique()}@stella.dev`);
    const { id } = await createOrganization(owner, "sso-cover");
    const organizationId = toSafeId<"organization">(id);
    await enroll(owner.userId);
    const domain = `sso-cover-${unique()}.test`;
    const provider = await registerProvider(testDb, id, [domain]);
    const email = `person@${domain}`;
    const bySso = signedInBrowser(
      await signInWithSso(
        await createIdentityProvider(),
        provider.providerId,
        verifiedClaims(`sso-cover-${unique()}`, email),
      ),
    );
    const { userId } = bySso;
    await addMember(testDb, id, userId);
    await acceptProfessionalUse(userId);
    await bySso.setActiveOrganization(id);
    await grantOAuthClient(bySso, await registerOAuthClient());
    const [grant] = await testDb
      .select({ id: oauthConsent.id })
      .from(oauthConsent)
      .where(eq(oauthConsent.userId, userId));
    const grantId = grant?.id ?? panic("the app's grant is missing");
    const ssoSessionId =
      (await sessionIdOf(bySso)) ?? panic("the person's session ended");
    const emailSessionId =
      (await sessionIdOf(await signInHuman(email))) ??
      panic("the person's session ended");
    expect(Result.isOk(await requireAs(id, owner, "required"))).toBe(true);

    const { ssoCovered, setupRequired } = TWO_FACTOR_ACCESS_STATUS;
    const appAccess = async (sessionId: string | null) =>
      (
        await testDb
          .select({
            status: twoFactorAccessColumn({
              kind: "app_grant",
              sessionId,
              grantId,
              autoConnectIssuerId: null,
            }),
          })
          .from(member)
          .where(and(eq(member.organizationId, id), eq(member.userId, userId)))
      ).at(0)?.status;
    // The token's own session decides, though single sign-on made the grant.
    expect(await appAccess(ssoSessionId)).toBe(ssoCovered);
    expect(await appAccess(emailSessionId)).toBe(setupRequired);
    expect(await appAccess(null)).toBe(ssoCovered);

    const lookup = { organizationId, userId, sessionId: ssoSessionId };
    expect(await readLiveSessionTwoFactorAccess(lookup)).toEqual({
      status: ssoCovered,
    });
    // The same person's email sign-in is not covered.
    const byEmail = { ...lookup, sessionId: emailSessionId };
    for (const access of [
      await readLiveSessionTwoFactorAccess(byEmail),
      await readGrantTwoFactorAccess(byEmail),
    ]) {
      expect(access).toEqual({ status: setupRequired });
    }
    await testDb
      .update(session)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(eq(session.id, ssoSessionId));
    // An expired session approves nothing new; what it approved stands.
    expect(await readLiveSessionTwoFactorAccess(lookup)).toEqual({
      status: setupRequired,
    });
    expect(await readGrantTwoFactorAccess(lookup)).toEqual({
      status: ssoCovered,
    });
  });

  test("only a covered administrator can change the two-factor requirement in either direction", async () => {
    const idp = await createIdentityProvider();
    const owner = await signInHuman(`tfa-lockout-owner-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, "tfa-lockout");
    const domain = `tfa-lockout-${unique()}.test`;
    const provider = await registerProvider(testDb, organization.id, [domain]);
    const ssoAdmin = signedInBrowser(
      await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(
          `tfa-lockout-${unique()}`,
          `admin-${unique()}@${domain}`,
        ),
      ),
    );
    await addMember(testDb, organization.id, ssoAdmin.userId);
    await setRole(organization.id, ssoAdmin.userId, "admin");
    await acceptProfessionalUse(ssoAdmin.userId);
    const enrolledEmail = `tfa-lockout-enrolled-${unique()}@stella.dev`;
    const enrolledFirst = await signInHuman(enrolledEmail);
    await addMember(testDb, organization.id, enrolledFirst.userId);
    await setRole(organization.id, enrolledFirst.userId, "admin");
    const enrolledFactor = await enroll(enrolledFirst.userId);
    const enrolledAdmin = await signInHumanWithSecondFactor(enrolledEmail, {
      kind: "totp",
      code: enrolledFactor.totp,
    });
    for (const browser of [owner, ssoAdmin, enrolledAdmin]) {
      await browser.setActiveOrganization(organization.id);
    }
    const server = serveForTest(
      createHttpApp({
        middleware: [errorBoundary],
        routes: [
          ...routes({
            "/organization-settings/two-factor/members/:memberId/reset": {
              POST: resetMemberTwoFactor,
            },
            "/product": {
              GET: defineEndpoint.member({ effect: "read" }, () => ({
                served: true,
              })),
            },
          }),
        ],
      }),
    );
    const memberRoute = async (browser: HumanBrowser) =>
      (
        await server.fetch("http://localhost/product", {
          headers: browser.headers(),
        })
      ).status;
    const requirement = async () =>
      (
        await readOrgTwoFactorSettings(
          toSafeId<"organization">(organization.id),
        )
      ).requirement;

    // Each administrator, by session and by app token: whoever may require
    // two-factor is admitted right after, and whoever is refused leaves the
    // organization as it was.
    const actors = [
      { browser: owner, appToken: false, covered: false },
      { browser: owner, appToken: true, covered: false },
      { browser: ssoAdmin, appToken: false, covered: true },
      // A token cannot establish a recent interactive sign-in.
      { browser: ssoAdmin, appToken: true, covered: false },
      { browser: enrolledAdmin, appToken: false, covered: true },
      { browser: enrolledAdmin, appToken: true, covered: false },
    ] as const;
    try {
      for (const { browser, appToken, covered } of actors) {
        expect(
          Result.isOk(
            await requireAs(organization.id, enrolledAdmin, "optional"),
          ),
        ).toBe(true);
        const refusal = appToken
          ? TWO_FACTOR_SETTINGS_REFUSAL_CODE.signInRequired
          : TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered;
        const loggedBefore = (await settingAudits(organization.id)).length;
        const required = await requireAs(organization.id, browser, "required", {
          appToken,
        });
        // The change and its audit row commit together; a refusal writes
        // neither.
        const logged = (await settingAudits(organization.id)).slice(
          loggedBefore,
        );
        if (Result.isOk(required)) {
          expect(covered).toBe(true);
          expect(logged).toEqual([
            {
              action: AUDIT_ACTION.UPDATE,
              userId: browser.userId,
              metadata: expect.objectContaining({
                setting: "two_factor_policy",
                requirement: "required",
                previousRequirement: "optional",
              }),
            },
          ]);
          expect(await requirement()).toBe("required");
          if (!appToken) {
            expect(await memberRoute(browser)).toBe(200);
          }
        } else {
          expect(covered).toBe(false);
          expect(logged).toEqual([]);
          expect(required.error.reason).toBe(refusal);
          expect(await requirement()).toBe("optional");
          expect(await memberRoute(browser)).toBe(200);
        }
        if (!covered) {
          expect(
            Result.isOk(
              await requireAs(organization.id, enrolledAdmin, "required"),
            ),
          ).toBe(true);
        }
        const beforeRelaxing = (await settingAudits(organization.id)).length;
        const relaxed = await requireAs(organization.id, browser, "optional", {
          appToken,
        });
        expect(Result.isOk(relaxed)).toBe(covered);
        if (Result.isError(relaxed)) {
          expect(relaxed.error.reason).toBe(refusal);
        }
        expect(await requirement()).toBe(covered ? "optional" : "required");
        expect(
          (await settingAudits(organization.id)).slice(beforeRelaxing),
        ).toHaveLength(covered ? 1 : 0);
      }

      // With enrollment optional, the handler itself must carry the
      // administrator's current organization sign-in into the transaction.
      expect(
        Result.isOk(
          await requireAs(organization.id, enrolledAdmin, "optional"),
        ),
      ).toBe(true);
      const id = await memberIdOf(organization.id, enrolledAdmin.userId);
      const reset = async (browser: HumanBrowser) =>
        await server.fetch(
          `http://localhost/organization-settings/two-factor/members/${id}/reset`,
          { method: "POST", headers: browser.headers() },
        );
      const refusedReset = await reset(owner);
      expect(refusedReset.status).toBe(400);
      expect(await refusedReset.json()).toMatchObject({
        code: TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered,
      });
      const ownerSession =
        (await sessionIdOf(owner)) ?? panic("Expected a signed-in owner");
      await testDb
        .update(session)
        .set({ createdAt: sql`${session.createdAt} - interval '10 minutes'` })
        .where(eq(session.id, ownerSession));
      const staleReset = await reset(owner);
      expect(staleReset.status).toBe(403);
      expect(await staleReset.json()).toMatchObject({
        code: TWO_FACTOR_SETTINGS_REFUSAL_CODE.signInRequired,
      });
      const idOfSession =
        (await sessionIdOf(enrolledAdmin)) ??
        panic("Expected a signed-in administrator");
      await testDb
        .update(session)
        .set({ createdAt: sql`${session.createdAt} - interval '10 minutes'` })
        .where(eq(session.id, idOfSession));
      const previousAudits = await settingAudits(organization.id);
      const older = await requireAs(organization.id, enrolledAdmin, "required");
      expect(Result.isError(older) && older.error.reason).toBe(
        TWO_FACTOR_SETTINGS_REFUSAL_CODE.signInRequired,
      );
      expect(await requirement()).toBe("optional");
      expect(await memberRoute(enrolledAdmin)).toBe(200);
      expect(await settingAudits(organization.id)).toEqual(previousAudits);
      const recovered = await reset(ssoAdmin);
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ memberId: id });
      expect(await sessionIdOf(enrolledAdmin)).toBeNull();
    } finally {
      await server.stop();
    }
  });

  test("lets an administrator reset a member who lost their authenticator, within their own reach", async () => {
    const ownerEmail = `tfa-reset-owner-${unique()}@stella.dev`;
    const ownerFirst = await signInHuman(ownerEmail);
    const organization = await createOrganization(ownerFirst, "tfa-reset");
    const elsewhere = await createOrganization(ownerFirst, "tfa-elsewhere");
    const ownerFactor = await enroll(ownerFirst.userId);
    const owner = await signInHumanWithSecondFactor(ownerEmail, {
      kind: "totp",
      code: ownerFactor.totp,
    });
    await owner.setActiveOrganization(organization.id);

    const people = async (label: string) => {
      const email = `tfa-reset-${label}-${unique()}@stella.dev`;
      const browser = await signInHuman(email);
      await addMember(testDb, organization.id, browser.userId);
      return { email, browser };
    };
    const admin = await people("admin");
    await setRole(organization.id, admin.browser.userId, "admin");
    const lost = await people("lost");
    const lostFactor = await enroll(lost.browser.userId);
    const lostSession = await signInHumanWithSecondFactor(lost.email, {
      kind: "totp",
      code: lostFactor.totp,
    });
    const shared = await people("shared");
    await enroll(shared.browser.userId);
    await addMember(testDb, elsewhere.id, shared.browser.userId);
    const notSetUp = await people("not-set-up");
    const sessions = new Map([
      [owner.userId, await sessionIdOf(owner)],
      [admin.browser.userId, await sessionIdOf(admin.browser)],
    ]);
    const reset = async (
      actorUserId: SafeId<"user">,
      memberId: string,
      memberRole?: AuthorizedMemberRole,
    ) =>
      await resetOrgMemberTwoFactor({
        organizationId: toSafeId<"organization">(organization.id),
        memberId,
        actor: {
          userId: actorUserId,
          sessionId: sessions.get(actorUserId) ?? null,
          memberRole:
            memberRole ??
            (await admittedAuthority(organization.id, actorUserId)),
        },
        revokeCredentials: revokeAllUserDurableCredentials,
        recordAuditEvent: recorderOf(organization.id, actorUserId),
      });
    const reasonOf = (
      outcome: Awaited<ReturnType<typeof reset>>,
    ): string | null => (Result.isError(outcome) ? outcome.error.reason : null);
    const lostMemberId = await memberIdOf(organization.id, lost.browser.userId);
    // Recovery needs a covered actor even before the organization requires enrollment.
    const beforeReset = await settingAudits(organization.id);
    expect(reasonOf(await reset(admin.browser.userId, lostMemberId))).toBe(
      TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered,
    );
    expect(await sessionIdOf(lostSession)).not.toBeNull();
    expect(await settingAudits(organization.id)).toEqual(beforeReset);
    await enroll(admin.browser.userId);
    expect(
      Result.isOk(await requireAs(organization.id, owner, "required")),
    ).toBe(true);
    const loggedBeforeResets = (await settingAudits(organization.id)).length;

    const ownerMemberId = await memberIdOf(organization.id, owner.userId);
    const adminMemberId = await memberIdOf(
      organization.id,
      admin.browser.userId,
    );

    expect(reasonOf(await reset(admin.browser.userId, ownerMemberId))).toBe(
      TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberRoleOutranks,
    );
    expect(reasonOf(await reset(admin.browser.userId, adminMemberId))).toBe(
      TWO_FACTOR_SETTINGS_REFUSAL_CODE.ownTwoFactorReset,
    );
    expect(
      reasonOf(
        await reset(
          owner.userId,
          await memberIdOf(organization.id, shared.browser.userId),
        ),
      ),
    ).toBe(TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberInOtherOrganizations);
    expect(
      reasonOf(
        await reset(
          owner.userId,
          await memberIdOf(organization.id, notSetUp.browser.userId),
        ),
      ),
    ).toBe(TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotEnrolled);
    expect(reasonOf(await reset(owner.userId, `member_${unique()}`))).toBe(
      TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotFound,
    );
    // Someone who is no longer a member of the organization reaches no one.
    expect(
      reasonOf(
        await reset(
          toSafeId<"user">(`user_${unique()}`),
          await memberIdOf(organization.id, lost.browser.userId),
          sessionMemberRole("owner"),
        ),
      ),
    ).toBe(TWO_FACTOR_SETTINGS_REFUSAL_CODE.actorNotPermitted);

    // An administrator demoted after their request was admitted is decided
    // by the role they hold when the change takes its locks: neither the
    // reset nor a policy change goes through, and neither is logged.
    const admittedAdmin = await admittedAuthority(
      organization.id,
      admin.browser.userId,
    );
    await setRole(organization.id, admin.browser.userId, "member");
    expect(
      reasonOf(await reset(admin.browser.userId, lostMemberId, admittedAdmin)),
    ).toBe(TWO_FACTOR_SETTINGS_REFUSAL_CODE.actorNotPermitted);
    const demotedPolicyChange = await requireAs(
      organization.id,
      admin.browser,
      "optional",
      { memberRole: admittedAdmin },
    );
    expect(
      Result.isError(demotedPolicyChange) && demotedPolicyChange.error.reason,
    ).toBe(TWO_FACTOR_SETTINGS_REFUSAL_CODE.actorNotPermitted);
    expect(
      (
        await readOrgTwoFactorSettings(
          toSafeId<"organization">(organization.id),
        )
      ).requirement,
    ).toBe("required");
    expect(
      await testDb
        .select({ id: twoFactor.id })
        .from(twoFactor)
        .where(eq(twoFactor.userId, lost.browser.userId)),
    ).toHaveLength(1);
    await setRole(organization.id, admin.browser.userId, "admin");

    // An administrator resets the member who lost their device: the factor is
    // gone, every session they held ends, and their next sign-in asks for
    // the email code only and routes them to set two-factor up again.
    expect(Result.isOk(await reset(admin.browser.userId, lostMemberId))).toBe(
      true,
    );
    expect(
      // The refused resets above logged nothing; the reset logged itself.
      (await settingAudits(organization.id)).slice(loggedBeforeResets),
    ).toEqual([
      {
        action: AUDIT_ACTION.TWO_FACTOR_RESET,
        userId: admin.browser.userId,
        metadata: expect.objectContaining({
          setting: "two_factor_policy",
          memberId: lostMemberId,
          targetUserId: lost.browser.userId,
        }),
      },
    ]);
    // The entry names the member whose two-factor was removed.
    expect(
      await testDb
        .select({ changes: auditLogs.changes })
        .from(auditLogs)
        .where(
          and(
            eq(
              auditLogs.organizationId,
              toSafeId<"organization">(organization.id),
            ),
            eq(auditLogs.action, AUDIT_ACTION.TWO_FACTOR_RESET),
          ),
        ),
    ).toEqual([
      {
        changes: {
          deleted: {
            old: {
              memberId: lostMemberId,
              name: expect.any(String),
              email: lost.email,
            },
            new: null,
          },
        },
      },
    ]);
    expect(
      await testDb
        .select({ id: twoFactor.id })
        .from(twoFactor)
        .where(eq(twoFactor.userId, lost.browser.userId)),
    ).toEqual([]);
    expect(await sessionIdOf(lostSession)).toBeNull();
    const again = await signInHuman(lost.email);
    await again.setActiveOrganization(organization.id);
    const access =
      (await readTwoFactorAccessOf(again.headers())) ??
      panic("Expected a live session after signing back in");
    expect(access.status).toBe(TWO_FACTOR_ACCESS_STATUS.setupRequired);
  });

  test("records a refusal the server's own work met as that work, with the member accountable", async () => {
    const person = await signInHuman(
      `tfa-refusal-performer-${unique()}@stella.dev`,
    );
    const organization = await createOrganization(
      person,
      "tfa-refusal-performer",
    );
    const organizationId = toSafeId<"organization">(organization.id);
    // A flow the server started on the member's behalf.
    await recordTwoFactorRefusal({
      organizationId,
      userId: person.userId,
      surface: "credential_lookup",
      credential: "server",
      request: null,
      server: null,
      execution: {
        performer: { type: "agent", id: "flow:fixture", name: "Fixture flow" },
        trigger: { type: "system", source: "file-upload" },
      },
    });
    // A credential the member presented without a request.
    await recordTwoFactorRefusal({
      organizationId,
      userId: person.userId,
      surface: "mcp",
      credential: "credential",
      request: null,
      server: null,
    });
    expect(
      await testDb
        .select({
          userId: auditLogs.userId,
          performerType: auditLogs.performerType,
          performerId: auditLogs.performerId,
          triggerType: auditLogs.triggerType,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.action, AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED),
          ),
        )
        .orderBy(asc(auditLogs.performerType)),
    ).toEqual([
      {
        userId: person.userId,
        performerType: "agent",
        performerId: "flow:fixture",
        triggerType: "system",
      },
      {
        userId: person.userId,
        performerType: "user",
        performerId: person.userId,
        triggerType: "direct",
      },
    ]);
  });
});
