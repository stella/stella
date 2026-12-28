import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { PublicSsoProviderOption } from "@stll/api-contract/sso";
import { createTestClock } from "@stll/test-kit";

import {
  account,
  member,
  organization,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { OidcDiscovery } from "@/api/lib/auth/sso-discovery";
import {
  createOrganizationOidcProvider,
  createOrganizationSamlProvider,
  createOrganizationSsoDomain,
  deleteOrganizationSsoDomain,
  deleteOrganizationSsoProvider,
  discoverSsoProviderById,
  discoverVerifiedSsoProvidersByDomain,
  listOrganizationSsoProvidersForMember,
  readOrganizationSsoSettings,
  recordOrganizationSsoDomainCheck,
  updateOrganizationSsoRequirement,
} from "@/api/lib/db/sso-management";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const urls = {
  callbackUrlFor: (providerId: string) =>
    `https://app.example.com/api/auth/sso/callback/${providerId}`,
  acsUrlFor: (providerId: string) =>
    `https://app.example.com/api/auth/sso/saml2/sp/acs/${providerId}`,
  spMetadataUrlFor: (providerId: string) =>
    `https://app.example.com/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`,
  launchUrlFor: (providerId: string) =>
    `https://app.example.com/auth?sso=${providerId}`,
};

/** A discovery result for an identity provider at `issuer`. */
const discoveryOf = (issuer: string): OidcDiscovery => ({
  issuer,
  discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
  authorizationEndpoint: `${issuer}/authorize`,
  tokenEndpoint: `${issuer}/token`,
  jwksUri: `${issuer}/jwks`,
  tokenEndpointAuthentication: "client_secret_basic",
});

/** The OIDC configuration stored for a provider row, unsealed. */
const storedOidcConfig = async (id: string): Promise<unknown> => {
  const [row] = await testDb
    .select({ oidcConfig: ssoProvider.oidcConfig })
    .from(ssoProvider)
    .where(eq(ssoProvider.id, id));
  return JSON.parse(row?.oidcConfig ?? "null");
};

const clock = createTestClock({
  start: Date.parse("2026-11-23T12:00:00.000Z"),
});
const unique = (prefix: string) =>
  `${prefix}-${Bun.randomUUIDv7().replaceAll("-", "").slice(-10)}`;

/** An audit recorder that keeps what it is given. */
const auditTrail = () => {
  const events: AuditEvent[] = [];
  const recordAuditEvent: AuditRecorder = async (_tx, event) => {
    events.push(...(Array.isArray(event) ? event : [event]));
    await Promise.resolve();
  };
  return { events, recordAuditEvent };
};

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const insertUser = async (email: string) => {
  const id = unique("user");
  await testDb.insert(user).values({
    id,
    name: "Test Admin",
    email,
    emailVerified: true,
  });
  return brandPersistedUserId(id);
};

const insertOrg = async (name: string) => {
  const id = unique("org");
  await testDb.insert(organization).values({
    id,
    name,
    slug: id,
    createdAt: new Date(clock.now()),
  });
  const orgId = brandPersistedOrganizationId(id);
  await testDb.insert(organizationAccessStates).values({
    organizationId: orgId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  return orgId;
};

const insertMember = async (
  organizationId: string,
  userId: string,
  role: "owner" | "admin" | "member" = "owner",
) => {
  await testDb.insert(member).values({
    id: unique("mem"),
    organizationId,
    userId,
    role,
    createdAt: new Date(clock.now()),
  });
};

describe("sso-management", () => {
  test("manages OIDC providers, enforces domain verification and policy invariants, and strips clientSecret on read", async () => {
    const adminId = await insertUser(
      `${unique("admin")}@northwind.example.com`,
    );
    const orgId = await insertOrg("Northwind");
    await insertMember(orgId, adminId, "owner");

    // Cannot require SSO before configuring a provider.
    const requireBeforeProvider = await updateOrganizationSsoRequirement(
      testDb,
      {
        organizationId: orgId,
        requirement: "required",
        recordAuditEvent: auditTrail().recordAuditEvent,
      },
    );
    expect(requireBeforeProvider.isErr()).toBe(true);
    if (requireBeforeProvider.isErr()) {
      expect(requireBeforeProvider.error.reason).toBe("sso_provider_required");
    }

    // Unverified domains are rejected before persisting a provider.
    const rejectedUnverified = await createOrganizationOidcProvider(testDb, {
      organizationId: orgId,
      userId: adminId,
      displayName: "Okta Unverified",
      discovery: discoveryOf("https://northwind.okta.com"),
      clientId: "okta-client-1",
      clientSecret: "super-secret-value",
      domains: ["northwind.example.com"],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(rejectedUnverified.isErr()).toBe(true);

    // Verify domain ownership via DNS TXT claim first.
    const claim = await createOrganizationSsoDomain(testDb, {
      organizationId: orgId,
      createdBy: adminId,
      domain: "northwind.example.com",
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(claim.isOk()).toBe(true);
    if (claim.isOk()) {
      expect(claim.value.txtHost).toBe(
        "_stella-verification.northwind.example.com",
      );
      const checked = await recordOrganizationSsoDomainCheck(testDb, {
        organizationId: orgId,
        domainId: claim.value.id,
        verified: true,
        checkedAt: new Date(clock.now()),
        recordAuditEvent: auditTrail().recordAuditEvent,
      });
      expect(checked.isOk()).toBe(true);
    }

    // Now creating the OIDC provider succeeds.
    const created = await createOrganizationOidcProvider(testDb, {
      organizationId: orgId,
      userId: adminId,
      displayName: "Okta Prod",
      discovery: discoveryOf("https://northwind.okta.com"),
      clientId: "okta-client-1",
      clientSecret: "super-secret-value",
      domains: ["northwind.example.com"],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(created.isOk()).toBe(true);
    if (!created.isOk()) {
      return;
    }

    expect(created.value.providerId).toMatch(/^sso_okta-prod_/u);
    // Stored with its discovered endpoints, without a user-info endpoint or
    // a claim mapping: the plugin reads the ID token's own email_verified.
    const config = await storedOidcConfig(created.value.id);
    expect(config).toMatchObject({
      issuer: "https://northwind.okta.com",
      authorizationEndpoint: "https://northwind.okta.com/authorize",
      tokenEndpoint: "https://northwind.okta.com/token",
      jwksEndpoint: "https://northwind.okta.com/jwks",
      tokenEndpointAuthentication: "client_secret_basic",
    });
    expect(config).not.toHaveProperty("userInfoEndpoint");
    expect(config).not.toHaveProperty("mapping");
    expect(created.value.hasClientSecret).toBe(true);
    expect(JSON.stringify(created.value)).not.toContain("super-secret-value");

    // Cannot require SSO while an existing member has no bound SSO account.
    const blockedUnbound = await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "required",
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(blockedUnbound.isErr()).toBe(true);
    if (blockedUnbound.isErr()) {
      expect(blockedUnbound.error.reason).toBe("sso_members_not_signed_in");
    }
    const beforeBinding = await readOrganizationSsoSettings(
      testDb,
      orgId,
      urls,
    );
    expect(beforeBinding.membersWithoutSsoCount).toBe(1);

    // Bind the existing member to the SSO provider -> now required succeeds.
    await testDb.insert(account).values({
      id: unique("acct"),
      accountId: `sub-${adminId}`,
      providerId: created.value.providerId,
      userId: adminId,
      ssoProviderId: created.value.id,
      createdAt: new Date(clock.now()),
      updatedAt: new Date(clock.now()),
    });

    const required = await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "required",
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(required.isOk()).toBe(true);

    // Deleting the last provider while required is refused.
    const deleteWhileRequired = await deleteOrganizationSsoProvider(testDb, {
      organizationId: orgId,
      providerId: created.value.providerId,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(deleteWhileRequired.isErr()).toBe(true);
    if (deleteWhileRequired.isErr()) {
      expect(deleteWhileRequired.error.reason).toBe(
        "last_provider_while_required",
      );
    }

    // Read settings returns masked summary and member listing works only for members.
    const settings = await readOrganizationSsoSettings(testDb, orgId, urls);
    expect(settings.requirement).toBe("required");
    expect(settings.membersWithoutSsoCount).toBe(0);
    expect(settings.providers).toHaveLength(1);
    expect(JSON.stringify(settings)).not.toContain("super-secret-value");

    const memberProviders = await listOrganizationSsoProvidersForMember(
      testDb,
      {
        organizationId: orgId,
        userId: adminId,
      },
    );
    expect(memberProviders).toHaveLength(1);

    const outsiderId = await insertUser(`${unique("out")}@other.example.com`);
    const outsiderProviders = await listOrganizationSsoProvidersForMember(
      testDb,
      {
        organizationId: orgId,
        userId: outsiderId,
      },
    );
    expect(outsiderProviders).toEqual([]);

    // Switch back to optional and delete.
    await updateOrganizationSsoRequirement(testDb, {
      organizationId: orgId,
      requirement: "optional",
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    const deleted = await deleteOrganizationSsoProvider(testDb, {
      organizationId: orgId,
      providerId: created.value.providerId,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(deleted.isOk()).toBe(true);
  });

  test("only discovers verified domains and prevents cross-org domain hijacking", async () => {
    const adminA = await insertUser(`${unique("a")}@firm-a.example.com`);
    const adminB = await insertUser(`${unique("b")}@firm-b.example.com`);
    const orgA = await insertOrg("Firm A");
    const orgB = await insertOrg("Firm B");
    const domain = `${unique("corp")}.example.com`;

    // Domain is pending -> not discoverable and cannot be bound yet.
    const claimA = await createOrganizationSsoDomain(testDb, {
      organizationId: orgA,
      createdBy: adminA,
      domain,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(claimA.isOk()).toBe(true);
    if (!claimA.isOk()) {
      return;
    }
    expect(await discoverVerifiedSsoProvidersByDomain(testDb, domain)).toEqual(
      [],
    );

    // Verify domain for org A -> now provider can bind it and discovery returns it.
    const verifiedA = await recordOrganizationSsoDomainCheck(testDb, {
      organizationId: orgA,
      domainId: claimA.value.id,
      verified: true,
      checkedAt: new Date(clock.now()),
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(verifiedA.isOk()).toBe(true);

    const provA = await createOrganizationOidcProvider(testDb, {
      organizationId: orgA,
      userId: adminA,
      displayName: "Firm A Entra",
      discovery: {
        ...discoveryOf(
          "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000000e/v2.0",
        ),
        claimMapping: { emailVerified: "xms_edov" },
      },
      clientId: "entra-client-a",
      clientSecret: "entra-secret-a",
      domains: [domain],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(provA.isOk()).toBe(true);
    if (!provA.isOk()) {
      return;
    }
    // The claim mapping discovery chose is stored for the plugin.
    expect(await storedOidcConfig(provA.value.id)).toMatchObject({
      mapping: { emailVerified: "xms_edov" },
    });

    const discovered = await discoverVerifiedSsoProvidersByDomain(
      testDb,
      domain,
    );
    expect(discovered).toHaveLength(1);
    expect(discovered.at(0)?.providerId).toBe(provA.value.providerId);

    const byId = await discoverSsoProviderById(testDb, provA.value.providerId);
    expect(byId.at(0)?.providerId).toBe(provA.value.providerId);

    // Org B cannot verify/hijack a domain already verified by Org A.
    const claimB = await createOrganizationSsoDomain(testDb, {
      organizationId: orgB,
      createdBy: adminB,
      domain,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(claimB.isOk()).toBe(true);
    if (claimB.isOk()) {
      const hijack = await recordOrganizationSsoDomainCheck(testDb, {
        organizationId: orgB,
        domainId: claimB.value.id,
        verified: true,
        checkedAt: new Date(clock.now()),
        recordAuditEvent: auditTrail().recordAuditEvent,
      });
      expect(hijack.isErr()).toBe(true);
      if (hijack.isErr()) {
        expect(hijack.error.reason).toBe("domain_verified_elsewhere");
      }
    }

    // Deleting domain removes it from discovery.
    const removed = await deleteOrganizationSsoDomain(testDb, {
      organizationId: orgA,
      domainId: claimA.value.id,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(removed.isOk()).toBe(true);
    expect(await discoverVerifiedSsoProvidersByDomain(testDb, domain)).toEqual(
      [],
    );
  });

  test("creates and discovers hardened SAML 2.0 providers with verified domains, ACS, and SP metadata URLs", async () => {
    const adminId = await insertUser(`${unique("saml")}@saml.example.com`);
    const orgId = await insertOrg("SAML Org");
    const domain = `${unique("saml-dom")}.example.com`;
    const sampleCert =
      "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----";

    // Unverified domain is rejected for SAML too.
    const unverified = await createOrganizationSamlProvider(testDb, {
      organizationId: orgId,
      userId: adminId,
      displayName: "Okta SAML Unverified",
      issuer: "https://idp.saml.example.com/entity",
      entryPoint: "https://idp.saml.example.com/sso/saml",
      cert: sampleCert,
      domains: [domain],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(unverified.isErr()).toBe(true);

    const claim = await createOrganizationSsoDomain(testDb, {
      organizationId: orgId,
      createdBy: adminId,
      domain,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(claim.isOk()).toBe(true);
    if (claim.isOk()) {
      await recordOrganizationSsoDomainCheck(testDb, {
        organizationId: orgId,
        domainId: claim.value.id,
        verified: true,
        checkedAt: new Date(clock.now()),
        recordAuditEvent: auditTrail().recordAuditEvent,
      });
    }

    const created = await createOrganizationSamlProvider(testDb, {
      organizationId: orgId,
      userId: adminId,
      displayName: "Okta SAML",
      issuer: "https://idp.saml.example.com/entity",
      entryPoint: "https://idp.saml.example.com/sso/saml",
      cert: sampleCert,
      domains: [domain],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(created.isOk()).toBe(true);
    if (!created.isOk()) {
      return;
    }
    expect(created.value.protocol).toBe("saml");
    expect(created.value.acsUrl).toContain("/api/auth/sso/saml2/sp/acs/");
    expect(created.value.spMetadataUrl).toContain(
      "/api/auth/sso/saml2/sp/metadata",
    );

    const discovered = await discoverVerifiedSsoProvidersByDomain(
      testDb,
      domain,
    );
    expect(discovered).toHaveLength(1);
    expect(discovered.at(0)?.protocol).toBe("saml");
  });

  /** An organization with verified domains, and the connection it saves. */
  const samlConnectionOf = async (providerId: string) => {
    const userId = await insertUser(`${unique("saml")}@saml.example.com`);
    const organizationId = await insertOrg("SAML Org");
    const domains = [
      `${unique("first")}.example.com`,
      `${unique("second")}.example.com`,
    ];
    for (const domain of domains) {
      const claim = (
        await createOrganizationSsoDomain(testDb, {
          organizationId,
          createdBy: userId,
          domain,
          recordAuditEvent: auditTrail().recordAuditEvent,
        })
      ).unwrap();
      (
        await recordOrganizationSsoDomainCheck(testDb, {
          organizationId,
          domainId: claim.id,
          verified: true,
          checkedAt: new Date(clock.now()),
          recordAuditEvent: auditTrail().recordAuditEvent,
        })
      ).unwrap();
    }
    const trail = auditTrail();
    return {
      events: trail.events,
      connection: {
        organizationId,
        userId,
        providerId,
        displayName: "Example identity provider",
        issuer: "https://idp.example.com/entity",
        entryPoint: "https://idp.example.com/sso/saml",
        cert: "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----",
        domains,
        urls,
        recordAuditEvent: trail.recordAuditEvent,
      },
    };
  };

  const storedConnections = async (providerId: string) =>
    await testDb
      .select()
      .from(ssoProvider)
      .where(eq(ssoProvider.providerId, providerId));

  test("a repeated save of a SAML connection answers with the stored one", async () => {
    const providerId = `sso_saml_${unique("repeat")}`;
    const { connection, events } = await samlConnectionOf(providerId);
    const first = (
      await createOrganizationSamlProvider(testDb, connection)
    ).unwrap();
    const before = await storedConnections(providerId);

    const repeated = (
      await createOrganizationSamlProvider(testDb, connection)
    ).unwrap();

    expect(repeated).toEqual(first);
    expect(await storedConnections(providerId)).toEqual(before);
    expect(before).toHaveLength(1);
    expect(events.map(({ resourceId }) => resourceId)).toEqual([first.id]);
  });

  test("a taken connection ID refuses other values and other organizations alike", async () => {
    const providerId = `sso_saml_${unique("taken")}`;
    const { connection, events } = await samlConnectionOf(providerId);
    (await createOrganizationSamlProvider(testDb, connection)).unwrap();
    const before = await storedConnections(providerId);
    const other = await samlConnectionOf(providerId);

    const otherValues = [
      { displayName: "Another name" },
      { issuer: "https://other.example.com/entity" },
      { entryPoint: "https://idp.example.com/sso/other" },
      { cert: connection.cert.replace("MIIB", "MIIC") },
      { domains: connection.domains.slice(0, 1) },
    ];
    const refusals = await Promise.all([
      ...otherValues.map(
        async (changed) =>
          await createOrganizationSamlProvider(testDb, {
            ...connection,
            ...changed,
          }),
      ),
      createOrganizationSamlProvider(testDb, other.connection),
    ]);

    const answers = refusals.map((refusal) =>
      refusal.isErr()
        ? { reason: refusal.error.reason, message: refusal.error.message }
        : refusal.value.id,
    );
    expect(answers).toEqual(
      answers.map(() => ({
        reason: "provider_already_exists",
        message: "A sign-in connection with this ID already exists",
      })),
    );
    expect(await storedConnections(providerId)).toEqual(before);
    expect(events).toHaveLength(1);
    expect(other.events).toHaveLength(0);
  });

  test("a repeated save needs its domains verified before any answer", async () => {
    const providerId = `sso_saml_${unique("domains")}`;
    const { connection } = await samlConnectionOf(providerId);
    (await createOrganizationSamlProvider(testDb, connection)).unwrap();

    const refused = await createOrganizationSamlProvider(testDb, {
      ...connection,
      domains: ["unverified.example.com"],
    });

    expect(refused.isErr() && refused.error.reason).toBe("invalid_config");
  });

  test("discovery names the organization and its provider kind only once a domain is verified", async () => {
    const adminId = await insertUser(`${unique("brand")}@brand.example.com`);
    const orgId = await insertOrg("Brand Org");
    const logo = "data:image/png;base64,iVBORw0KGgo=";
    await testDb
      .update(organization)
      .set({ logo })
      .where(eq(organization.id, orgId));
    await insertMember(orgId, adminId);
    const domain = `${unique("brand-dom")}.example.com`;
    const claim = await createOrganizationSsoDomain(testDb, {
      organizationId: orgId,
      createdBy: adminId,
      domain,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    if (!claim.isOk()) {
      throw claim.error;
    }
    const verified = await recordOrganizationSsoDomainCheck(testDb, {
      organizationId: orgId,
      domainId: claim.value.id,
      verified: true,
      checkedAt: new Date(clock.now()),
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(verified.isOk()).toBe(true);
    const provider = await createOrganizationOidcProvider(testDb, {
      organizationId: orgId,
      userId: adminId,
      displayName: "Brand Entra",
      discovery: discoveryOf(
        "https://login.microsoftonline.com/tenant-brand/v2.0",
      ),
      clientId: "brand-client",
      clientSecret: "brand-secret",
      domains: [domain],
      urls,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    if (!provider.isOk()) {
      throw provider.error;
    }
    const expected: PublicSsoProviderOption = {
      providerId: provider.value.providerId,
      displayName: "Brand Entra",
      protocol: "oidc",
      brand: "microsoft",
      organizationName: "Brand Org",
      organizationLogo: logo,
    };

    expect(await discoverVerifiedSsoProvidersByDomain(testDb, domain)).toEqual([
      expected,
    ]);
    expect(
      await discoverSsoProviderById(testDb, provider.value.providerId),
    ).toEqual([expected]);
    expect(
      await listOrganizationSsoProvidersForMember(testDb, {
        organizationId: orgId,
        userId: adminId,
      }),
    ).toEqual([expected]);

    // A logo stored outside the raster upload rules never reaches the page.
    await testDb
      .update(organization)
      .set({ logo: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" })
      .where(eq(organization.id, orgId));
    expect(
      await discoverSsoProviderById(testDb, provider.value.providerId),
    ).toEqual([{ ...expected, organizationLogo: null }]);

    // Without a verified domain the provider link stays usable but anonymous.
    const removed = await deleteOrganizationSsoDomain(testDb, {
      organizationId: orgId,
      domainId: claim.value.id,
      recordAuditEvent: auditTrail().recordAuditEvent,
    });
    expect(removed.isOk()).toBe(true);
    expect(
      await discoverSsoProviderById(testDb, provider.value.providerId),
    ).toEqual([
      { ...expected, organizationName: null, organizationLogo: null },
    ]);
  });
});
