import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import {
  accountDeletionRemainders,
  accountDeletionRequests,
  aiMemories,
  auditLogs,
  chatMessages,
  chatThreads,
  desktopEditHandoffs,
  entities,
  entityVersions,
  fileChatThreads,
  folioCollabRooms,
  folioCollabRoomTokens,
  legalHolds,
  unsavedDocumentCopies,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  deleteHoldGovernedContent,
  recordAccountDeletionRemainders,
  releaseFolioCollabSeedClaims,
} from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { anonymizeDeletedAccountRow } from "@/api/lib/db/account-row";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { createUserFileKey } from "@/api/lib/file-key";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { selectMemberCleanupWorkspaceIds } from "@/api/lib/member-assignment-offboarding";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  FINISH_ACCOUNT_DELETIONS_TASK,
  finishAccountDeletions,
} from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  lockLegalHoldOrganization,
  readAccountContentMatterIds,
} from "@/api/lib/workspaces/legal-holds/holds";
import { releaseLegalHold } from "@/api/lib/workspaces/legal-holds/lifecycle";
import { ACCOUNT_CONTENT_ROWS } from "@/api/tests/helpers/account-content-rows";
import type {
  AccountContentPlace,
  AccountContentRow,
} from "@/api/tests/helpers/account-content-rows";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  connectOwner,
  disconnectOwner,
  ownerDatabaseOf,
} from "@/api/tests/helpers/owner-connection";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A deleted account's content a legal hold kept, from the deletion to the
// run after the release.

// timeout: the first case boots the migrated schema.
setDefaultTimeout(60_000);

/** After every row the tests write: each is due. */
const DUE_AT = new Date("2099-01-01T00:00:00.000Z");

const CONTENT_ROWS: readonly [string, AccountContentRow][] =
  Object.entries(ACCOUNT_CONTENT_ROWS);

type Side = "a" | "b";
type Written = Record<Side, Map<string, string>>;

let database: TestDatabase;
/** Every test owns its organizations, people and matters. */
let ids: TestIds;
let holds: Record<Side, SafeId<"legalHold">>;

const placeOf = (side: Side): AccountContentPlace =>
  side === "a"
    ? {
        userId: ids.userA1,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        propertyId: ids.filePropertyA1,
        versionId: ids.entityVersionA1,
        fieldId: ids.fieldA1,
        runThreadId: ids.chatThreadWorkspaceA1UserA2,
      }
    : {
        userId: ids.userA1,
        organizationId: ids.orgB,
        workspaceId: ids.wsB1,
        entityId: ids.entityB1,
        propertyId: ids.filePropertyB1,
        versionId: ids.entityVersionB1,
        fieldId: ids.fieldB1,
        runThreadId: ids.chatThreadWorkspaceB1,
      };

const placeHold = async (side: Side) => await placeHoldOn(placeOf(side));

const placeHoldOn = async ({
  organizationId,
  workspaceId,
}: Pick<AccountContentPlace, "organizationId" | "workspaceId">) => {
  const id = createSafeId<"legalHold">();
  await database.insert(legalHolds).values({
    id,
    organizationId,
    scopeType: "matter",
    workspaceId,
    placedBy: ids.userAdmin,
    reason: "Preserve matter evidence",
  });
  return id;
};

/** Releases the hold, by default beyond the day the content still stays. */
const release = async (id: SafeId<"legalHold">, hoursAgo = 25) => {
  await database
    .update(legalHolds)
    .set({
      placedAt: sql`now() - interval '30 days'`,
      releasedAt: sql`now() - make_interval(mins => ${Math.round(hoursAgo * 60)}::int)`,
      releasedBy: ids.userAdmin,
      releaseReason: "Dispute settled",
    })
    .where(eq(legalHolds.id, id));
};

/** One row of every kind in both organizations, then the account's deletion. */
const eraseWithContent = async (): Promise<Written> => {
  const written: Written = { a: new Map(), b: new Map() };
  await database.transaction(async (tx) => {
    for (const side of ["a", "b"] as const) {
      for (const [kind, { write }] of CONTENT_ROWS) {
        // db-await-in-loop: one fixture row per kind and organization
        written[side].set(kind, await write(tx, placeOf(side)));
      }
    }
  });
  await erase();
  return written;
};

