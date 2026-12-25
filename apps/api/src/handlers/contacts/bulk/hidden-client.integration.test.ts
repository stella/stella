import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  contacts,
  invoices,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import bulkDeleteContacts from "@/api/handlers/contacts/bulk/delete";
import deleteContact from "@/api/handlers/contacts/delete";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { openOrganizationTab } from "@/api/tests/helpers/organization-announcements";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the first case boots the migrated schema.
setDefaultTimeout(60_000);

const clock = createTestClock();

let testDb: TestDatabase;
let organizationId: SafeId<"organization">;
let deletingId: SafeId<"user">;
let colleagueId: SafeId<"user">;

const seedUser = async (name: string) => {
  const id = mintAuthProviderId<"user">();
  await testDb
    .insert(user)
    .values({ id, name, email: `${id}@example.test`, emailVerified: true });
  return id;
};

const seedOrganization = async (memberIds: SafeId<"user">[]) => {
  const id = mintAuthProviderId<"organization">();
  await testDb.insert(organization).values({
    id,
    name: "Address book",
    slug: `address-book-${id}`,
    createdAt: new Date(clock.now()),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId: id,
    now: new Date(clock.now()),
  });
  await testDb.insert(member).values(
    memberIds.map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId: id,
      userId,
      role: "member",
      createdAt: new Date(clock.now()),
    })),
  );
  return id;
};

beforeAll(async () => {
  testDb = await getTestDb();
  deletingId = await seedUser("Marta Nováková");
  colleagueId = await seedUser("Pavel Dvořák");
  organizationId = await seedOrganization([deletingId, colleagueId]);
});

afterAll(async () => {
  await releaseTestDb();
});

const seedContact = async (
  displayName: string,
  ofOrganizationId = organizationId,
) => {
  const id = createSafeId<"contact">();
  await testDb.insert(contacts).values({
    id,
    organizationId: ofOrganizationId,
    type: "person",
    displayName,
  });
  return id;
};

/** A matter only the colleague is on. */
const seedClosedMatter = async (clientId: SafeId<"contact">) => {
  const id = createSafeId<"workspace">();
  // The matter's visibility needs its assigned member by the commit.
  await testDb.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id,
      organizationId,
      name: "Supply dispute",
      reference: id,
      status: "active",
      visibility: "assigned_only",
      clientId,
    });
    await tx.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: id,
      userId: colleagueId,
    });
  });
  return id;
};

/** The records that keep their client, each made for the given contact. */
const CLIENT_OF = {
  "a matter closed to the member": async (contactId: SafeId<"contact">) =>
    await seedClosedMatter(contactId),
  "an invoice of no matter": async (contactId: SafeId<"contact">) => {
    const id = createSafeId<"invoice">();
    await testDb.insert(invoices).values({
      id,
      organizationId,
      workspaceId: null,
      clientId: contactId,
      invoiceNumber: `2026-${id}`,
      invoiceDate: "2026-03-02",
      currency: "CZK",
    });
    return id;
  },
} as const;

/** The deleting member's own request scope, with access to no matter. */
const deletingScope = () => ({
  audit: auditRecorderDouble(() => {}),
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, [], organizationId, deletingId),
  ),
  scopedDb: NO_DB,
  session: { activeOrganizationId: organizationId },
  user: { id: deletingId },
  memberRole: sessionMemberRole("member"),
  query: {},
});

const bulkDelete = async (contactIds: SafeId<"contact">[]) =>
  await bulkDeleteContacts.handler(
    createTestHandlerContext<Parameters<typeof bulkDeleteContacts.handler>[0]>({
      ...deletingScope(),
      body: { contactIds },
    }),
  );

const deleteOne = async (contactId: SafeId<"contact">) =>
  await deleteContact.handler(
    createTestHandlerContext<Parameters<typeof deleteContact.handler>[0]>({
      ...deletingScope(),
      params: { contactId },
    }),
  );

/** A deletion that must answer without recording any audit event. */
const deleteUnaudited = async (
  contactId: SafeId<"contact">,
  {
    userId,
    matterIds,
  }: { userId: SafeId<"user">; matterIds: SafeId<"workspace">[] },
) =>
  await deleteContact.handler(
    createTestHandlerContext<Parameters<typeof deleteContact.handler>[0]>({
      ...deletingScope(),
      audit: NO_AUDIT,
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, matterIds, organizationId, userId),
      ),
      user: { id: userId },
      params: { contactId },
    }),
  );

const contactExists = async (id: SafeId<"contact">) =>
  (await testDb.$count(contacts, eq(contacts.id, id))) === 1;

describe("bulk deletion of contacts with one that another record keeps", () => {
  test.each(Object.entries(CLIENT_OF))(
    "reports the client of %s as blocked and deletes the rest",
    async (_record, makeClient) => {
      const clientId = await seedContact("Tomáš Horák");
      const recordId = await makeClient(clientId);
      const freeIds = [
        await seedContact("Eva Malá"),
        await seedContact("Petr Beran"),
      ] as const;

      const answer = await bulkDelete([freeIds[0], clientId, freeIds[1]]);

      expect(answer).toEqual({
        outcomes: [
          { contactId: freeIds[0], status: "deleted" },
          { contactId: clientId, status: "blocked" },
          { contactId: freeIds[1], status: "deleted" },
        ],
      });
      expect(JSON.stringify(answer)).not.toContain(recordId);
      expect(await contactExists(clientId)).toBe(true);
      expect(await contactExists(freeIds[0])).toBe(false);
      expect(await contactExists(freeIds[1])).toBe(false);
    },
  );
});

