import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { OrganizationSsoProvisioningMode } from "@stll/api-contract/sso";
import { ssoSignInReturnUrls } from "@stll/api-contract/sso";

import {
  account,
  member,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationSsoPolicy,
  session,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import { createOrgSamlProvider, rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { AUTH_CLIENT_ADDRESS_HEADER } from "@/api/lib/client-ip";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  finishMcpAuthorization,
  startSignedOutMcpAuthorization,
} from "@/api/tests/helpers/mcp-sso-authorization";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  authnRequestIdOf,
  createSamlIdentityProvider,
  ENTRA_DEFAULT_CLAIM,
  NAME_ID_FORMAT,
  OTHER_SAML_IDP_ISSUER,
  SAML_IDP_ISSUER,
  SAML_IDP_SIGN_IN_URL,
} from "@/api/tests/helpers/saml-identity-provider";
import type {
  SamlAssertion,
  SamlIdentityProvider,
  SamlResponseOptions,
} from "@/api/tests/helpers/saml-identity-provider";
import {
  browserJar,
  createOrganization,
  sessionOf,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

// timeout: each test signs an owner in by email code and drives an SSO
// sign-in through the real auth stack against Postgres.
setDefaultTimeout(120_000);

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** When the fixture domain passed its DNS check; any past instant. */
const DOMAIN_VERIFIED_AT = new Date("2026-01-01T00:00:00.000Z");

const signInStartSchema = v.object({ url: v.string(), redirect: v.boolean() });

const cookiePairs = (response: Response): [string, string][] =>
  response.headers.getSetCookie().flatMap((cookie) => {
    const pair = cookie.split(";").at(0) ?? "";
    const separator = pair.indexOf("=");
    return separator <= 0
      ? []
      : [[pair.slice(0, separator), pair.slice(separator + 1)]];
  });

/**
 * An organization with a DNS-verified domain and a SAML provider created the
 * way the settings handler creates one, under `provisioningMode`.
 */
const samlFixture = async (
  name: string,
  provisioningMode: OrganizationSsoProvisioningMode,
  issuer: string = SAML_IDP_ISSUER,
) => {
  const owner = await signInHuman(`saml-${name}-owner-${unique()}@stella.dev`);
  const organization = await createOrganization(owner, `saml-${name}`);
  const organizationId = brandPersistedOrganizationId(organization.id);
  const domain = `saml-${name}-${unique()}.example.test`;
  await rootDb.insert(organizationSsoDomain).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `fixture-${unique()}`,
    verifiedAt: DOMAIN_VERIFIED_AT,
    createdBy: owner.userId,
  });
  const idp = await createSamlIdentityProvider({ issuer });
  const provider = (
    await createOrgSamlProvider({
      organizationId,
      userId: owner.userId,
      displayName: "Microsoft Entra ID",
      issuer,
      entryPoint: SAML_IDP_SIGN_IN_URL,
      cert: idp.certificatePem,
      domains: [domain],
      urls: ssoProviderUrls,
    })
  ).unwrap();
  (
    await updateOrganizationSsoRequirement(rootDb, {
      organizationId,
      requirement: "optional",
      provisioningMode,
    })
  ).unwrap();
  return { organizationId, domain, idp, provider };
};

type SamlFixture = Awaited<ReturnType<typeof samlFixture>>;

/** The cookies a cross-site form POST carries: those set SameSite=None. */
const crossSiteCookieHeader = (response: Response): string =>
  response.headers
    .getSetCookie()
    .filter((cookie) => /;\s*samesite=none(?:;|$)/iu.test(cookie))
    .map((cookie) => cookie.split(";").at(0) ?? "")
    .join("; ");

type SamlProviderFixture = {
  provider: SamlFixture["provider"];
  idp: SamlIdentityProvider;
};

type SamlReturn = {
  callbackURL: string;
  errorCallbackURL: string;
  /** The signed OAuth request the web client adds from the page's fragment. */
  oauthQuery?: string;
};

/** Where a sign-in started from the bare sign-in page returns. */
const SIGN_IN_PAGE_RETURN: SamlReturn = {
  callbackURL: "/",
  errorCallbackURL: "/auth",
};

