import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatSubagentRuns,
  chatThreads,
  chatThreadShares,
  contacts,
  entities,
  legalHolds,
  workspaceContacts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import deleteThread from "@/api/handlers/chat/threads/delete";
import bulkDeleteContacts from "@/api/handlers/contacts/bulk/delete";
import deleteContactById from "@/api/handlers/contacts/delete";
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
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { readAs } from "@/api/tests/helpers/organization-reader";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the first case boots the migrated schema.
setDefaultTimeout(60_000);

const clock = createTestClock({
  start: Date.parse("2026-12-18T12:00:00.000Z"),
});

let testDb: TestDatabase;
let organizationId: SafeId<"organization">;
let ownerId: SafeId<"user">;
let colleagueId: SafeId<"user">;

const seedUser = async (name: string) => {
  const id = mintAuthProviderId<"user">();
  await testDb.insert(user).values({
    id,
    name,
    email: `${id}@example.test`,
    emailVerified: true,
    createdAt: new Date(clock.now()),
    updatedAt: new Date(clock.now()),
  });
  return id;
};

const seedOrganization = async (memberIds: SafeId<"user">[]) => {
  const id = mintAuthProviderId<"organization">();
  await testDb.insert(organization).values({
    id,
    name: "Shared chats",
    slug: `shared-chats-${id}`,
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
  ownerId = await seedUser("Marta Nováková");
  colleagueId = await seedUser("Pavel Dvořák");
  organizationId = await seedOrganization([ownerId, colleagueId]);
});

afterAll(async () => {
  await releaseTestDb();
});

/** A matter only the colleague is on. */
const seedColleagueMatter = async () => {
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
    });
    await tx.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: id,
      userId: colleagueId,
    });
  });
  return id;
};

const HOLD_SCOPES = ["matter", "entity"] as const;

const placeHold = async (
  workspaceId: SafeId<"workspace">,
  scope: (typeof HOLD_SCOPES)[number],
) => {
  const entityId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Supply agreement",
  });
  const id = createSafeId<"legalHold">();
  await testDb.insert(legalHolds).values({
    id,
    organizationId,
    scopeType: scope,
    workspaceId: scope === "matter" ? workspaceId : null,
    entityId: scope === "entity" ? entityId : null,
    placedBy: colleagueId,
    reason: "Preserve the supply dispute record",
  });
  return id;
};

const releaseHold = async (id: SafeId<"legalHold">) => {
  await testDb
    .update(legalHolds)
    .set({
      releasedAt: new Date(clock.now()),
      releasedBy: colleagueId,
      releaseReason: "Dispute settled",
    })
    .where(eq(legalHolds.id, id));
};

/** The owner's chat of no matter, which the colleague works in too. */
const seedSharedThread = async () => {
  const id = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id,
    organizationId,
    title: "Delivery terms",
    userId: ownerId,
    workspaceId: null,
  });
  await testDb.insert(chatThreadShares).values({
    id: createSafeId<"chatThreadShare">(),
    threadId: id,
    organizationId,
    targetKind: "member",
    userId: colleagueId,
    role: "cowork",
    invitedByUserId: ownerId,
  });
  return id;
};

type ColleagueRecordSeed = {
  threadId: SafeId<"chatThread">;
  /** The matter the colleague's part of the chat draws on. */
  drawsOn: SafeId<"workspace">;
};

const seedRun = async ({ threadId, drawsOn }: ColleagueRecordSeed) => {
  await testDb.insert(chatSubagentRuns).values({
    id: createSafeId<"chatSubagentRun">(),
    documentScope: "all",
    effort: "standard",
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    organizationId,
    readWorkspaceIds: [drawsOn],
    status: "completed",
    threadId,
    transcript: [],
    userId: colleagueId,
    workspaceId: null,
  });
};

const seedMessage = async ({ threadId, drawsOn }: ColleagueRecordSeed) => {
  await testDb.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    content: toPersistedChatMessageContentV3({
      data: [{ content: "When is the delivery due?", type: "text" }],
    }),
    role: "user",
    threadId,
    userId: colleagueId,
    workspaceId: drawsOn,
  });
};