/** The steps of the account's deletion that a hold or the sweep concerns. */
const erase = async (userId = ids.userA1) => {
  await database.transaction(async (raw) => {
    const tx = testTransaction(raw);
    const step = { tx, currentUserId: userId };
    await openAccountDeletion({
      tx,
      organizationIds: [ids.orgA, ids.orgB],
      userId,
    });
    await releaseFolioCollabSeedClaims(step);
    await deleteHoldGovernedContent({ ...step, s3KeysToDelete: [] });
    await recordAccountDeletionRemainders(tx, userId);
    await anonymizeDeletedAccountRow(tx, userId);
  });
};

/** The kinds whose row is as the person left it. */
const kept = async (written: Written, side: Side, userId = ids.userA1) => {
  const kinds: string[] = [];
  for (const [kind, { table, id: column }] of CONTENT_ROWS) {
    const id = written[side].get(kind) ?? panic("Every kind was written");
    // The room is the matter's: what goes is the person's claim on it.
    const claimed =
      kind === "folio_collab_rooms"
        ? eq(folioCollabRooms.seedClaimedBy, userId)
        : undefined;
    // db-await-in-loop: one count per kind of the fixture
    if ((await database.$count(table, and(eq(column, id), claimed))) === 1) {
      kinds.push(kind);
    }
  }
  return kinds.toSorted();
};
/** The rows of every table a hold governs. */
const contentRows = async () => {
  let rows = 0;
  for (const [, { table }] of CONTENT_ROWS) {
    // db-await-in-loop: one count per kind of the fixture
    rows += await database.$count(table);
  }
  return rows;
};
const EVERY_KIND = CONTENT_ROWS.map(([kind]) => kind).toSorted();

const remainders = async () =>
  (
    await database
      .select({ organizationId: accountDeletionRemainders.organizationId })
      .from(accountDeletionRemainders)
      .where(eq(accountDeletionRemainders.userId, ids.userA1))
  )
    .map(({ organizationId }) => String(organizationId))
    .toSorted();

const run = async () => {
  const runs: unknown[] = [];
  await finishAccountDeletions(
    asTestRaw<SchedulerTaskContext>({
      db: database,
      dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
      logger: {
        ...logger,
        info: (_message: string, fields: unknown) => {
          runs.push(fields);
        },
      },
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );
  return runs.at(0) ?? panic("The run reports its counts");
};

const deletionsIn = async (organizationId: SafeId<"organization">) =>
  (
    await database
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.resourceId, organizationId),
        ),
      )
  )
    .map(({ metadata }) => metadata)
    .filter(
      (metadata) => metadata?.["change"] === "account-retained-content-deleted",
    );

beforeAll(async () => {
  database = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  // A run takes every listed account: each test starts from an empty list.
  await database.delete(accountDeletionRemainders);
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  // One file has one chat of a person's; the tests write that one themselves.
  await database
    .delete(fileChatThreads)
    .where(eq(fileChatThreads.id, ids.fileChatThreadA1));
  holds = { a: await placeHold("a"), b: await placeHold("b") };
});

