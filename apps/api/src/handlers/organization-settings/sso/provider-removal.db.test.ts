import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";
import { organizationSsoSettingsResponseSchema } from "@stll/api-contract/sso";
import {
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  SSO_SIGN_IN_METHOD_REQUIRED_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso-entry";

import {
  account,
  member,
  organizationSsoDomain,
  ssoProvider,
} from "@/api/db/auth-schema";
import {
  auditLogs,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  userProfessionalUseAcceptances,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type { SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { apiApp } from "@/api/server";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  createIdentityProvider,
  createOrganization,
  registerProvider,
  setSsoRequirement,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import type { Provider } from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every test signs people in through the served auth endpoints on an
// in-process database.
setDefaultTimeout(120_000);

const SEEDED_AT = new Date("2026-01-05T09:00:00.000Z");

let db: TestDatabase;
const api = serveForTest(apiApp);
const identityProvider = await createIdentityProvider();

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => {
  await api.stop();
  await releaseAgentAuthTestDb();
});

/** One person of the firm, known to the identity provider by `subject`. */
type Person = { browser: HumanBrowser; subject: string; email: string };

type Firm = {
  organizationId: SafeId<"organization">;
  domain: string;
  owner: Person;
  /** The provider the owner signed in through. */
  used: Provider;
  /** A second provider for the same domain, bound to nobody yet. */
  spare: Provider;
};

const signInThrough = async (
  { providerId }: Provider,
  { email, subject }: Pick<Person, "email" | "subject">,
) =>
  await signInWithSso(
    identityProvider,
    providerId,
    verifiedClaims(subject, email),
  );

/** Signs a new person in through `provider`, which binds them to it. */
const newPerson = async (
  provider: Provider,
  domain: string,
): Promise<Person> => {
  const identity = {
    subject: unique(),
    email: `kolega-${unique()}@${domain}`,
  };
  const browser = signedInBrowser(await signInThrough(provider, identity));
  await db.insert(userProfessionalUseAcceptances).values({
    userId: browser.userId,
    statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
    termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
    source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
  });
  return { ...identity, browser };
};

const addToFirm = async (
  organizationId: string,
  userId: string,
  role: "owner" | "member",
) => {
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role,
    createdAt: SEEDED_AT,
  });
};

/** Binds a person to one more provider, under their identity there. */
const bindTo = async (provider: Provider, { browser, subject }: Person) => {
  await db.insert(account).values({
    id: Bun.randomUUIDv7(),
    accountId: subject,
    providerId: provider.providerId,
    userId: browser.userId,
    ssoProviderId: provider.id,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
  });
};

/** A firm that requires SSO and has two providers; its owner uses the first. */
const createFirm = async (): Promise<Firm> => {
  const domain = `kancelar-${unique()}.test`;
  const founder = await signInHuman(`founder-${unique()}@stella.dev`);
  const organizationId = brandPersistedOrganizationId(
    (await createOrganization(founder, "removal")).id,
  );
  const used = await registerProvider(db, organizationId, [domain]);
  const spare = await registerProvider(db, organizationId, [domain]);
  const owner = await newPerson(used, domain);
  // The owner takes over from the founder, who has no identity of the firm's.
  await addToFirm(organizationId, owner.browser.userId, "owner");
  await db.delete(member).where(eq(member.userId, founder.userId));
  await owner.browser.setActiveOrganization(organizationId);
  await setSsoRequirement(db, organizationId, "required");
  return { organizationId, domain, owner, used, spare };
};

