import { symmetricEncrypt } from "better-auth/crypto";
import { panic, Result } from "better-result";
import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract";
import {
  DEFAULT_OIDC_SCOPES,
  GRAPH_USER_READ,
  SSO_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import {
  account,
  organization as organizationTable,
  organizationSsoDomain,
  session,
  SSO_PROVIDER_OIDC_CONFIG_SCOPE,
  ssoProvider,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { getAuth, resolveMemberAuthorization } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type { MemberAuthentication } from "@/api/lib/auth/member-authorization";
import { probeOidcDiscovery } from "@/api/lib/auth/sso-discovery";
import { ORGANIZATION_ENDPOINT_SSO } from "@/api/lib/auth/sso-organization-guard";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { sealText } from "@/api/lib/db/sealed-text";
import {
  createOrganizationOidcProvider,
  createOrganizationSsoDomain,
  recordOrganizationSsoDomainCheck,
} from "@/api/lib/db/sso-management";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { defineEndpoint } from "@/api/lib/endpoints";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { isPgConstraintError, isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { outboundRequests } from "@/api/lib/safe-outbound-fetch";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  consentOAuthClient,
  registerOAuthClient,
  requestOAuthCodeExchange,
} from "@/api/tests/helpers/oauth-grant";
import {
  addMember,
  CLIENT_ID,
  createIdentityProvider,
  createOrganization,
  fixtureOidcConfig,
  holdVerifiedDomain,
  IDP_ORIGIN,
  registerProvider,
  sessionOf,
  setSsoRequirement,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TokenFault } from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives full email-code and SSO sign-ins through the real auth
// stack on an in-process database.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const ssoAccessFor = async (
  organizationId: string,
  userId: string,
  authentication: MemberAuthentication,
) =>
  (
    await resolveMemberAuthorization(
      {
        organizationId: brandPersistedOrganizationId(organizationId),
        userId: brandPersistedUserId(userId),
        authentication,
      },
      testDb,
    )
  )?.ssoAccess.status;

const browserSession = (
  sessionId: string | undefined,
): MemberAuthentication => ({
  kind: "browser_session",
  sessionId: sessionId ?? "",
});

/** An organization with one provider for a fresh domain, and its owner. */
const providerFixture = async (name: string) => {
  const owner = await signInHuman(`sso-${name}-owner-${unique()}@stella.dev`);
  const organization = await createOrganization(owner, name);
  const domain = `${name}-${unique()}.test`;
  const provider = await registerProvider(testDb, organization.id, [domain]);
  return { owner, organization, domain, provider };
};

/** The cookies a response sets, as the next request's cookie header. */
const cookieHeaderOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";").at(0) ?? "")
    .join("; ");

/** The SSO provenance stored on the session a cookie header carries. */
const storedProvenance = async (cookieHeader: string) => {
  const current = await sessionOf(cookieHeader);
  return await testDb
    .select({ ssoProviderId: session.ssoProviderId })
    .from(session)
    .where(eq(session.id, current?.session.id ?? panic("no session")));
};

/** An email-code sign-in from a browser that may already hold a session. */
const signInWithEmailCode = async (email: string, cookieHeader: string) => {
  await getAuth().api.sendVerificationOTP({ body: { email, type: "sign-in" } });
  return await getAuth().api.signInEmailOTP({
    body: {
      email,
      otp: readDevOtp(email) ?? panic("dev OTP not stashed"),
    },
    headers: new Headers({ cookie: cookieHeader }),
    asResponse: true,
  });
};

/** A browser posting an authenticator code, as the web client does. */
const verifyTotp = async (cookieHeader: string, code: string) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("two-factor/verify-totp"), {
      method: "POST",
      headers: {
        cookie: cookieHeader,
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      body: JSON.stringify({ code }),
    }),
  );

const organizationEndpoint = async (
  browser: HumanBrowser,
  path: string,
  init: { query?: Record<string, string>; body?: object } = {},
) => {
  const url = new URL(getAuthEndpointUrl(path));
  url.search = new URLSearchParams(init.query).toString();
  return await sendAuthRequest(
    getAuth(),
    new Request(
      url.toString(),
      init.body === undefined
        ? { headers: browser.headers() }
        : {
            method: "POST",
            headers: {
              cookie: browser.cookieHeader(),
              "content-type": "application/json",
              origin: new URL(env.FRONTEND_URL).origin,
            },
            body: JSON.stringify(init.body),
          },
    ),
  );
};

const errorCodeOf = async (response: Response): Promise<unknown> => {
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "code" in body
    ? body.code
    : undefined;
};

const tokenErrorSchema = v.looseObject({
  error: v.string(),
  error_description: v.string(),
});
const signedAccessTokenSchema = v.looseObject({
  access_token: v.string(),
  refresh_token: v.optional(v.string()),
});

