import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";

import { organization, user } from "@/api/db/auth-schema";
import {
  accountDeletionRemainders,
  aiMemories,
  chatThreads,
  entities,
  entityVersions,
  folioCollabRooms,
  legalHolds,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { tryLockAccountMemberCleanup } from "@/api/lib/member-assignment-offboarding";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { finishAccountDeletions } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import { releaseLegalHold } from "@/api/lib/workspaces/legal-holds/lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const WRITTEN = new Date("2026-01-01T00:00:00.000Z");
/** After every row the tests write: each is due. */
const DUE_AT = new Date("2099-01-01T00:00:00.000Z");

type Fixture = Awaited<ReturnType<typeof seed>>;

/**
 * A deleted account's chat and memory of a matter whose hold ended. The person
 * wrote both while the account was active: nothing is written for a deleted
 * one, and what a hold kept stays under its name.
 */
const seed = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const threadId = createSafeId<"chatThread">();
  const memoryId = createSafeId<"aiMemory">();
  await db.insert(user).values({
    id: userId,
    name: "Deleted account",
    email: `${userId}@finish.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    name: "Finish fixture",
    slug: organizationId,
    createdAt: WRITTEN,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease",
    reference: "FINISH-1",
  });
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId,
    title: "Lease",
    dataWorkspaceIds: [workspaceId],
  });
  await db.insert(aiMemories).values({
    id: memoryId,
    organizationId,
    userId,
    createdBy: userId,
    scope: "user",
    kind: "instruction",
    content: "Cite the lease",
    source: "user",
    dedupKey: sha256Hex(memoryId),
    sourceDataWorkspaceIds: [workspaceId],
  });
  await db.update(user).set({ deletedAt: WRITTEN }).where(eq(user.id, userId));
  await db.insert(accountDeletionRemainders).values({
    userId,
    organizationId,
    checkedAt: WRITTEN,
  });
  return { memoryId, organizationId, threadId, userId, workspaceId };
};

/** The person's claim on a document of a matter with nothing else of theirs. */
const claimDocument = async (
  db: GatedTestDb,
  { organizationId, userId }: Fixture,
) => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease, claimed",
    reference: "FINISH-2",
  });
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: "Lease" });
  await db
    .insert(entityVersions)
    .values({ id: versionId, workspaceId, entityId });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await db.insert(folioCollabRooms).values({
    id: createSafeId<"folioCollabRoom">(),
    workspaceId,
    entityId,
    propertyId,
    baseVersionId: versionId,
    sourceVersionId: versionId,
    fileName: "Lease",
    docxCheckpointFileId: createSafeId<"userFile">(),
    seedState: "claimed",
    seedClaimedAt: WRITTEN,
    seedClaimedBy: userId,
    yjsSnapshotFileId: createSafeId<"userFile">(),
  });
  return workspaceId;
};

const remove = async (db: GatedTestDb, { organizationId, userId }: Fixture) => {
  await db
    .delete(accountDeletionRemainders)
    .where(eq(accountDeletionRemainders.userId, userId));
  await db.delete(aiMemories).where(eq(aiMemories.userId, userId));
  await db.delete(chatThreads).where(eq(chatThreads.userId, userId));
  await db
    .delete(legalHolds)
    .where(eq(legalHolds.organizationId, organizationId));
  await deleteOrganizationsForTest(db, [organizationId]);
  await db.delete(user).where(eq(user.id, userId));
};

const run = async (db: GatedTestDb) => {
  await finishAccountDeletions(
    asTestRaw<SchedulerTaskContext>({
      db,
      dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
      logger,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );
};

/** Whether a connection of the test database came to wait for another. */
const waitsForLock = async (observer: GatedTestDb) =>
  await waitForExternalState({
    description: "one connection waits for another",
    onTimeout: () => false,
    timeoutMs: 4000,
    read: async () => {
      const waiting = await observer.execute(
        sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
      );
      return waiting.length > 0;
    },
  });

const left = async (db: GatedTestDb, fixture: Fixture) => ({
  chats: await db.$count(chatThreads, eq(chatThreads.id, fixture.threadId)),
  memories: await db.$count(aiMemories, eq(aiMemories.id, fixture.memoryId)),
  entries: await db
    .select({ failureReason: accountDeletionRemainders.failureReason })
    .from(accountDeletionRemainders)
    .where(eq(accountDeletionRemainders.userId, fixture.userId)),
});

const onFixture = async (
  check: (clients: {
    fixture: Fixture;
    observer: GatedTestDb;
    other: GatedTestDb;
    sweep: GatedTestDb;
  }) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL is required for PostgreSQL tests"),
    async ({ openClient }) => {
      const { db: sweep } = openClient();
      const { db: other } = openClient();
      // A client has one connection, and the run under test keeps its own.
      const { db: observer } = openClient();
      const fixture = await seed(sweep);
      try {
        await check({ fixture, observer, other, sweep });
      } finally {
        await remove(sweep, fixture);
      }
    },
  );
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "finishing an account's deletion beside other work (postgres)",
  () => {
    test("a chat in use keeps all of it until a later run", async () => {
      await onFixture(async ({ fixture, other, sweep }) => {
        await other.transaction(async (tx) => {
          await tx
            .select({ id: chatThreads.id })
            .from(chatThreads)
            .where(eq(chatThreads.id, fixture.threadId))
            .for("update");
          await run(sweep);
        });
        const busy = await left(sweep, fixture);
        expect(busy).toMatchObject({ chats: 1, memories: 1 });
        expect(busy.entries).toEqual([
          { failureReason: expect.stringContaining("member_removal_busy") },
        ]);

        // First in line again, whatever else the database has due.
        await sweep
          .update(accountDeletionRemainders)
          .set({ checkedAt: WRITTEN })
          .where(eq(accountDeletionRemainders.userId, fixture.userId));
        await run(sweep);
        expect(await left(sweep, fixture)).toEqual({
          chats: 0,
          memories: 0,
          entries: [],
        });
      });
    });

    test("an account taken off the list while the run waits keeps its content", async () => {
      await onFixture(async ({ fixture, observer, other, sweep }) => {
        const taken = Promise.withResolvers<undefined>();
        const commit = Promise.withResolvers<undefined>();
        const removal = other.transaction(async (raw) => {
          await lockLegalHoldOrganization({
            tx: testTransaction(raw),
            organizationId: fixture.organizationId,
          });
          await raw
            .delete(accountDeletionRemainders)
            .where(eq(accountDeletionRemainders.userId, fixture.userId));
          taken.resolve(undefined);
          await commit.promise;
        });
        await taken.promise;
        const swept = run(sweep);
        const waited = await waitsForLock(observer);
        commit.resolve(undefined);
        await removal;
        await swept;
        expect(waited).toBe(true);
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [],
        });
      });
    });

    test("an account whose deletion is undone while the run waits keeps its content", async () => {
      await onFixture(async ({ fixture, observer, other, sweep }) => {
        const undone = Promise.withResolvers<undefined>();
        const commit = Promise.withResolvers<undefined>();
        const restore = other.transaction(async (raw) => {
          await raw
            .update(user)
            .set({ deletedAt: null })
            .where(eq(user.id, fixture.userId));
          undone.resolve(undefined);
          await commit.promise;
        });
        await undone.promise;
        const swept = run(sweep);
        const waited = await waitsForLock(observer);
        commit.resolve(undefined);
        await restore;
        await swept;
        expect(waited).toBe(true);
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [
            {
              failureReason: expect.stringContaining(
                "ListedAccountNotDeletedError",
              ),
            },
          ],
        });
      });
    });

    test("a matter in use stops a deletion that ends a document claim there, without a wait", async () => {
      await onFixture(async ({ fixture, other, sweep }) => {
        const workspaceId = await claimDocument(sweep, fixture);
        const claims = async () =>
          await sweep.$count(
            folioCollabRooms,
            eq(folioCollabRooms.seedClaimedBy, fixture.userId),
          );
        await other.transaction(async (raw) => {
          await raw
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .for("update");
          // Both end while the matter is still held.
          await run(sweep);
          const erasure = await Result.tryPromise(
            async () =>
              await sweep.transaction(async (tx) => {
                await tryLockAccountMemberCleanup(
                  testTransaction(tx),
                  fixture.userId,
                );
              }),
          );
          expect(Result.isError(erasure)).toBe(true);
        });
        expect(await claims()).toBe(1);
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [
            { failureReason: expect.stringContaining("member_removal_busy") },
          ],
        });

        await sweep
          .update(accountDeletionRemainders)
          .set({ checkedAt: WRITTEN })
          .where(eq(accountDeletionRemainders.userId, fixture.userId));
        await run(sweep);
        expect(await claims()).toBe(0);
      });
    });

    test("a release that waited for the fence counts from when it came free", async () => {
      await onFixture(async ({ fixture, observer, other, sweep }) => {
        const { organizationId, userId, workspaceId } = fixture;
        const holdId = createSafeId<"legalHold">();
        await sweep.insert(legalHolds).values({
          id: holdId,
          organizationId,
          scopeType: "matter",
          workspaceId,
          placedBy: userId,
          reason: "Preserve matter evidence",
        });
        const held = Promise.withResolvers<undefined>();
        const commit = Promise.withResolvers<undefined>();
        const holder = other.transaction(async (raw) => {
          await lockLegalHoldOrganization({
            tx: testTransaction(raw),
            organizationId,
          });
          held.resolve(undefined);
          await commit.promise;
        });
        await held.promise;
        const releasing = sweep.transaction(
          async (raw) =>
            await releaseLegalHold({
              tx: testTransaction(raw),
              organizationId,
              actorId: userId,
              scope: { type: "matter", workspaceId },
              holdId,
              reason: "Dispute settled",
              recordAuditEvent: async () => undefined,
            }),
        );
        const waited = await waitsForLock(observer);
        const [free] = await observer.execute<{ at: string }>(
          sql`SELECT clock_timestamp()::text AS at`,
        );
        commit.resolve(undefined);
        await holder;
        expect((await releasing).isOk()).toBe(true);
        expect(waited).toBe(true);
        expect(
          await sweep
            .select({
              later: sql<boolean>`${legalHolds.releasedAt} >= ${free?.at}::timestamptz`,
            })
            .from(legalHolds)
            .where(eq(legalHolds.id, holdId)),
        ).toEqual([{ later: true }]);
      });
    });

    test("a hold being placed is waited for, and keeps what it covers", async () => {
      await onFixture(async ({ fixture, observer, other, sweep }) => {
        const placed = Promise.withResolvers<undefined>();
        const commit = Promise.withResolvers<undefined>();
        const placement = other.transaction(async (raw) => {
          await lockLegalHoldOrganization({
            tx: testTransaction(raw),
            organizationId: fixture.organizationId,
          });
          await raw.insert(legalHolds).values({
            id: createSafeId<"legalHold">(),
            organizationId: fixture.organizationId,
            scopeType: "matter",
            workspaceId: fixture.workspaceId,
            placedBy: fixture.userId,
            reason: "Preserve matter evidence",
          });
          placed.resolve(undefined);
          await commit.promise;
        });
        await placed.promise;
        const swept = run(sweep);
        const waited = await waitsForLock(observer);
        commit.resolve(undefined);
        await placement;
        await swept;
        expect(waited).toBe(true);
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [{ failureReason: null }],
        });
      });
    });
  },
);
