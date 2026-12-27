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
import { asc, eq, sql } from "drizzle-orm";
import { Resolver } from "node:dns/promises";
import * as v from "valibot";

import {
  createOrganizationScimTokenResponseSchema,
  organizationSsoSettingsResponseSchema,
} from "@stll/api-contract/sso";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import {
  account,
  member,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationSsoPolicy,
  scimManagedConnection,
  scimManagedConnectionEvent,
  scimManagedCredential,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  discoverSsoByEmailDomain,
  listOrgSsoProvidersForMember,
} from "@/api/db/root";
import { auditLogs } from "@/api/db/schema";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import {
  createOrganizationScimToken,
  revokeOrganizationScimToken,
} from "@/api/lib/auth/scim-management";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { outboundRequests } from "@/api/lib/safe-outbound-fetch";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  CLIENT_ID,
  createIdentityProvider,
  fixtureOidcConfig,
  IDP_ORIGIN,
  registerProvider,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { mapScimManagementError } from "./sso-error-map";

// timeout: every test signs in by email code and calls the served routes on
// an in-process database.
setDefaultTimeout(120_000);

const PROVIDER_LIMIT = 50;
const DOMAIN_LIMIT = 100;
const SHOWN_REQUESTS = 200;
const TOKEN_LIMIT = 5;
const SEEDED_AT = new Date("2026-01-05T09:00:00.000Z");
const minutesAfterSeed = (minutes: number) =>
  new Date(SEEDED_AT.getTime() + minutes * 60_000);

