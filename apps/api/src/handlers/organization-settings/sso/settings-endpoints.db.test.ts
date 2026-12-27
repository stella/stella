import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { Resolver } from "node:dns/promises";
import * as v from "valibot";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";
import {
  createOrganizationScimTokenResponseSchema,
  organizationSsoSettingsResponseSchema,
} from "@stll/api-contract/sso";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import {
  account,
  member,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationSsoPolicy,
  scimManagedConnection,
  scimManagedCredential,
  scimUser,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  auditLogs,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  userProfessionalUseAcceptances,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createOrganizationScimToken } from "@/api/lib/auth/scim-management";
import { scimCredentialHashSecret } from "@/api/lib/auth/signing-keys";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";
import { apiApp } from "@/api/server";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { createSamlIdentityProvider } from "@/api/tests/helpers/saml-identity-provider";
import { scimClient, userResource } from "@/api/tests/helpers/scim-directory";
import {
  CLIENT_ID,
  createIdentityProvider,
  createOrganization,
  IDP_ORIGIN,
  registerProvider,
  setSsoRequirement,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every test signs people in by email code and calls the served API
// on an in-process database.
setDefaultTimeout(120_000);

const CLIENT_SECRET = "fixture-client-secret";
const CERTIFICATE =
  "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----";
const samlMetadata = (
  certificate: string,
) => `<EntityDescriptor entityID="${IDP_ORIGIN}/entity" xmlns="urn:oasis:names:tc:SAML:2.0:metadata">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${certificate}</X509Certificate></X509Data></KeyInfo>
    </KeyDescriptor>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${IDP_ORIGIN}/sso/saml" />
  </IDPSSODescriptor>
</EntityDescriptor>`;
const SEEDED_AT = new Date("2026-01-05T09:00:00.000Z");
/** An identity provider host nothing answers at. */
const SILENT_ISSUER = "https://silent.sso-fixture.test";

let db: TestDatabase;
const api = serveForTest(apiApp);

/**
 * The DNS zone the verification lookup reads; any other name is unknown.
 * Every test publishes under its own domain.
 */
const zone = new Map<string, string[][] | "server-failure">();
const dnsError = (code: string) =>
  Object.assign(new TypeError(`queryTxt ${code}`), { code });
const identityProvider = await createIdentityProvider();

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
beforeEach(() => {
  spyOn(Resolver.prototype, "resolveTxt").mockImplementation(async (host) => {
    const answer = zone.get(host);
    if (answer === undefined) {
      return await Promise.reject(dnsError("ENOTFOUND"));
    }
    return answer === "server-failure"
      ? await Promise.reject(dnsError("ESERVFAIL"))
      : answer;
  });
  spyOn(outboundRequests, "bytes").mockImplementation(async ({ url }) => {
    const target = new URL(url);
    if (target.origin !== IDP_ORIGIN) {
      return Result.err(
        new SafeOutboundFetchError({ message: "The host does not answer" }),
      );
    }
    const response = await identityProvider.handle(
      target,
      new URLSearchParams(),
    );
    return Result.ok({
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      body: await response.arrayBuffer(),
    });
  });
});
afterEach(() => {
  mock.restore();
});
afterAll(async () => {
  await api.stop();
  await releaseAgentAuthTestDb();
});

type Firm = {
  organizationId: SafeId<"organization">;
  owner: HumanBrowser;
  /** A domain the firm proved it owns. */
  domain: string;
};

const seedDomain = async (
  organizationId: string,
  domain: string,
  verifiedAt: Date | null,
) => {
  const row = {
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `stella-sso-verify=${unique()}`,
    verifiedAt,
  };
  await db.insert(organizationSsoDomain).values(row);
  return row;
};

const twoVerifiedDomains = async (firm: Firm): Promise<string[]> => {
  const { domain } = await seedDomain(
    firm.organizationId,
    `pobocka-${unique()}.test`,
    SEEDED_AT,
  );
  return [firm.domain, domain];
};

const createFirm = async (): Promise<Firm> => {
  const owner = await signInHuman(`partner-${unique()}@stella.dev`);
  const organizationId = brandPersistedOrganizationId(
    (await createOrganization(owner, "firm")).id,
  );
  await owner.setActiveOrganization(organizationId);
  const domain = `kancelar-${unique()}.test`;
  await seedDomain(organizationId, domain, SEEDED_AT);
  return { organizationId, owner, domain };
};

const addToFirm = async (
  { organizationId }: Firm,
  browser: HumanBrowser,
  role: "admin" | "member",
) => {
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId: browser.userId,
    role,
    createdAt: SEEDED_AT,
  });
  await browser.setActiveOrganization(organizationId);
};

/** Someone in the firm with `role`, signed in and working in it. */
const colleague = async (
  firm: Firm,
  role: "owner" | "admin" | "member",
): Promise<HumanBrowser> => {
  if (role === "owner") {
    return firm.owner;
  }
  const browser = await signInHuman(`${role}-${unique()}@stella.dev`);
  await addToFirm(firm, browser, role);
  return browser;
};

/** An administrator whose session the firm's own identity provider created. */
const ssoAdministrator = async (
  firm: Firm,
  providerId: string,
): Promise<HumanBrowser> => {
  const browser = signedInBrowser(
    await signInWithSso(
      identityProvider,
      providerId,
      verifiedClaims(unique(), `spravce-${unique()}@${firm.domain}`),
    ),
  );
  await addToFirm(firm, browser, "admin");
  await db.insert(userProfessionalUseAcceptances).values({
    userId: browser.userId,
    statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
    termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
    source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
  });
  return browser;
};

