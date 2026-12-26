import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { apikey } from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import { apiKeysRoute } from "@/api/handlers/api-keys/routes";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { getAuth } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import {
  MACHINE_API_KEY_PREFIX,
  parseMachineApiKeyPermissions,
} from "@/api/lib/machine-api-key-config";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { resolveMachineApiKeySession } from "@/api/mcp/api-key-auth";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Each test goes through the served route and asks the credential verifier
// what the key still opens.

// timeout: real email-code sign-ins against the migrated PGlite database.
setDefaultTimeout(120_000);

let db: TestDatabase;
const server = serveRoutesForTest(apiKeysRoute);

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const NOT_FOUND = { status: 404, message: "API key not found" };

const signIn = async () =>
  await signInHuman(`key-${Bun.randomUUIDv7()}@stella.dev`);

const createOrganization = async (owner: HumanBrowser) => {
  const created = await getAuth().api.createOrganization({
    body: { name: "Linden Chambers", slug: `keys-${Bun.randomUUIDv7()}` },
    headers: owner.headers(),
  });
  await owner.setActiveOrganization(created.id);
  return brandPersistedOrganizationId(created.id);
};

const join = async (
  browser: HumanBrowser,
  { owner, organizationId }: { owner: HumanBrowser; organizationId: string },
  role: "admin" | "member",
) => {
  await getAuth().api.addMember({
    body: { organizationId, userId: browser.userId, role },
    headers: owner.headers(),
  });
  await browser.setActiveOrganization(organizationId);
};

/** An organization with its owner and a second administrator. */
const createFirm = async () => {
  const owner = await signIn();
  const organizationId = await createOrganization(owner);
  const admin = await signIn();
  await join(admin, { owner, organizationId }, "admin");
  return { owner, admin, organizationId };
};

