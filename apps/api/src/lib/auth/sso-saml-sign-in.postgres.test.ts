import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { OrganizationSsoProvisioningMode } from "@stll/api-contract/sso";
import {
  SSO_PROVIDER_START_FIELD,
  SSO_PROVIDER_START_REFUSED_CODE,
  ssoProviderStartUrl,
  ssoSignInReturnUrls,
} from "@stll/api-contract/sso";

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
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  sendAuthRequest,
  testClientAddress,
} from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  finishMcpAuthorization,
  startSignedOutMcpAuthorization,
} from "@/api/tests/helpers/mcp-sso-authorization";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  authnRequestOf,
  createSamlIdentityProvider,
  ENTRA_DEFAULT_CLAIM,
  ENTRA_DEFAULT_NAME_ID,
  NAME_ID_FORMAT,
  OTHER_SAML_IDP_ISSUER,
  pairwiseNameIdOf,
  SAML_IDP_ISSUER,
  SAML_IDP_SIGN_IN_URL,
} from "@/api/tests/helpers/saml-identity-provider";
import type {
  DirectoryUser,
  NameIdClaim,
  SamlAssertion,
  SamlIdentityProvider,
  SamlResponseOptions,
} from "@/api/tests/helpers/saml-identity-provider";
import {
  browserJar,
  createOrganization,
  holdVerifiedDomain,
  sessionOf,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

// timeout: each test signs an owner in by email code and drives an SSO
// sign-in through the real auth stack against Postgres.
setDefaultTimeout(120_000);

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** Okta's and Google Workspace's SAML issuer shapes, for fixture accounts. */
const OKTA_SAML_IDP_ISSUER = "http://www.okta.com/exk1fixture2okta3app";
const GOOGLE_SAML_IDP_ISSUER =
  "https://accounts.google.com/o/saml2?idpid=C01fixture";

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
 * way the settings handler creates one, under `provisioningMode`, for an
 * identity provider whose app sends the Name ID `nameIdClaim` names.
 */
const samlFixture = async (
  name: string,
  provisioningMode: OrganizationSsoProvisioningMode,
  issuer: string = SAML_IDP_ISSUER,
  nameIdClaim: NameIdClaim = ENTRA_DEFAULT_NAME_ID,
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
  const idp = await createSamlIdentityProvider({ issuer, nameIdClaim });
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
      recordAuditEvent: async () => await Promise.resolve(),
    })
  ).unwrap();
  (
    await updateOrganizationSsoRequirement(rootDb, {
      organizationId,
      requirement: "optional",
      provisioningMode,
      recordAuditEvent: auditRecorderDouble(),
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
  browser: {
    /** The cookies this browser holds for the API. */
    cookieHeader?: string;
    /** The page starts the sign-in on its own. */
    providerStart?: boolean;
  } = {},
) => {
  const address = testClientAddress();
  const started = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("sign-in/sso"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
        [AUTH_CLIENT_ADDRESS_HEADER]: address,
        ...(browser.cookieHeader === undefined
          ? {}
          : { cookie: browser.cookieHeader }),
      },
      body: JSON.stringify({
        providerId: provider.providerId,
        providerType: "saml",
        ...(browser.providerStart === true
          ? { [SSO_PROVIDER_START_FIELD]: true }
          : {}),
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
  options: Omit<SamlResponseOptions, "request" | "audience" | "acsUrl"> = {},
) =>
  idp.respond(assertion, {
    ...options,
    request: authnRequestOf(started.signInUrl),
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
  const consumed = await sendAuthRequest(
    getAuth(),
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
    setCookies: consumed.headers.getSetCookie(),
    /** The cookies this browser's next cross-site post carries. */
    crossSiteCookies: crossSiteCookieHeader(consumed),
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
  options: Omit<SamlResponseOptions, "request" | "audience" | "acsUrl"> = {},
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

/** A directory user whose sign-in name and mailbox are both `email`. */
const directoryUser = (
  email: string,
  overrides: Partial<DirectoryUser> = {},
): DirectoryUser => ({
  objectId: Bun.randomUUIDv7(),
  userPrincipalName: email,
  mail: email,
  givenName: "Ada",
  surname: "Lovelace",
  displayName: "Ada Lovelace",
  ...overrides,
});

/**
 * Entra ID's default claims for `person`, nothing renamed; a person without a
 * mailbox gets no email claim.
 */
const entraAssertion = (person: DirectoryUser): SamlAssertion => ({
  user: person,
  attributes: {
    [ENTRA_DEFAULT_CLAIM.tenantId]: "00000000-0000-4000-8000-00000000c0de",
    [ENTRA_DEFAULT_CLAIM.objectId]: person.objectId,
    [ENTRA_DEFAULT_CLAIM.displayName]: person.displayName,
    ...(person.mail === null
      ? {}
      : { [ENTRA_DEFAULT_CLAIM.emailAddress]: person.mail }),
    [ENTRA_DEFAULT_CLAIM.givenName]: person.givenName,
    [ENTRA_DEFAULT_CLAIM.surname]: person.surname,
    [ENTRA_DEFAULT_CLAIM.name]: person.userPrincipalName,
  },
});

/** The attributes the Okta, Google Workspace and generic guides ask for. */
const guideAssertion = (person: DirectoryUser): SamlAssertion => ({
  user: person,
  attributes: {
    email: person.mail ?? panic("the guide's email attribute needs a mailbox"),
    givenName: person.givenName,
    surname: person.surname,
  },
});

/** An Entra ID sign-in with the default app settings, as `email`. */
const entraSignIn = (email: string): SamlAssertion =>
  entraAssertion(directoryUser(email));

/** The SSO identities `userId` holds. */
const accountsOf = async (userId: string) =>
  await rootDb
    .select({ providerId: account.providerId, accountId: account.accountId })
    .from(account)
    .where(eq(account.userId, userId));

/** The SAML configuration a provider row stores. */
const samlConfigOf = async (id: string): Promise<Record<string, unknown>> => {
  const [row] = await rootDb
    .select({ samlConfig: ssoProvider.samlConfig })
    .from(ssoProvider)
    .where(eq(ssoProvider.id, id));
  const config: unknown = JSON.parse(
    row?.samlConfig ?? panic("the provider row has no SAML config"),
  );
  return isRecord(config) ? config : panic("the SAML config is no object");
};

if (!runPostgres || !process.env["DATABASE_URL"]) {
  describe.skip("organization SAML sign-in (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("organization SAML sign-in (postgres)", () => {
    test("the SP metadata names the entity ID, ACS URL and Name ID format the setup guide hands the admin", async () => {
      const fixture = await samlFixture("metadata", "jit_active");
      try {
        const response = await sendAuthRequest(
          getAuth(),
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
        const nameIdFormats = [
          ...metadata.matchAll(
            /<(?:\w+:)?NameIDFormat>(?<value>[^<]+)<\/(?:\w+:)?NameIDFormat>/gu,
          ),
        ].map((match) => match.groups?.["value"]);
        expect(entityId?.replaceAll("&amp;", "&")).toBe(
          fixture.provider.spMetadataUrl ?? "",
        );
        expect(acs).toBe(fixture.provider.acsUrl ?? "");
        expect(metadata).toContain('WantAssertionsSigned="true"');
        expect(nameIdFormats).toEqual([NAME_ID_FORMAT.persistent]);
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    // The identity provider issues the Name ID the AuthnRequest asks for, as
    // Entra ID does; the account is keyed on it, and the email and name come
    // from the attributes.
    describe("assertion shapes", () => {
      const shapes: {
        name: string;
        issuer: string;
        nameIdClaim?: NameIdClaim;
        assertion: (email: string) => SamlAssertion;
        signing: "assertion" | "both";
        /** What the identity provider sends as the account's key. */
        accountKey: "pairwise" | "email";
      }[] = [
        {
          name: "Entra ID, default app settings, assertion signed",
          issuer: SAML_IDP_ISSUER,
          assertion: entraSignIn,
          signing: "assertion",
          accountKey: "pairwise",
        },
        {
          name: "Entra ID, default app settings, response and assertion signed",
          issuer: SAML_IDP_ISSUER,
          assertion: entraSignIn,
          signing: "both",
          accountKey: "pairwise",
        },
        {
          name: "Entra ID, Name ID set to the object ID in the persistent format",
          issuer: SAML_IDP_ISSUER,
          nameIdClaim: {
            source: "objectId",
            format: NAME_ID_FORMAT.persistent,
          },
          assertion: entraSignIn,
          signing: "assertion",
          accountKey: "pairwise",
        },
        {
          name: "Okta, guide attributes",
          issuer: OKTA_SAML_IDP_ISSUER,
          assertion: (email) => guideAssertion(directoryUser(email)),
          signing: "assertion",
          accountKey: "pairwise",
        },
        {
          name: "Google Workspace, guide attributes",
          issuer: GOOGLE_SAML_IDP_ISSUER,
          assertion: (email) => guideAssertion(directoryUser(email)),
          signing: "assertion",
          accountKey: "email",
        },
        {
          name: "another identity provider, guide attributes",
          issuer: OTHER_SAML_IDP_ISSUER,
          assertion: (email) => guideAssertion(directoryUser(email)),
          signing: "assertion",
          accountKey: "pairwise",
        },
      ];
      for (const shape of shapes) {
        test(`${shape.name}: a new user signs in and joins as an active member`, async () => {
          const fixture = await samlFixture(
            "shape",
            "jit_active",
            shape.issuer,
            shape.nameIdClaim,
          );
          try {
            const email = `ada-${unique()}@${fixture.domain}`;
            const assertion = shape.assertion(email);
            const signedIn = await signInWithSaml(fixture, assertion, {
              signing: shape.signing,
            });
            expect(signedIn.location.searchParams.get("error")).toBeNull();
            expect(signedIn.status).toBe(302);
            expect(signedIn.current?.user.email).toBe(email);
            const created = await userByEmail(email);
            expect(created).toEqual({
              id: signedIn.current?.user.id ?? "",
              name: "Ada Lovelace",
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
            expect(await accountsOf(userId)).toEqual([
              {
                providerId: fixture.provider.providerId,
                accountId:
                  shape.accountKey === "email"
                    ? email
                    : pairwiseNameIdOf(
                        assertion.user,
                        fixture.provider.spMetadataUrl ??
                          panic("a SAML provider has an entity ID"),
                      ),
              },
            ]);
          } finally {
            await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
          }
        });
      }

      test("each identity provider family is stored with its Name ID format and claim mapping", async () => {
        const families = [
          {
            issuer: SAML_IDP_ISSUER,
            identifierFormat: NAME_ID_FORMAT.persistent,
            mapping: {
              email: ENTRA_DEFAULT_CLAIM.emailAddress,
              firstName: ENTRA_DEFAULT_CLAIM.givenName,
              lastName: ENTRA_DEFAULT_CLAIM.surname,
              name: ENTRA_DEFAULT_CLAIM.displayName,
            },
          },
          {
            issuer: OKTA_SAML_IDP_ISSUER,
            identifierFormat: NAME_ID_FORMAT.persistent,
            mapping: undefined,
          },
          {
            issuer: GOOGLE_SAML_IDP_ISSUER,
            identifierFormat: NAME_ID_FORMAT.emailAddress,
            mapping: undefined,
          },
          {
            issuer: OTHER_SAML_IDP_ISSUER,
            identifierFormat: NAME_ID_FORMAT.persistent,
            mapping: undefined,
          },
        ];
        const fixtures = await Promise.all(
          families.map(
            async ({ issuer }) =>
              await samlFixture("family", "jit_active", issuer),
          ),
        );
        try {
          const stored = await Promise.all(
            fixtures.map(async ({ provider }) => {
              const config = await samlConfigOf(provider.id);
              return {
                issuer: config["issuer"],
                identifierFormat: config["identifierFormat"],
                mapping: config["mapping"],
              };
            }),
          );
          expect(stored).toEqual(families);
        } finally {
          await deleteOrganizationsForTest(
            rootDb,
            fixtures.map(({ organizationId }) => organizationId),
          );
        }
      });
    });

    // Entra ID left at its default Name ID (the user principal name) or set
    // to the object ID in the persistent format: either way stella asks for a
    // persistent Name ID, keys the account on the pairwise identifier Entra ID
    // issues for it, and takes the address from the mail claim.
    describe("Entra ID, persistent object id, UPN differs from mail", () => {
      const settings: { name: string; nameIdClaim: NameIdClaim }[] = [
        { name: "default Name ID", nameIdClaim: ENTRA_DEFAULT_NAME_ID },
        {
          name: "object ID Name ID",
          nameIdClaim: {
            source: "objectId",
            format: NAME_ID_FORMAT.persistent,
          },
        },
      ];
      for (const { name, nameIdClaim } of settings) {
        test(`${name}: the account is keyed on the pairwise identifier and survives renames`, async () => {
          const fixture = await samlFixture(
            "upn-mail",
            "jit_active",
            SAML_IDP_ISSUER,
            nameIdClaim,
          );
          try {
            const mail = `ada.lovelace-${unique()}@${fixture.domain}`;
            const person = directoryUser(mail, {
              userPrincipalName: `alovelace-${unique()}@fixture.onmicrosoft.com`,
            });
            const serviceProvider =
              fixture.provider.spMetadataUrl ??
              panic("a SAML provider has an entity ID");

            const started = await startSamlSignIn(fixture);
            expect(authnRequestOf(started.signInUrl).nameIdFormat).toBe(
              NAME_ID_FORMAT.persistent,
            );
            const first = await postToAcs(fixture, {
              samlResponse: respondTo(fixture, started, entraAssertion(person)),
              relayState: started.relayState,
              cookieHeader: started.cookieHeader,
              address: started.address,
            });
            expect(first.location.searchParams.get("error")).toBeNull();
            expect(first.current?.user.email).toBe(mail);
            const userId = first.current?.user.id ?? panic("no session");
            const key = pairwiseNameIdOf(person, serviceProvider);
            expect(key).not.toContain("@");
            expect(await accountsOf(userId)).toEqual([
              { providerId: fixture.provider.providerId, accountId: key },
            ]);

            // A new sign-in name and mailbox in the directory: the same
            // person, the same account.
            const renamed: DirectoryUser = {
              ...person,
              userPrincipalName: `ada.byron-${unique()}@fixture.onmicrosoft.com`,
              mail: `ada.byron-${unique()}@${fixture.domain}`,
            };
            const second = await signInWithSaml(
              fixture,
              entraAssertion(renamed),
            );
            expect(second.location.searchParams.get("error")).toBeNull();
            expect(second.current?.user.id).toBe(userId);
            expect(await accountsOf(userId)).toEqual([
              { providerId: fixture.provider.providerId, accountId: key },
            ]);
            expect(await userByEmail(renamed.mail ?? "")).toBeNull();
          } finally {
            await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
          }
        });
      }
    });

    test("admin_approval: the sign-in records a pending request, no membership", async () => {
      const fixture = await samlFixture("approval", "admin_approval");
      try {
        const email = `ada-${unique()}@${fixture.domain}`;
        const signedIn = await signInWithSaml(fixture, entraSignIn(email));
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
        const signedIn = await signInWithSaml(fixture, entraSignIn(email));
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
            samlResponse: respondTo(fixture, started, entraSignIn(email)),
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
            samlResponse: respondTo(fixture, answered, entraSignIn(email)),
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
          const samlResponse = respondTo(fixture, started, entraSignIn(email));
          const withoutCookie = await postToAcs(fixture, {
            samlResponse,
            relayState: started.relayState,
            cookieHeader: "",
            address: testClientAddress(),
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

    // A click on the app's tile in the identity provider's portal posts a
    // response that answers no request. It never signs anyone in: the browser
    // lands on that provider's sign-in here, which starts at once where the
    // provider signed this browser in before.
    describe("a sign-in the identity provider starts", () => {
      /** The identity provider's response to no request. */
      const unsolicitedResponse = (
        { provider, idp }: SamlProviderFixture,
        assertion: SamlAssertion,
        options: { foreignKey?: boolean } = {},
      ) =>
        idp.respond(assertion, {
          ...options,
          request: null,
          audience:
            provider.spMetadataUrl ?? panic("a SAML provider has an entity ID"),
          acsUrl: provider.acsUrl ?? panic("a SAML provider has an ACS URL"),
        });

      /**
       * A browser posting a response to an ACS URL cross-site, with no
       * RelayState, carrying `cookieHeader`.
       */
      const postUnsolicited = async (
        acsUrl: string,
        samlResponse: string,
        cookieHeader = "",
      ) => {
        const response = await sendAuthRequest(
          getAuth(),
          new Request(acsUrl, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              origin: "https://login.microsoftonline.com",
              "sec-fetch-site": "cross-site",
              ...(cookieHeader === "" ? {} : { cookie: cookieHeader }),
            },
            body: new URLSearchParams({
              SAMLResponse: samlResponse,
            }).toString(),
          }),
        );
        const sessionCookies = cookiePairs(response)
          .map(([cookieName, value]) => `${cookieName}=${value}`)
          .join("; ");
        return {
          status: response.status,
          location: new URL(
            response.headers.get("location") ?? "",
            env.FRONTEND_URL,
          ),
          /** The cookies the browser's next cross-site post carries. */
          cookieHeader: crossSiteCookieHeader(response),
          current:
            sessionCookies === "" ? null : await sessionOf(sessionCookies),
        };
      };

      const acsUrlOf = ({ provider }: SamlProviderFixture) =>
        provider.acsUrl ?? panic("a SAML provider has an ACS URL");

      /** The SSO identities the fixture's provider holds. */
      const providerAccounts = async ({ provider }: SamlProviderFixture) =>
        await rootDb
          .select({ id: account.id })
          .from(account)
          .where(eq(account.providerId, provider.providerId));

      /**
       * The cookies a browser holds after `headers` in order, as a jar keeps
       * them: a later value replaces an earlier one, an emptied one is gone.
       */
      const jarOf = (...headers: string[]): string => {
        const jar = new Map<string, string>();
        for (const pair of headers.flatMap((header) => header.split("; "))) {
          const separator = pair.indexOf("=");
          if (separator <= 0) {
            continue;
          }
          const value = pair.slice(separator + 1);
          if (value === "") {
            jar.delete(pair.slice(0, separator));
          } else {
            jar.set(pair.slice(0, separator), value);
          }
        }
        return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      };

      /** One SP-initiated sign-in as `person`, started from the button. */
      const signInFromButton = async (
        fixture: SamlProviderFixture,
        person: DirectoryUser,
      ) => {
        const started = await startSamlSignIn(fixture);
        const signedIn = await postToAcs(fixture, {
          samlResponse: respondTo(fixture, started, entraAssertion(person)),
          relayState: started.relayState,
          cookieHeader: started.cookieHeader,
          address: started.address,
        });
        expect(signedIn.location.searchParams.get("error")).toBeNull();
        expect(signedIn.current?.user.email).toBe(person.mail ?? "");
        return signedIn;
      };

      test("in a browser new to the provider, the response lands on the provider's button and signs no one in", async () => {
        const fixture = await samlFixture("idp-start-new", "jit_active");
        try {
          const person = directoryUser(`ada-${unique()}@${fixture.domain}`);
          const unsolicited = await postUnsolicited(
            acsUrlOf(fixture),
            unsolicitedResponse(fixture, entraAssertion(person)),
          );
          expect(unsolicited.status).toBe(302);
          // The launch link: the page shows the button, nothing starts.
          expect(unsolicited.location.href).toBe(
            ssoProviderUrls.launchUrlFor(fixture.provider.providerId),
          );
          expect(unsolicited.cookieHeader).not.toContain("sso_provider_start");
          expect(unsolicited.current).toBeNull();
          expect(await userByEmail(person.mail ?? "")).toBeNull();
          expect(await providerAccounts(fixture)).toEqual([]);

          // The button's sign-in completes and remembers the provider.
          const signedIn = await signInFromButton(fixture, person);
          expect(signedIn.crossSiteCookies).toContain("sso_provider_signed_in");
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("in a browser that signed in with the provider before, the sign-in starts at once and completes", async () => {
        const fixture = await samlFixture("idp-start", "jit_active");
        try {
          const person = directoryUser(`ada-${unique()}@${fixture.domain}`);
          const before = await signInFromButton(fixture, person);
          const sessionsBefore = await rootDb
            .select({ id: session.id })
            .from(session)
            .where(eq(session.ssoProviderId, fixture.provider.id));

          const unsolicited = await postUnsolicited(
            acsUrlOf(fixture),
            unsolicitedResponse(fixture, entraAssertion(person)),
            jarOf(before.crossSiteCookies),
          );
          expect(unsolicited.status).toBe(302);
          expect(unsolicited.location.href).toBe(
            ssoProviderStartUrl({
              origin: env.FRONTEND_URL,
              providerId: fixture.provider.providerId,
            }).href,
          );
          // The unsolicited assertion itself signed no one in.
          expect(unsolicited.current).toBeNull();
          expect(
            await rootDb
              .select({ id: session.id })
              .from(session)
              .where(eq(session.ssoProviderId, fixture.provider.id)),
          ).toEqual(sessionsBefore);

          // The page starts the provider's sign-in without a click.
          const browser = jarOf(
            before.crossSiteCookies,
            unsolicited.cookieHeader,
          );
          const started = await startSamlSignIn(fixture, SIGN_IN_PAGE_RETURN, {
            cookieHeader: browser,
            providerStart: true,
          });
          const signedIn = await postToAcs(fixture, {
            samlResponse: respondTo(fixture, started, entraAssertion(person)),
            relayState: started.relayState,
            cookieHeader: jarOf(browser, started.cookieHeader),
            address: started.address,
          });
          expect(signedIn.location.searchParams.get("error")).toBeNull();
          expect(signedIn.current?.user.email).toBe(person.mail ?? "");
          expect(await providerAccounts(fixture)).toHaveLength(1);
          // The start marker is gone: the next click on the tile starts afresh.
          expect(
            signedIn.setCookies.some((cookie) =>
              /^(?:__Secure-)?[^=]*\.sso_provider_start=;/u.test(cookie),
            ),
          ).toBe(true);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a second unsolicited response shows the message instead of starting again", async () => {
        const fixture = await samlFixture("idp-start-loop", "jit_active");
        try {
          const person = directoryUser(`ada-${unique()}@${fixture.domain}`);
          const before = await signInFromButton(fixture, person);
          const first = await postUnsolicited(
            acsUrlOf(fixture),
            unsolicitedResponse(fixture, entraAssertion(person)),
            jarOf(before.crossSiteCookies),
          );
          expect(first.location.searchParams.get("ssoStart")).toBe("provider");
          const second = await postUnsolicited(
            acsUrlOf(fixture),
            unsolicitedResponse(fixture, entraAssertion(person)),
            jarOf(before.crossSiteCookies, first.cookieHeader),
          );
          expect(second.status).toBe(302);
          expect(second.location.origin).toBe(new URL(env.FRONTEND_URL).origin);
          expect(second.location.pathname).toBe("/auth");
          expect(Object.fromEntries(second.location.searchParams)).toEqual({
            sso: fixture.provider.providerId,
            error: "sso_browser_mismatch",
          });
          expect(second.current).toBeNull();
          expect(await providerAccounts(fixture)).toHaveLength(1);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a sign-in the page starts on its own is refused outside the browser that was sent back", async () => {
        const fixture = await samlFixture("idp-start-link", "jit_active");
        try {
          const refused = await sendAuthRequest(
            getAuth(),
            new Request(getAuthEndpointUrl("sign-in/sso"), {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: new URL(env.FRONTEND_URL).origin,
                [AUTH_CLIENT_ADDRESS_HEADER]: "203.0.113.77",
              },
              body: JSON.stringify({
                providerId: fixture.provider.providerId,
                providerType: "saml",
                ...SIGN_IN_PAGE_RETURN,
                [SSO_PROVIDER_START_FIELD]: true,
              }),
            }),
          );
          expect(refused.status).toBe(400);
          const body: unknown = await refused.json();
          expect(isRecord(body) ? body["code"] : undefined).toBe(
            SSO_PROVIDER_START_REFUSED_CODE,
          );
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a response the provider did not sign starts nothing", async () => {
        const fixture = await samlFixture("idp-start-forged", "jit_active");
        try {
          const forged = await postUnsolicited(
            acsUrlOf(fixture),
            unsolicitedResponse(
              fixture,
              entraSignIn(`ada-${unique()}@${fixture.domain}`),
              { foreignKey: true },
            ),
          );
          expect(forged.location.searchParams.get("ssoStart")).toBeNull();
          expect(forged.location.searchParams.get("error")).toBe(
            "sso_sign_in_failed",
          );
          expect(forged.cookieHeader).not.toContain("sso_provider_start");
          expect(forged.current).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a response for a provider that does not exist keeps the existing error", async () => {
        const fixture = await samlFixture("idp-start-unknown", "jit_active");
        try {
          const missing = await postUnsolicited(
            ssoProviderUrls.acsUrlFor(`sso_missing_${unique()}`),
            unsolicitedResponse(
              fixture,
              entraSignIn(`ada-${unique()}@${fixture.domain}`),
            ),
          );
          expect(missing.location.pathname).toBe("/auth");
          expect(Object.fromEntries(missing.location.searchParams)).toEqual({
            error: "sso_browser_mismatch",
          });
          expect(missing.cookieHeader).not.toContain("sso_provider_start");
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
          const refused = await signInWithSaml(fixture, entraSignIn(email), {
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
          const refused = await signInWithSaml(fixture, entraSignIn(email), {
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
          const refused = await signInWithSaml(fixture, entraSignIn(email), {
            expiredFor: 600,
          });
          expect(refused.location.searchParams.get("error")).not.toBeNull();
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      // Without a mail claim the plugin falls back to the Name ID, which is
      // no address: the sign-in is refused, never keyed on a made-up email.
      test("an Entra ID user without a mailbox", async () => {
        const fixture = await samlFixture("no-mail", "jit_active");
        try {
          const refused = await signInWithSaml(
            fixture,
            entraAssertion(
              directoryUser(`ada-${unique()}@${fixture.domain}`, {
                mail: null,
              }),
            ),
          );
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_email_unverified",
          );
          expect(refused.current).toBeNull();
          expect(
            await rootDb
              .select({ id: account.id })
              .from(account)
              .where(eq(account.providerId, fixture.provider.providerId)),
          ).toEqual([]);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("an address outside the provider's domains", async () => {
        const fixture = await samlFixture("outside", "jit_active");
        try {
          const email = `ada-${unique()}@elsewhere-${unique()}.example.test`;
          const refused = await signInWithSaml(fixture, entraSignIn(email));
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_email_domain_not_allowed",
          );
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("a new SSO account follows the organization's verified domains", async () => {
        const fixture = await samlFixture("follow", "jit_active");
        try {
          const known = entraSignIn(`known-${unique()}@${fixture.domain}`);
          const first = await signInWithSaml(fixture, known);
          const knownId = first.current?.user.id ?? panic("no session");
          await rootDb
            .delete(organizationSsoDomain)
            .where(
              eq(organizationSsoDomain.organizationId, fixture.organizationId),
            );

          const email = `ada-${unique()}@${fixture.domain}`;
          const newcomer = entraSignIn(email);
          const refused = await signInWithSaml(fixture, newcomer);
          expect(refused.location.searchParams.get("error")).toBe(
            "sso_email_domain_not_allowed",
          );
          expect(refused.current).toBeNull();
          expect(await userByEmail(email)).toBeNull();
          // People already bound to the provider keep signing in.
          expect((await signInWithSaml(fixture, known)).current?.user.id).toBe(
            knownId,
          );

          await holdVerifiedDomain(
            rootDb,
            fixture.organizationId,
            fixture.domain,
          );
          const admitted = await signInWithSaml(fixture, newcomer);
          expect(admitted.current?.user.email).toBe(email);
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });

      test("an address that already has an account is not linked", async () => {
        const fixture = await samlFixture("existing", "jit_active");
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const existing = await signInHuman(email);
          const refused = await signInWithSaml(fixture, entraSignIn(email));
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
              entraSignIn(email),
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
          const person = directoryUser(`ada-${unique()}@${fixture.domain}`);
          const first = await signInWithSaml(fixture, entraAssertion(person));
          const authorization = await startSignedOutMcpAuthorization(
            fixture.provider.providerId,
          );
          const signedIn = await signInWithSaml(
            fixture,
            entraAssertion(person),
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
            entraSignIn(`ada-${unique()}@elsewhere-${unique()}.example.test`),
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
            entraSignIn(`ada-${unique()}@${fixture.domain}`),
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