/** A person whose first SSO sign-in left a request to join the firm. */
const seedRequestToJoin = async (
  firm: Firm,
  status: "pending" | "approved" | "rejected" = "pending",
) => {
  const userId = Bun.randomUUIDv7();
  const email = `koncipient-${unique()}@${firm.domain}`;
  await db.insert(user).values({
    id: userId,
    name: "Fixture Person",
    email,
    emailVerified: true,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
  });
  const id = Bun.randomUUIDv7();
  await db.insert(organizationSsoPendingMember).values({
    id,
    organizationId: firm.organizationId,
    userId,
    email,
    reason: "admin_approval",
    status,
    reviewedBy: status === "pending" ? null : firm.owner.userId,
    reviewedAt: status === "pending" ? null : SEEDED_AT,
  });
  return { id, userId };
};

const seedToken = async (firm: Firm) => {
  const created = await createOrganizationScimToken({
    organizationId: firm.organizationId,
    actorId: firm.owner.userId,
    recordAuditEvent: auditRecorderDouble(),
  });
  return created.unwrap();
};

/** What the sign-in settings endpoints write for one organization. */
const storedState = async ({ organizationId }: Firm) => ({
  members: await db
    .select({ userId: member.userId, role: member.role })
    .from(member)
    .where(eq(member.organizationId, organizationId))
    .orderBy(asc(member.userId)),
  requests: await db
    .select()
    .from(organizationSsoPendingMember)
    .where(eq(organizationSsoPendingMember.organizationId, organizationId))
    .orderBy(asc(organizationSsoPendingMember.id)),
  domains: await db
    .select()
    .from(organizationSsoDomain)
    .where(eq(organizationSsoDomain.organizationId, organizationId))
    .orderBy(asc(organizationSsoDomain.id)),
  providers: await db
    .select()
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, organizationId))
    .orderBy(asc(ssoProvider.id)),
  policy: await db
    .select()
    .from(organizationSsoPolicy)
    .where(eq(organizationSsoPolicy.organizationId, organizationId)),
  connections: await db
    .select()
    .from(scimManagedConnection)
    .where(eq(scimManagedConnection.provisioningDomainId, organizationId))
    .orderBy(asc(scimManagedConnection.id)),
  tokens: (
    await db
      .select({ token: scimManagedCredential })
      .from(scimManagedCredential)
      .innerJoin(
        scimManagedConnection,
        eq(scimManagedCredential.connectionRecordId, scimManagedConnection.id),
      )
      .where(eq(scimManagedConnection.provisioningDomainId, organizationId))
      .orderBy(asc(scimManagedCredential.id))
  ).map(({ token }) => token),
  audit: await db
    .select({
      id: auditLogs.id,
      userId: auditLogs.userId,
      action: auditLogs.action,
      resourceType: auditLogs.resourceType,
      resourceId: auditLogs.resourceId,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId))
    .orderBy(asc(auditLogs.id)),
});

type StoredState = Awaited<ReturnType<typeof storedState>>;

type SettingsRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