let db: TestDatabase;
const api = serveRoutesForTest(organizationSettingsRoute);
const identityProvider = await createIdentityProvider();
/** The TXT records the domain check reads. */
const zone = new Map<string, string[][]>();

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
beforeEach(() => {
  spyOn(Resolver.prototype, "resolveTxt").mockImplementation(
    async (host) =>
      await Promise.resolve(zone.get(host) ?? panic(`unknown host ${host}`)),
  );
  spyOn(outboundRequests, "bytes").mockImplementation(async ({ url }) => {
    const response = await identityProvider.handle(
      new URL(url),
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

type Firm = Omit<
  Awaited<ReturnType<typeof createHumanSession>>,
  "organizationId"
> & {
  organizationId: SafeId<"organization">;
  /** A domain the firm verified. */
  domain: string;
};

const domainRow = (
  organizationId: string,
  domain: string,
  verifiedAt: Date | null,
) => ({
  id: Bun.randomUUIDv7(),
  organizationId,
  domain,
  verificationToken: `stella-sso-verify=${unique()}`,
  verifiedAt,
});

const createFirm = async (): Promise<Firm> => {
  const session = await createHumanSession({
    email: `sso-limits-${unique()}@stella.dev`,
    orgName: "Limits",
    orgSlugPrefix: "sso-limits",
  });
  const domain = `firm-${unique()}.test`;
  await db
    .insert(organizationSsoDomain)
    .values(domainRow(session.organizationId, domain, SEEDED_AT));
  return {
    ...session,
    organizationId: brandPersistedOrganizationId(session.organizationId),
    domain,
  };
};

type SettingsRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

const send = async (firm: Firm, { method, path, body }: SettingsRequest) => {
  const response = await api.fetch(
    new Request(`http://localhost/organization-settings/sso${path}`, {
      method,
      headers: {
        cookie: firm.cookieHeader,
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, text: await response.text() };
};

const refusalSchema = v.object({ code: v.string(), message: v.string() });
const refusalOf = ({ text }: { text: string }) =>
  v.parse(refusalSchema, JSON.parse(text));

const readSettings = async (firm: Firm) => {
  const response = await send(firm, { method: "GET", path: "" });
  expect(response.status, response.text).toBe(200);
  return v.parse(
    organizationSsoSettingsResponseSchema,
    JSON.parse(response.text),
  );
};

const oidcRequest = (firm: Firm): SettingsRequest => ({
  method: "POST",
  path: "/providers",
  body: {
    displayName: "Example identity provider",
    issuer: IDP_ORIGIN,
    clientId: CLIENT_ID,
    clientSecret: "fixture-client-secret",
    domains: [firm.domain],
  },
});

const samlRequest = (firm: Firm, providerId: string): SettingsRequest => ({
  method: "POST",
  path: "/providers/saml",
  body: {
    providerId,
    displayName: "Example identity provider",
    issuer: `${IDP_ORIGIN}/entity`,
    entryPoint: `${IDP_ORIGIN}/sso/saml`,
    cert: "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----",
    domains: [firm.domain],
  },
});

const domainRequest = (domain: string): SettingsRequest => ({
  method: "POST",
  path: "/domains",
  body: { domain },
});

const TOKEN_REQUEST = {
  method: "POST",
  path: "/scim-tokens",
  body: { expiresInDays: 30 },
} as const satisfies SettingsRequest;

const createToken = async (firm: Firm) => {
  const response = await send(firm, TOKEN_REQUEST);
  expect(response.status, response.text).toBe(200);
  return v.parse(
    createOrganizationScimTokenResponseSchema,
    JSON.parse(response.text),
  ).token;
};

const seedProviders = async (firm: Firm, count: number) => {
  await db.insert(ssoProvider).values(
    Array.from({ length: count }, (_, index) => ({
      id: Bun.randomUUIDv7(),
      providerId: `sso_${unique()}_${index}`,
      organizationId: firm.organizationId,
      issuer: IDP_ORIGIN,
      domain: firm.domain,
      oidcConfig: fixtureOidcConfig({ issuer: IDP_ORIGIN }),
      createdAt: minutesAfterSeed(index),
    })),
  );
};

/** Lists unverified domains until the firm has `total`, its own included. */
const seedDomainsUpTo = async (firm: Firm, total: number) => {
  await db
    .insert(organizationSsoDomain)
    .values(
      Array.from({ length: total - 1 }, (_, index) =>
        domainRow(firm.organizationId, `d${index}-${unique()}.test`, null),
      ),
    );
};

/** People waiting to join, the one who waited longest first. */
const seedRequests = async (firm: Firm, count: number) => {
  const people = Array.from({ length: count }, (_, index) => ({
    id: Bun.randomUUIDv7(),
    name: "New Colleague",
    email: `person-${index}-${unique()}@${firm.domain}`,
    emailVerified: true,
  }));
  await db.insert(user).values(people);
  const requests = people.map((person, index) => ({
    id: Bun.randomUUIDv7(),
    organizationId: firm.organizationId,
    userId: person.id,
    email: person.email,
    reason: "admin_approval" as const,
    status: "pending" as const,
    createdAt: minutesAfterSeed(index),
  }));
  await db.insert(organizationSsoPendingMember).values(requests);
  return requests.map(({ id }) => id);
};

/** Everything the settings requests write for one firm. */
const storedState = async ({ organizationId }: Firm) => ({
  members: await db
    .select()
    .from(member)
    .where(eq(member.organizationId, organizationId))
    .orderBy(asc(member.id)),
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
  tokens: await db
    .select({ token: scimManagedCredential })
    .from(scimManagedCredential)
    .innerJoin(
      scimManagedConnection,
      eq(scimManagedCredential.connectionRecordId, scimManagedConnection.id),
    )
    .where(eq(scimManagedConnection.provisioningDomainId, organizationId))
    .orderBy(asc(scimManagedCredential.id)),
  tokenEvents: await db
    .select({ event: scimManagedConnectionEvent })
    .from(scimManagedConnectionEvent)
    .innerJoin(
      scimManagedConnection,
      eq(
        scimManagedConnectionEvent.connectionRecordId,
        scimManagedConnection.id,
      ),
    )
    .where(eq(scimManagedConnection.provisioningDomainId, organizationId))
    .orderBy(asc(scimManagedConnectionEvent.sequence)),
  audit: await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId))
    .orderBy(asc(auditLogs.id)),
});

type FaultedTable = "audit_logs" | "scim_managed_connection";

/** Runs `run` while the database answers writes to `table` with `body`. */
const whileWritesFail = async <T>(
  table: FaultedTable,
  event: "INSERT" | "UPDATE",
  body: string,
  run: () => Promise<T>,
): Promise<T> => {
  await db.execute(
    sql.raw(`CREATE FUNCTION test_write_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`),
  );
  await db.execute(
    sql.raw(`CREATE TRIGGER test_write_fault BEFORE ${event} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION test_write_fault()`),
  );
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER test_write_fault ON ${table}`));
    await db.execute(sql.raw("DROP FUNCTION test_write_fault()"));
  }
};

const whileAuditFails = async <T>(run: () => Promise<T>) =>
  await whileWritesFail(
    "audit_logs",
    "INSERT",
    "RAISE EXCEPTION 'audit refused';",
    run,
  );

type StoredState = Awaited<ReturnType<typeof storedState>>;

type Change = {
  name: string;
  /** Seeds what the request acts on. */
  prepare: (firm: Firm) => Promise<SettingsRequest>;
  /** The part of the stored state the change is about, and what it becomes. */
  read: (state: StoredState) => unknown;
  becomes: unknown;
  entry: { action: string; setting: string };
  /** Entries stored before `entry`, for what a new member starts with. */
  startingEntries?: number;
};

const readProviders = ({ providers }: StoredState) =>
  providers.map(({ oidcConfig, samlConfig }) => ({
    oidc: oidcConfig !== null,
    saml: samlConfig !== null,
  }));

/** The firm's own verified domain is always among them. */
const readDomains = ({ domains }: StoredState) => ({
  verified: domains.filter(({ verifiedAt }) => verifiedAt !== null).length,
  unverified: domains.filter(({ verifiedAt }) => verifiedAt === null).length,
});

const readPolicy = ({ policy }: StoredState) =>
  policy.map(({ requirement, seatLimit }) => ({ requirement, seatLimit }));

const readRequests = ({ members, requests }: StoredState) =>
  requests.map(({ status, userId }) => ({
    status,
    joined: members.some((joined) => joined.userId === userId),
  }));

const readTokens = ({ tokens }: StoredState) =>
  tokens.map(({ token }) => token.status);

const CHANGES: Change[] = [
  {
    name: "connecting an OIDC provider",
    prepare: async (firm) => await Promise.resolve(oidcRequest(firm)),
    read: readProviders,
    becomes: [{ oidc: true, saml: false }],
    entry: { action: "create", setting: "sso_provider" },
  },
  {
    name: "connecting a SAML provider",
    prepare: async (firm) =>
      await Promise.resolve(samlRequest(firm, `sso_saml_${unique()}`)),
    read: readProviders,
    becomes: [{ oidc: false, saml: true }],
    entry: { action: "create", setting: "sso_provider" },
  },
  {
    name: "disconnecting a provider",
    prepare: async (firm) => {
      const { providerId } = await registerProvider(db, firm.organizationId, [
        firm.domain,
      ]);
      return { method: "DELETE", path: `/providers/${providerId}` };
    },
    read: readProviders,
    becomes: [],
    entry: { action: "delete", setting: "sso_provider" },
  },
  {
    name: "listing a domain",
    prepare: async () =>
      await Promise.resolve(domainRequest(`new-${unique()}.test`)),
    read: readDomains,
    becomes: { verified: 1, unverified: 1 },
    entry: { action: "create", setting: "sso_domain" },
  },
  {
    name: "verifying a domain",
    prepare: async (firm) => {
      const row = domainRow(
        firm.organizationId,
        `check-${unique()}.test`,
        null,
      );
      await db.insert(organizationSsoDomain).values(row);
      zone.set(`_stella-verification.${row.domain}`, [[row.verificationToken]]);
      return { method: "POST", path: `/domains/${row.id}/verify` };
    },
    read: readDomains,
    becomes: { verified: 2, unverified: 0 },
    entry: { action: "update", setting: "sso_domain" },
  },
  {
    name: "removing a domain",
    prepare: async (firm) => {
      const row = domainRow(
        firm.organizationId,
        `gone-${unique()}.test`,
        SEEDED_AT,
      );
      await db.insert(organizationSsoDomain).values(row);
      return { method: "DELETE", path: `/domains/${row.id}` };
    },
    read: readDomains,
    becomes: { verified: 1, unverified: 0 },
    entry: { action: "delete", setting: "sso_domain" },
  },
  {
    name: "changing the sign-in policy for the first time",
    prepare: async () =>
      await Promise.resolve({
        method: "PUT",
        path: "/policy",
        body: { requirement: "optional", seatLimit: 12 },
      }),
    read: readPolicy,
    becomes: [{ requirement: "optional", seatLimit: 12 }],
    entry: { action: "update", setting: "sso_policy" },
  },
  {
    name: "changing a stored sign-in policy",
    prepare: async (firm) => {
      await db.insert(organizationSsoPolicy).values({
        organizationId: firm.organizationId,
        requirement: "optional",
        provisioningMode: "invite_only",
        seatLimit: 3,
      });
      return {
        method: "PUT",
        path: "/policy",
        body: { requirement: "optional", seatLimit: 12 },
      };
    },
    read: readPolicy,
    becomes: [{ requirement: "optional", seatLimit: 12 }],
    entry: { action: "update", setting: "sso_policy" },
  },
  ...(
    [
      {
        decision: "approve",
        becomes: [{ status: "approved", joined: true }],
        startingEntries: STARTER_SKILLS.length,
      },
      {
        decision: "reject",
        becomes: [{ status: "rejected", joined: false }],
        startingEntries: 0,
      },
    ] as const
  ).map(({ decision, becomes, startingEntries }) => ({
    name: `answering a request to join: ${decision}`,
    prepare: async (firm: Firm): Promise<SettingsRequest> => {
      const id = (await seedRequests(firm, 1)).at(0) ?? panic("no request");
      return { method: "POST", path: `/pending-members/${id}/${decision}` };
    },
    read: readRequests,
    becomes,
    entry: { action: "update", setting: "sso_pending_member" },
    startingEntries,
  })),
  {
    name: "creating the first directory token",
    prepare: async () => await Promise.resolve(TOKEN_REQUEST),
    read: readTokens,
    becomes: ["active"],
    entry: { action: "create", setting: "scim_token" },
  },
  {
    name: "creating another directory token",
    prepare: async (firm) => {
      await createToken(firm);
      return TOKEN_REQUEST;
    },
    read: readTokens,
    becomes: ["active", "active"],
    entry: { action: "create", setting: "scim_token" },
  },
  {
    name: "revoking a directory token",
    prepare: async (firm) => {
      const { id } = await createToken(firm);
      return { method: "DELETE", path: `/scim-tokens/${id}` };
    },
    read: readTokens,
    becomes: ["revoked"],
    entry: { action: "delete", setting: "scim_token" },
  },
];

describe("a sign-in settings change and its audit entry", () => {
  test.each(CHANGES)(
    "are stored together: $name",
    async ({ prepare, read, becomes, entry, startingEntries = 0 }) => {
      const firm = await createFirm();
      const request = await prepare(firm);
      const before = await storedState(firm);

      const failed = await whileAuditFails(
        async () => await send(firm, request),
      );
      expect(failed.status, failed.text).toBeGreaterThanOrEqual(500);
      expect(failed.text).not.toContain("bearerToken");
      expect(await storedState(firm)).toEqual(before);

      // The same request goes through once the entry can be written.
      const saved = await send(firm, request);
      expect(saved.status, saved.text).toBe(200);
      const after = await storedState(firm);
      expect(read(after)).toEqual(becomes);
      expect(after.audit).toHaveLength(
        before.audit.length + startingEntries + 1,
      );
      expect(after.audit.at(-1)).toMatchObject({
        action: entry.action,
        resourceType: "organization_settings",
        metadata: { setting: entry.setting },
      });
    },
  );
});

describe("the number of identity providers", () => {
  test.each([
    { protocol: "OIDC", request: oidcRequest },
    {
      protocol: "SAML",
      request: (firm: Firm) => samlRequest(firm, `sso_saml_${unique()}`),
    },
  ])("stops one more $protocol provider at the limit", async ({ request }) => {
    const firm = await createFirm();
    await seedProviders(firm, PROVIDER_LIMIT - 1);
    const last = await send(firm, request(firm));
    expect(last.status, last.text).toBe(200);
    const before = await storedState(firm);
    expect(before.providers).toHaveLength(PROVIDER_LIMIT);

    const refused = await send(firm, request(firm));

    expect(refused.status, refused.text).toBe(409);
    expect(refusalOf(refused)).toEqual({
      code: "sso_provider_limit_reached",
      message: "An organization can configure at most 50 SSO providers",
    });
    expect(await storedState(firm)).toEqual(before);
    const settings = await readSettings(firm);
    expect(settings.providers).toHaveLength(PROVIDER_LIMIT);
    expect(settings.truncatedLists).toEqual([]);
  });

  test("a repeated SAML save at the limit answers with the stored connection", async () => {
    const firm = await createFirm();
    await seedProviders(firm, PROVIDER_LIMIT - 1);
    const request = samlRequest(firm, `sso_saml_${unique()}`);
    const first = await send(firm, request);
    expect(first.status, first.text).toBe(200);
    const before = await storedState(firm);

    expect(await send(firm, request)).toEqual(first);
    expect(await storedState(firm)).toEqual(before);
  });

  test("the settings open above the limit, and removing one brings the next into view", async () => {
    const firm = await createFirm();
    await seedProviders(firm, PROVIDER_LIMIT + 1);
    const oldestFirst = (await storedState(firm)).providers
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(({ id }) => id);

    const oldest = oldestFirst.at(0) ?? panic("no provider");

    const shown = await readSettings(firm);
    expect(shown.providers.map(({ id }) => id)).toEqual(
      oldestFirst.slice(0, PROVIDER_LIMIT),
    );
    expect(shown.truncatedLists).toEqual(["providers"]);
    const refused = await send(firm, oidcRequest(firm));
    expect(refused.status, refused.text).toBe(409);

    const removed = await send(firm, {
      method: "DELETE",
      path: `/providers/${oldest}`,
    });
    expect(removed.status, removed.text).toBe(200);
    const next = await readSettings(firm);
    expect(next.providers.map(({ id }) => id)).toEqual(oldestFirst.slice(1));
    expect(next.truncatedLists).toEqual([]);
  });

  test("above the limit, sign-in finds the provider of the person's domain and a member still gets a list", async () => {
    const firm = await createFirm();
    await seedProviders(firm, PROVIDER_LIMIT + 1);
    const parent = `parent-${unique()}.test`;
    const branch = `branch.${parent}`;
    const added = await registerProvider(db, firm.organizationId, [
      `first-${unique()}.test`,
      branch,
    ]);

    // Registered last, so it stands behind a full list of the firm's others.
    const found = await discoverSsoByEmailDomain(branch);
    expect(found.map(({ providerId }) => providerId)).toEqual([
      added.providerId,
    ]);
    // A provider for a subdomain does not cover the domain above it.
    await db
      .insert(organizationSsoDomain)
      .values(domainRow(firm.organizationId, parent, SEEDED_AT));
    expect(await discoverSsoByEmailDomain(parent)).toEqual([]);

    expect(await discoverSsoByEmailDomain(firm.domain)).toHaveLength(
      PROVIDER_LIMIT,
    );
    const listedFor = async (userId: Firm["userId"]) =>
      (
        await listOrgSsoProvidersForMember({
          organizationId: firm.organizationId,
          userId,
        })
      ).map(({ providerId }) => providerId);
    const listed = await listedFor(firm.userId);
    expect(listed).toHaveLength(PROVIDER_LIMIT);
    expect(listed).not.toContain(added.providerId);

    // The provider that signs this member in leads the list; the others keep
    // their order.
    await db.insert(account).values({
      id: Bun.randomUUIDv7(),
      accountId: unique(),
      providerId: added.providerId,
      userId: firm.userId,
      ssoProviderId: added.id,
      createdAt: SEEDED_AT,
      updatedAt: SEEDED_AT,
    });
    expect(await listedFor(firm.userId)).toEqual([
      added.providerId,
      ...listed.slice(0, -1),
    ]);
    // Another member's binding does not change the list.
    const colleague = await createFirm();
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId: firm.organizationId,
      userId: colleague.userId,
      role: "member",
      createdAt: SEEDED_AT,
    });
    expect(await listedFor(colleague.userId)).toEqual(listed);
  });

  test("another organization's providers do not count", async () => {
    const full = await createFirm();
    await seedProviders(full, PROVIDER_LIMIT);
    const firm = await createFirm();

    const created = await send(firm, oidcRequest(firm));
    expect(created.status, created.text).toBe(200);
  });
});

describe("the number of domains", () => {
  test("stops one more domain at the limit", async () => {
    const firm = await createFirm();
    await seedDomainsUpTo(firm, DOMAIN_LIMIT - 1);
    const last = await send(firm, domainRequest(`last-${unique()}.test`));
    expect(last.status, last.text).toBe(200);
    const before = await storedState(firm);
    expect(before.domains).toHaveLength(DOMAIN_LIMIT);

    const refused = await send(firm, domainRequest(`more-${unique()}.test`));
    expect(refused.status, refused.text).toBe(409);
    expect(refusalOf(refused)).toEqual({
      code: "sso_domain_limit_reached",
      message: "An organization can list at most 100 SSO domains",
    });
    // A domain already listed is named as such, not as one too many.
    const repeated = await send(firm, domainRequest(firm.domain));
    expect(repeated.status, repeated.text).toBe(409);
    expect(refusalOf(repeated).code).toBe("domain_already_exists");

    expect(await storedState(firm)).toEqual(before);
    const settings = await readSettings(firm);
    expect(settings.domains).toHaveLength(DOMAIN_LIMIT);
    expect(settings.truncatedLists).toEqual([]);
  });

  test("the settings open above the limit, and one more is still refused", async () => {
    const firm = await createFirm();
    await seedDomainsUpTo(firm, DOMAIN_LIMIT + 1);

    const settings = await readSettings(firm);
    expect(settings.domains).toHaveLength(DOMAIN_LIMIT);
    expect(settings.truncatedLists).toEqual(["domains"]);
    const refused = await send(firm, domainRequest(`more-${unique()}.test`));
    expect(refused.status, refused.text).toBe(409);
  });
});

test("the settings open with more requests to join than they show, the longest waiting first", async () => {
  const firm = await createFirm();
  const waiting = await seedRequests(firm, SHOWN_REQUESTS + 1);
  const longest = waiting.at(0) ?? panic("no request");

  const shown = await readSettings(firm);
  expect(shown.pendingMembers.map(({ id }) => id)).toEqual(
    waiting.slice(0, SHOWN_REQUESTS),
  );
  expect(shown.truncatedLists).toEqual(["pendingMembers"]);

  const answered = await send(firm, {
    method: "POST",
    path: `/pending-members/${longest}/reject`,
  });
  expect(answered.status, answered.text).toBe(200);
  const next = await readSettings(firm);
  expect(next.pendingMembers.map(({ id }) => id)).toEqual(waiting.slice(1));
  expect(next.truncatedLists).toEqual([]);
});

describe("a directory token the directory plugin refuses", () => {
  test("one more than the limit names the limit", async () => {
    const firm = await createFirm();
    for (let created = 0; created < TOKEN_LIMIT; created += 1) {
      await createToken(firm);
    }
    const before = await storedState(firm);

    const refused = await send(firm, TOKEN_REQUEST);
    expect(refused.status, refused.text).toBe(409);
    expect(refusalOf(refused).code).toBe("scim_token_limit_reached");
    expect(await storedState(firm)).toEqual(before);
  });

  test("revoking one stored as expired says it is no longer active", async () => {
    const firm = await createFirm();
    const { id } = await createToken(firm);
    await db
      .update(scimManagedCredential)
      .set({ status: "expired" })
      .where(eq(scimManagedCredential.credentialId, id));
    const before = await storedState(firm);

    const refused = await send(firm, {
      method: "DELETE",
      path: `/scim-tokens/${id}`,
    });
    expect(refused.status, refused.text).toBe(409);
    expect(refusalOf(refused).code).toBe("scim_token_not_active");
    expect(await storedState(firm)).toEqual(before);
  });

  // Called below the endpoint: the plugin's five attempts repeat its queries,
  // which the served pipeline refuses in tests.
  test.each(["creating", "revoking"] as const)(
    "%s one on a connection that keeps changing asks to try again",
    async (change) => {
      const firm = await createFirm();
      const { id } = await createToken(firm);
      const before = await storedState(firm);
      const request = {
        organizationId: firm.organizationId,
        actorId: firm.userId,
        recordAuditEvent: auditRecorderDouble(),
      };

      // The plugin finds its revision taken each time it tries.
      const refused = await whileWritesFail(
        "scim_managed_connection",
        "UPDATE",
        "RETURN NULL;",
        async () =>
          change === "creating"
            ? await createOrganizationScimToken(request)
            : await revokeOrganizationScimToken({
                ...request,
                credentialId: id,
              }),
      );

      const refusal = refused.isErr()
        ? mapScimManagementError(refused.error)
        : panic("The change went through");
      expect(refusal).toMatchObject({
        status: 409,
        code: "scim_operation_failed",
        message:
          "The SCIM connection changed while this request ran. Try again.",
      });
      expect(await storedState(firm)).toEqual(before);
    },
  );
});