test("content of every kind stays while a hold retains it, and goes after the release, in that organization only", async () => {
  const written = await eraseWithContent();
  const both = [ids.orgA, ids.orgB].map(String).toSorted();
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(await kept(written, "b")).toEqual(EVERY_KIND);
  expect(await remainders()).toEqual(both);

  expect(await run()).toMatchObject({
    "accountDeletions.finished": 0,
    "accountDeletions.failed": 0,
  });
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(await remainders()).toEqual(both);
  expect(await deletionsIn(ids.orgA)).toEqual([]);

  const copies = await database
    .select({
      workspaceId: unsavedDocumentCopies.workspaceId,
      fileId: unsavedDocumentCopies.fileId,
      format: unsavedDocumentCopies.format,
    })
    .from(unsavedDocumentCopies)
    .where(eq(unsavedDocumentCopies.workspaceId, ids.wsA1));
  expect(copies).toHaveLength(1);

  await release(holds.a);
  const before = await contentRows();
  expect(await run()).toMatchObject({
    "accountDeletions.finished": 1,
    "accountDeletions.failed": 0,
  });
  const gone = before - (await contentRows());
  expect(await kept(written, "a")).toEqual([]);
  expect(await kept(written, "b")).toEqual(EVERY_KIND);
  expect(await remainders()).toEqual([String(ids.orgB)]);
  expect(await deletionsIn(ids.orgA)).toEqual([
    expect.objectContaining({
      accountId: ids.userA1,
      reason: "legal_hold_released",
      deletedRecords: gone,
      releasedDocumentClaims: 1,
      clearedMemoryAuthors: 0,
    }),
  ]);
  // Every event of the run names the run, those of its steps included.
  const performed = await database
    .select({
      performer: auditLogs.performerId,
      source: auditLogs.triggerSource,
      userId: auditLogs.userId,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.userId, TENANT_SYSTEM_ACTOR.accountDeletionFinish),
      ),
    );
  expect(performed).toHaveLength(3);
  expect(new Set(performed.map((event) => JSON.stringify(event)))).toEqual(
    new Set([
      JSON.stringify({
        performer: "account-deletion-finish",
        source: FINISH_ACCOUNT_DELETIONS_TASK,
        userId: TENANT_SYSTEM_ACTOR.accountDeletionFinish,
      }),
    ]),
  );
  expect(await deletionsIn(ids.orgB)).toEqual([]);

  const requests = await database
    .select({
      organizationIds: accountDeletionRequests.organizationIds,
      status: accountDeletionRequests.status,
      storage: accountDeletionRequests.storageCleanup,
    })
    .from(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, ids.userA1));
  expect(requests).toMatchObject([
    { organizationIds: [ids.orgA], status: "pending" },
  ]);
  const objects = requests.at(0)?.storage.s3Keys ?? [];
  expect(objects).toEqual(
    expect.arrayContaining(
      copies.map((copy) =>
        unsavedCopyObjectKey({ organizationId: ids.orgA, ...copy }),
      ),
    ),
  );
  const keys = objects.join("\n");
  expect(keys).toContain(written.a.get("user_files") ?? "no file");
  expect(keys).not.toContain(String(ids.orgB));
});

test("a hold placed between two runs keeps what it covers", async () => {
  const written = await eraseWithContent();
  await run();
  const next = await placeHold("a");
  await release(holds.a);
  await run();
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(await remainders()).toContain(String(ids.orgA));

  await release(next);
  await run();
  expect(await kept(written, "a")).toEqual([]);
  expect(await remainders()).toEqual([String(ids.orgB)]);
});

test("a run leaves a handoff a hold keeps as it is", async () => {
  const written = await eraseWithContent();
  const handoffId =
    written.a.get("desktop_edit_handoffs") ?? panic("Every kind was written");
  const read = async () =>
    await database
      .select()
      .from(desktopEditHandoffs)
      .where(sql`${desktopEditHandoffs.id} = ${handoffId}`);
  await database
    .update(desktopEditHandoffs)
    .set({ expiresAt: DUE_AT })
    .where(sql`${desktopEditHandoffs.id} = ${handoffId}`);
  const before = await read();
  expect(before).toHaveLength(1);

  await run();

  expect(await read()).toEqual(before);
});

test("what a released hold kept stays for a day, for a hold placed again", async () => {
  const written = await eraseWithContent();
  await release(holds.a, 23.9);
  await release(holds.b, 24.1);
  expect(await run()).toMatchObject({
    "accountDeletions.finished": 1,
    "accountDeletions.failed": 0,
  });
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(await kept(written, "b")).toEqual([]);

  const again = await placeHold("a");
  await release(holds.a, 48);
  await run();
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(await remainders()).toEqual([String(ids.orgA)]);

  await release(again);
  await run();
  expect(await kept(written, "a")).toEqual([]);
  expect(await remainders()).toEqual([]);
});

test("a run that waits out the day after a release did not fail", async () => {
  await eraseWithContent();
  await release(holds.a, 23.9);
  const inOrganizationA = eq(
    accountDeletionRemainders.organizationId,
    ids.orgA,
  );
  await database
    .update(accountDeletionRemainders)
    .set({ failureReason: "an earlier run" })
    .where(inOrganizationA);

  await run();

  expect(
    await database
      .select({ reason: accountDeletionRemainders.failureReason })
      .from(accountDeletionRemainders)
      .where(inOrganizationA),
  ).toEqual([{ reason: null }]);
});

