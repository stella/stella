import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import type { OrganizationSsoProvisioningMode } from "@stll/api-contract/sso";

import {
  member,
  organizationSsoDomain,
  organizationSsoPendingMember,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import { createOrgOidcProvider, rootDb } from "@/api/db/root";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import { probeOidcDiscovery } from "@/api/lib/auth/sso-discovery";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  CLIENT_ID,
  createIdentityProvider,
  createOrganization,
  IDP_ORIGIN,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { IdentityProvider } from "@/api/tests/helpers/sso-identity-provider";

// timeout: each test signs an owner in by email code and drives an SSO
// sign-in through the real auth stack against Postgres.
setDefaultTimeout(120_000);

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** When the fixture domain passed its DNS check; any past instant. */
const DOMAIN_VERIFIED_AT = new Date("2026-01-01T00:00:00.000Z");

/**
 * The settings handler's discovery probe, its outbound fetch answered by
 * the in-process identity provider instead of the network.
 */
const discover = async (idp: IdentityProvider) =>
  (
    await probeOidcDiscovery({
      issuer: IDP_ORIGIN,
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async ({ url }) => {
        const response = await idp.handle(new URL(url), new URLSearchParams());
        return Result.ok({
          status: response.status,
          ok: response.ok,
          headers: response.headers,
          body: await response.arrayBuffer(),
        });
      },
    })
  ).unwrap();

/**
 * An organization with a DNS-verified domain and an OIDC provider created
 * the way the settings handler creates one: discovery probe, then the
 * provider stored from what it found.
 */
const oidcFixture = async (
  name: string,
  provisioningMode: OrganizationSsoProvisioningMode,
) => {
  const owner = await signInHuman(`oidc-${name}-owner-${unique()}@stella.dev`);
  const organization = await createOrganization(owner, `oidc-${name}`);
  const organizationId = brandPersistedOrganizationId(organization.id);
  const domain = `oidc-${name}-${unique()}.example.test`;
  await rootDb.insert(organizationSsoDomain).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `fixture-${unique()}`,
    verifiedAt: DOMAIN_VERIFIED_AT,
    createdBy: owner.userId,
  });
  const idp = await createIdentityProvider();
  const discovery = await discover(idp);
  const provider = (
    await createOrgOidcProvider({
      organizationId,
      userId: owner.userId,
      displayName: "Microsoft Entra ID",
      discovery,
      clientId: CLIENT_ID,
      clientSecret: "fixture-client-secret",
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

if (!runPostgres || !process.env["DATABASE_URL"]) {
  describe.skip("organization OIDC sign-in through a settings-created provider (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("organization OIDC sign-in through a settings-created provider (postgres)", () => {
    const modes: {
      mode: OrganizationSsoProvisioningMode;
      expected: Awaited<ReturnType<typeof membershipOf>>;
    }[] = [
      {
        mode: "jit_active",
        expected: { members: [{ role: "member" }], pending: [] },
      },
      {
        mode: "admin_approval",
        expected: { members: [], pending: [{ status: "pending" }] },
      },
      { mode: "invite_only", expected: { members: [], pending: [] } },
    ];
    test("the provider is stored with the endpoints its discovery document names", async () => {
      const fixture = await oidcFixture("stored", "jit_active");
      try {
        const [row] = await rootDb
          .select({ oidcConfig: ssoProvider.oidcConfig })
          .from(ssoProvider)
          .where(eq(ssoProvider.id, fixture.provider.id));
        const config: unknown = JSON.parse(
          row?.oidcConfig ?? panic("the provider row has no OIDC config"),
        );
        expect(isRecord(config) ? config : {}).toMatchObject({
          issuer: IDP_ORIGIN,
          authorizationEndpoint: `${IDP_ORIGIN}/authorize`,
          tokenEndpoint: `${IDP_ORIGIN}/token`,
          jwksEndpoint: `${IDP_ORIGIN}/jwks`,
        });
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    for (const { mode, expected } of modes) {
      test(`${mode}: a new identity signs in with a verified ID token email`, async () => {
        const fixture = await oidcFixture(mode.replaceAll("_", "-"), mode);
        try {
          const email = `ada-${unique()}@${fixture.domain}`;
          const signedIn = await signInWithSso(
            fixture.idp,
            fixture.provider.providerId,
            verifiedClaims(`subject-${unique()}`, email),
          );
          expect(signedIn.location.searchParams.get("error")).toBeNull();
          expect(signedIn.email).toBe(email);
          const userId =
            signedIn.userId ?? panic("the sign-in kept no session");
          expect(
            await rootDb
              .select({ emailVerified: user.emailVerified })
              .from(user)
              .where(eq(user.id, userId)),
          ).toEqual([{ emailVerified: true }]);
          expect(await membershipOf(fixture.organizationId, userId)).toEqual(
            expected,
          );
        } finally {
          await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
        }
      });
    }
  });
}
