import { panic } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { TWO_FACTOR_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/two-factor-policy";
import { createTestState } from "@stll/test-state";

import {
  member,
  oauthClient,
  oauthConsent,
  organizationAiClientPolicy,
  organizationTrustedIssuer,
  organizationTwoFactorPolicy,
  session,
  twoFactor,
  user,
} from "@/api/db/auth-schema";
import {
  auditLogs,
  organizationSettings,
  organizationToolCredentials,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { getAiClientPolicyExemptClientIds } from "@/api/lib/auth/ai-client-connection";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  decryptContent,
  encryptContent,
  toolCredentialCipher,
} from "@/api/lib/content-encryption";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  addMember,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// The settings that decide who and what reaches an organization, each changed
// through its served route: who may, what is stored, what the log says, and
// that a refusal or a neighbouring organization is left exactly as it was.
// The rules behind the two-factor, assistant and issuer settings have their
// own suites in `lib/auth`.

// timeout: real email-code sign-ins and the settings routes run against an
// in-process database.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

const OWNER_NAME = "Helena Marsh";
const ADMIN_NAME = "Tobias Reinholt";

const ISSUERS = "https://identity.anthropic.com/issuers";

const FIRM_KEYS = {
  deepl: "dl-linden-current-5520",
  search: "tv-linden-current-7731",
  fetch: "jn-linden-current-9042",
};
const NEIGHBOUR_KEYS = {
  deepl: "dl-harbour-current-1180",
  search: "tv-harbour-current-2291",
  fetch: "jn-harbour-current-3302",
};

type KeyName = keyof typeof FIRM_KEYS;

type Organization = {
  id: SafeId<"organization">;
  /** The member whose assistant access the settings page changes. */
  associateMemberId: string;
  issuerId: string;
};

let db: TestDatabase;
let owner: HumanBrowser;
let admin: HumanBrowser;
let associate: HumanBrowser;
let neighbourOwner: HumanBrowser;
let firm: Organization;
let neighbour: Organization;

const server = serveRoutesForTest(organizationSettingsRoute);
const testFetch = createTestFetch();

const memberIdOf = async (organizationId: string, userId: string) =>
  (
    await db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
  ).at(0)?.id ?? panic("the fixture member is missing");

const setAdminRole = async (role: "admin" | "member" | "intern" | "external") =>
  await db
    .update(member)
    .set({ role })
    .where(
      and(eq(member.organizationId, firm.id), eq(member.userId, admin.userId)),
    );

const storedKeys = async (
  organizationId: SafeId<"organization">,
  keys: typeof FIRM_KEYS,
) => {
  const [deepl, search, fetchKey] = await Promise.all([
    encryptContent(organizationId, keys.deepl),
    encryptContent(organizationId, keys.search),
    encryptContent(organizationId, keys.fetch),
  ]);
  return {
    deeplApiKeyEncrypted: deepl.ciphertext,
    deeplApiKeyIv: deepl.iv,
    webSearchApiKeyEncrypted: search.ciphertext,
    webSearchApiKeyIv: search.iv,
    urlFetchApiKeyEncrypted: fetchKey.ciphertext,
    urlFetchApiKeyIv: fetchKey.iv,
  };
};

const seedSettings = async (
  { id, issuerId }: Organization,
  createdBy: string,
  keys: typeof FIRM_KEYS,
) => {
  await db.insert(organizationTrustedIssuer).values({
    id: issuerId,
    organizationId: id,
    issuer: `${ISSUERS}/current`,
    createdBy,
  });
  await db.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId: id,
    ...(await storedKeys(id, keys)),
  });
};

testState.beforeAll(async () => {
  db = await initAgentAuthTestDb();
  const person = async (name: string) => {
    const browser = await signInHuman(`access-${unique()}@stella.dev`);
    await db.update(user).set({ name }).where(eq(user.id, browser.userId));
    return browser;
  };
  owner = await person(OWNER_NAME);
  admin = await person(ADMIN_NAME);
  associate = await person("Ines Carvalho");
  neighbourOwner = await person("Piotr Zielonka");

  const organizationOf = async (founder: HumanBrowser, name: string) => {
    const created = await createOrganization(founder, name);
    await founder.setActiveOrganization(created.id);
    await addMember(db, created.id, associate.userId);
    return {
      id: toSafeId<"organization">(created.id),
      associateMemberId: await memberIdOf(created.id, associate.userId),
      issuerId: Bun.randomUUIDv7(),
    };
  };
  firm = await organizationOf(owner, "linden-chambers");
  neighbour = await organizationOf(neighbourOwner, "harbour-law");
  await addMember(db, firm.id, admin.userId);
  await setAdminRole("admin");
  await admin.setActiveOrganization(firm.id);
  await associate.setActiveOrganization(firm.id);
});

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const enrolInTwoFactor = async (userId: string) => {
  await db.insert(twoFactor).values({
    id: Bun.randomUUIDv7(),
    userId,
    secret: "unused-by-these-routes",
    backupCodes: "unused-by-these-routes",
    verified: true,
  });
  await db
    .update(user)
    .set({ twoFactorEnabled: true })
    .where(eq(user.id, userId));
};