test("a colleague's content beside it stays, in chats the person took part in too", async () => {
  // Their document of the matter: a document has one room.
  const colleague = {
    ...placeOf("a"),
    userId: ids.userA2,
    entityId: createSafeId<"entity">(),
    versionId: createSafeId<"entityVersion">(),
  };
  const theirs = new Map<string, string>();
  const theirThread = createSafeId<"chatThread">();
  const messageId = createSafeId<"chatMessage">();
  const personsMessageId = createSafeId<"chatMessage">();
  await database.transaction(async (tx) => {
    await tx.insert(entities).values({
      id: colleague.entityId,
      workspaceId: colleague.workspaceId,
      kind: "document",
      name: "Lease of a colleague",
    });
    await tx.insert(entityVersions).values({
      id: colleague.versionId,
      workspaceId: colleague.workspaceId,
      entityId: colleague.entityId,
    });
    for (const [kind, { write }] of CONTENT_ROWS) {
      // db-await-in-loop: one fixture row per kind
      theirs.set(kind, await write(tx, colleague));
    }
    await tx.insert(chatThreads).values({
      id: theirThread,
      organizationId: ids.orgA,
      userId: ids.userA2,
      title: "Lease, together",
      dataWorkspaceIds: [ids.wsA1],
    });
    await tx.insert(chatMessages).values(
      [
        { id: messageId, userId: ids.userA2 },
        { id: personsMessageId, userId: ids.userA1 },
      ].map((message) => ({
        ...message,
        threadId: theirThread,
        role: "user" as const,
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: "Is the notice in time?" }],
        }),
      })),
    );
  });
  const roomId = theirs.get("folio_collab_rooms") ?? panic("Every kind");
  const written = await eraseWithContent();
  await release(holds.a);
  await run();
  expect(await kept(written, "a")).toEqual([]);

  const left: string[] = [];
  for (const [kind, { table, id: column }] of CONTENT_ROWS) {
    const id = theirs.get(kind) ?? panic("Every kind was written");
    // db-await-in-loop: one count per kind of the fixture
    if ((await database.$count(table, eq(column, id))) === 1) {
      left.push(kind);
    }
  }
  expect(left.toSorted()).toEqual(EVERY_KIND);
  expect(
    await database
      .select({ claimedBy: folioCollabRooms.seedClaimedBy })
      .from(folioCollabRooms)
      .where(sql`${folioCollabRooms.id} = ${roomId}`),
  ).toEqual([{ claimedBy: ids.userA2 }]);
  expect(
    await database.$count(chatMessages, eq(chatMessages.threadId, theirThread)),
  ).toBe(2);

  // The person's own claim goes; the room and its document stay.
  const ownRoom = written.a.get("folio_collab_rooms") ?? panic("Every kind");
  const rooms = await database
    .select({
      claimedBy: folioCollabRooms.seedClaimedBy,
      entityId: folioCollabRooms.entityId,
    })
    .from(folioCollabRooms)
    .where(sql`${folioCollabRooms.id} = ${ownRoom}`);
  expect(rooms).toEqual([{ claimedBy: null, entityId: ids.entityA1 }]);
  expect(await database.$count(entities, eq(entities.id, ids.entityA1))).toBe(
    1,
  );
});

test("a chat the person owned goes with the messages others wrote in it, as without a hold", async () => {
  const written = await eraseWithContent();
  const threadId = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Lease, together",
    dataWorkspaceIds: [ids.wsA1],
  });
  await database.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: ids.userA2,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Is the notice in time?" }],
    }),
  });
  const messages = async () =>
    await database.$count(chatMessages, eq(chatMessages.threadId, threadId));

  await run();
  expect(await messages()).toBe(1);

  await release(holds.a);
  await run();
  expect(await kept(written, "a")).toEqual([]);
  expect(await messages()).toBe(0);
});

test("every rule by which a hold keeps an erasure's rows has a kind the sweep is tested with", async () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a rule a step uses that no test row covers shows only in the step's text
  const source = await Bun.file(
    new URL("account-deletion-steps.ts", import.meta.url),
  ).text();
  const used = new Set(
    source.matchAll(/\b[a-z]\w*Held\b/gu).map(([rule]) => rule),
  );
  const known = CONTENT_ROWS.map(([, { held }]) => held);
  expect([...used].toSorted()).toEqual(known.toSorted());
});