/** What a colleague leaves in a shared chat that its owner cannot read. */
const COLLEAGUE_RECORDS = [
  { record: "subagent run", table: chatSubagentRuns, seed: seedRun },
  { record: "message", table: chatMessages, seed: seedMessage },
] as const;

/** The owner's own request scope, with access to no matter. */
const ownerDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], organizationId, ownerId));

const deleteAsOwner = async (threadId: SafeId<"chatThread">) =>
  await deleteThread.handler(
    createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
      audit: auditRecorderDouble(() => {}),
      safeDb: ownerDb(),
      scopedDb: NO_DB,
      session: { activeOrganizationId: organizationId },
      user: { id: ownerId },
      memberRole: sessionMemberRole("member"),
      params: { threadId },
      query: {},
    }),
  );

describe.each([...COLLEAGUE_RECORDS])(
  "a shared chat with a colleague's $record",
  ({ seed, table }) => {
    const inThread = async (threadId: SafeId<"chatThread">) =>
      await testDb.$count(table, eq(table.threadId, threadId));

    test.each([...HOLD_SCOPES])(
      "stays while a %s hold retains the record, then its owner deletes it",
      async (scope) => {
        const heldMatterId = await seedColleagueMatter();
        const holdId = await placeHold(heldMatterId, scope);
        const threadId = await seedSharedThread();
        await seed({ threadId, drawsOn: heldMatterId });

        // The owner cannot read the record the chat's deletion would take.
        const visible = await ownerDb()(async (tx) => ({
          threads: await tx.$count(chatThreads, eq(chatThreads.id, threadId)),
          records: await tx.$count(table, eq(table.threadId, threadId)),
        }));
        expect(
          visible.isOk() ? visible.value : panic("The owner's read failed"),
        ).toEqual({ threads: 1, records: 0 });

        expect(await deleteAsOwner(threadId)).toMatchObject({
          code: 409,
          response: { code: LEGAL_HOLD_ACTIVE },
        });
        expect(await inThread(threadId)).toBe(1);

        await releaseHold(holdId);
        expect(await deleteAsOwner(threadId)).toEqual({});
        expect(await inThread(threadId)).toBe(0);
      },
    );

    test("is deleted when the hold is on another matter", async () => {
      await placeHold(await seedColleagueMatter(), "matter");
      const threadId = await seedSharedThread();
      await seed({ threadId, drawsOn: await seedColleagueMatter() });

      expect(await deleteAsOwner(threadId)).toEqual({});
      expect(await inThread(threadId)).toBe(0);
      expect(
        await testDb.$count(chatThreads, eq(chatThreads.id, threadId)),
      ).toBe(0);
    });
  },
);

type ClosedMatterContactSeed = {
  contactId: SafeId<"contact">;
  workspaceId: SafeId<"workspace">;
};

/** The ways a matter closed to the owner keeps a contact they can read. */
const CONTACT_TIES = [
  {
    tie: "client",
    seed: async ({ contactId, workspaceId }: ClosedMatterContactSeed) => {
      await testDb
        .update(workspaces)
        .set({ clientId: contactId })
        .where(eq(workspaces.id, workspaceId));
    },
  },
  {
    tie: "linked contact",
    seed: async ({ contactId, workspaceId }: ClosedMatterContactSeed) => {
      await testDb.insert(workspaceContacts).values({
        id: createSafeId<"workspaceContact">(),
        organizationId,
        workspaceId,
        contactId,
        role: "other",
      });
    },
  },
] as const;

const seedContact = async (displayName: string) => {
  const id = createSafeId<"contact">();
  await testDb
    .insert(contacts)
    .values({ id, organizationId, type: "person", displayName });
  return id;
};

const contactExists = async (id: SafeId<"contact">) =>
  (await testDb.$count(contacts, eq(contacts.id, id))) === 1;