type SettingsRequest = {
  method: "GET" | "PUT" | "DELETE";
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
    new Request(`http://localhost/v1/organization-settings/sso${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, text: await response.text() };
};

const remove = async ({ browser }: Person, { id }: Provider) =>
  await send(browser, { method: "DELETE", path: `/providers/${id}` });

const refusalCode = (text: string) =>
  v.parse(v.object({ code: v.string() }), JSON.parse(text)).code;

/** The providers the settings page lists for `browser`. */
const readProviderIds = async (browser: HumanBrowser) => {
  const { status, text } = await send(browser, { method: "GET", path: "" });
  expect(status, text).toBe(200);
  return v
    .parse(organizationSsoSettingsResponseSchema, JSON.parse(text))
    .providers.map(({ id }) => id)
    .toSorted();
};

const idsOf = (...providers: Provider[]) =>
  providers.map(({ id }) => id).toSorted();

const storedState = async ({ organizationId }: Firm) => ({
  providers: await db
    .select()
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, organizationId))
    .orderBy(asc(ssoProvider.id)),
  audit: await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId))
    .orderBy(asc(auditLogs.id)),
});

const expectRefused = async (firm: Firm, provider: Provider) => {
  const before = await storedState(firm);
  const refused = await remove(firm.owner, provider);
  expect(refused.status, refused.text).toBe(400);
  expect(refusalCode(refused.text)).toBe("sso_provider_in_use_while_required");
  expect(await storedState(firm)).toEqual(before);
};

const expectRemoved = async (firm: Firm, provider: Provider) => {
  const removed = await remove(firm.owner, provider);
  expect(removed.status, removed.text).toBe(200);
  const { audit, providers } = await storedState(firm);
  expect(providers.map(({ id }) => id)).not.toContain(provider.id);
  expect(audit.at(-1)).toMatchObject({
    action: "delete",
    resourceId: provider.id,
    metadata: { setting: "sso_provider", providerId: provider.providerId },
  });
};

describe("removing one of two identity providers while SSO is required", () => {
  test("is refused while the owner signs in only through it, and goes through once SSO is an option", async () => {
    const firm = await createFirm();
    const { browser } = firm.owner;
    // The other provider does not take the owner in, so nothing else would.
    const elsewhere = await signInThrough(firm.spare, firm.owner);
    expect(elsewhere.location.searchParams.get("error")).toBe(
      "sso_account_link_unavailable",
    );

    await expectRefused(firm, firm.used);
    expect(await readProviderIds(browser)).toEqual(
      idsOf(firm.used, firm.spare),
    );

    const optional = await send(browser, {
      method: "PUT",
      path: "/policy",
      body: { requirement: "optional" },
    });
    expect(optional.status, optional.text).toBe(200);
    const byEmail = await signInHuman(firm.owner.email);
    expect(byEmail.userId).toBe(browser.userId);
    await byEmail.setActiveOrganization(firm.organizationId);
    expect(await readProviderIds(byEmail)).toEqual(
      idsOf(firm.used, firm.spare),
    );

    await expectRemoved(firm, firm.used);
    const ended = await send(browser, { method: "GET", path: "" });
    expect(ended.status, ended.text).toBe(403);
    expect(refusalCode(ended.text)).toBe(ORGANIZATION_SIGN_IN_REQUIRED_CODE);
    expect(await readProviderIds(byEmail)).toEqual(idsOf(firm.spare));
  });

  test("is refused while a colleague signs in only through it, until they leave", async () => {
    const firm = await createFirm();
    const colleague = await newPerson(firm.spare, firm.domain);
    await addToFirm(firm.organizationId, colleague.browser.userId, "member");

    await expectRefused(firm, firm.spare);

    // Still a member somewhere, only no longer here.
    const other = await createFirm();
    await addToFirm(other.organizationId, colleague.browser.userId, "member");
    await db
      .delete(member)
      .where(
        and(
          eq(member.organizationId, firm.organizationId),
          eq(member.userId, colleague.browser.userId),
        ),
      );
    await expectRemoved(firm, firm.spare);
  });

  test("goes through only when everyone it signs in can use the other one", async () => {
    const firm = await createFirm();
    const colleague = await newPerson(firm.used, firm.domain);
    await addToFirm(firm.organizationId, colleague.browser.userId, "member");
    await bindTo(firm.spare, firm.owner);

    await expectRefused(firm, firm.used);
    await bindTo(firm.spare, colleague);
    await expectRemoved(firm, firm.used);

    const returned = signedInBrowser(
      await signInThrough(firm.spare, firm.owner),
    );
    expect(returned.userId).toBe(firm.owner.browser.userId);
    await returned.setActiveOrganization(firm.organizationId);
    expect(await readProviderIds(returned)).toEqual(idsOf(firm.spare));
  });

  test("goes through when no member uses it, even if someone has never signed in through SSO", async () => {
    const firm = await createFirm();
    const invited = await signInHuman(`invited-${unique()}@${firm.domain}`);
    await addToFirm(firm.organizationId, invited.userId, "member");

    await expectRemoved(firm, firm.spare);
    expect(await readProviderIds(firm.owner.browser)).toEqual(idsOf(firm.used));
  });

  test("does not count another organization's provider as another way in", async () => {
    const firm = await createFirm();
    const other = await createFirm();
    await bindTo(other.used, firm.owner);

    await expectRefused(firm, firm.used);
  });
});

/** What the organization answers this session when it asks for its members. */
const entryOf = async (browser: HumanBrowser, organizationId: string) => {
  const url = new URL(getAuthEndpointUrl("organization/list-members"));
  url.searchParams.set("organizationId", organizationId);
  const response = await sendAuthRequest(
    getAuth(),
    new Request(url.toString(), { headers: browser.headers() }),
  );
  const text = await response.text();
  return response.status === 200 ? "admitted" : refusalCode(text);
};

test("requiring SSO, then removing its domain, keeps in everyone the provider knows, an administrator included", async () => {
  const firm = await createFirm();
  await setSsoRequirement(db, firm.organizationId, "optional");
  const colleague = await newPerson(firm.used, firm.domain);
  await addToFirm(firm.organizationId, colleague.browser.userId, "member");
  // This one works in a session started by an emailed code.
  const byCode = await signInHuman(`kod-${unique()}@${firm.domain}`);
  const codeUser = { browser: byCode, subject: unique(), email: byCode.email };
  await addToFirm(firm.organizationId, byCode.userId, "member");
  await bindTo(firm.used, codeUser);
  expect(await entryOf(byCode, firm.organizationId)).toBe("admitted");

  const required = await send(firm.owner.browser, {
    method: "PUT",
    path: "/policy",
    body: { requirement: "required" },
  });
  expect(required.status, required.text).toBe(200);
  expect(await entryOf(byCode, firm.organizationId)).toBe(
    SSO_SIGN_IN_REQUIRED_CODE,
  );

  const signInAgain = async (person: Person) => {
    const browser = signedInBrowser(await signInThrough(firm.used, person));
    expect(browser.userId).toBe(person.browser.userId);
    expect(await entryOf(browser, firm.organizationId)).toBe("admitted");
    return browser;
  };
  for (const person of [firm.owner, colleague, codeUser]) {
    await signInAgain(person);
  }

  const [domain] = await db
    .select({ id: organizationSsoDomain.id })
    .from(organizationSsoDomain)
    .where(eq(organizationSsoDomain.organizationId, firm.organizationId));
  const removed = await send(firm.owner.browser, {
    method: "DELETE",
    path: `/domains/${domain?.id ?? panic("the firm has no domain")}`,
  });
  expect(removed.status, removed.text).toBe(200);

  await signInAgain(colleague);
  await signInAgain(codeUser);
  const administrator = await signInAgain(firm.owner);
  await administrator.setActiveOrganization(firm.organizationId);
  expect(await readProviderIds(administrator)).toEqual(
    idsOf(firm.used, firm.spare),
  );
  const newcomer = await signInThrough(firm.used, {
    subject: unique(),
    email: `novacek-${unique()}@${firm.domain}`,
  });
  expect(newcomer.location.searchParams.get("error")).toBe(
    "sso_email_domain_not_allowed",
  );
});

/** Each sign-in method the person has, by its provider. */
const signInMethodsOf = async ({ browser }: Person) =>
  new Map(
    (
      await db
        .select({ id: account.id, providerId: account.providerId })
        .from(account)
        .where(eq(account.userId, browser.userId))
    ).map(({ id, providerId }) => [providerId, id]),
  );

/** Confirms by emailed code and disconnects the method at `providerId`. */
const disconnect = async (person: Person, providerId: string) => {
  const accountId =
    (await signInMethodsOf(person)).get(providerId) ??
    panic("no such sign-in method");
  const otp = (
    await createConfirmationOtp({
      purpose: "unlink-account",
      email: person.email,
    })
  ).unwrap();
  const headers = person.browser.headers();
  headers.set("origin", new URL(env.FRONTEND_URL).origin);
  headers.set("content-type", "application/json");
  const response = await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl("unlink-account"), {
      method: "POST",
      headers,
      body: JSON.stringify({ accountId, otp }),
    }),
  );
  return { status: response.status, text: await response.text() };
};

/** A sign-in method outside every organization, so another one always remains. */
const connectGoogle = async ({ browser }: Person) => {
  await db.insert(account).values({
    id: Bun.randomUUIDv7(),
    accountId: unique(),
    providerId: "google",
    userId: browser.userId,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
  });
};

const expectKept = async (person: Person, providerId: string) => {
  const before = await signInMethodsOf(person);
  const refused = await disconnect(person, providerId);
  expect(refused.status, refused.text).toBe(400);
  expect(refusalCode(refused.text)).toBe(SSO_SIGN_IN_METHOD_REQUIRED_CODE);
  expect(await signInMethodsOf(person)).toEqual(before);
};

const expectDisconnected = async (person: Person, providerId: string) => {
  const removed = await disconnect(person, providerId);
  expect(removed.status, removed.text).toBe(200);
  expect([...(await signInMethodsOf(person)).keys()]).not.toContain(providerId);
};

describe("disconnecting a company sign-in while SSO is required", () => {
  test("is refused for the only one the person has, and goes through once SSO is an option", async () => {
    const firm = await createFirm();
    await connectGoogle(firm.owner);
    // A colleague's sign-ins are no way in for the owner.
    const colleague = await newPerson(firm.used, firm.domain);
    await addToFirm(firm.organizationId, colleague.browser.userId, "member");
    await bindTo(firm.spare, colleague);

    await expectKept(firm.owner, firm.used.providerId);
    // Any other method may still go.
    await expectDisconnected(firm.owner, "google");
    await connectGoogle(firm.owner);

    await setSsoRequirement(db, firm.organizationId, "optional");
    await expectDisconnected(firm.owner, firm.used.providerId);
  });

  test("goes through while another one of the organization remains", async () => {
    const firm = await createFirm();
    await connectGoogle(firm.owner);
    await bindTo(firm.spare, firm.owner);

    await expectDisconnected(firm.owner, firm.used.providerId);
    await expectKept(firm.owner, firm.spare.providerId);
  });

  test("does not count another organization's sign-in as another way in", async () => {
    const firm = await createFirm();
    const other = await createFirm();
    await bindTo(other.used, firm.owner);

    await expectKept(firm.owner, firm.used.providerId);
    // The person is no member there, so nothing holds that one.
    await expectDisconnected(firm.owner, other.used.providerId);
  });

  test("goes through when its provider is gone, which is no way in for the other one either", async () => {
    const firm = await createFirm();
    await connectGoogle(firm.owner);
    await bindTo(firm.spare, firm.owner);
    await expectRemoved(firm, firm.used);

    await expectKept(firm.owner, firm.spare.providerId);
    await expectDisconnected(firm.owner, firm.used.providerId);
    await expectKept(firm.owner, firm.spare.providerId);
  });
});