// Every test starts from the same two organizations.
beforeEach(async () => {
  const organizations = [firm.id, neighbour.id];
  await db
    .delete(organizationTwoFactorPolicy)
    .where(inArray(organizationTwoFactorPolicy.organizationId, organizations));
  await db
    .delete(organizationAiClientPolicy)
    .where(inArray(organizationAiClientPolicy.organizationId, organizations));
  await db
    .delete(organizationTrustedIssuer)
    .where(inArray(organizationTrustedIssuer.organizationId, organizations));
  await db
    .delete(organizationSettings)
    .where(inArray(organizationSettings.organizationId, organizations));
  await db
    .delete(oauthConsent)
    .where(inArray(oauthConsent.referenceId, organizations));
  await db
    .update(member)
    .set({ aiClientAccess: false })
    .where(inArray(member.organizationId, organizations));
  await setAdminRole("admin");
  const people = [owner.userId, admin.userId, associate.userId];
  await db.delete(twoFactor).where(inArray(twoFactor.userId, people));
  // Two-factor changes need a recent sign-in, however long the suite runs.
  await db
    .update(session)
    .set({ createdAt: sql`now()` })
    .where(inArray(session.userId, people));
  for (const userId of people) {
    await enrolInTwoFactor(userId);
  }
  await seedSettings(firm, owner.userId, FIRM_KEYS);
  await seedSettings(neighbour, neighbourOwner.userId, NEIGHBOUR_KEYS);
});

type KeyRow = typeof organizationSettings.$inferSelect;

const KEY_COLUMNS = {
  deepl: (row: KeyRow) => [row.deeplApiKeyEncrypted, row.deeplApiKeyIv],
  search: (row: KeyRow) => [
    row.webSearchApiKeyEncrypted,
    row.webSearchApiKeyIv,
  ],
  fetch: (row: KeyRow) => [row.urlFetchApiKeyEncrypted, row.urlFetchApiKeyIv],
} satisfies Record<KeyName, (row: KeyRow) => (Buffer | null)[]>;

const readKey = async (
  organizationId: SafeId<"organization">,
  name: KeyName,
): Promise<string | null> => {
  const row = (
    await db
      .select()
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
  ).at(0);
  const [ciphertext, iv] =
    row === undefined ? [null, null] : KEY_COLUMNS[name](row);
  if (!ciphertext && !iv) {
    return null;
  }
  if (!ciphertext || !iv) {
    return panic(`half of the ${name} key is stored`);
  }
  const key = await decryptContent(organizationId, ciphertext, iv);
  // What the column holds is not the key itself.
  expect(ciphertext.toString("latin1")).not.toContain(key);
  return key;
};

/** Every setting under test, as the database holds it. */
const settingsOf = async ({ id, associateMemberId }: Organization) => ({
  twoFactor:
    (
      await db
        .select({ value: organizationTwoFactorPolicy.requirement })
        .from(organizationTwoFactorPolicy)
        .where(eq(organizationTwoFactorPolicy.organizationId, id))
    ).at(0)?.value ?? null,
  assistants:
    (
      await db
        .select({ value: organizationAiClientPolicy.mode })
        .from(organizationAiClientPolicy)
        .where(eq(organizationAiClientPolicy.organizationId, id))
    ).at(0)?.value ?? null,
  allowedMembers: (
    await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, id), member.aiClientAccess))
  ).map((row) => (row.id === associateMemberId ? "associate" : row.id)),
  issuers: await db
    .select({
      id: organizationTrustedIssuer.id,
      issuer: organizationTrustedIssuer.issuer,
      createdBy: organizationTrustedIssuer.createdBy,
    })
    .from(organizationTrustedIssuer)
    .where(eq(organizationTrustedIssuer.organizationId, id))
    .orderBy(asc(organizationTrustedIssuer.issuer)),
  keys: {
    deepl: await readKey(id, "deepl"),
    search: await readKey(id, "search"),
    fetch: await readKey(id, "fetch"),
  },
});

type Settings = Awaited<ReturnType<typeof settingsOf>>;

const auditIds = async (organizationId: SafeId<"organization">) =>
  new Set(
    (
      await db
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId))
    ).map(({ id }) => id),
  );

/** Both organizations now, and the log entries each gains from here on. */
const observe = async () => {
  const loggedBefore = {
    firm: await auditIds(firm.id),
    neighbour: await auditIds(neighbour.id),
  };
  const before = {
    firm: await settingsOf(firm),
    neighbour: await settingsOf(neighbour),
  };
  const newAudits = async (organization: "firm" | "neighbour") =>
    (
      await db
        .select()
        .from(auditLogs)
        .where(
          eq(
            auditLogs.organizationId,
            organization === "firm" ? firm.id : neighbour.id,
          ),
        )
    ).filter(({ id }) => !loggedBefore[organization].has(id));
  return {
    before,
    newAudits,
    expectNothingChanged: async () => {
      expect({
        firm: await settingsOf(firm),
        neighbour: await settingsOf(neighbour),
      }).toEqual(before);
      expect(await newAudits("firm")).toEqual([]);
      expect(await newAudits("neighbour")).toEqual([]);
    },
  };
};