test("an account whose content cannot be deleted is reported once per reason, and leaves the others to run", async () => {
  const written = await eraseWithContent();
  await release(holds.a);
  await release(holds.b);
  await database.execute(sql`
    CREATE FUNCTION refuse_memory_delete() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'memory cannot be deleted'; END $$
  `);
  await database.execute(sql`
    CREATE TRIGGER refuse_memory_delete BEFORE DELETE ON ai_memories
    FOR EACH ROW WHEN (OLD.organization_id = ${sql.raw(`'${ids.orgA}'`)})
    EXECUTE FUNCTION refuse_memory_delete()
  `);
  const failures = installRecordingAnalytics();
  try {
    expect(await run()).toMatchObject({
      "accountDeletions.finished": 1,
      "accountDeletions.failed": 1,
      "accountDeletions.failing": 1,
    });
    const first = failures.exceptions().length;
    expect(first).toBe(1);
    expect(await run()).toMatchObject({
      "accountDeletions.failed": 1,
      "accountDeletions.failing": 1,
    });
    expect(failures.exceptions()).toHaveLength(first);

    await database.execute(sql`
      CREATE OR REPLACE FUNCTION refuse_memory_delete() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'memory is locked' USING ERRCODE = 'lock_not_available'; END $$
    `);
    await run();
    expect(failures.exceptions()).toHaveLength(first + 1);
    await run();
    expect(failures.exceptions()).toHaveLength(first + 1);
    expect(await kept(written, "a")).toEqual(EVERY_KIND);
    expect(await kept(written, "b")).toEqual([]);
    expect(await remainders()).toEqual([String(ids.orgA)]);
  } finally {
    failures.restore();
    await database.execute(
      sql`DROP TRIGGER refuse_memory_delete ON ai_memories`,
    );
    await database.execute(sql`DROP FUNCTION refuse_memory_delete()`);
  }
  await run();
  expect(await kept(written, "a")).toEqual([]);
  expect(await remainders()).toEqual([]);
});

test("a deletion that leaves nothing behind lists nothing", async () => {
  await release(holds.a);
  await release(holds.b);
  await eraseWithContent();
  expect(await remainders()).toEqual([]);
});

test("a release counts from the moment it holds the fence", async () => {
  const { organizationId, workspaceId } = placeOf("a");
  const later = await database.transaction(async (raw) => {
    const tx = testTransaction(raw);
    await lockLegalHoldOrganization({ tx, organizationId });
    // The transaction is older than the release, as one that waited is.
    await raw.execute(sql`SELECT pg_sleep(0.05)`);
    const released = await releaseLegalHold({
      tx,
      organizationId,
      actorId: ids.userAdmin,
      scope: { type: "matter", workspaceId },
      holdId: holds.a,
      reason: "Dispute settled",
      recordAuditEvent: async () => undefined,
    });
    expect(released.isOk()).toBe(true);
    return await raw
      .select({
        waited: sql<boolean>`${legalHolds.releasedAt} >= now() + interval '50 milliseconds'`,
      })
      .from(legalHolds)
      .where(eq(legalHolds.id, holds.a));
  });
  expect(later).toEqual([{ waited: true }]);
});

test("nothing goes of a listed account that is not deleted, and it is reported once", async () => {
  const written = await eraseWithContent();
  await release(holds.a);
  await database
    .update(user)
    .set({ deletedAt: null })
    .where(eq(user.id, ids.userA1));
  const failures = installRecordingAnalytics();
  try {
    expect(await run()).toMatchObject({ "accountDeletions.failed": 2 });
    // Equal failures of one run are one report.
    expect(failures.exceptions()).toHaveLength(1);
    expect(await run()).toMatchObject({ "accountDeletions.failing": 2 });
    expect(failures.exceptions()).toHaveLength(1);
  } finally {
    failures.restore();
  }
  expect(await kept(written, "a")).toEqual(EVERY_KIND);
  expect(
    await database
      .select({ reason: accountDeletionRemainders.failureReason })
      .from(accountDeletionRemainders)
      .where(eq(accountDeletionRemainders.userId, ids.userA1)),
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      reason: expect.stringContaining("ListedAccountNotDeletedError"),
    })),
  );
});