test("one bulk deletion takes at most 500 contacts", () => {
  const accepts = (count: number) =>
    v.is(bulkDeleteContacts.config.body, {
      contactIds: Array.from({ length: count }, () =>
        createSafeId<"contact">(),
      ),
    });
  expect(accepts(500)).toBe(true);
  expect(accepts(501)).toBe(false);
});

test.each([
  { matters: 1, named: "1 matter" },
  { matters: 2, named: "2 matters" },
])("the client of $named, archived, is refused and stays", async (row) => {
  const clientId = await seedContact("Pavel Dvořák");
  const matterIds = await Promise.all(
    Array.from(
      { length: row.matters },
      async () => await seedClosedMatter(clientId),
    ),
  );
  await testDb
    .update(workspaces)
    .set({ status: "archived" })
    .where(inArray(workspaces.id, matterIds));
  expect(
    await deleteUnaudited(clientId, { userId: colleagueId, matterIds }),
  ).toEqual({
    code: 409,
    response: {
      message: `Reassign or delete ${row.named} before deleting this contact`,
    },
  });
  expect(await contactExists(clientId)).toBe(true);
});

test("another organization's contact is not found and stays", async () => {
  const otherOrganizationId = await seedOrganization([colleagueId]);
  const foreignId = await seedContact("Eva Malá", otherOrganizationId);
  expect(
    await deleteUnaudited(foreignId, { userId: deletingId, matterIds: [] }),
  ).toEqual({
    code: 404,
    response: { message: "Contact not found" },
  });
  expect(await contactExists(foreignId)).toBe(true);
});

test.each(Object.entries(CLIENT_OF))(
  "deleting only the client of %s is refused, unaudited, and keeps it",
  async (_record, makeClient) => {
    const clientId = await seedContact("Tomáš Horák");
    await makeClient(clientId);
    const answer = await deleteContact.handler(
      createTestHandlerContext<Parameters<typeof deleteContact.handler>[0]>({
        ...deletingScope(),
        audit: NO_AUDIT,
        params: { contactId: clientId },
      }),
    );
    expect(answer).toEqual({
      code: 409,
      response: {
        message:
          "Reassign or delete this contact's matters and delete its invoices before deleting it. If an invoice cannot be deleted, the contact stays on record too.",
      },
    });
    expect(await contactExists(clientId)).toBe(true);
  },
);

// A skill bound to a contact goes with it, and the skill's signals too.
describe("the open Inbox of a colleague", () => {
  test.each([
    { name: "alone", remove: deleteOne },
    {
      name: "in bulk",
      remove: async (id: SafeId<"contact">) => await bulkDelete([id]),
    },
  ])("hears once of a contact deleted $name", async ({ remove }) => {
    const contactId = await seedContact("Eva Malá");
    using colleague = openOrganizationTab({
      organizationId,
      userId: colleagueId,
    });
    await remove(contactId);
    expect(await contactExists(contactId)).toBe(false);
    expect(await colleague.announcementsOf(RESOURCE_TYPE.SIGNAL)).toBe(1);
  });

  test("hears nothing of a deletion that was refused", async () => {
    const clientId = await seedContact("Tomáš Horák");
    await seedClosedMatter(clientId);
    using colleague = openOrganizationTab({
      organizationId,
      userId: colleagueId,
    });
    await bulkDelete([clientId]);
    await deleteOne(clientId);
    expect(await contactExists(clientId)).toBe(true);
    expect(await colleague.announcementsOf(RESOURCE_TYPE.SIGNAL)).toBe(0);
  });
});

describe("stella_client_contacts", () => {
  test("covers every foreign key that refuses to delete a contact", async () => {
    const refusing = executedRows(
      await testDb.execute(sql`
        SELECT DISTINCT c.conrelid::regclass::text AS "table"
        FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.confrelid = 'public.contacts'::regclass
          AND c.confdeltype IN ('a', 'r')
        ORDER BY 1
      `),
    );
    expect(refusing).toEqual([{ table: "invoices" }, { table: "workspaces" }]);
  });

  test("answers for the caller's own organization only", async () => {
    const clientId = await seedContact("Tomáš Horák");
    await seedClosedMatter(clientId);
    const otherOrganizationId = await seedOrganization([deletingId]);
    const askFrom = async (from: SafeId<"organization">) =>
      await createScopedDb(
        testDb,
        [],
        from,
        deletingId,
      )(async (tx) =>
        executedRows(
          await tx.execute(
            sql`SELECT public.stella_client_contacts(ARRAY[${clientId}]::uuid[]) AS ids`,
          ),
        ),
      );
    expect(await askFrom(organizationId)).toEqual([{ ids: [clientId] }]);
    expect(await askFrom(otherOrganizationId)).toEqual([{ ids: [] }]);
  });

  test("only the request role may call it", async () => {
    expect(
      executedRows(
        await testDb.execute(sql`
          SELECT
            has_function_privilege('stella', p.oid, 'EXECUTE') AS request_role,
            EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) grants WHERE grants.grantee = 0
            ) AS everyone
          FROM pg_proc p
          WHERE p.proname = 'stella_client_contacts'
        `),
      ),
    ).toEqual([{ request_role: true, everyone: false }]);
  });
});