describe("organization SSO", () => {
  test("signs a new identity in through the real callback, bound to its provider generation", async () => {
    const idp = await createIdentityProvider();
    const { organization, domain } = await providerFixture("signin");
    // Several domains per provider: the second one admits the address.
    const provider = await registerProvider(testDb, organization.id, [
      `other-${unique()}.test`,
      domain,
    ]);
    const email = `person-${unique()}@${domain}`;
    const subject = `subject-${unique()}`;

    const signedIn = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, email),
    );
    expect(signedIn.location.searchParams.get("error")).toBeNull();
    // The code exchange carried the verifier for the challenge the browser
    // was sent with.
    expect(idp.tokenExchanges.at(-1)).toEqual({ verifierMatched: true });

    const current = await sessionOf(signedIn.cookieHeader());
    expect(current?.user.email).toBe(email);
    const stored = await testDb
      .select({ ssoProviderId: session.ssoProviderId })
      .from(session)
      .where(eq(session.id, current?.session.id ?? ""));
    expect(stored).toEqual([{ ssoProviderId: provider.id }]);

    // The identity is the provider and the subject, bound to the provider
    // row that created it; the provider's tokens are not kept.
    const accounts = await testDb
      .select({
        providerId: account.providerId,
        accountId: account.accountId,
        ssoProviderId: account.ssoProviderId,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        idToken: account.idToken,
      })
      .from(account)
      .where(eq(account.userId, current?.user.id ?? ""));
    expect(accounts).toEqual([
      {
        providerId: provider.providerId,
        accountId: subject,
        ssoProviderId: provider.id,
        accessToken: null,
        refreshToken: null,
        idToken: null,
      },
    ]);

    // A second sign-in finds the same account by provider and subject, even
    // after the provider reports another address, which never replaces the
    // local one.
    const again = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, `renamed-${unique()}@${domain}`),
    );
    expect(again.location.searchParams.get("error")).toBeNull();
    const second = await sessionOf(again.cookieHeader());
    expect(second?.user.id).toBe(current?.user.id);
    expect(second?.user.email).toBe(email);
  });

  // By design the identity provider owns MFA. An SSO sign-in
  // never asks for this app's second factor, even after the account enrolled
  // one; see the classification in session-path-classification.ts.
  test("creates an SSO session for an account with local two-factor without a local challenge", async () => {
    const idp = await createIdentityProvider();
    const { provider, domain } = await providerFixture("totp");
    const subject = `totp-${unique()}`;
    const email = `totp-${unique()}@${domain}`;
    const first = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, email),
    );
    const userId = (await sessionOf(first.cookieHeader()))?.user.id ?? "";
    await testDb
      .update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, userId));
    await testDb.insert(twoFactor).values({
      id: Bun.randomUUIDv7(),
      userId,
      secret: "fixture-totp-secret",
      backupCodes: "fixture-backup-codes",
    });

    const second = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, email),
    );
    expect(second.location.searchParams.get("error")).toBeNull();
    expect(second.location.pathname).not.toContain("two-factor");
    expect(second.cookieHeader()).not.toContain("two_factor");
    expect((await sessionOf(second.cookieHeader()))?.user.id).toBe(userId);
  });

  test("never links an existing account by email alone", async () => {
    const idp = await createIdentityProvider();
    const domain = `link-${unique()}.test`;
    const existingEmail = `existing-${unique()}@${domain}`;
    const existing = await signInHuman(existingEmail);
    const organization = await createOrganization(existing, "link");
    const provider = await registerProvider(testDb, organization.id, [domain]);

    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`attacker-${unique()}`, existingEmail),
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_account_link_unavailable",
    );
    expect(await sessionOf(refused.cookieHeader())).toBeNull();
    const accounts = await testDb
      .select({ providerId: account.providerId })
      .from(account)
      .where(eq(account.userId, existing.userId));
    expect(accounts.map((row) => row.providerId)).not.toContain(
      provider.providerId,
    );
  });

  test.each([
    {
      name: "an address outside the provider's domains",
      // A subdomain is another domain: only listed domains match.
      addressDomain: (domain: string) => `mail.${domain}`,
      emailVerified: true,
      error: "sso_email_domain_not_allowed",
    },
    {
      name: "an address the ID token does not verify",
      addressDomain: (domain: string) => domain,
      emailVerified: false,
      error: "sso_email_unverified",
    },
  ])(
    "refuses to create an account for $name",
    async ({ addressDomain, emailVerified, error }) => {
      const idp = await createIdentityProvider();
      const { provider, domain } = await providerFixture("refuse");

      const refused = await signInWithSso(idp, provider.providerId, {
        ...verifiedClaims(
          `refused-${unique()}`,
          `x-${unique()}@${addressDomain(domain)}`,
        ),
        email_verified: emailVerified,
      });
      expect(refused.location.searchParams.get("error")).toBe(error);
      expect(await sessionOf(refused.cookieHeader())).toBeNull();
    },
  );

  test("a provider creates accounts only for the verified domains it lists", async () => {
    const idp = await createIdentityProvider();
    const { organization, provider } = await providerFixture("listed");
    const unlisted = `unlisted-${unique()}.test`;
    await holdVerifiedDomain(testDb, organization.id, unlisted);
    const email = `person-${unique()}@${unlisted}`;
    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`person-${unique()}`, email),
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_email_domain_not_allowed",
    );
    expect(await testDb.$count(user, eq(user.email, email))).toBe(0);
  });

  test("new SSO accounts follow the organization's verified domains", async () => {
    const idp = await createIdentityProvider();
    const { organization, provider, domain } = await providerFixture("follow");
    const signIn = async (subject: string) => {
      const email = `${subject}@${domain}`;
      const answer = await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(subject, email),
      );
      return {
        error: answer.location.searchParams.get("error"),
        email: (await sessionOf(answer.cookieHeader()))?.user.email,
        accounts: await testDb.$count(user, eq(user.email, email)),
      };
    };
    const signedInAs = (subject: string) => ({
      error: null,
      email: `${subject}@${domain}`,
      accounts: 1,
    });
    const refused = {
      error: "sso_email_domain_not_allowed",
      email: undefined,
      accounts: 0,
    };
    const known = `known-${unique()}`;
    const newcomer = `newcomer-${unique()}`;
    expect(await signIn(known)).toEqual(signedInAs(known));

    const held = and(
      eq(organizationSsoDomain.organizationId, organization.id),
      eq(organizationSsoDomain.domain, domain),
    );
    await testDb.delete(organizationSsoDomain).where(held);
    expect(await signIn(newcomer)).toEqual(refused);
    // People already bound to the provider keep signing in.
    expect(await signIn(known)).toEqual(signedInAs(known));

    // Added again, the domain counts once its DNS record is checked.
    await holdVerifiedDomain(testDb, organization.id, domain);
    await testDb
      .update(organizationSsoDomain)
      .set({ verifiedAt: null })
      .where(held);
    expect(await signIn(newcomer)).toEqual(refused);
    await testDb.delete(organizationSsoDomain).where(held);
    await holdVerifiedDomain(testDb, organization.id, domain);
    expect(await signIn(newcomer)).toEqual(signedInAs(newcomer));

    // The same domain verified by another organization does not count.
    await testDb.delete(organizationSsoDomain).where(held);
    const other = await providerFixture("follow-other");
    await holdVerifiedDomain(testDb, other.organization.id, domain);
    expect(await signIn(`late-${unique()}`)).toEqual(refused);
    expect(await signIn(known)).toEqual(signedInAs(known));
  });

  test.each([
    {
      name: "a token signed with a key the provider does not publish",
      fault: { foreignKey: true },
      error: "sso_sign_in_failed",
    },
    {
      name: "a token from another issuer",
      fault: { issuer: "https://elsewhere.sso-fixture.test" },
      error: "sso_sign_in_failed",
    },
    {
      name: "a token for another client",
      fault: { audience: "another-client" },
      error: "sso_sign_in_failed",
    },
    {
      name: "an expired token",
      fault: { expiredFor: 3600 },
      error: "sso_sign_in_failed",
    },
    {
      name: "a token whose nonce another request carried",
      fault: { nonce: "nonce-of-another-request" },
      error: "sso_nonce_mismatch",
    },
    {
      name: "a token without a nonce",
      fault: { nonce: null },
      error: "sso_nonce_mismatch",
    },
  ] satisfies { name: string; fault: TokenFault; error: string }[])(
    "refuses $name with a stable public error",
    async ({ fault, error }) => {
      const idp = await createIdentityProvider();
      const { provider, domain } = await providerFixture("fault");

      const refused = await signInWithSso(
        idp,
        provider.providerId,
        verifiedClaims(`fault-${unique()}`, `fault-${unique()}@${domain}`),
        { fault },
      );
      expect(refused.location.searchParams.get("error")).toBe(error);
      expect(refused.location.searchParams.has("error_description")).toBe(
        false,
      );
      expect(await sessionOf(refused.cookieHeader())).toBeNull();
    },
  );

  test("refuses a callback whose state the sign-in did not issue", async () => {
    const idp = await createIdentityProvider();
    const { provider, domain } = await providerFixture("state");

    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`state-${unique()}`, `state-${unique()}@${domain}`),
      { state: (issued) => `${issued}tampered` },
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_sign_in_failed",
    );
    expect(refused.location.searchParams.has("error_description")).toBe(false);
    expect(await sessionOf(refused.cookieHeader())).toBeNull();
  });

  test("refuses user info that names another subject than the ID token", async () => {
    const idp = await createIdentityProvider();
    const owner = await signInHuman(`sso-userinfo-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, "userinfo");
    const domain = `userinfo-${unique()}.test`;
    const provider = await registerProvider(testDb, organization.id, [domain], {
      config: { userInfoEndpoint: `${IDP_ORIGIN}/userinfo` },
    });

    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`userinfo-${unique()}`, `ui-${unique()}@${domain}`),
      { fault: { userInfoSubject: `someone-else-${unique()}` } },
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_sign_in_failed",
    );
    expect(await sessionOf(refused.cookieHeader())).toBeNull();
  });

  // Providers are stored without a user-info endpoint for this reason: with
  // one, the plugin reads email_verified from the unsigned user-info response.
  test("takes the address's verification from user info when a provider has a user-info endpoint", async () => {
    const idp = await createIdentityProvider();
    const owner = await signInHuman(`sso-uiclaims-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, "uiclaims");
    const domain = `uiclaims-${unique()}.test`;
    const provider = await registerProvider(testDb, organization.id, [domain], {
      config: { userInfoEndpoint: `${IDP_ORIGIN}/userinfo` },
    });
    const email = `uiclaims-${unique()}@${domain}`;

    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`uiclaims-${unique()}`, email),
      { fault: { userInfoOmits: ["email_verified"] } },
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_email_unverified",
    );
    expect(await sessionOf(refused.cookieHeader())).toBeNull();
  });

  /**
   * A provider for one Entra ID tenant, created the way the settings API
   * creates it (from the discovery probe's result, for a DNS-verified
   * domain), and that tenant's IdP. Its discovery document points at local
   * endpoints; sign-in never rediscovers them, which the plugin would refuse
   * for an origin outside this app's.
   */
  const entraFixture = async (name: string, scopes?: readonly string[]) => {
    const tenantId = Bun.randomUUIDv7();
    const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
    const owner = await signInHuman(`sso-${name}-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, name);
    const organizationId = brandPersistedOrganizationId(organization.id);
    const domain = `${name}-${unique()}.test`;
    const claim = (
      await createOrganizationSsoDomain(testDb, {
        organizationId,
        createdBy: owner.userId,
        domain,
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
    (
      await recordOrganizationSsoDomainCheck(testDb, {
        organizationId,
        domainId: claim.id,
        verified: true,
        checkedAt: new Date(0),
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
    const document = new TextEncoder().encode(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${IDP_ORIGIN}/authorize`,
        token_endpoint: `${IDP_ORIGIN}/token`,
        jwks_uri: `${IDP_ORIGIN}/jwks`,
        userinfo_endpoint: `${IDP_ORIGIN}/userinfo`,
      }),
    );
    const discovery = (
      await probeOidcDiscovery({
        issuer,
        permit: grantThirdPartyOutboundPermit(),
        fetchBytes: async () =>
          Result.ok({
            status: 200,
            ok: true,
            headers: new Headers({ "content-type": "application/json" }),
            body: document.buffer.slice(
              document.byteOffset,
              document.byteOffset + document.byteLength,
            ),
          }),
      })
    ).unwrap();
    const provider = (
      await createOrganizationOidcProvider(testDb, {
        organizationId,
        userId: owner.userId,
        displayName: "Entra ID",
        ...(scopes ? { scopes } : {}),
        discovery,
        clientId: CLIENT_ID,
        clientSecret: "fixture-client-secret",
        domains: [domain],
        urls: ssoProviderUrls,
        recordAuditEvent: auditRecorderDouble(),
      })
    ).unwrap();
    const idp = await createIdentityProvider({
      issuer,
      ...(scopes ? { grantedScope: "openid email profile User.Read" } : {}),
    });
    /**
     * The ID token a live single-tenant Entra ID app registration sends
     * (optional claims email, xms_edov, verified_primary_email): no
     * email_verified.
     */
    const claims = (email: string) => ({
      sub: `entra-${unique()}`,
      ver: "2.0",
      tid: tenantId,
      email,
      xms_edov: true,
      verified_primary_email: [email],
      preferred_username: `upn-${unique()}@fixture.onmicrosoft.com`,
      name: "Fixture Person",
    });
    return { idp, provider, domain, claims };
  };

  test("only the first Entra sign-in with photo import enabled reads the directory", async () => {
    const { idp, provider, domain, claims } = await entraFixture("photos", [
      ...DEFAULT_OIDC_SCOPES,
      GRAPH_USER_READ,
    ]);
    const identity = claims(`person-${unique()}@${domain}`);
    const graph = spyOn(outboundRequests, "bytes").mockResolvedValue(
      Result.ok({
        headers: new Headers({ "content-type": "image/jpeg" }),
        status: 200,
        ok: true,
        body: new Uint8Array([255, 216, 255, 217]).buffer,
      }),
    );
    try {
      const first = await signInWithSso(idp, provider.providerId, identity);
      const id = first.userId ?? panic("the sign-in was refused");
      const picture = async () =>
        await testDb
          .select({ image: user.image })
          .from(user)
          .where(eq(user.id, id));
      expect(await picture()).toEqual([
        { image: "data:image/jpeg;base64,/9j/2Q==" },
      ]);
      await testDb.update(user).set({ image: null }).where(eq(user.id, id));
      const next = await signInWithSso(idp, provider.providerId, identity);
      expect(next.userId).toBe(id);
      expect(await picture()).toEqual([{ image: null }]);
      expect(graph).toHaveBeenCalledTimes(1);
    } finally {
      graph.mockRestore();
    }
  });

  test("admits the ID token a live Entra ID tenant sends, through the xms_edov mapping", async () => {
    const { idp, provider, domain, claims } = await entraFixture("entra");
    const email = `entra-${unique()}@${domain}`;

    const signedIn = await signInWithSso(
      idp,
      provider.providerId,
      claims(email),
    );
    expect(signedIn.location.searchParams.get("error")).toBeNull();
    const created = await testDb
      .select({ email: user.email, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.id, signedIn.userId ?? panic("the sign-in was refused")));
    expect(created).toEqual([{ email, emailVerified: true }]);
    expect(await storedProvenance(signedIn.cookieHeader())).toEqual([
      { ssoProviderId: provider.id },
    ]);
  });

  test.each([
    {
      name: "without xms_edov",
      overrides: { xms_edov: undefined },
      fault: {},
      error: "sso_email_unverified",
    },
    {
      name: "with xms_edov false",
      overrides: { xms_edov: false },
      fault: {},
      error: "sso_email_unverified",
    },
    {
      // The mapping reads xms_edov alone for an Entra ID tenant.
      name: "with email_verified true but no xms_edov",
      overrides: { xms_edov: undefined, email_verified: true },
      fault: {},
      error: "sso_email_unverified",
    },
    {
      name: "from another tenant",
      overrides: {},
      fault: {
        issuer:
          "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0",
      },
      error: "sso_sign_in_failed",
    },
  ] satisfies {
    name: string;
    overrides: Record<string, unknown>;
    fault: TokenFault;
    error: string;
  }[])(
    "refuses an Entra ID token $name",
    async ({ overrides, fault, error }) => {
      const { idp, provider, domain, claims } = await entraFixture("entra-no");

      const refused = await signInWithSso(
        idp,
        provider.providerId,
        { ...claims(`entra-${unique()}@${domain}`), ...overrides },
        { fault },
      );
      expect(refused.location.searchParams.get("error")).toBe(error);
      expect(await sessionOf(refused.cookieHeader())).toBeNull();
    },
  );

  test("reads only email_verified from a provider that is not an Entra ID tenant", async () => {
    const idp = await createIdentityProvider();
    const { provider, domain } = await providerFixture("notentra");

    const refused = await signInWithSso(idp, provider.providerId, {
      sub: `notentra-${unique()}`,
      email: `notentra-${unique()}@${domain}`,
      xms_edov: true,
    });
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_email_unverified",
    );
  });

  test("refuses to start a sign-in through an OIDC provider stored without its endpoints", async () => {
    const { provider } = await providerFixture("noendpoints");
    // A row stored before endpoints were required on write.
    const sealed = sealText(
      SSO_PROVIDER_OIDC_CONFIG_SCOPE,
      fixtureOidcConfig({
        authorizationEndpoint: undefined,
        tokenEndpoint: undefined,
        jwksEndpoint: undefined,
      }),
    ).unwrap();
    await testDb.execute(
      sql`update sso_provider set oidc_config = ${sealed} where id = ${provider.id}`,
    );
    const started = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("sign-in/sso"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(env.FRONTEND_URL).origin,
        },
        body: JSON.stringify({
          providerId: provider.providerId,
          callbackURL: "/",
        }),
      }),
    );
    expect(started.status).toBe(400);
    expect(await errorCodeOf(started)).toBe("sso_provider_reconnect_required");
  });

  test("keeps an SSO session's provenance when local two-factor enrollment replaces it, and starts every new sign-in without it", async () => {
    const idp = await createIdentityProvider();
    const { organization, provider, domain } = await providerFixture("enroll");
    const email = `enroll-${unique()}@${domain}`;
    const viaSso = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`enroll-${unique()}`, email),
    );
    const userId = viaSso.userId ?? panic("the sign-in was refused");
    await addMember(testDb, organization.id, userId);
    await setSsoRequirement(testDb, organization.id, "required");
    expect(await storedProvenance(viaSso.cookieHeader())).toEqual([
      { ssoProviderId: provider.id },
    ]);

    // Another sign-in method, from the browser that holds the SSO session,
    // authenticates anew.
    const viaCode = await signInWithEmailCode(email, viaSso.cookieHeader());
    expect(viaCode.status).toBe(200);
    expect(await storedProvenance(cookieHeaderOf(viaCode))).toEqual([
      { ssoProviderId: null },
    ]);

    // Enrollment pending, as `/two-factor/enable` leaves it; verifying the
    // first code replaces the signed-in SSO session.
    const secret = `enroll-totp-${unique()}`;
    const key = (await getAuth().$context).secretConfig;
    await testDb.insert(twoFactor).values({
      id: Bun.randomUUIDv7(),
      userId,
      secret: await symmetricEncrypt({ key, data: secret }),
      backupCodes: await symmetricEncrypt({ key, data: "[]" }),
      verified: false,
    });
    const totp = async () =>
      (await getAuth().api.generateTOTP({ body: { secret } })).code;
    const original = await sessionOf(viaSso.cookieHeader());
    const enrolled = await verifyTotp(viaSso.cookieHeader(), await totp());
    expect(enrolled.status).toBe(200);
    const replacement = await sessionOf(cookieHeaderOf(enrolled));
    expect(replacement?.session.id).toBeString();
    expect(replacement?.session.id).not.toBe(original?.session.id);
    expect(await storedProvenance(cookieHeaderOf(enrolled))).toEqual([
      { ssoProviderId: provider.id },
    ]);
    expect(
      await ssoAccessFor(
        organization.id,
        userId,
        browserSession(replacement?.session.id),
      ),
    ).toBe("satisfied");

    // A sign-in whose first factor was not SSO stays without provenance
    // through its second factor.
    const pending = await signInWithEmailCode(email, "");
    expect(pending.status).toBe(200);
    const completed = await verifyTotp(cookieHeaderOf(pending), await totp());
    expect(completed.status).toBe(200);
    expect(await storedProvenance(cookieHeaderOf(completed))).toEqual([
      { ssoProviderId: null },
    ]);
  });

  test("creates a session outside any endpoint without SSO provenance", async () => {
    const member = await signInHuman(`sso-server-${unique()}@stella.dev`);
    const { internalAdapter } = await getAuth().$context;
    // A server call runs the production database hooks with no endpoint
    // context, as a worker creating a session does.
    const created = await internalAdapter.createSession(member.userId);
    const stored = await testDb
      .select({ userId: session.userId, ssoProviderId: session.ssoProviderId })
      .from(session)
      .where(eq(session.id, created.id));
    expect(stored).toEqual([{ userId: member.userId, ssoProviderId: null }]);
  });

  test("a provider recreated under the same id does not inherit the earlier provider's identities or sessions", async () => {
    const idp = await createIdentityProvider();
    const { organization, provider, domain } =
      await providerFixture("generation");
    await setSsoRequirement(testDb, organization.id, "required");
    const subject = `generation-${unique()}`;
    const signedIn = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, `gen-${unique()}@${domain}`),
    );
    const earlier = await sessionOf(signedIn.cookieHeader());
    await addMember(testDb, organization.id, earlier?.user.id ?? "");
    expect(
      await ssoAccessFor(
        organization.id,
        earlier?.user.id ?? "",
        browserSession(earlier?.session.id),
      ),
    ).toBe("satisfied");

    await testDb.delete(ssoProvider).where(eq(ssoProvider.id, provider.id));
    const replacement = await registerProvider(
      testDb,
      organization.id,
      [domain],
      { providerId: provider.providerId },
    );
    expect(replacement.id).not.toBe(provider.id);

    // The earlier session reaches nothing through the replacement row.
    expect(
      await ssoAccessFor(
        organization.id,
        earlier?.user.id ?? "",
        browserSession(earlier?.session.id),
      ),
    ).toBe("outside_scope");
    // The same subject at the replacement does not sign in as the identity
    // the earlier provider created.
    const refused = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(subject, `gen-${unique()}@${domain}`),
    );
    expect(refused.location.searchParams.get("error")).toBe(
      "sso_provider_replaced",
    );
    expect(await sessionOf(refused.cookieHeader())).toBeNull();
  });

  test.each([
    { field: "issuer", value: "https://moved.sso-fixture.test" },
    { field: "organization_id", value: "another-organization" },
    { field: "provider_id", value: "sso_renamed" },
  ])(
    "refuses to change a provider's $field after creation",
    async ({ field, value }) => {
      const { provider } = await providerFixture("immutable");

      const refused = await rejectionOf(
        testDb.execute(
          sql`update sso_provider set ${sql.identifier(field)} = ${value} where id = ${provider.id}`,
        ),
      );
      expect(isPgError(refused, PG_ERROR.CHECK_VIOLATION)).toBe(true);
      // Its domains may change: they gate account creation, not trust.
      await testDb
        .update(ssoProvider)
        .set({ domain: `changed-${unique()}.test` })
        .where(eq(ssoProvider.id, provider.id));
    },
  );

  test.each([
    { name: "overrides user profiles", config: { overrideUserInfo: true } },
    { name: "does not require PKCE", config: { pkce: false } },
    {
      name: "allows identity-provider-initiated sign-in",
      config: { allowIdpInitiated: true },
    },
  ])(
    "refuses to store a provider configuration that $name",
    async ({ config }) => {
      const owner = await signInHuman(`sso-admit-${unique()}@stella.dev`);
      const organization = await createOrganization(owner, "admit");
      const refused = await rejectionOf(
        registerProvider(testDb, organization.id, ["admit.test"], { config }),
      );
      expect(String(refused)).toContain("SSO provider configuration");
    },
  );

  test("refuses to use a stored configuration that overrides user profiles", async () => {
    const { provider } = await providerFixture("override");
    // Written around the column's admission, as a direct database edit
    // would be.
    const sealed = sealText(
      SSO_PROVIDER_OIDC_CONFIG_SCOPE,
      fixtureOidcConfig({ overrideUserInfo: true }),
    ).unwrap();
    await testDb.execute(
      sql`update sso_provider set oidc_config = ${sealed} where id = ${provider.id}`,
    );

    const read = await rejectionOf(
      testDb
        .select({ oidcConfig: ssoProvider.oidcConfig })
        .from(ssoProvider)
        .where(eq(ssoProvider.id, provider.id)),
    );
    expect(String(read)).toContain("may not override user profiles");
    const started = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("sign-in/sso"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: new URL(env.FRONTEND_URL).origin,
        },
        body: JSON.stringify({
          providerId: provider.providerId,
          callbackURL: "/",
        }),
      }),
    );
    expect(started.status).not.toBe(200);
  });

  test("a required organization admits only its providers' sessions, and refuses the rest without signing them out", async () => {
    const idp = await createIdentityProvider();
    const owner = await signInHuman(`sso-gate-owner-${unique()}@stella.dev`);
    const required = await createOrganization(owner, "required");
    const open = await createOrganization(owner, "open");
    const foreign = await createOrganization(owner, "foreign");
    const domain = `gate-${unique()}.test`;
    // Both organizations' identities use the same domain: the foreign one
    // signed in while its organization still held it.
    const foreignProvider = await registerProvider(testDb, foreign.id, [
      domain,
    ]);
    const viaForeign = await signInWithSso(
      idp,
      foreignProvider.providerId,
      verifiedClaims(`gate-${unique()}`, `foreign-${unique()}@${domain}`),
    );
    await testDb
      .delete(organizationSsoDomain)
      .where(eq(organizationSsoDomain.organizationId, foreign.id));
    const provider = await registerProvider(testDb, required.id, [domain]);
    await setSsoRequirement(testDb, required.id, "required");

    const viaProvider = await signInWithSso(
      idp,
      provider.providerId,
      verifiedClaims(`gate-${unique()}`, `member-${unique()}@${domain}`),
    );
    const ssoSession = await sessionOf(viaProvider.cookieHeader());
    const foreignSession = await sessionOf(viaForeign.cookieHeader());
    const ownerSession = await sessionOf(owner.cookieHeader());
    for (const signedIn of [ssoSession, foreignSession]) {
      await addMember(testDb, required.id, signedIn?.user.id ?? "");
      await addMember(testDb, open.id, signedIn?.user.id ?? "");
    }

    expect(
      await ssoAccessFor(
        required.id,
        ssoSession?.user.id ?? "",
        browserSession(ssoSession?.session.id),
      ),
    ).toBe("satisfied");
    expect(
      await ssoAccessFor(
        required.id,
        foreignSession?.user.id ?? "",
        browserSession(foreignSession?.session.id),
      ),
    ).toBe("outside_scope");
    expect(
      await ssoAccessFor(
        open.id,
        ssoSession?.user.id ?? "",
        browserSession(ssoSession?.session.id),
      ),
    ).toBe("outside_scope");
    expect(
      await ssoAccessFor(
        required.id,
        owner.userId,
        browserSession(ownerSession?.session.id),
      ),
    ).toBe("sign_in_required");
    // Another person's session names no member of this account.
    for (const organization of [required, open]) {
      expect(
        await ssoAccessFor(
          organization.id,
          owner.userId,
          browserSession(ssoSession?.session.id),
        ),
      ).toBeUndefined();
    }
    expect(
      await ssoAccessFor(
        open.id,
        owner.userId,
        browserSession(ownerSession?.session.id),
      ),
    ).toBe("not_required");
    // Credentials other than a browser session are not evaluated yet.
    expect(
      await ssoAccessFor(required.id, owner.userId, { kind: "credential" }),
    ).toBe("not_evaluated");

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
      const readProduct = async () =>
        await server.fetch("http://localhost/product", {
          headers: owner.headers(),
        });
      await owner.setActiveOrganization(required.id);
      const refused = await readProduct();
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        code: SSO_SIGN_IN_REQUIRED_CODE,
        message: expect.any(String),
      });
      expect((await sessionOf(owner.cookieHeader()))?.session.id).toBe(
        ownerSession?.session.id,
      );

      await owner.setActiveOrganization(open.id);
      const served = await readProduct();
      expect(served.status).toBe(200);
      expect(await served.json()).toEqual({ served: true });
    } finally {
      await server.stop();
    }
  });

  test("seals the provider configuration at rest and keeps both tables from the request role", async () => {
    const { provider } = await providerFixture("seal");

    const raw = await testDb.execute<{ oidc_config: string }>(
      sql`select oidc_config from sso_provider where id = ${provider.id}`,
    );
    const stored = raw.rows.at(0)?.oidc_config ?? "";
    expect(stored).toStartWith("v1.");
    expect(stored).not.toContain("fixture-client-secret");
    expect(stored).not.toContain(CLIENT_ID);

    const [opened] = await testDb
      .select({ oidcConfig: ssoProvider.oidcConfig })
      .from(ssoProvider)
      .where(eq(ssoProvider.id, provider.id));
    expect(JSON.parse(opened?.oidcConfig ?? "{}")).toMatchObject({
      clientId: CLIENT_ID,
      clientSecret: "fixture-client-secret",
    });

    for (const table of ["sso_provider", "organization_sso_policy"]) {
      const denied = await rejectionOf(
        testDb.transaction(async (tx) => {
          await tx.execute(sql`set local role stella`);
          await tx.execute(sql.raw(`select count(*) from ${table}`));
        }),
      );
      expect(isPgError(denied, PG_ERROR.INSUFFICIENT_PRIVILEGE), table).toBe(
        true,
      );
    }
  });

  test("refuses a provider id that could shadow a social provider", async () => {
    const owner = await signInHuman(`sso-shadow-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, "shadow");
    const refused = await rejectionOf(
      testDb.insert(ssoProvider).values({
        id: Bun.randomUUIDv7(),
        providerId: "google",
        organizationId: organization.id,
        issuer: IDP_ORIGIN,
        domain: "shadow.test",
        oidcConfig: fixtureOidcConfig(),
      }),
    );
    expect(
      isPgConstraintError(
        refused,
        PG_ERROR.CHECK_VIOLATION,
        "sso_provider_provider_id_check",
      ),
    ).toBe(true);
    const rows = await testDb
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(
        and(
          eq(ssoProvider.organizationId, organization.id),
          eq(ssoProvider.providerId, "google"),
        ),
      );
    expect(rows).toEqual([]);
  });

  test("decides each organization endpoint on the organization it acts on, and only for its members", async () => {
    const owner = await signInHuman(`sso-scope-owner-${unique()}@stella.dev`);
    const required = await createOrganization(owner, "scope-required");
    const open = await createOrganization(owner, "scope-open");
    await setSsoRequirement(testDb, required.id, "required");
    await owner.setActiveOrganization(required.id);

    // Naming another organization reads that one, whatever the active one
    // requires.
    const named = await organizationEndpoint(
      owner,
      "organization/get-full-organization",
      { query: { organizationId: open.id } },
    );
    expect(named.status).toBe(200);
    // Naming none reads the active one.
    const unnamed = await organizationEndpoint(
      owner,
      "organization/get-full-organization",
    );
    expect(unnamed.status).toBe(403);
    expect(await errorCodeOf(unnamed)).toBe(SSO_SIGN_IN_REQUIRED_CODE);
    // An endpoint that always acts on the active organization, or reads the
    // name from its body only, is decided on that, whatever else the
    // request names.
    for (const response of [
      await organizationEndpoint(owner, "organization/get-active-member", {
        query: { organizationId: open.id },
      }),
      await organizationEndpoint(owner, "organization/has-permission", {
        query: { organizationId: open.id },
        body: { permissions: { organization: ["update"] } },
      }),
    ]) {
      expect(response.status).toBe(403);
      expect(await errorCodeOf(response)).toBe(SSO_SIGN_IN_REQUIRED_CODE);
    }

    // A change is decided on the organization its body names, in both
    // directions.
    const rename = async (organizationId: string) =>
      await organizationEndpoint(owner, "organization/update", {
        body: { organizationId, data: { name: "Renamed" } },
      });
    expect((await rename(open.id)).status).toBe(200);
    await owner.setActiveOrganization(open.id);
    const refusedChange = await rename(required.id);
    expect(refusedChange.status).toBe(403);
    expect(await errorCodeOf(refusedChange)).toBe(SSO_SIGN_IN_REQUIRED_CODE);
    const renamed = await testDb
      .select({ id: organizationTable.id })
      .from(organizationTable)
      .where(
        and(
          inArray(organizationTable.id, [open.id, required.id]),
          eq(organizationTable.name, "Renamed"),
        ),
      );
    expect(renamed).toEqual([{ id: open.id }]);

    // A non-member learns nothing about the organization's requirement: the
    // endpoint's own membership check answers.
    const stranger = await signInHuman(
      `sso-scope-other-${unique()}@stella.dev`,
    );
    const strangerRead = await organizationEndpoint(
      stranger,
      "organization/get-full-organization",
      { query: { organizationId: required.id } },
    );
    expect(strangerRead.status).toBe(403);
    expect(await errorCodeOf(strangerRead)).not.toBe(SSO_SIGN_IN_REQUIRED_CODE);
  });

  test("decides SSO before signing an access token that no stored row records", async () => {
    const owner = await signInHuman(`sso-jwt-owner-${unique()}@stella.dev`);
    const organization = await createOrganization(owner, "jwt");
    await owner.setActiveOrganization(organization.id);
    // Without `offline_access` the grant issues a signed access token alone:
    // no access or refresh token row is written.
    const consentToGrant = async () => {
      const client = await registerOAuthClient();
      const { codeVerifier, redirect } = await authorizeOAuthClient(
        owner,
        client,
        MCP_DEFAULT_RESOURCE_SCOPES.join(" "),
      );
      const codeRedirect = await consentOAuthClient({
        browser: owner,
        consentPage: redirect,
      });
      return async () =>
        await requestOAuthCodeExchange({
          client,
          codeVerifier,
          redirect: codeRedirect,
        });
    };

    const admittedExchange = await consentToGrant();
    const admitted = await admittedExchange();
    expect(admitted.status).toBe(200);
    const issued = v.parse(signedAccessTokenSchema, await admitted.json());
    expect(issued.refresh_token).toBeUndefined();
    expect(decodeJwt(issued.access_token)).toMatchObject({
      org_id: organization.id,
    });

    // Consent was given while the organization did not require SSO; the
    // code is exchanged after it does.
    const refusedExchange = await consentToGrant();
    await setSsoRequirement(testDb, organization.id, "required");
    const refused = await refusedExchange();
    expect(refused.status).toBe(400);
    expect(v.parse(tokenErrorSchema, await refused.json())).toMatchObject({
      error: "invalid_grant",
    });
  });

  test("classifies every mounted organization endpoint for the SSO decision", () => {
    const auth = getAuth();
    const disabled = new Set(auth.options.disabledPaths);
    const mounted = Object.values(auth.api)
      .map((endpoint) => endpoint.path)
      .filter(
        (path): path is string =>
          typeof path === "string" &&
          path.startsWith("/organization/") &&
          !disabled.has(path),
      );
    expect(mounted.length).toBeGreaterThan(0);
    expect(
      mounted.filter((path) => !Object.hasOwn(ORGANIZATION_ENDPOINT_SSO, path)),
    ).toEqual([]);
  });
});