test("the matters of the account's document claims are among those its deletion locks", async () => {
  const userId = mintAuthProviderId<"user">();
  await database
    .insert(user)
    .values({ id: userId, name: "Departing", email: `${userId}@finish.test` });
  await database.transaction(
    async (writer) =>
      await ACCOUNT_CONTENT_ROWS.folio_collab_rooms.write(writer, {
        ...placeOf("a"),
        userId,
      }),
  );
  const expectLocked = async (expected: SafeId<"workspace">[]) => {
    await database.transaction(async (raw) => {
      const tx = testTransaction(raw);
      expect(
        await selectMemberCleanupWorkspaceIds({
          tx,
          userId,
          reach: "account_content",
        }),
      ).toEqual(expected);
      expect(await selectMemberCleanupWorkspaceIds({ tx, userId })).toEqual([]);
      expect(
        await readAccountContentMatterIds(tx, {
          organizationId: ids.orgA,
          userId,
        }),
      ).toEqual(expected);
    });
  };
  // A claim a hold keeps is not released, so its matter needs no lock.
  await expectLocked([]);
  await release(holds.a);
  await expectLocked([ids.wsA1]);
});

test("a run names the matters that still keep something of the account, and no other", async () => {
  // Someone of whom the shared fixture has nothing.
  const userId = mintAuthProviderId<"user">();
  await database
    .insert(user)
    .values({ id: userId, name: "Departing", email: `${userId}@finish.test` });
  const matter = async () => {
    const workspaceId = createSafeId<"workspace">();
    await database.insert(workspaces).values({
      id: workspaceId,
      organizationId: ids.orgA,
      name: "Lease",
      reference: workspaceId,
    });
    return { ...placeOf("a"), userId, workspaceId };
  };
  const keeping = await matter();
  const freed = await matter();
  await placeHoldOn(keeping);
  const freedHold = await placeHoldOn(freed);
  await database.transaction(async (tx) => {
    await ACCOUNT_CONTENT_ROWS.ai_memories.write(tx, keeping);
    await ACCOUNT_CONTENT_ROWS.pending_uploads.write(tx, freed);
    // All there is of the person in the matter `holds.a` holds.
    const roomId = await ACCOUNT_CONTENT_ROWS.folio_collab_rooms.write(tx, {
      ...placeOf("a"),
      userId,
    });
    await tx
      .update(folioCollabRooms)
      .set({ seedState: "seeded", seededAt: DUE_AT })
      .where(sql`${folioCollabRooms.id} = ${roomId}`);
  });
  await erase(userId);
  await release(freedHold);
  await run();

  expect(
    await database
      .select({ report: accountDeletionRequests.erasureReport })
      .from(accountDeletionRequests)
      .where(eq(accountDeletionRequests.userId, userId)),
  ).toEqual([
    {
      report: {
        retainedMatterContent: [
          expect.objectContaining({ workspaceId: keeping.workspaceId }),
        ],
      },
    },
  ]);
  expect(
    await database.$count(
      accountDeletionRemainders,
      eq(accountDeletionRemainders.userId, userId),
    ),
  ).toBe(1);
});

test("a run leaves the person's document access in other organizations alone", async () => {
  const written = await eraseWithContent();
  const tokenId = createSafeId<"folioCollabRoomToken">();
  const [room] = await database
    .select({ id: folioCollabRooms.id })
    .from(folioCollabRooms)
    .where(eq(folioCollabRooms.workspaceId, ids.wsB1));
  await database.insert(folioCollabRoomTokens).values({
    id: tokenId,
    roomId: room?.id ?? panic("The room was written"),
    workspaceId: ids.wsB1,
    userId: ids.userA1,
    tokenHash: "0".repeat(64),
    generation: 4,
    permissions: { canEdit: true },
    expiresAt: DUE_AT,
  });
  await release(holds.a);
  await run();
  expect(await kept(written, "a")).toEqual([]);
  expect(
    await database.$count(
      folioCollabRoomTokens,
      eq(folioCollabRoomTokens.id, tokenId),
    ),
  ).toBe(1);
});

test("a shared memory that only loses the person's name counts as that, not as deleted", async () => {
  const memoryId = createSafeId<"aiMemory">();
  await database.insert(aiMemories).values({
    id: memoryId,
    organizationId: ids.orgA,
    createdBy: ids.userA1,
    scope: "organization",
    kind: "instruction",
    content: "Cite the lease",
    source: "user",
    dedupKey: "0".repeat(64),
    sourceDataWorkspaceIds: [ids.wsA1],
  });
  await eraseWithContent();
  await release(holds.a);
  const before = await contentRows();
  await run();
  expect(await deletionsIn(ids.orgA)).toEqual([
    expect.objectContaining({
      deletedRecords: before - (await contentRows()),
      clearedMemoryAuthors: 1,
    }),
  ]);
  expect(
    await database
      .select({ createdBy: aiMemories.createdBy })
      .from(aiMemories)
      .where(eq(aiMemories.id, memoryId)),
  ).toEqual([{ createdBy: null }]);
});