/** The web starting an SP-initiated sign-in, as one browser. */
const startSamlSignIn = async (
  { provider }: SamlProviderFixture,
  returnTo: SamlReturn = SIGN_IN_PAGE_RETURN,
) => {
  const address = `203.0.113.${String(Math.floor(Math.random() * 254) + 1)}`;
  const started = await getAuth().handler(
    new Request(getAuthEndpointUrl("sign-in/sso"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
      },
      body: JSON.stringify({
        providerId: provider.providerId,
        providerType: "saml",
        callbackURL: returnTo.callbackURL,
        errorCallbackURL: returnTo.errorCallbackURL,
        ...(returnTo.oauthQuery === undefined
          ? {}
          : { oauth_query: returnTo.oauthQuery }),
      }),
    }),
  );
  expect(started.status).toBe(200);
  const signInUrl = new URL(
    v.parse(signInStartSchema, await started.json()).url,
  );
  expect(`${signInUrl.origin}${signInUrl.pathname}`).toBe(SAML_IDP_SIGN_IN_URL);
  return {
    address,
    signInUrl,
    relayState:
      signInUrl.searchParams.get("RelayState") ??
      panic("the sign-in URL carried no RelayState"),
    setCookies: started.headers.getSetCookie(),
    /** What this browser's cross-site POST to the ACS URL carries. */
    cookieHeader: crossSiteCookieHeader(started),
  };
};

type StartedSamlSignIn = Awaited<ReturnType<typeof startSamlSignIn>>;

/** The identity provider's signed response to a started sign-in's request. */
const respondTo = (
  { provider, idp }: SamlProviderFixture,
  started: StartedSamlSignIn,
  assertion: SamlAssertion,
  options: Omit<
    SamlResponseOptions,
    "inResponseTo" | "audience" | "acsUrl"
  > = {},
) =>
  idp.respond(assertion, {
    ...options,
    inResponseTo: authnRequestIdOf(started.signInUrl),
    audience:
      provider.spMetadataUrl ?? panic("a SAML provider has an entity ID"),
    acsUrl: provider.acsUrl ?? panic("a SAML provider has an ACS URL"),
  });

/**
 * A browser posting a SAML response to the ACS URL, cross-site, with the
 * cookies such a POST carries.
 */
const postToAcs = async (
  { provider }: SamlProviderFixture,
  posted: {
    samlResponse: string;
    relayState: string;
    cookieHeader: string;
    address: string;
  },
) => {
  const consumed = await getAuth().handler(
    new Request(provider.acsUrl ?? panic("a SAML provider has an ACS URL"), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://login.microsoftonline.com",
        "sec-fetch-site": "cross-site",
        [AUTH_CLIENT_ADDRESS_HEADER]: posted.address,
        ...(posted.cookieHeader === "" ? {} : { cookie: posted.cookieHeader }),
      },
      body: new URLSearchParams({
        SAMLResponse: posted.samlResponse,
        RelayState: posted.relayState,
      }).toString(),
    }),
  );
  const cookieHeader = cookiePairs(consumed)
    .map(([cookieName, value]) => `${cookieName}=${value}`)
    .join("; ");
  return {
    browser: browserJar(consumed),
    status: consumed.status,
    location: new URL(consumed.headers.get("location") ?? "", env.FRONTEND_URL),
    current: cookieHeader === "" ? null : await sessionOf(cookieHeader),
  };
};

/**
 * One SP-initiated sign-in as a browser makes it: the web starts it, the
 * identity provider answers the AuthnRequest with `assertion`, and the same
 * browser posts that response to the ACS URL cross-site.
 */
const signInWithSaml = async (
  fixture: SamlProviderFixture,
  assertion: SamlAssertion,
  options: Omit<
    SamlResponseOptions,
    "inResponseTo" | "audience" | "acsUrl"
  > = {},
  returnTo?: SamlReturn,
) => {
  const started = await startSamlSignIn(fixture, returnTo);
  return await postToAcs(fixture, {
    samlResponse: respondTo(fixture, started, assertion, options),
    relayState: started.relayState,
    cookieHeader: started.cookieHeader,
    address: started.address,
  });
};

const userByEmail = async (email: string) =>
  (
    await rootDb
      .select({
        id: user.id,
        name: user.name,
        emailVerified: user.emailVerified,
      })
      .from(user)
      .where(eq(user.email, email))
  ).at(0) ?? null;

const membershipOf = async (organizationId: string, userId: string) => ({
  members: await rootDb
    .select({ role: member.role })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    ),
  pending: await rootDb
    .select({ status: organizationSsoPendingMember.status })
    .from(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, organizationId),
        eq(organizationSsoPendingMember.userId, userId),
      ),
    ),
});