const deleteContactAsOwner = async (contactId: SafeId<"contact">) =>
  await deleteContactById.handler(
    createTestHandlerContext<Parameters<typeof deleteContactById.handler>[0]>({
      audit: auditRecorderDouble(() => {}),
      safeDb: ownerDb(),
      scopedDb: NO_DB,
      session: { activeOrganizationId: organizationId },
      user: { id: ownerId },
      memberRole: sessionMemberRole("member"),
      params: { contactId },
      query: {},
    }),
  );

const bulkDeleteAsOwner = async (contactIds: SafeId<"contact">[]) =>
  await bulkDeleteContacts.handler(
    createTestHandlerContext<Parameters<typeof bulkDeleteContacts.handler>[0]>({
      audit: auditRecorderDouble(() => {}),
      safeDb: ownerDb(),
      scopedDb: NO_DB,
      session: { activeOrganizationId: organizationId },
      user: { id: ownerId },
      memberRole: sessionMemberRole("member"),
      body: { contactIds },
      query: {},
    }),
  );

describe.each([...CONTACT_TIES])(
  "a contact that is a $tie of a closed matter",
  ({ seed }) => {
    test.each([...HOLD_SCOPES])(
      "is refused with the hold while a %s hold retains the matter",
      async (scope) => {
        const workspaceId = await seedColleagueMatter();
        await placeHold(workspaceId, scope);
        const contactId = await seedContact("Tomáš Horák");
        await seed({ contactId, workspaceId });

        const refusal = await deleteContactAsOwner(contactId);
        expect(refusal).toMatchObject({
          code: 409,
          response: { code: LEGAL_HOLD_ACTIVE },
        });
        // The owner cannot open the matter, so the refusal does not name it.
        expect(JSON.stringify(refusal)).not.toContain(workspaceId);
        expect(await contactExists(contactId)).toBe(true);
      },
    );

    test.each([...HOLD_SCOPES])(
      "stays while a %s hold retains the matter, and the rest of the batch is deleted",
      async (scope) => {
        const workspaceId = await seedColleagueMatter();
        await placeHold(workspaceId, scope);
        const heldId = await seedContact("Tomáš Horák");
        await seed({ contactId: heldId, workspaceId });
        const freeIds = [
          await seedContact("Eva Malá"),
          await seedContact("Petr Beran"),
        ] as const;

        expect(
          await bulkDeleteAsOwner([freeIds[0], heldId, freeIds[1]]),
        ).toEqual({
          outcomes: [
            { contactId: freeIds[0], status: "deleted" },
            { contactId: heldId, status: "blocked" },
            { contactId: freeIds[1], status: "deleted" },
          ],
        });
        expect(await contactExists(heldId)).toBe(true);
        expect(await contactExists(freeIds[0])).toBe(false);
        expect(await contactExists(freeIds[1])).toBe(false);
      },
    );
  },
);

test("a closed matter's contact is deleted once its hold is released", async () => {
  const workspaceId = await seedColleagueMatter();
  const holdId = await placeHold(workspaceId, "matter");
  const linkedIds = [
    await seedContact("Tomáš Horák"),
    await seedContact("Eva Malá"),
  ] as const;
  for (const contactId of linkedIds) {
    await testDb.insert(workspaceContacts).values({
      id: createSafeId<"workspaceContact">(),
      organizationId,
      workspaceId,
      contactId,
      role: "other",
    });
  }
  expect(await bulkDeleteAsOwner([linkedIds[0]])).toEqual({
    outcomes: [{ contactId: linkedIds[0], status: "blocked" }],
  });

  await releaseHold(holdId);
  expect(await bulkDeleteAsOwner([linkedIds[0]])).toEqual({
    outcomes: [{ contactId: linkedIds[0], status: "deleted" }],
  });
  expect(await deleteContactAsOwner(linkedIds[1])).toEqual({});
  expect(await contactExists(linkedIds[1])).toBe(false);
});