const send = async (
  browser: HumanBrowser,
  { method, path, body }: SettingsRequest,
) => {
  const headers = browser.headers();
  headers.set("origin", new URL(env.FRONTEND_URL).origin);
  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }
  const response = await api.fetch(
    new Request(`http://localhost/v1/organization-settings/sso/${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await response.text();
  return { status: response.status, text };
};

const refusalCode = (text: string): string =>
  v.parse(v.object({ code: v.string() }), JSON.parse(text)).code;

const answeredId = (answer: unknown): string =>
  v.parse(v.object({ id: v.string() }), answer).id;

const lifetimeInDays = (token: { createdAt: string; expiresAt: string }) =>
  Math.round(
    (new Date(token.expiresAt).getTime() -
      new Date(token.createdAt).getTime()) /
      86_400_000,
  );

type Outcome = {
  /** What the endpoint answers. */
  answer: unknown;
  /** The tables the request changes; every other table must stay the same. */
  stored: Partial<Record<Exclude<keyof StoredState, "audit">, unknown>>;
  audit: {
    action: string;
    resourceId: string;
    metadata: Record<string, unknown>;
  };
  /** Who joins by this request, and so starts with the starter skills. */
  joins?: string;
};

type Endpoint = {
  name: string;
  /**
   * Seeds what the request acts on, and states what an administrator's
   * request leaves behind.
   */
  prepare: (firm: Firm) => Promise<{
    request: SettingsRequest;
    outcome: (context: {
      actor: HumanBrowser;
      before: StoredState;
      after: StoredState;
      answer: unknown;
    }) => Outcome;
  }>;
  /**
   * What another organization's owner gets for the same request: a refusal
   * code where the request names something of this firm, `own` where it can
   * only ever act on the sender's organization.
   */
  outsider: { status: 400 | 404; code: string } | "own";
};

const oidcBody = (domains: string[], issuer: string = IDP_ORIGIN) => ({
  displayName: "Podnikové přihlášení",
  issuer,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  // Not the address the issuer implies, so the request's own is what counts.
  discoveryEndpoint: `${issuer}/.well-known/openid-configuration?appid=1`,
  scopes: ["openid", "email"],
  domains,
});

const samlBody = (domains: string[], providerId: string) => ({
  providerId,
  displayName: "Podnikové přihlášení",
  issuer: `${IDP_ORIGIN}/entity`,
  entryPoint: `${IDP_ORIGIN}/sso/saml`,
  cert: CERTIFICATE,
  domains,
});

/** The firm's requests with only `id` decided. */
const reviewed = (
  { requests }: StoredState,
  id: string,
  status: "approved" | "rejected",
  reviewer: HumanBrowser,
) => {
  expect(requests).toHaveLength(2);
  return requests.map((row) =>
    row.id === id
      ? {
          ...row,
          status,
          reviewedBy: reviewer.userId,
          reviewedAt: expect.any(Date),
          updatedAt: expect.any(Date),
        }
      : row,
  );
};

const ENDPOINTS: Endpoint[] = [
  {
    name: "approving a request to join",
    outsider: { status: 404, code: "pending_not_found" },
    prepare: async (firm) => {
      const { id, userId } = await seedRequestToJoin(firm);
      await seedRequestToJoin(firm);
      return {
        request: { method: "POST", path: `pending-members/${id}/approve` },
        outcome: ({ actor, before }) => ({
          answer: { approved: true, id },
          stored: {
            members: [...before.members, { userId, role: "member" }].toSorted(
              (a, b) => (a.userId < b.userId ? -1 : 1),
            ),
            requests: reviewed(before, id, "approved", actor),
          },
          audit: {
            action: "update",
            resourceId: id,
            metadata: {
              setting: "sso_pending_member",
              decision: "approved",
              userId,
            },
          },
          joins: userId,
        }),
      };
    },
  },
  {
    name: "rejecting a request to join",
    outsider: { status: 404, code: "pending_not_found" },
    prepare: async (firm) => {
      const { id, userId } = await seedRequestToJoin(firm);
      await seedRequestToJoin(firm);
      return {
        request: { method: "POST", path: `pending-members/${id}/reject` },
        outcome: ({ actor, before }) => ({
          answer: { rejected: true, id },
          stored: {
            requests: reviewed(before, id, "rejected", actor),
          },
          audit: {
            action: "update",
            resourceId: id,
            metadata: {
              setting: "sso_pending_member",
              decision: "rejected",
              userId,
            },
          },
        }),
      };
    },
  },
  {
    name: "listing a domain",
    outsider: "own",
    prepare: async () => {
      const domain = `pobocka-${unique()}.test`;
      return await Promise.resolve({
        request: {
          method: "POST",
          path: "domains",
          body: { domain: `${domain.toUpperCase()}.` },
        },
        outcome: ({ actor, before, after, answer }) => {
          const id = answeredId(answer);
          const token =
            after.domains.find((row) => row.id === id)?.verificationToken ??
            panic("the domain was not stored");
          expect(token).toMatch(/^stella-sso-verify=[\w-]{32}$/u);
          return {
            answer: expect.objectContaining({
              domain,
              status: "pending",
              txtHost: `_stella-verification.${domain}`,
              txtValue: token,
              verifiedAt: null,
            }),
            stored: {
              domains: [
                ...before.domains,
                expect.objectContaining({
                  id,
                  domain,
                  verifiedAt: null,
                  createdBy: actor.userId,
                }),
              ],
            },
            audit: {
              action: "create",
              resourceId: id,
              metadata: { setting: "sso_domain", domain },
            },
          };
        },
      });
    },
  },
  {
    name: "verifying a domain",
    outsider: { status: 404, code: "domain_not_found" },
    prepare: async (firm) => {
      const { id, domain, verificationToken } = await seedDomain(
        firm.organizationId,
        `pobocka-${unique()}.test`,
        null,
      );
      zone.set(`_stella-verification.${domain}`, [[verificationToken]]);
      return {
        request: { method: "POST", path: `domains/${id}/verify` },
        outcome: ({ before }) => ({
          answer: {
            verified: true,
            domain: expect.objectContaining({ id, domain, status: "verified" }),
          },
          stored: {
            domains: before.domains.map((row) =>
              row.id === id
                ? {
                    ...row,
                    verifiedAt: expect.any(Date),
                    lastCheckedAt: expect.any(Date),
                    updatedAt: expect.any(Date),
                  }
                : row,
            ),
          },
          audit: {
            action: "update",
            resourceId: id,
            metadata: { setting: "sso_domain", domain, status: "verified" },
          },
        }),
      };
    },
  },
  {
    name: "removing a domain",
    outsider: { status: 404, code: "domain_not_found" },
    prepare: async (firm) => {
      const { id, domain } = await seedDomain(
        firm.organizationId,
        `pobocka-${unique()}.test`,
        SEEDED_AT,
      );
      return {
        request: { method: "DELETE", path: `domains/${id}` },
        outcome: ({ before }) => ({
          answer: { deleted: true, id },
          stored: { domains: before.domains.filter((row) => row.id !== id) },
          audit: {
            action: "delete",
            resourceId: id,
            metadata: { setting: "sso_domain", domain },
          },
        }),
      };
    },
  },
  {
    name: "connecting an OIDC identity provider",
    outsider: { status: 400, code: "invalid_config" },
    prepare: async (firm) => {
      const domains = await twoVerifiedDomains(firm);
      return {
        request: {
          method: "POST",
          path: "providers",
          body: oidcBody(domains),
        },
        outcome: ({ actor, after, answer }) => {
          const id = answeredId(answer);
          const row =
            after.providers.at(0) ?? panic("the provider was not stored");
          expect(JSON.parse(row.oidcConfig ?? "null")).toMatchObject({
            issuer: IDP_ORIGIN,
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
            scopes: ["openid", "email"],
            discoveryEndpoint: `${IDP_ORIGIN}/.well-known/openid-configuration?appid=1`,
            tokenEndpoint: `${IDP_ORIGIN}/token`,
            jwksEndpoint: `${IDP_ORIGIN}/jwks`,
          });
          return {
            answer: expect.objectContaining({
              id,
              providerId: row.providerId,
              protocol: "oidc",
              hasClientSecret: true,
              callbackUrl: expect.stringContaining(
                `/sso/callback/${row.providerId}`,
              ),
            }),
            stored: {
              providers: [
                expect.objectContaining({
                  id,
                  displayName: "Podnikové přihlášení",
                  domain: domains.join(","),
                  issuer: IDP_ORIGIN,
                  samlConfig: null,
                  userId: actor.userId,
                }),
              ],
            },
            audit: {
              action: "create",
              resourceId: id,
              metadata: {
                setting: "sso_provider",
                providerId: row.providerId,
                issuer: IDP_ORIGIN,
                domains,
              },
            },
          };
        },
      };
    },
  },
  {
    name: "connecting a SAML identity provider",
    outsider: { status: 400, code: "invalid_config" },
    prepare: async (firm) => {
      const providerId = `sso_saml_${unique()}`;
      const domains = await twoVerifiedDomains(firm);
      return {
        request: {
          method: "POST",
          path: "providers/saml",
          body: samlBody(domains, providerId),
        },
        outcome: ({ actor, after, answer }) => {
          const id = answeredId(answer);
          expect(
            JSON.parse(after.providers.at(0)?.samlConfig ?? "null"),
          ).toMatchObject({
            entryPoint: `${IDP_ORIGIN}/sso/saml`,
            cert: CERTIFICATE,
            wantAssertionsSigned: true,
          });
          return {
            answer: expect.objectContaining({
              id,
              providerId,
              protocol: "saml",
              acsUrl: expect.stringContaining(
                `/sso/saml2/sp/acs/${providerId}`,
              ),
            }),
            stored: {
              providers: [
                expect.objectContaining({
                  id,
                  providerId,
                  displayName: "Podnikové přihlášení",
                  domain: domains.join(","),
                  issuer: `${IDP_ORIGIN}/entity`,
                  oidcConfig: null,
                  userId: actor.userId,
                }),
              ],
            },
            audit: {
              action: "create",
              resourceId: id,
              metadata: {
                setting: "sso_provider",
                providerId,
                protocol: "saml",
                issuer: `${IDP_ORIGIN}/entity`,
                domains,
              },
            },
          };
        },
      };
    },
  },
  {
    name: "disconnecting an identity provider",
    outsider: { status: 404, code: "provider_not_found" },
    prepare: async (firm) => {
      const removed = await registerProvider(db, firm.organizationId, [
        firm.domain,
      ]);
      await registerProvider(db, firm.organizationId, [firm.domain]);
      return {
        request: { method: "DELETE", path: `providers/${removed.providerId}` },
        outcome: ({ before }) => {
          expect(before.providers).toHaveLength(2);
          return {
            answer: { deleted: true, id: removed.id },
            stored: {
              providers: before.providers.filter(({ id }) => id !== removed.id),
            },
            audit: {
              action: "delete",
              resourceId: removed.id,
              metadata: {
                setting: "sso_provider",
                providerId: removed.providerId,
              },
            },
          };
        },
      };
    },
  },
  {
    name: "changing the sign-in policy",
    outsider: "own",
    prepare: async (firm) => {
      await setSsoRequirement(db, firm.organizationId, "optional");
      const policy = {
        requirement: "optional",
        provisioningMode: "admin_approval",
        seatLimit: 12,
      };
      return {
        request: { method: "PUT", path: "policy", body: policy },
        outcome: () => ({
          answer: policy,
          stored: { policy: [expect.objectContaining(policy)] },
          audit: {
            action: "update",
            resourceId: firm.organizationId,
            metadata: { setting: "sso_policy", ...policy },
          },
        }),
      };
    },
  },
  {
    name: "creating a directory token",
    outsider: "own",
    prepare: async (firm) => {
      await seedToken(firm);
      return {
        request: {
          method: "POST",
          path: "scim-tokens",
          body: { expiresInDays: 30 },
        },
        outcome: ({ actor, before, after, answer }) => {
          const { token } = v.parse(
            createOrganizationScimTokenResponseSchema,
            answer,
          );
          expect(lifetimeInDays(token)).toBe(30);
          expect(before.tokens).toHaveLength(1);
          expect(after.tokens).toHaveLength(2);
          return {
            answer: {
              token: expect.objectContaining({
                status: "active",
                revokedAt: null,
              }),
              bearerToken: expect.any(String),
            },
            stored: {
              tokens: expect.arrayContaining([
                ...before.tokens,
                expect.objectContaining({
                  credentialId: token.id,
                  status: "active",
                  expiresAt: new Date(token.expiresAt),
                  createdBy: actor.userId,
                }),
              ]),
              connections: before.connections.map((row) => ({
                ...row,
                revision: expect.any(Number),
              })),
            },
            audit: {
              action: "create",
              resourceId: token.id,
              metadata: {
                setting: "scim_token",
                credentialId: token.id,
                expiresAt: token.expiresAt,
              },
            },
          };
        },
      };
    },
  },
  {
    name: "revoking a directory token",
    outsider: { status: 404, code: "scim_token_not_found" },
    prepare: async (firm) => {
      const { token } = await seedToken(firm);
      await seedToken(firm);
      return {
        request: { method: "DELETE", path: `scim-tokens/${token.id}` },
        outcome: ({ actor, before }) => ({
          answer: { revoked: true },
          stored: {
            tokens: before.tokens.map((row) =>
              row.credentialId === token.id
                ? {
                    ...row,
                    status: "revoked",
                    // The plugin frees the token's place for a new one.
                    activeSlotKey: expect.any(String),
                    revokedAt: expect.any(Date),
                    revokedBy: actor.userId,
                  }
                : row,
            ),
            connections: before.connections.map((row) => ({
              ...row,
              revision: expect.any(Number),
            })),
          },
          audit: {
            action: "delete",
            resourceId: token.id,
            metadata: { setting: "scim_token", credentialId: token.id },
          },
        }),
      };
    },
  },
];

describe.each(ENDPOINTS)("$name", ({ prepare, outsider }) => {
  test.each([...ORGANIZATION_MANAGEMENT_ROLES])(
    "the firm's %s may: the result is stored and one audit entry names them",
    async (role) => {
      const firm = await createFirm();
      const actor = await colleague(firm, role);
      const { request, outcome } = await prepare(firm);
      const before = await storedState(firm);

      const response = await send(actor, request);
      expect(response.status, response.text).toBe(200);

      const after = await storedState(firm);
      const answer: unknown = JSON.parse(response.text);
      const expected = outcome({ actor, before, after, answer });
      expect(answer).toEqual(expected.answer);
      const { audit: auditBefore, ...tablesBefore } = before;
      const { audit: auditAfter, ...tablesAfter } = after;
      const actualTables: unknown = tablesAfter;
      expect(actualTables).toEqual({ ...tablesBefore, ...expected.stored });

      const known = new Set(auditBefore.map(({ id }) => id));
      expect(auditAfter.filter(({ id }) => known.has(id))).toEqual(auditBefore);
      const starterSkills = expected.joins === undefined ? [] : STARTER_SKILLS;
      const written: unknown = auditAfter.filter(({ id }) => !known.has(id));
      expect(written).toEqual([
        ...starterSkills.map(() => ({
          id: expect.any(String),
          userId: expected.joins,
          action: "create",
          resourceType: "agent_skill",
          resourceId: expect.any(String),
          metadata: expect.objectContaining({ seeded: true }),
        })),
        {
          id: expect.any(String),
          userId: actor.userId,
          resourceType: "organization_settings",
          ...expected.audit,
          // The recorder adds where the request came from.
          metadata: expect.objectContaining(expected.audit.metadata),
        },
      ]);
      // The client secret goes in and never comes back out.
      expect(response.text).not.toContain(CLIENT_SECRET);
      expect(JSON.stringify(auditAfter)).not.toContain(CLIENT_SECRET);
    },
  );

  test("an ordinary member may not, and nothing changes", async () => {
    const firm = await createFirm();
    const actor = await colleague(firm, "member");
    const { request } = await prepare(firm);
    const before = await storedState(firm);

    const response = await send(actor, request);
    expect(response.status, response.text).toBe(403);
    expect(await storedState(firm)).toEqual(before);
  });

  test("another organization's owner cannot reach this firm with the same request", async () => {
    const firm = await createFirm();
    const other = await createFirm();
    const { request } = await prepare(firm);
    // The other organization holds settings of its own, so a refusal is about
    // whose they are, not about having none.
    await prepare(other);
    const before = await storedState(firm);
    const otherBefore = await storedState(other);

    const response = await send(other.owner, request);
    expect(await storedState(firm)).toEqual(before);
    if (outsider === "own") {
      expect(response.status, response.text).toBe(200);
      return;
    }
    expect(response.status, response.text).toBe(outsider.status);
    expect(refusalCode(response.text)).toBe(outsider.code);
    expect(await storedState(other)).toEqual(otherBefore);
  });
});

type Refusal = {
  name: string;
  /** The owner sends the request, unless `actor` names someone else. */
  prepare: (firm: Firm) => Promise<
    SettingsRequest & {
      actor?: HumanBrowser;
      /** Another organization that holds what the request asks for. */
      holder?: Firm;
    }
  >;
  status: 400 | 404 | 409 | 502;
  code: string;
};

const REFUSALS: Refusal[] = [
  {
    name: "revoking a directory token when the firm has none",
    status: 404,
    code: "scim_token_not_found",
    prepare: async () => {
      const holder = await createFirm();
      const { token } = await seedToken(holder);
      return { method: "DELETE", path: `scim-tokens/${token.id}`, holder };
    },
  },
  {
    name: "connecting SAML beyond fifty identity providers",
    status: 409,
    code: "sso_provider_limit_reached",
    prepare: async ({ organizationId, owner, domain }) => {
      for (let connected = 0; connected < 49; connected += 1) {
        await registerProvider(db, organizationId, [domain]);
      }
      const connect = () => ({
        method: "POST" as const,
        path: "providers/saml",
        body: samlBody([domain], `sso_saml_${unique()}`),
      });
      const fiftieth = await send(owner, connect());
      expect(fiftieth.status, fiftieth.text).toBe(200);
      return connect();
    },
  },
  {
    name: "approving a request when every seat is taken",
    status: 409,
    code: "seat_limit_reached",
    prepare: async (firm) => {
      const { id } = await seedRequestToJoin(firm);
      await db.insert(organizationSsoPolicy).values({
        organizationId: firm.organizationId,
        requirement: "optional",
        provisioningMode: "admin_approval",
        seatLimit: 1,
      });
      return { method: "POST", path: `pending-members/${id}/approve` };
    },
  },
  {
    name: "approving a request someone already rejected",
    status: 409,
    code: "already_reviewed",
    prepare: async (firm) => {
      const { id } = await seedRequestToJoin(firm, "rejected");
      return { method: "POST", path: `pending-members/${id}/approve` };
    },
  },
  {
    name: "rejecting a request someone already approved",
    status: 409,
    code: "already_reviewed",
    prepare: async (firm) => {
      const { id } = await seedRequestToJoin(firm, "approved");
      return { method: "POST", path: `pending-members/${id}/reject` };
    },
  },
  {
    name: "listing a domain the firm already lists",
    status: 409,
    code: "domain_already_exists",
    prepare: async ({ domain }) =>
      await Promise.resolve({
        method: "POST",
        path: "domains",
        body: { domain },
      }),
  },
  {
    name: "verifying a domain another organization already verified",
    status: 409,
    code: "domain_verified_elsewhere",
    prepare: async (firm) => {
      const holder = await createFirm();
      const claim = await seedDomain(firm.organizationId, holder.domain, null);
      zone.set(`_stella-verification.${claim.domain}`, [
        [claim.verificationToken],
      ]);
      return { method: "POST", path: `domains/${claim.id}/verify`, holder };
    },
  },
  {
    name: "verifying a domain while its name servers fail",
    status: 502,
    code: "sso_domain_dns_failed",
    prepare: async (firm) => {
      const { id, domain } = await seedDomain(
        firm.organizationId,
        `pobocka-${unique()}.test`,
        null,
      );
      zone.set(`_stella-verification.${domain}`, "server-failure");
      return { method: "POST", path: `domains/${id}/verify` };
    },
  },
  {
    name: "connecting OIDC when one of its domains still waits for verification",
    status: 400,
    code: "invalid_config",
    prepare: async (firm) => {
      const { domain } = await seedDomain(
        firm.organizationId,
        `pobocka-${unique()}.test`,
        null,
      );
      return {
        method: "POST",
        path: "providers",
        body: oidcBody([firm.domain, domain]),
      };
    },
  },
  {
    name: "connecting an OIDC identity provider that does not answer",
    status: 502,
    code: "sso_oidc_fetch_failed",
    prepare: async ({ domain }) =>
      await Promise.resolve({
        method: "POST",
        path: "providers",
        body: oidcBody([domain], SILENT_ISSUER),
      }),
  },
  {
    name: "connecting SAML when one of its domains still waits for verification",
    status: 400,
    code: "invalid_config",
    prepare: async (firm) => {
      const { domain } = await seedDomain(
        firm.organizationId,
        `pobocka-${unique()}.test`,
        null,
      );
      return {
        method: "POST",
        path: "providers/saml",
        body: samlBody([firm.domain, domain], `sso_saml_${unique()}`),
      };
    },
  },
  {
    name: "connecting SAML under another organization's connection ID",
    status: 409,
    code: "provider_already_exists",
    prepare: async ({ domain }) => {
      const holder = await createFirm();
      const { providerId } = await registerProvider(db, holder.organizationId, [
        holder.domain,
      ]);
      return {
        method: "POST",
        path: "providers/saml",
        body: samlBody([domain], providerId),
        holder,
      };
    },
  },
  {
    name: "disconnecting the last identity provider while SSO is required",
    status: 400,
    code: "last_provider_while_required",
    prepare: async (firm) => {
      const { id, providerId } = await registerProvider(
        db,
        firm.organizationId,
        [firm.domain],
      );
      // Only a session the provider created still reaches the firm.
      const actor = await ssoAdministrator(firm, providerId);
      await setSsoRequirement(db, firm.organizationId, "required");
      return { method: "DELETE", path: `providers/${id}`, actor };
    },
  },
  {
    name: "requiring SSO without an identity provider",
    status: 400,
    code: "sso_provider_required",
    prepare: async () =>
      await Promise.resolve({
        method: "PUT",
        path: "policy",
        body: { requirement: "required" },
      }),
  },
  {
    name: "creating a sixth active directory token",
    status: 409,
    code: "scim_token_limit_reached",
    prepare: async (firm) => {
      for (let issued = 0; issued < 5; issued += 1) {
        await seedToken(firm);
      }
      return { method: "POST", path: "scim-tokens", body: {} };
    },
  },
];

describe("a request the settings refuse changes nothing and records nothing", () => {
  test.each(REFUSALS)("$name", async ({ prepare, status, code }) => {
    const firm = await createFirm();
    const { actor = firm.owner, holder, ...request } = await prepare(firm);
    const everyone = holder === undefined ? [firm] : [firm, holder];
    const before = await Promise.all(everyone.map(storedState));

    const response = await send(actor, request);
    expect(response.status, response.text).toBe(status);
    expect(refusalCode(response.text)).toBe(code);
    expect(await Promise.all(everyone.map(storedState))).toEqual(before);
  });
});

test.each([
  { name: "read the settings", method: "GET", path: "" },
  {
    name: "test an identity provider",
    method: "POST",
    path: "providers/test",
    body: { issuer: IDP_ORIGIN },
  },
  {
    name: "read SAML metadata",
    method: "POST",
    path: "saml/parse-metadata",
    body: { source: "url", metadataUrl: `${IDP_ORIGIN}/saml/metadata` },
  },
] satisfies (SettingsRequest & { name: string })[])(
  "an ordinary member may not $name",
  async ({ name: _name, ...request }) => {
    const firm = await createFirm();
    const response = await send(await colleague(firm, "member"), request);
    expect(response.status, response.text).toBe(403);
    expect(response.text).not.toContain(firm.domain);
  },
);

test("an administrator reads their own firm's settings", async () => {
  const firm = await createFirm();
  const other = await createFirm();
  const administrator = await colleague(firm, "admin");
  const { token } = await seedToken(firm);
  await seedToken(other);
  const applicant = await seedRequestToJoin(firm);
  await seedRequestToJoin(other);
  const provider = await registerProvider(db, firm.organizationId, [
    firm.domain,
  ]);
  await registerProvider(db, other.organizationId, [other.domain]);

  const response = await send(administrator, { method: "GET", path: "" });
  expect(response.status, response.text).toBe(200);
  const settings = v.parse(
    organizationSsoSettingsResponseSchema,
    JSON.parse(response.text),
  );
  expect({
    tokens: settings.scimTokens.map(({ id }) => id),
    requests: settings.pendingMembers.map(({ id }) => id),
    providers: settings.providers.map(({ id }) => id),
    domains: settings.domains.map(({ domain }) => domain),
  }).toEqual({
    tokens: [token.id],
    requests: [applicant.id],
    providers: [provider.id],
    domains: [firm.domain],
  });
});

test("an administrator can try an identity provider before connecting it", async () => {
  const firm = await createFirm();
  const administrator = await colleague(firm, "admin");
  const before = await storedState(firm);
  const tryProvider = async (issuer: string) =>
    await send(administrator, {
      method: "POST",
      path: "providers/test",
      body: { issuer },
    });

  const answered = await tryProvider(IDP_ORIGIN);
  expect(answered.status, answered.text).toBe(200);
  expect(JSON.parse(answered.text)).toMatchObject({
    issuer: IDP_ORIGIN,
    tokenEndpoint: `${IDP_ORIGIN}/token`,
  });
  const silent = await tryProvider(SILENT_ISSUER);
  expect(silent.status, silent.text).toBe(502);
  expect(refusalCode(silent.text)).toBe("sso_oidc_fetch_failed");

  const readMetadata = async (body: Record<string, string>) =>
    await send(administrator, {
      method: "POST",
      path: "saml/parse-metadata",
      body,
    });
  const { certificatePem } = await createSamlIdentityProvider();
  const read = await readMetadata({
    source: "xml",
    xml: samlMetadata(certificatePem.replaceAll(/-----[A-Z ]+-----|\s/gu, "")),
  });
  expect(read.status, read.text).toBe(200);
  expect(JSON.parse(read.text)).toMatchObject({
    issuer: `${IDP_ORIGIN}/entity`,
    entryPoint: `${IDP_ORIGIN}/sso/saml`,
    cert: certificatePem.trim(),
  });
  const metadata = await readMetadata({
    source: "url",
    metadataUrl: `${SILENT_ISSUER}/metadata`,
  });
  expect(metadata.status, metadata.text).toBe(502);
  expect(refusalCode(metadata.text)).toBe("sso_saml_metadata_fetch_failed");
  expect(await storedState(firm)).toEqual(before);
});

test("an administrator can require SSO once every member has signed in through it", async () => {
  const firm = await createFirm();
  const provider = await registerProvider(db, firm.organizationId, [
    firm.domain,
  ]);
  const administrator = await ssoAdministrator(firm, provider.providerId);
  const request = {
    method: "PUT",
    path: "policy",
    body: { requirement: "required" },
  } as const;

  // The owner still signs in by email code.
  const refused = await send(administrator, request);
  expect(refused.status, refused.text).toBe(400);
  expect(refusalCode(refused.text)).toBe("sso_members_not_signed_in");
  expect((await storedState(firm)).policy).toEqual([]);

  // A sign-in through another organization's provider does not count either.
  const other = await createFirm();
  const foreign = await registerProvider(db, other.organizationId, [
    other.domain,
  ]);
  const bindOwner = async (through: { id: string; providerId: string }) => {
    await db.insert(account).values({
      id: Bun.randomUUIDv7(),
      accountId: unique(),
      providerId: through.providerId,
      ssoProviderId: through.id,
      userId: firm.owner.userId,
      createdAt: SEEDED_AT,
      updatedAt: SEEDED_AT,
    });
  };
  await bindOwner(foreign);
  const stillRefused = await send(administrator, request);
  expect(stillRefused.status, stillRefused.text).toBe(400);
  expect(refusalCode(stillRefused.text)).toBe("sso_members_not_signed_in");
  expect((await storedState(firm)).policy).toEqual([]);

  await bindOwner(provider);
  const response = await send(administrator, request);
  expect(response.status, response.text).toBe(200);
  expect((await storedState(firm)).policy).toMatchObject([
    { requirement: "required" },
  ]);
});

test("every listing of a domain gets its own proof value", async () => {
  const domain = `pobocka-${unique()}.test`;
  const listed = async ({ owner }: Firm) => {
    const response = await send(owner, {
      method: "POST",
      path: "domains",
      body: { domain },
    });
    expect(response.status, response.text).toBe(200);
    return v.parse(
      v.object({ id: v.string(), txtValue: v.string() }),
      JSON.parse(response.text),
    );
  };
  const firm = await createFirm();
  const first = await listed(firm);
  const elsewhere = await listed(await createFirm());
  const removed = await send(firm.owner, {
    method: "DELETE",
    path: `domains/${first.id}`,
  });
  expect(removed.status, removed.text).toBe(200);
  const again = await listed(firm);
  expect(
    new Set([first.txtValue, elsewhere.txtValue, again.txtValue]).size,
  ).toBe(3);
});

test("a verified domain stays verified when its DNS record is later gone", async () => {
  const firm = await createFirm();
  const { id, domain } = await seedDomain(
    firm.organizationId,
    `pobocka-${unique()}.test`,
    SEEDED_AT,
  );
  zone.set(`_stella-verification.${domain}`, []);
  const response = await send(firm.owner, {
    method: "POST",
    path: `domains/${id}/verify`,
  });
  expect(response.status, response.text).toBe(200);
  expect(
    (await storedState(firm)).domains.find((row) => row.id === id),
  ).toEqual(
    expect.objectContaining({
      verifiedAt: SEEDED_AT,
      lastCheckedAt: expect.any(Date),
    }),
  );
});

test("one of two identity providers can be disconnected while SSO is required", async () => {
  const firm = await createFirm();
  const kept = await registerProvider(db, firm.organizationId, [firm.domain]);
  const retired = await registerProvider(db, firm.organizationId, [
    firm.domain,
  ]);
  const administrator = await ssoAdministrator(firm, kept.providerId);
  await setSsoRequirement(db, firm.organizationId, "required");

  const response = await send(administrator, {
    method: "DELETE",
    path: `providers/${retired.id}`,
  });
  expect(response.status, response.text).toBe(200);
  expect((await storedState(firm)).providers.map(({ id }) => id)).toEqual([
    kept.id,
  ]);
});

test.each([
  { name: "is missing", published: () => [] },
  {
    name: "holds another value",
    published: () => [[`stella-sso-verify=${unique()}`]],
  },
])(
  "a domain whose DNS record $name stays unverified, without an audit entry",
  async ({ published }) => {
    const firm = await createFirm();
    const { id, domain } = await seedDomain(
      firm.organizationId,
      `pobocka-${unique()}.test`,
      null,
    );
    zone.set(`_stella-verification.${domain}`, published());
    const { audit } = await storedState(firm);

    const response = await send(firm.owner, {
      method: "POST",
      path: `domains/${id}/verify`,
    });
    expect(response.status, response.text).toBe(200);
    expect(JSON.parse(response.text)).toMatchObject({ verified: false });
    const after = await storedState(firm);
    expect(after.domains.find((row) => row.id === id)).toMatchObject({
      verifiedAt: null,
      lastCheckedAt: expect.any(Date),
    });
    expect(after.audit).toEqual(audit);
  },
);

test("a directory token works until it is revoked, and is stored only as a digest", async () => {
  const firm = await createFirm();
  const directory = scimClient(async (request) => await api.fetch(request));
  const issue = async (body: { expiresInDays?: number }) => {
    const response = await send(firm.owner, {
      method: "POST",
      path: "scim-tokens",
      body,
    });
    expect(response.status, response.text).toBe(200);
    return v.parse(
      createOrganizationScimTokenResponseSchema,
      JSON.parse(response.text),
    );
  };
  // The first token opens the firm's directory connection; later ones join it.
  const revoked = await issue({ expiresInDays: 7 });
  const kept = await issue({});
  expect(lifetimeInDays(revoked.token)).toBe(7);
  expect(lifetimeInDays(kept.token)).toBe(365);

  // The secret part must not be stored on its own either.
  const { bearerToken } = revoked;
  const secret =
    bearerToken.split(/[.:]/u).at(-1) ?? panic("the token is empty");
  expect(secret.length).toBeGreaterThanOrEqual(32);
  const stored = JSON.stringify(await storedState(firm));
  expect(stored).toContain(revoked.token.id);
  expect(stored).not.toContain(bearerToken);
  expect(stored).not.toContain(secret);
  expect(
    await db
      .select({ digest: scimManagedCredential.tokenDigest })
      .from(scimManagedCredential)
      .where(eq(scimManagedCredential.credentialId, revoked.token.id)),
  ).toEqual([
    {
      digest: createHmac("sha256", scimCredentialHashSecret())
        .update(bearerToken)
        .digest("base64url"),
    },
  ]);

  const email = `koncipient-${unique()}@${firm.domain}`;
  const provisioned = await directory(
    bearerToken,
    "POST",
    "Users",
    userResource(email),
  );
  expect(provisioned.status, await provisioned.text()).toBe(201);
  expect(
    await db
      .select({ role: member.role })
      .from(member)
      .innerJoin(scimUser, eq(scimUser.userId, member.userId))
      .where(
        and(
          eq(member.organizationId, firm.organizationId),
          eq(scimUser.primaryEmail, email),
        ),
      ),
  ).toEqual([{ role: "member" }]);

  const displayName = `skupina-${unique()}`;
  const group = await directory(bearerToken, "POST", "Groups", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
    displayName,
  });
  expect(group.status, await group.text()).toBe(201);
  const groups = await directory(bearerToken, "GET", "Groups");
  expect(groups.status).toBe(200);
  expect(await groups.text()).toContain(displayName);

  const path = `scim-tokens/${revoked.token.id}`;
  const answer = await send(firm.owner, { method: "DELETE", path });
  expect(answer.status, answer.text).toBe(200);

  const late = `pozde-${unique()}@${firm.domain}`;
  expect(
    (await directory(bearerToken, "POST", "Users", userResource(late))).status,
  ).toBe(401);
  expect(await db.$count(user, eq(user.email, late))).toBe(0);
  // Revoking one token leaves the firm's other one working.
  expect((await directory(kept.bearerToken, "GET", "Users")).status).toBe(200);
});

test("revoking a directory token makes room for a new one", async () => {
  const firm = await createFirm();
  const [first] = [
    await seedToken(firm),
    await seedToken(firm),
    await seedToken(firm),
    await seedToken(firm),
    await seedToken(firm),
  ];
  const create = { method: "POST", path: "scim-tokens", body: {} } as const;
  expect((await send(firm.owner, create)).status).toBe(409);

  const revoked = await send(firm.owner, {
    method: "DELETE",
    path: `scim-tokens/${first.token.id}`,
  });
  expect(revoked.status, revoked.text).toBe(200);
  const replacement = await send(firm.owner, create);
  expect(replacement.status, replacement.text).toBe(200);
  expect((await send(firm.owner, create)).status).toBe(409);
});