/** An assertion configured as stella's Entra guide says. */
const guideAssertion = (email: string): SamlAssertion => ({
  nameId: email,
  nameIdFormat: NAME_ID_FORMAT.emailAddress,
  attributes: { email, givenName: "Ada", surname: "Lovelace" },
});

/** An assertion with Entra ID's default claims, nothing renamed. */
const entraDefaultAssertion = (
  email: string,
  nameIdFormat: string = NAME_ID_FORMAT.emailAddress,
): SamlAssertion => ({
  nameId: email,
  nameIdFormat,
  attributes: {
    [ENTRA_DEFAULT_CLAIM.tenantId]: "00000000-0000-4000-8000-00000000c0de",
    [ENTRA_DEFAULT_CLAIM.objectId]: Bun.randomUUIDv7(),
    [ENTRA_DEFAULT_CLAIM.displayName]: "Ada Lovelace",
    [ENTRA_DEFAULT_CLAIM.emailAddress]: email,
    [ENTRA_DEFAULT_CLAIM.givenName]: "Ada",
    [ENTRA_DEFAULT_CLAIM.surname]: "Lovelace",
    [ENTRA_DEFAULT_CLAIM.name]: email,
  },
});

if (!runPostgres || !process.env["DATABASE_URL"]) {
  describe.skip("organization SAML sign-in (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("organization SAML sign-in (postgres)", () => {
    test("the SP metadata names the entity ID and ACS URL the setup guide hands the admin", async () => {
      const fixture = await samlFixture("metadata", "jit_active");
      try {
        const response = await getAuth().handler(
          new Request(
            fixture.provider.spMetadataUrl ??
              panic("a SAML provider has an entity ID"),
          ),
        );
        expect(response.status).toBe(200);
        const metadata = await response.text();
        const entityId = /entityID="(?<value>[^"]+)"/u.exec(metadata)?.groups?.[
          "value"
        ];
        const acs =
          /<(?:\w+:)?AssertionConsumerService\b[^>]*Location="(?<value>[^"]+)"/u.exec(
            metadata,
          )?.groups?.["value"];
        expect(entityId?.replaceAll("&amp;", "&")).toBe(
          fixture.provider.spMetadataUrl ?? "",
        );
        expect(acs).toBe(fixture.provider.acsUrl ?? "");
        expect(metadata).toContain('WantAssertionsSigned="true"');
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    // The plugin maps the attributes: for Entra ID with the mapping its
    // provider is created with, otherwise with its defaults. Without a name
    // attribute it names the account after the Name ID.
    describe("assertion shapes", () => {
      const shapes: {
        name: string;
        issuer: string;
        assertion: (email: string) => SamlAssertion;
        signing: "assertion" | "both";
        accountName: (email: string) => string;
      }[] = [
        {
          name: "Entra ID, guide claims only, assertion signed",
          issuer: SAML_IDP_ISSUER,
          assertion: guideAssertion,
          signing: "assertion",
          accountName: (email) => email,
        },
        {
          name: "Entra ID, guide claims only, response and assertion signed",
          issuer: SAML_IDP_ISSUER,
          assertion: guideAssertion,
          signing: "both",
          accountName: (email) => email,
        },
        {
          name: "Entra ID, default claims with the guide's claims added",
          issuer: SAML_IDP_ISSUER,
          assertion: (email) => {
            const entra = entraDefaultAssertion(email);
            return {
              ...entra,
              attributes: {
                ...entra.attributes,
                ...guideAssertion(email).attributes,
              },
            };
          },
          signing: "assertion",
          accountName: () => "Ada Lovelace",
        },
        {
          name: "Entra ID, default claims, emailAddress NameID",
          issuer: SAML_IDP_ISSUER,
          assertion: (email) => entraDefaultAssertion(email),
          signing: "assertion",
          accountName: () => "Ada Lovelace",
        },
        {
          name: "Entra ID, default claims, persistent NameID",
          issuer: SAML_IDP_ISSUER,
          assertion: (email) =>
            entraDefaultAssertion(email, NAME_ID_FORMAT.persistent),
          signing: "assertion",
          accountName: () => "Ada Lovelace",
        },
        {
          name: "Entra ID, default claims, opaque persistent NameID",
          issuer: SAML_IDP_ISSUER,
          assertion: (email) => ({
            ...entraDefaultAssertion(email, NAME_ID_FORMAT.persistent),
            nameId: `opaque-${unique()}`,
          }),
          signing: "assertion",
          accountName: () => "Ada Lovelace",
        },
        {
          name: "another identity provider, guide claims",
          issuer: OTHER_SAML_IDP_ISSUER,
          assertion: guideAssertion,
          signing: "assertion",
          accountName: () => "Ada Lovelace",
        },
      ];
      for (const shape of shapes) {
        test(`${shape.name}: a new user signs in and joins as an active member`, async () => {
          const fixture = await samlFixture(
            "shape",
            "jit_active",
            shape.issuer,
          );
          try {
            const email = `ada-${unique()}@${fixture.domain}`;
            const signedIn = await signInWithSaml(
              fixture,
              shape.assertion(email),
              { signing: shape.signing },
            );
            expect(signedIn.location.searchParams.get("error")).toBeNull();
            expect(signedIn.status).toBe(302);
            expect(signedIn.current?.user.email).toBe(email);
            const created = await userByEmail(email);
            expect(created).toEqual({
              id: signedIn.current?.user.id ?? "",
              name: shape.accountName(email),
              emailVerified: true,
            });
            const userId = created?.id ?? panic("no user");
            expect(await membershipOf(fixture.organizationId, userId)).toEqual({
              members: [{ role: "member" }],
              pending: [],
            });
            expect(
              await rootDb
                .select({ ssoProviderId: session.ssoProviderId })
                .from(session)
                .where(eq(session.userId, userId)),
            ).toEqual([{ ssoProviderId: fixture.provider.id }]);
            expect(
              await rootDb
                .select({ providerId: account.providerId })
                .from(account)
                .where(eq(account.userId, userId)),
            ).toEqual([{ providerId: fixture.provider.providerId }]);
          } finally {
            await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
          }
        });
      }

      test("an Entra ID provider is stored with the Entra ID claim mapping, another without one", async () => {
        const entra = await samlFixture("mapping-entra", "jit_active");
        const other = await samlFixture(
          "mapping-other",
          "jit_active",
          OTHER_SAML_IDP_ISSUER,
        );
        try {
          const mappingOf = async (id: string) => {
            const [row] = await rootDb
              .select({ samlConfig: ssoProvider.samlConfig })
              .from(ssoProvider)
              .where(eq(ssoProvider.id, id));
            const config: unknown = JSON.parse(
              row?.samlConfig ?? panic("the provider row has no SAML config"),
            );
            return isRecord(config) ? config["mapping"] : undefined;
          };
          expect(await mappingOf(entra.provider.id)).toEqual({
            email: ENTRA_DEFAULT_CLAIM.emailAddress,
            firstName: ENTRA_DEFAULT_CLAIM.givenName,
            lastName: ENTRA_DEFAULT_CLAIM.surname,
            name: ENTRA_DEFAULT_CLAIM.displayName,
          });
          expect(await mappingOf(other.provider.id)).toBeUndefined();
        } finally {
          await deleteOrganizationsForTest(rootDb, [
            entra.organizationId,
            other.organizationId,
          ]);
        }
      });
    });

    test("admin_approval: the sign-in records a pending request, no membership", async () => {
      const fixture = await samlFixture("approval", "admin_approval");
      try {
        const email = `ada-${unique()}@${fixture.domain}`;
        const signedIn = await signInWithSaml(fixture, guideAssertion(email));
        expect(signedIn.location.searchParams.get("error")).toBeNull();
        const userId = signedIn.current?.user.id ?? panic("no session");
        expect(await membershipOf(fixture.organizationId, userId)).toEqual({
          members: [],
          pending: [{ status: "pending" }],
        });
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    // The policy decides membership, not the sign-in: the account and its
    // session exist, with no membership and no request to approve.
    test("invite_only: a sign-in without an invitation joins nothing", async () => {
      const fixture = await samlFixture("invite", "invite_only");
      try {
        const email = `ada-${unique()}@${fixture.domain}`;
        const signedIn = await signInWithSaml(fixture, guideAssertion(email));
        expect(signedIn.location.searchParams.get("error")).toBeNull();
        const userId = signedIn.current?.user.id ?? panic("no session");
        expect(await membershipOf(fixture.organizationId, userId)).toEqual({
          members: [],
          pending: [],
        });
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    describe("the RelayState cookie at the assertion consumer", () => {
      test("the sign-in sets its RelayState cookie SameSite=None, Secure and HttpOnly", async () => {
        const fixture = await samlFixture("relay-cookie", "jit_active");
        try {
          const started = await startSamlSignIn(fixture);
          const relayCookie = started.setCookies.find((cookie) =>
            /^(?:__Secure-)?[^=]*\.relay_state=/u.test(cookie),
          );
          expect(relayCookie).toMatch(/;\s*SameSite=None(?:;|$)/iu);
          expect(relayCookie).toMatch(/;\s*Secure(?:;|$)/iu);
          expect(relayCookie).toMatch(/;\s*HttpOnly(?:;|$)/iu);
          expect(started.cookieHeader).not.toBe("");
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a post without the RelayState cookie is refused", async () => {
        const fixture = await samlFixture("no-cookie", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const started = await startSamlSignIn(fixture);
          const refused = await postToAcs(fixture, {
            samlResponse: respondTo(fixture, started, guideAssertion(email)),
            relayState: started.relayState,
            cookieHeader: "",
            address: started.address,
          });
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_browser_mismatch",
          );
          // The sign-in page is the web app's, never the API origin's.
          expect(refused.location.origin).toBe(
            new URL(env.FRONTEND_URL).origin,
          );
          expect(refused.location.pathname).toBe("/auth");
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a post whose RelayState cookie names another sign-in is refused", async () => {
        const fixture = await samlFixture("other-cookie", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const answered = await startSamlSignIn(fixture);
          const other = await startSamlSignIn(fixture);
          expect(other.relayState).not.toBe(answered.relayState);
          const refused = await postToAcs(fixture, {
            samlResponse: respondTo(fixture, answered, guideAssertion(email)),
            relayState: answered.relayState,
            cookieHeader: other.cookieHeader,
            address: other.address,
          });
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_browser_mismatch",
          );
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a response posted without the cookie, then with it, signs in only the second time", async () => {
        const fixture = await samlFixture("cookie-retry", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const started = await startSamlSignIn(fixture);
          const samlResponse = respondTo(
            fixture,
            started,
            guideAssertion(email),
          );
          const withoutCookie = await postToAcs(fixture, {
            samlResponse,
            relayState: started.relayState,
            cookieHeader: "",
            address: `198.51.100.${String(Math.floor(Math.random() * 254) + 1)}`,
          });
          expect(withoutCookie.location.searchParams.get("error")).toBe(
            "sso_browser_mismatch",
          );
          expect(withoutCookie.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();

          const withCookie = await postToAcs(fixture, {
            samlResponse,
            relayState: started.relayState,
            cookieHeader: started.cookieHeader,
            address: started.address,
          });
          expect(withCookie.location.searchParams.get("error")).toBeNull();
          expect(withCookie.current?.user.email).toBe(email);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });
    });

    describe("refusals", () => {
      // Signing the response alone leaves the assertion unsigned, which the
      // provider's configuration refuses; Entra ID signs the assertion
      // unless an admin changes it.
      test("a response whose assertion is unsigned", async () => {
        const fixture = await samlFixture("response-signed", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const refused = await signInWithSaml(fixture, guideAssertion(email), {
            signing: "response",
          });
          expect(refused.location.searchParams.get("error")).not.toBeNull();
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a response signed with a key the provider was not configured with", async () => {
        const fixture = await samlFixture("foreign-key", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const refused = await signInWithSaml(fixture, guideAssertion(email), {
            foreignKey: true,
          });
          expect(refused.location.searchParams.get("error")).not.toBeNull();
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("an expired assertion", async () => {
        const fixture = await samlFixture("expired", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const refused = await signInWithSaml(fixture, guideAssertion(email), {
            expiredFor: 600,
          });
          expect(refused.location.searchParams.get("error")).not.toBeNull();
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("an address outside the provider's domains", async () => {
        const fixture = await samlFixture("outside", "jit_active");
        try {
          const email = `ada-${unique()}@elsewhere-${unique()}.example.test`;
          const refused = await signInWithSaml(fixture, guideAssertion(email));
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_email_domain_not_allowed",
          );
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("an address that already has an account is not linked", async () => {
        const fixture = await samlFixture("existing", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const existing = await signInHuman(email);
          const refused = await signInWithSaml(fixture, guideAssertion(email));
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_account_link_unavailable",
          );
          expect(refused.current).toBeNull();
          expect(
            await rootDb
              .select({ providerId: account.providerId })
              .from(account)
              .where(eq(account.userId, existing.userId)),
          ).not.toContainEqual({ providerId: fixture.provider.providerId });
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });
    });

    describe("an MCP client's authorization whose first stella sign-in is SSO", () => {
      const requirements = ["optional", "required"] as const;
      for (const requirement of requirements) {
        test(`SSO ${requirement}: a new identity from the verified domain joins and the grant is scoped to the organization`, async () => {
          const fixture = await samlFixture(
            `mcp-new-${requirement}`,
            "jit_active",
          );
          try {
            // Written directly: the fixture's owner signed in by email code,
            // so the settings handler would refuse to require SSO.
            await rootDb
              .update(organizationSsoPolicy)
              .set({ requirement })
              .where(
                eq(
                  organizationSsoPolicy.organizationId,
                  fixture.organizationId,
                ),
              );
            const authorization = await startSignedOutMcpAuthorization(
              fixture.provider.providerId,
            );
            const email = `ada-${unique()}@${fixture.domain}`;
            const signedIn = await signInWithSaml(
              fixture,
              entraDefaultAssertion(email),
              {},
              {
                callbackURL: authorization.callbackURL,
                errorCallbackURL: authorization.errorCallbackURL,
                oauthQuery: authorization.signedQuery,
              },
            );
            expect(signedIn.status).toBe(302);
            // The fragment carries the request on to the organization step.
            expect(signedIn.location.href).toBe(authorization.callbackURL);
            const userId =
              signedIn.current?.user.id ?? panic("the sign-in kept no session");
            expect(await membershipOf(fixture.organizationId, userId)).toEqual({
              members: [{ role: "member" }],
              pending: [],
            });
            expect(
              await finishMcpAuthorization({
                authorization,
                browser: signedIn.browser,
                organizationStep: signedIn.location,
                organizationId: fixture.organizationId,
              }),
            ).toBe(fixture.organizationId);
          } finally {
            await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
          }
        });
      }

      test("an existing member signs in through SSO and the grant is scoped to the organization", async () => {
        const fixture = await samlFixture("mcp-existing", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const first = await signInWithSaml(fixture, guideAssertion(email));
          const authorization = await startSignedOutMcpAuthorization(
            fixture.provider.providerId,
          );
          const signedIn = await signInWithSaml(
            fixture,
            guideAssertion(email),
            {},
            {
              callbackURL: authorization.callbackURL,
              errorCallbackURL: authorization.errorCallbackURL,
              oauthQuery: authorization.signedQuery,
            },
          );
          expect(signedIn.current?.user.id).toBe(
            first.current?.user.id ??
              panic("the first sign-in kept no session"),
          );
          expect(signedIn.location.href).toBe(authorization.callbackURL);
          expect(
            await finishMcpAuthorization({
              authorization,
              browser: signedIn.browser,
              organizationStep: signedIn.location,
              organizationId: fixture.organizationId,
            }),
          ).toBe(fixture.organizationId);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a refused SSO sign-in returns to sign-in with the authorization kept, and a retry from there resumes it", async () => {
        const fixture = await samlFixture("mcp-retry", "jit_active");
        try {
          const authorization = await startSignedOutMcpAuthorization(
            fixture.provider.providerId,
          );
          const refused = await signInWithSaml(
            fixture,
            guideAssertion(
              `ada-${unique()}@elsewhere-${unique()}.example.test`,
            ),
            {},
            {
              callbackURL: authorization.callbackURL,
              errorCallbackURL: authorization.errorCallbackURL,
              oauthQuery: authorization.signedQuery,
            },
          );
          expect(refused.current).toBeNull();
          expect(refused.location.pathname).toBe("/auth");
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_email_domain_not_allowed",
          );
          // Back to this provider's sign-in, the destination kept.
          expect(refused.location.searchParams.get("sso")).toBe(
            fixture.provider.providerId,
          );
          const redirectTo = refused.location.searchParams.get("redirectTo");
          expect(redirectTo).toBe(authorization.redirectTo);

          // The sign-in page the error returned to has no fragment: its
          // destination alone carries the request into the retry.
          const signedIn = await signInWithSaml(
            fixture,
            guideAssertion(`ada-${unique()}@${fixture.domain}`),
            {},
            ssoSignInReturnUrls({
              origin: new URL(env.FRONTEND_URL).origin,
              providerId: fixture.provider.providerId,
              redirectTo:
                redirectTo ?? panic("the error return kept no destination"),
            }),
          );
          expect(signedIn.location.href).toBe(authorization.callbackURL);
          expect(
            await finishMcpAuthorization({
              authorization,
              browser: signedIn.browser,
              organizationStep: signedIn.location,
              organizationId: fixture.organizationId,
            }),
          ).toBe(fixture.organizationId);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });
    });
  });
}