/** Answers every key check with `status`; `null` is an unreachable service. */
const answerKeyChecks = (status: number | null) => {
  const checks: { request: string; authorization: string | null }[] = [];
  testFetch.set(
    Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        checks.push({
          request: `${init?.method ?? "GET"} ${input instanceof Request ? input.url : input.toString()}`,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (status === null) {
          throw new TypeError("the service cannot be reached");
        }
        return await Promise.resolve(Response.json([], { status }));
      },
      { preconnect: fetch.preconnect },
    ),
  );
  return checks;
};

type Call = {
  method: "GET" | "PUT" | "POST" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

const send = async (
  browser: HumanBrowser | null,
  { method, path, body }: Call,
) =>
  await server.fetch(
    new Request(`http://localhost/organization-settings${path}`, {
      method,
      headers: {
        ...(browser === null ? {} : { cookie: browser.cookieHeader() }),
        origin: "http://localhost:3000",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

type Change = {
  /** The request, once the fixture's ids exist. */
  call: () => Call;
  answer: (actorName: string) => Record<string, unknown>;
  /** The state the change starts from, when not the usual one. */
  given?: () => Promise<unknown>;
  /** The firm's settings afterwards; `id` is the one the answer names. */
  after: (before: Settings, actor: HumanBrowser, id: string) => Settings;
  audit: (id: string) => {
    action: string;
    metadata: Record<string, unknown>;
    changes: Record<string, unknown> | null;
  };
  /** The key check the service receives; none for every other change. */
  check?: { request: string; authorization: string };
};

const answerSchema = v.looseObject({ id: v.optional(v.string()) });

const NOTHING_ENDED = {
  endedConnections: 0,
  endedRefreshTokens: 0,
  endedApiKeys: 0,
};

const keyAudit = (field: string, change: "set" | "cleared") => () => ({
  action: "update",
  metadata: { field, change },
  changes: null,
});

const CHANGES = {
  "require two-factor": {
    call: () => ({
      method: "PUT",
      path: "/two-factor/policy",
      body: { requirement: "required" },
    }),
    answer: () => ({ requirement: "required" }),
    after: (before) => ({ ...before, twoFactor: "required" }),
    audit: () => ({
      action: "update",
      metadata: {
        setting: "two_factor_policy",
        requirement: "required",
        previousRequirement: "optional",
      },
      changes: null,
    }),
  },
  "limit assistants to allowed members": {
    call: () => ({
      method: "PUT",
      path: "/ai-clients/policy",
      body: { mode: "allowed_members" },
    }),
    answer: () => ({ mode: "allowed_members", disconnectedConnections: 0 }),
    after: (before) => ({ ...before, assistants: "allowed_members" }),
    audit: () => ({
      action: "ai_client.policy_changed",
      metadata: {
        setting: "ai_client_policy",
        mode: "allowed_members",
        previousMode: "all_members",
        ...NOTHING_ENDED,
      },
      changes: {
        aiClientAccessMode: { old: "all_members", new: "allowed_members" },
      },
    }),
  },
  "make two-factor optional again": {
    given: async () =>
      await db
        .insert(organizationTwoFactorPolicy)
        .values({ organizationId: firm.id, requirement: "required" }),
    call: () => ({
      method: "PUT",
      path: "/two-factor/policy",
      body: { requirement: "optional" },
    }),
    answer: () => ({ requirement: "optional" }),
    after: (before) => ({ ...before, twoFactor: "optional" }),
    audit: () => ({
      action: "update",
      metadata: {
        setting: "two_factor_policy",
        requirement: "optional",
        previousRequirement: "required",
      },
      changes: null,
    }),
  },
  "open assistants to every member again": {
    given: async () =>
      await db
        .insert(organizationAiClientPolicy)
        .values({ organizationId: firm.id, mode: "allowed_members" }),
    call: () => ({
      method: "PUT",
      path: "/ai-clients/policy",
      body: { mode: "all_members" },
    }),
    answer: () => ({ mode: "all_members", disconnectedConnections: 0 }),
    after: (before) => ({ ...before, assistants: "all_members" }),
    audit: () => ({
      action: "ai_client.policy_changed",
      metadata: {
        setting: "ai_client_policy",
        mode: "all_members",
        previousMode: "allowed_members",
        ...NOTHING_ENDED,
      },
      changes: {
        aiClientAccessMode: { old: "allowed_members", new: "all_members" },
      },
    }),
  },
  "allow a member's assistants": {
    call: () => ({
      method: "PUT",
      path: `/ai-clients/members/${firm.associateMemberId}`,
      body: { allowed: true },
    }),
    answer: () => ({
      memberId: firm.associateMemberId,
      allowed: true,
      disconnectedConnections: 0,
    }),
    after: (before) => ({ ...before, allowedMembers: ["associate"] }),
    audit: () => ({
      action: "ai_client.member_access_changed",
      metadata: {
        setting: "ai_client_member_access",
        memberId: firm.associateMemberId,
        ...NOTHING_ENDED,
      },
      changes: { aiClientAccess: { old: false, new: true } },
    }),
  },
  "trust an issuer": {
    call: () => ({
      method: "POST",
      path: "/auto-connect/issuers",
      // Pasted with a trailing slash; stored as assertions carry it.
      body: { issuer: `${ISSUERS}/second/` },
    }),
    answer: (actorName) => ({
      id: expect.any(String),
      issuer: `${ISSUERS}/second`,
      createdAt: expect.any(String),
      createdByName: actorName,
    }),
    after: (before, actor, id) => ({
      ...before,
      issuers: [
        ...before.issuers,
        { id, issuer: `${ISSUERS}/second`, createdBy: actor.userId },
      ],
    }),
    audit: (id) => ({
      action: "auto_connect.issuer_trusted",
      metadata: {
        setting: "auto_connect",
        issuerId: id,
        issuer: `${ISSUERS}/second`,
      },
      changes: { issuer: { old: null, new: `${ISSUERS}/second` } },
    }),
  },
  "stop trusting an issuer": {
    call: () => ({
      method: "DELETE",
      path: `/auto-connect/issuers/${firm.issuerId}`,
    }),
    answer: () => ({ deleted: true, id: firm.issuerId }),
    after: (before) => ({ ...before, issuers: [] }),
    audit: () => ({
      action: "auto_connect.issuer_removed",
      metadata: {
        setting: "auto_connect",
        issuerId: firm.issuerId,
        issuer: `${ISSUERS}/current`,
      },
      changes: { issuer: { old: `${ISSUERS}/current`, new: null } },
    }),
  },
  "replace the DeepL key": {
    call: () => ({
      method: "POST",
      path: "/deepl",
      body: { apiKey: "  dl-linden-renewed-6613:fx " },
    }),
    check: {
      request: "GET https://api-free.deepl.com/v2/languages?type=target",
      authorization: "DeepL-Auth-Key dl-linden-renewed-6613:fx",
    },
    answer: () => ({
      apiKeyMasked: "****************",
      tier: "free",
    }),
    after: (before) => ({
      ...before,
      keys: { ...before.keys, deepl: "dl-linden-renewed-6613:fx" },
    }),
    audit: keyAudit("deeplApiKey", "set"),
  },
  "delete the DeepL key": {
    call: () => ({ method: "DELETE", path: "/deepl" }),
    answer: () => ({ deleted: true }),
    after: (before) => ({ ...before, keys: { ...before.keys, deepl: null } }),
    audit: keyAudit("deeplApiKey", "cleared"),
  },
  "replace the search key": {
    call: () => ({
      method: "POST",
      path: "/web-search-key",
      body: { kind: "search", apiKey: " tv-linden-renewed-8824 " },
    }),
    check: {
      request: "POST https://api.tavily.com/search",
      authorization: "Bearer tv-linden-renewed-8824",
    },
    answer: () => ({
      kind: "search",
      apiKeyMasked: "****************",
    }),
    after: (before) => ({
      ...before,
      keys: { ...before.keys, search: "tv-linden-renewed-8824" },
    }),
    audit: keyAudit("webSearchApiKey", "set"),
  },
  "delete the search key": {
    call: () => ({
      method: "DELETE",
      path: "/web-search-key",
      body: { kind: "search" },
    }),
    answer: () => ({ kind: "search", deleted: true }),
    after: (before) => ({ ...before, keys: { ...before.keys, search: null } }),
    audit: keyAudit("webSearchApiKey", "cleared"),
  },
  "replace the page reader key": {
    call: () => ({
      method: "POST",
      path: "/web-search-key",
      body: { kind: "fetch", apiKey: " jn-linden-renewed-1035 " },
    }),
    check: {
      request: "GET https://r.jina.ai/https://example.com",
      authorization: "Bearer jn-linden-renewed-1035",
    },
    answer: () => ({
      kind: "fetch",
      apiKeyMasked: "****************",
    }),
    after: (before) => ({
      ...before,
      keys: { ...before.keys, fetch: "jn-linden-renewed-1035" },
    }),
    audit: keyAudit("urlFetchApiKey", "set"),
  },
  "delete the page reader key": {
    call: () => ({
      method: "DELETE",
      path: "/web-search-key",
      body: { kind: "fetch" },
    }),
    answer: () => ({ kind: "fetch", deleted: true }),
    after: (before) => ({ ...before, keys: { ...before.keys, fetch: null } }),
    audit: keyAudit("urlFetchApiKey", "cleared"),
  },
} satisfies Record<string, Change>;

const changeNames = Object.keys(CHANGES).filter(
  (name): name is keyof typeof CHANGES => name in CHANGES,
);
const changeOf = (name: keyof typeof CHANGES): Change => CHANGES[name];

const keyCall = (kind: KeyName, apiKey: string): Call =>
  kind === "deepl"
    ? { method: "POST", path: "/deepl", body: { apiKey } }
    : { method: "POST", path: "/web-search-key", body: { kind, apiKey } };

describe("changing an organization's access settings", () => {
  describe.each([
    { role: "owner", name: OWNER_NAME },
    { role: "administrator", name: ADMIN_NAME },
  ] as const)("as an $role", ({ role, name: actorName }) => {
    test.each(changeNames)(
      "%s: saved, logged and kept to their own organization",
      async (name) => {
        const change = changeOf(name);
        const actor = role === "owner" ? owner : admin;
        await change.given?.();
        const start = await observe();
        const checks = answerKeyChecks(200);

        const response = await send(actor, change.call());
        const text = await response.text();
        expect(response.status, text).toBe(200);
        const answer = v.parse(answerSchema, JSON.parse(text));
        expect(answer).toEqual(change.answer(actorName));

        const expected = change.after(
          start.before.firm,
          actor,
          answer.id ?? "",
        );
        expect({
          firm: await settingsOf(firm),
          neighbour: await settingsOf(neighbour),
        }).toEqual({ firm: expected, neighbour: start.before.neighbour });
        const { action, metadata, changes } = change.audit(answer.id ?? "");
        const audits = await start.newAudits("firm");
        expect(audits).toEqual([
          expect.objectContaining({
            userId: actor.userId,
            resourceType: "organization_settings",
            resourceId: firm.id,
            action,
            // Beside what the change records, the address it came from.
            metadata: expect.objectContaining(metadata),
            changes,
          }),
        ]);
        expect(await start.newAudits("neighbour")).toEqual([]);
        expect(checks).toEqual(
          change.check === undefined ? [] : [change.check],
        );

        // No key, replaced or new, is in the answer or the log.
        const published = `${text}${JSON.stringify(audits)}`;
        for (const key of [
          ...Object.values(FIRM_KEYS),
          ...Object.values(expected.keys),
        ]) {
          if (key !== null) {
            expect(published).not.toContain(key);
          }
        }
      },
    );
  });

  test.each(changeNames)(
    "%s: refused to everyone who is not an owner or administrator now",
    async (name) => {
      const change = changeOf(name);
      await change.given?.();
      const start = await observe();
      const checks = answerKeyChecks(200);

      const signedOut = await send(null, change.call());
      expect(signedOut.status, await signedOut.text()).toBe(401);
      const ordinaryMember = await send(associate, change.call());
      expect(ordinaryMember.status, await ordinaryMember.text()).toBe(403);
      // The administrator meets every other condition, so only the role they
      // hold now refuses them.
      for (const role of ["member", "intern", "external"] as const) {
        await setAdminRole(role);
        const demoted = await send(admin, change.call());
        expect(demoted.status, `${role}: ${await demoted.text()}`).toBe(403);
      }

      await start.expectNothingChanged();
      // A key is not even tried for someone who may not save it.
      expect(checks).toEqual([]);
    },
  );

  type Refusal = {
    name: string;
    call: () => Call;
    /** What the key service answers; `null` is unreachable. */
    service?: number | null;
    status: number;
    code?: string;
    /** Puts the firm in the state that refuses the change. */
    given?: () => Promise<unknown>;
  };

  const refusedKey = (
    kind: KeyName,
    service: number | null,
    status: number,
    code: string,
  ): Refusal => ({
    name: `a ${kind} key when the service ${service === null ? "is unreachable" : `answers ${String(service)}`}`,
    call: () => keyCall(kind, "refused-linden-key-4406"),
    service,
    status,
    code,
  });

  const REFUSALS: Refusal[] = [
    {
      name: "requiring two-factor without having it, which would lock the administrator out",
      call: () => CHANGES["require two-factor"].call(),
      given: async () =>
        await db.delete(twoFactor).where(eq(twoFactor.userId, admin.userId)),
      status: 400,
      code: "two_factor_enabler_not_covered",
    },
    {
      name: "a two-factor change from a sign-in that is no longer recent",
      call: () => CHANGES["require two-factor"].call(),
      given: async () =>
        await db
          .update(session)
          .set({ createdAt: sql`now() - interval '10 minutes'` })
          .where(eq(session.userId, admin.userId)),
      status: 403,
      code: TWO_FACTOR_SETTINGS_REFUSAL_CODE.signInRequired,
    },
    {
      name: "a two-factor requirement that does not exist",
      call: () => ({
        method: "PUT",
        path: "/two-factor/policy",
        body: { requirement: "sometimes" },
      }),
      status: 422,
    },
    {
      name: "an assistant policy that does not exist",
      call: () => ({
        method: "PUT",
        path: "/ai-clients/policy",
        body: { mode: "nobody" },
      }),
      status: 422,
    },
    {
      name: "allowing the assistants of another organization's member",
      call: () => ({
        method: "PUT",
        path: `/ai-clients/members/${neighbour.associateMemberId}`,
        body: { allowed: true },
      }),
      status: 404,
      code: "ai_client_access_member_not_found",
    },
    {
      name: "trusting an issuer outside Claude's identity service",
      call: () => ({
        method: "POST",
        path: "/auto-connect/issuers",
        body: { issuer: "https://identity.linden-chambers.test/issuers/own" },
      }),
      status: 422,
    },
    {
      name: "trusting an eleventh issuer",
      call: () => CHANGES["trust an issuer"].call(),
      given: async () =>
        await db.insert(organizationTrustedIssuer).values(
          Array.from({ length: 9 }, (_, index) => ({
            id: Bun.randomUUIDv7(),
            organizationId: firm.id,
            issuer: `${ISSUERS}/further-${String(index)}`,
            createdBy: owner.userId,
          })),
        ),
      status: 409,
      code: "auto_connect_issuer_limit_reached",
    },
    {
      name: "removing another organization's issuer",
      call: () => ({
        method: "DELETE",
        path: `/auto-connect/issuers/${neighbour.issuerId}`,
      }),
      status: 404,
      code: "auto_connect_issuer_not_found",
    },
    refusedKey("deepl", 403, 400, "deepl_key_rejected"),
    refusedKey("deepl", 456, 400, "deepl_quota_exceeded"),
    refusedKey("deepl", 429, 429, "provider_rate_limited"),
    refusedKey("deepl", null, 502, "internal_error"),
    refusedKey("search", 401, 400, "provider_key_rejected"),
    refusedKey("search", 429, 429, "provider_rate_limited"),
    refusedKey("search", 500, 502, "internal_error"),
    refusedKey("fetch", 403, 400, "provider_key_rejected"),
    refusedKey("fetch", 429, 429, "provider_rate_limited"),
    refusedKey("fetch", null, 502, "internal_error"),
    {
      name: "a blank DeepL key",
      call: () => keyCall("deepl", "   "),
      status: 400,
    },
    {
      name: "a blank search key",
      call: () => keyCall("search", "   "),
      status: 400,
    },
    {
      name: "deleting a key of an unknown kind",
      call: () => ({
        method: "DELETE",
        path: "/web-search-key",
        body: { kind: "deepl" },
      }),
      status: 422,
    },
  ];

  test.each(REFUSALS)(
    "refuses $name and leaves everything as it was",
    async ({ call, service, status, code, given }) => {
      await given?.();
      const start = await observe();
      const checks = answerKeyChecks(service === undefined ? 200 : service);

      const response = await send(admin, call());
      const text = await response.text();
      expect(response.status, text).toBe(status);
      if (code !== undefined) {
        expect(JSON.parse(text)).toMatchObject({ code });
      }
      expect(text).not.toContain("refused-linden-key-4406");

      await start.expectNothingChanged();
      expect(checks).toHaveLength(service === undefined ? 0 : 1);
    },
  );
});

describe("asking for what already holds", () => {
  // The first time changes the setting; the second is answered alike, and
  // neither the settings nor the log gain anything from it.
  test.each([
    "require two-factor",
    "make two-factor optional again",
    "delete the DeepL key",
    "delete the search key",
    "delete the page reader key",
  ] as const)("%s, sent twice, is logged once", async (name) => {
    const change = changeOf(name);
    await change.given?.();
    const first = await observe();
    const firstResponse = await send(admin, change.call());
    expect(firstResponse.status).toBe(200);
    const firstAnswer = await firstResponse.json();
    expect(await first.newAudits("firm")).toHaveLength(1);

    const second = await observe();
    const again = await send(admin, change.call());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(firstAnswer);
    await second.expectNothingChanged();
  });

  test("an organization that never saved a setting logs neither a default nor a missing key", async () => {
    await db
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, firm.id));
    const start = await observe();
    for (const name of [
      "make two-factor optional again",
      "delete the DeepL key",
      "delete the search key",
      "delete the page reader key",
    ] as const) {
      const change = changeOf(name);
      const response = await send(admin, change.call());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(change.answer(ADMIN_NAME));
    }
    expect(await start.newAudits("firm")).toEqual([]);
  });

  test.each([
    { name: "delete the DeepL key", lost: { deeplApiKeyIv: null } },
    { name: "delete the search key", lost: { webSearchApiKeyIv: null } },
    { name: "delete the page reader key", lost: { urlFetchApiKeyIv: null } },
  ] as const)(
    "$name still clears and logs a key that can no longer be read",
    async ({ name, lost }) => {
      const change = changeOf(name);
      const start = await observe();
      await db
        .update(organizationSettings)
        .set(lost)
        .where(eq(organizationSettings.organizationId, firm.id));

      expect((await send(admin, change.call())).status).toBe(200);

      expect(await settingsOf(firm)).toEqual(
        change.after(start.before.firm, admin, ""),
      );
      expect(await start.newAudits("firm")).toHaveLength(1);
    },
  );
});

describe("what a change means for the people it reaches", () => {
  /** Connects an app for a member, as their consent leaves it stored. */
  const connect = async (
    { userId }: HumanBrowser,
    organizationId: SafeId<"organization">,
    clientId: string,
  ) => {
    await db
      .insert(oauthClient)
      .values({
        id: Bun.randomUUIDv7(),
        clientId,
        redirectUris: ["https://assistant.linden-chambers.test/callback"],
      })
      .onConflictDoNothing();
    await db.insert(oauthConsent).values({
      id: Bun.randomUUIDv7(),
      clientId,
      userId,
      referenceId: organizationId,
      scopes: ["openid"],
    });
  };
  const connected = async (organizationId: SafeId<"organization">) =>
    (
      await db
        .select({
          userId: oauthConsent.userId,
          clientId: oauthConsent.clientId,
        })
        .from(oauthConsent)
        .where(eq(oauthConsent.referenceId, organizationId))
    )
      .map(({ userId, clientId }) => `${userId ?? "nobody"} ${clientId}`)
      .toSorted();

  test.each([
    {
      name: "limiting assistants",
      call: () => CHANGES["limit assistants to allowed members"].call(),
      allowedBefore: false,
      audit: "ai_client.policy_changed",
    },
    {
      name: "taking a member's assistants away",
      call: () => ({
        method: "PUT" as const,
        path: `/ai-clients/members/${firm.associateMemberId}`,
        body: { allowed: false },
      }),
      allowedBefore: true,
      audit: "ai_client.member_access_changed",
    },
  ])(
    "$name disconnects the member's assistant here, and nothing else",
    async ({ call, allowedBefore, audit }) => {
      // stella's own apps are named by the deployment's public address.
      testState.setConfig("FRONTEND_URL", "https://app.linden-chambers.test");
      const assistant = `assistant-${unique()}`;
      const ownApp =
        getAiClientPolicyExemptClientIds().at(0) ??
        panic("stella names no app of its own");
      await connect(associate, firm.id, assistant);
      await connect(associate, firm.id, ownApp);
      await connect(owner, firm.id, assistant);
      await connect(associate, neighbour.id, assistant);
      if (allowedBefore) {
        await db
          .insert(organizationAiClientPolicy)
          .values({ organizationId: firm.id, mode: "allowed_members" });
        await db
          .update(member)
          .set({ aiClientAccess: true })
          .where(eq(member.id, firm.associateMemberId));
      }
      const start = await observe();

      const response = await send(admin, call());
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(JSON.parse(text)).toMatchObject({ disconnectedConnections: 1 });

      expect(await settingsOf(firm)).toEqual({
        ...start.before.firm,
        assistants: "allowed_members",
        allowedMembers: [],
      });
      expect(await connected(firm.id)).toEqual(
        [
          `${associate.userId} ${ownApp}`,
          `${owner.userId} ${assistant}`,
        ].toSorted(),
      );
      expect(await connected(neighbour.id)).toEqual([
        `${associate.userId} ${assistant}`,
      ]);
      expect(await start.newAudits("firm")).toEqual([
        expect.objectContaining({
          action: audit,
          metadata: expect.objectContaining({ endedConnections: 1 }),
        }),
      ]);
    },
  );

  test("an administrator who requires two-factor still reaches the settings, and a member without it does not", async () => {
    await db.delete(twoFactor).where(eq(twoFactor.userId, associate.userId));
    const availability = { method: "GET", path: "/deepl" } as const;
    expect((await send(associate, availability)).status).toBe(200);

    const required = await send(admin, CHANGES["require two-factor"].call());
    expect(required.status, await required.text()).toBe(200);

    const settings = await send(admin, { method: "GET", path: "/two-factor" });
    expect(settings.status).toBe(200);
    expect(await settings.json()).toMatchObject({ requirement: "required" });
    const kept = await send(associate, availability);
    expect(kept.status).toBe(403);
    expect(await kept.json()).toMatchObject({
      code: "two_factor_setup_required",
    });
  });

  test("only administrators see service choices and key presence, without any key bytes", async () => {
    const call = { method: "GET", path: "/tool-services" } as const;
    expect((await send(associate, call)).status).toBe(403);
    const response = await send(admin, call);
    expect(response.status).toBe(200);
    const settings = await response.json();
    expect(settings).toMatchObject({
      translate: {
        selected: "deepl",
        options: [
          {
            id: "deepl",
            credential: "apiKey",
            hasFirmKey: true,
            sharedAvailable: false,
            keylessAvailable: false,
            region: null,
            actions: [],
          },
        ],
      },
    });
    const shown = JSON.stringify(settings);
    expect(shown).not.toContain("dl-linden");
    expect(shown).not.toContain("apiKeyMasked");
    expect(shown).not.toContain("ciphertext");
    expect(shown).not.toContain("exa");
    expect(
      (
        await send(admin, {
          method: "POST",
          path: "/tool-services",
          body: { job: "search", service: "exa" },
        })
      ).ok,
    ).toBe(false);
  });

  test("service reads never publish firm keys to a response, log or audit", async () => {
    const exaKey = "fake-exa";
    const encrypted = await toolCredentialCipher(firm.id, "exa", "eu").encrypt(
      exaKey,
    );
    await db.insert(organizationToolCredentials).values({
      organizationId: firm.id,
      supplier: "exa",
      region: "eu",
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      updatedBy: admin.userId,
    });
    const output: string[] = [];
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    const record = (chunk: string | Uint8Array) => {
      output.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      );
      return true;
    };
    try {
      await db
        .update(organizationSettings)
        .set({ searchService: "exa", readService: "exa" })
        .where(eq(organizationSettings.organizationId, firm.id));
      const { newAudits } = await observe();
      process.stdout.write = record;
      process.stderr.write = record;
      for (const path of [
        "/tool-services",
        "/web-search-config",
        "/deepl-config",
        "/deepl",
      ]) {
        const answer = await send(admin, { method: "GET", path });
        expect(answer.status).toBe(200);
        output.push(await answer.text());
      }
      const denied = await send(associate, {
        method: "GET",
        path: "/tool-services",
      });
      expect(denied.status).toBe(403);
      output.push(
        await denied.text(),
        JSON.stringify(await newAudits("firm")),
        JSON.stringify(await newAudits("neighbour")),
      );
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
      await db
        .delete(organizationToolCredentials)
        .where(eq(organizationToolCredentials.organizationId, firm.id));
    }
    const shown = output.join("\n");
    for (const key of [
      exaKey,
      ...Object.values(FIRM_KEYS),
      ...Object.values(NEIGHBOUR_KEYS),
      encrypted.ciphertext.toString("base64"),
      encrypted.ciphertext.toString("hex"),
    ]) {
      expect(shown.includes(key)).toBe(false);
    }
  });

  test.each([
    "****************",
    "previous****************",
    "previous****************:fx",
  ])("a displayed mask cannot replace a saved key (%s)", async (apiKey) => {
    const start = await observe();
    const checks = answerKeyChecks(200);
    for (const [path, body] of [
      ["/deepl", { apiKey }],
      ["/web-search-key", { kind: "search", apiKey }],
      ["/web-search-key", { kind: "fetch", apiKey }],
    ] as const) {
      expect((await send(admin, { method: "POST", path, body })).status).toBe(
        400,
      );
    }
    expect(checks).toHaveLength(0);
    await start.expectNothingChanged();
  });

  test("a first key, its replacement and its deletion each take effect at once", async () => {
    // An organization that never saved a setting has no settings row yet.
    await db
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, firm.id));
    answerKeyChecks(200);
    const read = async (browser: HumanBrowser, path: string) => {
      const response = await send(browser, { method: "GET", path });
      const text = await response.text();
      expect(response.status, text).toBe(200);
      return v.parse(v.looseObject({}), JSON.parse(text));
    };
    const save = async (call: Call) => {
      const response = await send(admin, call);
      expect(response.status, await response.text()).toBe(200);
    };
    const shown = async () => ({
      available: await read(associate, "/deepl"),
      deepl: await read(admin, "/deepl-config"),
      web: await read(admin, "/web-search-config"),
    });
    const NONE = { configured: false };

    expect(await shown()).toMatchObject({
      available: { configured: false },
      deepl: NONE,
      web: { search: NONE, fetch: NONE },
    });

    await save({
      method: "POST",
      path: "/deepl",
      body: { apiKey: "first-dl-linden-0127" },
    });
    await save({
      method: "POST",
      path: "/web-search-key",
      body: { kind: "search", apiKey: "first-tv-linden-0238" },
    });
    expect(await shown()).toMatchObject({
      available: { configured: true },
      deepl: { apiKeyMasked: "****************", tier: "pro" },
      web: {
        search: { configured: true, apiKeyMasked: "****************" },
        fetch: NONE,
      },
    });

    await save(CHANGES["replace the DeepL key"].call());
    await save(CHANGES["delete the search key"].call());
    expect(await shown()).toMatchObject({
      available: { configured: true },
      deepl: { apiKeyMasked: "****************", tier: "free" },
      web: { search: NONE, fetch: NONE },
    });

    await save(CHANGES["delete the DeepL key"].call());
    expect(await shown()).toMatchObject({
      available: { configured: false },
      deepl: NONE,
    });
  });

  test.each(["deepl", "search", "fetch"] as const)(
    "the first %s key of an organization without saved settings is kept",
    async (kind) => {
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, firm.id));
      const start = await observe();
      answerKeyChecks(200);

      const response = await send(
        admin,
        keyCall(kind, "first-linden-key-0349"),
      );
      expect(response.status, await response.text()).toBe(200);

      expect(await settingsOf(firm)).toEqual({
        ...start.before.firm,
        keys: {
          deepl: null,
          search: null,
          fetch: null,
          [kind]: "first-linden-key-0349",
        },
      });
    },
  );
});