const call = async (
  browser: HumanBrowser,
  path: "" | "?limit=1" | "/revoke" | "/rotate",
  body?: Record<string, unknown>,
) =>
  await server.fetch(
    new Request(`http://localhost/api-keys${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie: browser.cookieHeader(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const mintedSchema = v.looseObject({ id: v.string(), key: v.string() });
const listSchema = v.looseObject({
  items: v.array(v.looseObject({ id: v.string(), enabled: v.boolean() })),
});

const mint = async (browser: HumanBrowser) => {
  const response = await call(browser, "", {
    name: "Nightly export",
    scopes: ["stella:read"],
    permissions: { workspace: ["read"] },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return v.parse(mintedSchema, await response.json());
};

const listed = async (browser: HumanBrowser) => {
  const response = await call(browser, "");
  expect(response.status, await response.clone().text()).toBe(200);
  return v
    .parse(listSchema, await response.json())
    .items.map(({ id, enabled }) => ({ id, enabled }));
};

const refusal = async (response: Response) => ({
  status: response.status,
  message: v.parse(
    v.looseObject({ message: v.string() }),
    await response.json(),
  ).message,
});

/** Whom the credential authenticates as, or null when it is refused. */
const opens = async (key: string) => {
  const session = await Result.tryPromise(
    async () => await resolveMachineApiKeySession(key),
  );
  return session.isOk()
    ? {
        userId: session.value.userId,
        organizationId: session.value.organizationId,
      }
    : null;
};

const storedKey = async (id: string) =>
  (await db.select().from(apikey).where(eq(apikey.id, id))).at(0) ??
  panic("The key row must be kept");

const revocationsOf = async (keyId: string) =>
  await db
    .select({ userId: auditLogs.userId })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.MACHINE_API_KEY),
        eq(auditLogs.resourceId, keyId),
        eq(auditLogs.action, AUDIT_ACTION.DELETE),
      ),
    );

describe("machine keys belong to the organization", () => {
  test("an administrator sees and revokes a key a colleague minted", async () => {
    const { owner, admin, organizationId } = await createFirm();
    const { id, key } = await mint(admin);
    expect(await opens(key)).toEqual({ userId: admin.userId, organizationId });
    expect(await listed(owner)).toEqual([{ id, enabled: true }]);

    expect((await call(owner, "/revoke", { keyId: id })).status).toBe(200);

    expect(await opens(key)).toBeNull();
    // Kept, so a leaked credential can still be matched to its key.
    expect(await listed(owner)).toEqual([{ id, enabled: false }]);
    expect(await revocationsOf(id)).toEqual([{ userId: owner.userId }]);

    // A repeated request succeeds without claiming a second revocation.
    expect((await call(owner, "/revoke", { keyId: id })).status).toBe(200);
    expect(await revocationsOf(id)).toHaveLength(1);
  });

  test("another organization's key looks like one that does not exist", async () => {
    const firm = await createFirm();
    const { id, key } = await mint(firm.admin);
    const stranger = await signIn();
    await createOrganization(stranger);
    const own = await mint(stranger);

    expect(await listed(stranger)).toEqual([{ id: own.id, enabled: true }]);
    for (const path of ["/revoke", "/rotate"] as const) {
      for (const keyId of [id, "no-such-key"]) {
        expect(await refusal(await call(stranger, path, { keyId }))).toEqual(
          NOT_FOUND,
        );
      }
    }

    expect(await opens(key)).not.toBeNull();
    expect(await listed(firm.owner)).toEqual([{ id, enabled: true }]);
    expect(await listed(stranger)).toEqual([{ id: own.id, enabled: true }]);
  });

  test("another organization's newer key takes no place on a page", async () => {
    const { owner } = await createFirm();
    const { id } = await mint(owner);
    const stranger = await signIn();
    await createOrganization(stranger);
    await mint(stranger);

    const page = await call(owner, "?limit=1");

    expect(await page.json()).toMatchObject({
      items: [{ id }],
      nextCursor: null,
    });
  });

  test("a minter's own key stays out of reach while another organization is open", async () => {
    const { admin, organizationId } = await createFirm();
    const { id, key } = await mint(admin);
    await createOrganization(admin);

    expect(await listed(admin)).toEqual([]);
    expect(await refusal(await call(admin, "/revoke", { keyId: id }))).toEqual(
      NOT_FOUND,
    );

    expect(await opens(key)).toEqual({ userId: admin.userId, organizationId });
  });

  test("a member without organization settings manages no key", async () => {
    const { owner, organizationId } = await createFirm();
    const { id, key } = await mint(owner);
    const associate = await signIn();
    await join(associate, { owner, organizationId }, "member");

    const answers = [
      await call(associate, ""),
      await call(associate, "/revoke", { keyId: id }),
      await call(associate, "/rotate", { keyId: id }),
      await call(associate, "", {
        name: "Own key",
        scopes: ["stella:read"],
        permissions: { workspace: ["read"] },
      }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
    expect(await opens(key)).not.toBeNull();
    expect(await listed(owner)).toEqual([{ id, enabled: true }]);
  });
});

describe("rotating a machine key", () => {
  test("replaces a colleague's key and ends it", async () => {
    const { owner, admin, organizationId } = await createFirm();
    const old = await mint(admin);

    const response = await call(owner, "/rotate", { keyId: old.id });
    expect(response.status, await response.clone().text()).toBe(200);
    const next = v.parse(mintedSchema, await response.json());

    expect(await opens(old.key)).toBeNull();
    expect(await opens(next.key)).toEqual({
      userId: owner.userId,
      organizationId,
    });
    expect(await listed(owner)).toEqual([
      { id: next.id, enabled: true },
      { id: old.id, enabled: false },
    ]);
  });

  test("a revoked key is refused and yields no new one", async () => {
    const { owner } = await createFirm();
    const { id, key } = await mint(owner);
    expect((await call(owner, "/revoke", { keyId: id })).status).toBe(200);

    expect(await refusal(await call(owner, "/rotate", { keyId: id }))).toEqual({
      status: 409,
      message: "API key is already revoked",
    });

    expect(await opens(key)).toBeNull();
    expect(await listed(owner)).toEqual([{ id, enabled: false }]);
  });
});

/** Every record of a machine key in the organization, in no fixed order. */
const recordsOf = async (organizationId: SafeId<"organization">) =>
  (
    await db
      .select({
        action: auditLogs.action,
        keyId: auditLogs.resourceId,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.MACHINE_API_KEY),
        ),
      )
  ).map(({ action, keyId, metadata }) => ({
    action,
    keyId,
    reason: metadata?.["reason"] ?? null,
  }));

/** The writes that end a key; the database refuses one of them in turn. */
const ENDING_WRITES = {
  "the record of the key's end": sql`CREATE TRIGGER refuse_key_end BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.resource_type = 'machine_api_key' AND NEW.action = 'delete') EXECUTE FUNCTION refuse_key_end()`,
  "switching the key off": sql`CREATE TRIGGER refuse_key_end BEFORE UPDATE ON apikey FOR EACH ROW WHEN (OLD.enabled AND NOT NEW.enabled) EXECUTE FUNCTION refuse_key_end()`,
};

const whileRefused = async <T>(
  write: keyof typeof ENDING_WRITES,
  run: () => Promise<T>,
) => {
  await db.execute(
    sql`CREATE FUNCTION refuse_key_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'key end refused'; END $$`,
  );
  await db.execute(ENDING_WRITES[write]);
  try {
    return await run();
  } finally {
    await db.execute(sql`DROP FUNCTION refuse_key_end() CASCADE`);
  }
};

describe.each([
  "the record of the key's end",
  "switching the key off",
] as const)("when %s cannot be saved", (write) => {
  test("a rotation changes nothing, shows no secret and can be repeated", async () => {
    const { owner, admin, organizationId } = await createFirm();
    const old = await mint(admin);
    const recordsBefore = await recordsOf(organizationId);

    const failed = await whileRefused(
      write,
      async () => await call(owner, "/rotate", { keyId: old.id }),
    );

    // Every secret starts with the prefix, whichever field might carry it.
    expect(old.key).toStartWith(MACHINE_API_KEY_PREFIX);
    expect(await failed.clone().text()).not.toContain(MACHINE_API_KEY_PREFIX);
    expect(await refusal(failed)).toEqual({
      status: 500,
      message: "Could not manage API keys",
    });
    expect(await listed(owner)).toEqual([{ id: old.id, enabled: true }]);
    expect(await opens(old.key)).toEqual({
      userId: admin.userId,
      organizationId,
    });
    expect(await recordsOf(organizationId)).toEqual(recordsBefore);

    const repeated = await call(owner, "/rotate", { keyId: old.id });
    expect(repeated.status, await repeated.clone().text()).toBe(200);
    const next = v.parse(mintedSchema, await repeated.json());
    expect(await opens(old.key)).toBeNull();
    expect(await opens(next.key)).toEqual({
      userId: owner.userId,
      organizationId,
    });
    const records = await recordsOf(organizationId);
    expect(records).toHaveLength(3);
    expect(records).toEqual(
      expect.arrayContaining([
        ...recordsBefore,
        { action: AUDIT_ACTION.CREATE, keyId: next.id, reason: null },
        { action: AUDIT_ACTION.DELETE, keyId: old.id, reason: "rotated" },
      ]),
    );
  });

  test("a revocation changes nothing and can be repeated", async () => {
    const { owner, admin, organizationId } = await createFirm();
    const { id, key } = await mint(admin);

    const failed = await whileRefused(
      write,
      async () => await call(owner, "/revoke", { keyId: id }),
    );

    expect(await refusal(failed)).toEqual({
      status: 500,
      message: "Could not manage API keys",
    });
    expect(await opens(key)).toEqual({ userId: admin.userId, organizationId });
    expect(await revocationsOf(id)).toEqual([]);

    expect((await call(owner, "/revoke", { keyId: id })).status).toBe(200);
    expect(await opens(key)).toBeNull();
    expect(await revocationsOf(id)).toEqual([{ userId: owner.userId }]);
  });
});

test("removing a member disables only the keys they hold in that organization", async () => {
  const { owner, admin, organizationId } = await createFirm();
  const removed = await mint(admin);
  const colleagues = await mint(owner);
  const otherOrganizationId = await createOrganization(admin);
  const elsewhere = await mint(admin);

  await getAuth().api.removeMember({
    body: { memberIdOrEmail: admin.email, organizationId },
    headers: owner.headers(),
  });

  // Disabled on the row itself: joining again must not bring it back.
  expect(await storedKey(removed.id)).toMatchObject({
    enabled: false,
    referenceId: admin.userId,
  });
  expect(await opens(removed.key)).toBeNull();
  expect(await opens(colleagues.key)).toEqual({
    userId: owner.userId,
    organizationId,
  });
  expect(await opens(elsewhere.key)).toEqual({
    userId: admin.userId,
    organizationId: otherOrganizationId,
  });
});

test.each([
  {
    name: "written for another key configuration",
    change: () => ({ configId: "another-configuration" }),
  },
  {
    name: "whose metadata names no scopes",
    change: (organizationId: string) => ({
      metadata: JSON.stringify({ organizationId }),
    }),
  },
])("a key $name is not managed as a machine key", async ({ change }) => {
  const { owner, organizationId } = await createFirm();
  const { id } = await mint(owner);
  await db.update(apikey).set(change(organizationId)).where(eq(apikey.id, id));

  expect(await listed(owner)).toEqual([]);
  expect(await refusal(await call(owner, "/revoke", { keyId: id }))).toEqual(
    NOT_FOUND,
  );
  expect(await storedKey(id)).toMatchObject({ enabled: true });
});

test("a permission resource named after an object's own machinery is unknown", () => {
  for (const key of ["constructor", "__proto__", "toString"]) {
    expect(parseMachineApiKeyPermissions({ [key]: ["read"] }).type).toBe(
      "unknown-resource",
    );
  }
});