test("the chat hold read answers for the hold's organization only", async () => {
  const heldMatterId = await seedColleagueMatter();
  const holdId = await placeHold(heldMatterId, "matter");
  const threadId = await seedSharedThread();
  await seedRun({ threadId, drawsOn: heldMatterId });
  const retains = async () =>
    executedRows(
      await testDb.execute(
        sql`SELECT public.stella_hold_retains_chat_threads(${holdId}, ARRAY[${threadId}]::uuid[]) AS retained`,
      ),
    );
  expect(await retains()).toEqual([{ retained: true }]);

  const otherOrganizationId = await seedOrganization([ownerId]);
  await testDb
    .update(chatThreads)
    .set({ organizationId: otherOrganizationId })
    .where(eq(chatThreads.id, threadId));
  expect(await retains()).toEqual([{ retained: false }]);
});

test("the contact hold read answers for the contacts it is given, and for an active hold only", async () => {
  const workspaceId = await seedColleagueMatter();
  const holdId = await placeHold(workspaceId, "entity");
  const [clientId, linkedId, otherId] = [
    await seedContact("Tomáš Horák"),
    await seedContact("Eva Malá"),
    await seedContact("Petr Beran"),
  ];
  await CONTACT_TIES[0].seed({ contactId: clientId, workspaceId });
  await CONTACT_TIES[1].seed({ contactId: linkedId, workspaceId });
  const retained = async (ids: SafeId<"contact">[]) =>
    executedRows(
      await testDb.execute(
        sql`SELECT public.stella_hold_retained_contacts(${holdId}, ARRAY[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}]::uuid[]) AS ids`,
      ),
    );

  expect(await retained([clientId, otherId])).toEqual([{ ids: [clientId] }]);
  expect(await retained([otherId, linkedId])).toEqual([{ ids: [linkedId] }]);
  expect(await retained([otherId])).toEqual([{ ids: [] }]);

  await releaseHold(holdId);
  expect(await retained([clientId, linkedId])).toEqual([{ ids: [] }]);
});

test("the hold reads answer a request about its own organization's holds only", async () => {
  const heldMatterId = await seedColleagueMatter();
  const holdId = await placeHold(heldMatterId, "matter");
  const threadId = await seedSharedThread();
  await seedRun({ threadId, drawsOn: heldMatterId });
  const contactId = await seedContact("Alena Součková");
  await CONTACT_TIES[0].seed({ contactId, workspaceId: heldMatterId });
  const otherOrganizationId = await seedOrganization([ownerId]);
  const reads = sql`SELECT
    public.stella_hold_retains_chat_threads(${holdId}, ARRAY[${threadId}]::uuid[]) AS thread,
    public.stella_hold_retained_contacts(${holdId}, ARRAY[${contactId}]::uuid[]) AS contacts,
    public.stella_hold_is_on_matter(${holdId}, ARRAY[${heldMatterId}]::uuid[]) AS matter`;
  const held = [{ thread: true, contacts: [contactId], matter: true }];

  expect(await readAs(testDb, { type: "owner" }, reads)).toEqual(held);
  expect(
    await readAs(testDb, { type: "request", organizationId }, reads),
  ).toEqual(held);
  expect(
    await readAs(
      testDb,
      { type: "request", organizationId: otherOrganizationId },
      reads,
    ),
  ).toEqual([{ thread: false, contacts: [], matter: false }]);
  expect(await readAs(testDb, { type: "tenantless" }, reads)).toEqual([
    { thread: false, contacts: [], matter: false },
  ]);
  // The connection's setting is empty now, no longer unset.
  expect(await readAs(testDb, { type: "owner" }, reads)).toEqual(held);
});

test.each([
  "stella_hold_retains_chat_threads",
  "stella_hold_retained_contacts",
])("only the request role may call %s", async (name) => {
  expect(
    executedRows(
      await testDb.execute(sql`
          SELECT
            has_function_privilege('stella', p.oid, 'EXECUTE') AS request_role,
            EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) grants WHERE grants.grantee = 0
            ) AS everyone
          FROM pg_proc p
          WHERE p.proname = ${name}
        `),
    ),
  ).toEqual([{ request_role: true, everyone: false }]);
});