/** A member of organization A with nothing of their own. */
const newMember = async () => {
  const userId = mintAuthProviderId<"user">();
  const email = `${userId.toLowerCase()}@finish.test`;
  await database
    .insert(user)
    .values({ id: userId, name: "Departing", email, emailVerified: true });
  await database.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: ids.orgA,
    userId,
    role: "member",
    createdAt: DUE_AT,
  });
  return { userId, email };
};

/** The person deletes the account themselves, with the code they were sent. */
const deleteOwnAccount = async ({
  userId,
  email,
}: Awaited<ReturnType<typeof newMember>>) => {
  connectOwner(ownerDatabaseOf(database));
  try {
    const code = await createConfirmationOtp({
      purpose: "delete-account",
      email,
    });
    const deleted = await verifyAndDeleteUser(userId, email, code.unwrap());
    expect(Result.isOk(deleted)).toBe(true);
  } finally {
    disconnectOwner();
  }
};

test("the person's file in a colleague's held chat goes a day after the release, and the chat stays", async () => {
  const person = await newMember();
  const threadId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  const s3Key = createUserFileKey({
    organizationId: ids.orgA,
    fileId,
    mimeType: "application/pdf",
  });
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA2,
    title: "Lease, together",
    dataWorkspaceIds: [ids.wsA1],
  });
  await database.insert(userFiles).values({
    id: fileId,
    userId: person.userId,
    fileName: "Lease.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: "a".repeat(64),
    s3Key,
    threadId,
  });
  const files = async () =>
    await database.$count(userFiles, eq(userFiles.id, fileId));

  await deleteOwnAccount(person);
  expect(await files()).toBe(1);

  await release(holds.a, 23.9);
  await run();
  expect(await files()).toBe(1);

  await release(holds.a, 24.1);
  await run();
  expect(await files()).toBe(0);
  const requests = await database
    .select({ storage: accountDeletionRequests.storageCleanup })
    .from(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, person.userId));
  expect(requests.flatMap(({ storage }) => storage.s3Keys)).toContain(s3Key);
  expect(await database.$count(chatThreads, eq(chatThreads.id, threadId))).toBe(
    1,
  );
});

test("an account deleted under a hold is finished a day after the release, with a request for each part", async () => {
  const person = await newMember();
  const { userId } = person;
  const written: Written = { a: new Map(), b: new Map() };
  await database.transaction(async (writer) => {
    for (const [kind, { write }] of CONTENT_ROWS) {
      // db-await-in-loop: one fixture row per kind
      written.a.set(kind, await write(writer, { ...placeOf("a"), userId }));
    }
  });
  const requests = async (): Promise<unknown[]> =>
    await database
      .select({
        organizationIds: accountDeletionRequests.organizationIds,
        report: accountDeletionRequests.erasureReport,
        status: accountDeletionRequests.status,
      })
      .from(accountDeletionRequests)
      .where(eq(accountDeletionRequests.userId, userId))
      .orderBy(asc(accountDeletionRequests.id));
  const first = {
    organizationIds: [ids.orgA],
    status: "completed",
    report: {
      retainedMatterContent: [
        expect.objectContaining({ workspaceId: ids.wsA1 }),
      ],
    },
  };

  await deleteOwnAccount(person);
  expect(await kept(written, "a", userId)).toEqual(EVERY_KIND);
  expect(await requests()).toEqual([first]);

  await release(holds.a, 23.9);
  await run();
  expect(await kept(written, "a", userId)).toEqual(EVERY_KIND);

  await release(holds.a, 24.1);
  await run();
  expect(await kept(written, "a", userId)).toEqual([]);
  expect(await requests()).toEqual([
    first,
    {
      organizationIds: [ids.orgA],
      status: "pending",
      report: { retainedMatterContent: [] },
    },
  ]);
  expect(
    await database.$count(
      accountDeletionRemainders,
      eq(accountDeletionRemainders.userId, userId),
    ),
  ).toBe(0);
});
