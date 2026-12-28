import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract/error";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/node";

import { organization, user } from "@/api/db/auth-schema";
import {
  accountDeletionRemainders,
  accountDeletionRequests,
  aiMemories,
  auditLogs,
  chatThreads,
  entities,
  entityVersions,
  folioCollabRooms,
  legalHolds,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { releaseFolioCollabSeedClaims } from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createAggregateSavepointDatabase } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { tryLockAccountMemberCleanup } from "@/api/lib/member-assignment-offboarding";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { finishAccountDeletions } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import {
  placeLegalHold,
  releaseLegalHold,
} from "@/api/lib/workspaces/legal-holds/lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type {
  GatedTestClient,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import {
  ACCOUNT_CONTENT_ROWS,
  personsWriter,
} from "@/api/tests/helpers/account-content-rows";
import type { AccountContentRow } from "@/api/tests/helpers/account-content-rows";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { isBlockedBy } from "@/api/tests/helpers/wait-for-blocked-pid";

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

const MATTER_KINDS = Object.entries<AccountContentRow>(
  ACCOUNT_CONTENT_ROWS,
).filter(([, { fencedBy }]) => fencedBy === "matter");

/** The kinds whose row can move alone: nothing else ties it to its matter. */
const MOVABLE_KINDS = ["skill_blind_tests", "pending_uploads"] as const;

type MatterSuggestionPlace = Pick<Fixture, "organizationId" | "userId"> & {
  workspaceId: SafeId<"workspace">;
};

/** A suggestion from the matter, which only this person could review. */
const writeMatterSuggestion = async (
  db: GatedTestDb,
  { organizationId, userId, workspaceId }: MatterSuggestionPlace,
) => {
  const id = createSafeId<"aiMemory">();
  await db.insert(aiMemories).values({
    id,
    organizationId,
    workspaceId,
    createdBy: userId,
    scope: "workspace",
    kind: "fact",
    content: "The lease ends in June",
    source: "extracted",
    status: "suggested",
    dedupKey: sha256Hex(id),
  });
  return id;
};

/** One row of the person's in a matter with nothing else of theirs. */
const writeInOwnMatter = async (
  db: GatedTestDb,
  { organizationId, threadId, userId }: Fixture,
  { id: column, table, write, writtenBy }: AccountContentRow,
) => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fieldId = createSafeId<"field">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease of its own",
    reference: `FINISH-${workspaceId}`,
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
  // Written while the account was active.
  await db.update(user).set({ deletedAt: null }).where(eq(user.id, userId));
  const place = {
    organizationId,
    workspaceId,
    entityId,
    propertyId,
    versionId,
    fieldId,
    userId,
    runThreadId: threadId,
  };
  let id: string;
  if (table === aiMemories) {
    id = await writeMatterSuggestion(db, place);
  } else if (writtenBy === "person") {
    id = await personsWriter(db, place)(async (tx) => await write(tx, place));
  } else {
    id = await db.transaction(async (tx) => await write(tx, place));
  }
  await db.update(user).set({ deletedAt: WRITTEN }).where(eq(user.id, userId));
  return {
    workspaceId,
    /** Whether the row is as the person left it. */
    kept: async () =>
      (await db.$count(
        table,
        and(
          eq(column, id),
          // The room is the matter's: what goes is the person's claim on it.
          table === folioCollabRooms
            ? eq(folioCollabRooms.seedClaimedBy, userId)
            : undefined,
        ),
      )) === 1,
  };
};

/** First in line again, whatever else the database has due. */
const listFirst = async (db: GatedTestDb, { userId }: Fixture) => {
  await db
    .update(accountDeletionRemainders)
    .set({ checkedAt: WRITTEN })
    .where(eq(accountDeletionRemainders.userId, userId));
};

const remove = async (db: GatedTestDb, { organizationId, userId }: Fixture) => {
  await db
    .delete(accountDeletionRemainders)
    .where(eq(accountDeletionRemainders.userId, userId));
  // What a finished run asked of the storage names the account.
  await db
    .delete(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, userId));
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

const backendPid = async ({ sql: client }: GatedTestClient) => {
  const rows = await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return rows.at(0)?.pid ?? panic("A session has a process id");
};

const left = async (db: GatedTestDb, fixture: Fixture) => ({
  chats: await db.$count(chatThreads, eq(chatThreads.id, fixture.threadId)),
  memories: await db.$count(aiMemories, eq(aiMemories.id, fixture.memoryId)),
  entries: await db
    .select({ failureReason: accountDeletionRemainders.failureReason })
    .from(accountDeletionRemainders)
    .where(eq(accountDeletionRemainders.userId, fixture.userId)),
});

/** A claimed document, and the write that moves its claim to another matter. */
const claimToMove = async (db: GatedTestDb, fixture: Fixture) => {
  const row = ACCOUNT_CONTENT_ROWS.folio_collab_rooms;
  const from = await writeInOwnMatter(db, fixture, row);
  const to = await writeInOwnMatter(db, fixture, row);
  const inMatter = (workspaceId: SafeId<"workspace">) =>
    eq(folioCollabRooms.workspaceId, workspaceId);
  // Only its document is wanted: the room moves onto it.
  const [target] = await db
    .delete(folioCollabRooms)
    .where(inMatter(to.workspaceId))
    .returning({
      workspaceId: folioCollabRooms.workspaceId,
      entityId: folioCollabRooms.entityId,
      propertyId: folioCollabRooms.propertyId,
      baseVersionId: folioCollabRooms.baseVersionId,
      sourceVersionId: folioCollabRooms.sourceVersionId,
    });
  return {
    from,
    move: async (
      tx: Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0],
    ) => {
      await tx
        .update(folioCollabRooms)
        .set(target ?? panic("The other document has a room"))
        .where(inMatter(from.workspaceId));
    },
  };
};

type WhileHeldOptions<T> = {
  /** Takes its locks on the other connection, which keeps them. */
  hold: (
    tx: Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0],
  ) => Promise<void>;
  /** The work on the first connection that has to wait for them. */
  work: () => Promise<T>;
  /** Runs once the work waits, before the locks go. */
  beforeRelease?: () => Promise<void>;
};

const placeHold = async (
  tx: Transaction,
  { organizationId, userId }: Fixture,
  workspaceId: SafeId<"workspace">,
) => {
  const placed = await placeLegalHold({
    tx,
    organizationId,
    actorId: userId,
    scope: { type: "matter", workspaceId },
    reason: "Preserve matter evidence",
    recordAuditEvent: async () => undefined,
  });
  expect(placed.isOk()).toBe(true);
};

const holdOn = (workspaceId: SafeId<"workspace">) =>
  eq(legalHolds.workspaceId, workspaceId);

/** Below the test's own limit, so a wait that never comes names itself. */
const WAIT_LIMIT_MS = 4000;

const onFixture = async (
  check: (clients: {
    fixture: Fixture;
    /** One more connection, and whether it waits for the sweep's. */
    latecomer: { db: GatedTestDb; waitsForSweep: () => Promise<boolean> };
    observer: GatedTestDb;
    other: GatedTestDb;
    sweep: GatedTestDb;
    /**
     * Holds locks on the other connection until the work waits for exactly
     * that connection. The locks go in every case, a failure included.
     */
    whileHeld: <T>(options: WhileHeldOptions<T>) => Promise<T>;
  }) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL is required for PostgreSQL tests"),
    async ({ openClient }) => {
      // Each client has one connection, and with it one process id.
      const sweepClient = openClient();
      const otherClient = openClient();
      const observerClient = openClient();
      const lateClient = openClient();
      const sweep = sweepClient.db;
      const pair = {
        waitingPid: await backendPid(sweepClient),
        holdingPid: await backendPid(otherClient),
      };
      const latePid = await backendPid(lateClient);
      const fixture = await seed(sweep);
      try {
        await check({
          fixture,
          latecomer: {
            db: lateClient.db,
            waitsForSweep: async () =>
              await isBlockedBy(observerClient.sql, {
                waitingPid: latePid,
                holdingPid: pair.waitingPid,
              }),
          },
          observer: observerClient.db,
          other: otherClient.db,
          sweep,
          whileHeld: async ({ hold, work, beforeRelease }) => {
            const held = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const holder = otherClient.db.transaction(async (tx) => {
              await hold(tx);
              held.resolve(undefined);
              await release.promise;
            });
            // A holder that fails never holds: its error ends the test here.
            await Promise.race([held.promise, holder]);
            const working = work();
            const observing = (async () => {
              try {
                await waitForExternalState({
                  description: "the work waits for the other connection",
                  timeoutMs: WAIT_LIMIT_MS,
                  read: async () => await isBlockedBy(observerClient.sql, pair),
                });
                await beforeRelease?.();
              } finally {
                release.resolve(undefined);
              }
            })();
            const [result] = await Promise.all([working, holder, observing]);
            return result;
          },
        });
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

        await listFirst(sweep, fixture);
        await run(sweep);
        expect(await left(sweep, fixture)).toEqual({
          chats: 0,
          memories: 0,
          entries: [],
        });
      });
    });

    test("two runs at once finish an account once", async () => {
      await onFixture(async ({ fixture, other, sweep }) => {
        await Promise.all([run(sweep), run(other)]);
        expect(await left(sweep, fixture)).toEqual({
          chats: 0,
          memories: 0,
          entries: [],
        });
        expect(
          await sweep.$count(
            auditLogs,
            and(
              eq(auditLogs.organizationId, fixture.organizationId),
              sql`${auditLogs.metadata}->>'change' = 'account-retained-content-deleted'`,
            ),
          ),
        ).toBe(1);
      });
    });

    test("an account taken off the list while the run waits keeps its content", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        await whileHeld({
          hold: async (raw) => {
            await lockLegalHoldOrganization({
              tx: testTransaction(raw),
              organizationId: fixture.organizationId,
            });
            await raw
              .delete(accountDeletionRemainders)
              .where(eq(accountDeletionRemainders.userId, fixture.userId));
          },
          work: async () => await run(sweep),
        });
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [],
        });
      });
    });

    test("an account whose deletion is undone while the run waits keeps its content", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        await whileHeld({
          hold: async (raw) => {
            await raw
              .update(user)
              .set({ deletedAt: null })
              .where(eq(user.id, fixture.userId));
          },
          work: async () => await run(sweep),
        });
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
        const { kept, workspaceId } = await writeInOwnMatter(
          sweep,
          fixture,
          ACCOUNT_CONTENT_ROWS.folio_collab_rooms,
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
          expect(
            Result.isError(erasure) && HandlerError.is(erasure.error.cause)
              ? erasure.error.cause
              : erasure,
          ).toMatchObject({
            status: 409,
            code: MEMBER_REMOVAL_BUSY_CODE,
            retryable: true,
          });
        });
        expect(await kept()).toBe(true);
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [
            { failureReason: expect.stringContaining("member_removal_busy") },
          ],
        });

        await listFirst(sweep, fixture);
        await run(sweep);
        expect(await kept()).toBe(false);
      });
    });

    test.each(MATTER_KINDS)(
      "%s: a matter in use keeps the row until a later run",
      async (_kind, row) => {
        await onFixture(async ({ fixture, other, sweep }) => {
          const { kept, workspaceId } = await writeInOwnMatter(
            sweep,
            fixture,
            row,
          );
          await other.transaction(async (raw) => {
            await raw
              .select({ id: workspaces.id })
              .from(workspaces)
              .where(eq(workspaces.id, workspaceId))
              .for("update");
            await run(sweep);
          });
          expect(await kept()).toBe(true);
          expect((await left(sweep, fixture)).entries).toEqual([
            { failureReason: expect.stringContaining("member_removal_busy") },
          ]);
          await listFirst(sweep, fixture);
          await run(sweep);
          expect(await kept()).toBe(false);
          expect((await left(sweep, fixture)).entries).toEqual([]);
        });
      },
    );

    test.each(MATTER_KINDS)(
      "%s: a hold being placed on its matter is waited for, and keeps the row",
      async (_kind, row) => {
        await onFixture(async ({ fixture, sweep, whileHeld }) => {
          const { kept, workspaceId } = await writeInOwnMatter(
            sweep,
            fixture,
            row,
          );
          await whileHeld({
            hold: async (raw) => {
              await placeHold(testTransaction(raw), fixture, workspaceId);
            },
            work: async () => await run(sweep),
          });
          expect(await kept()).toBe(true);
          expect(await left(sweep, fixture)).toEqual({
            chats: 0,
            memories: 0,
            entries: [{ failureReason: null }],
          });
        });
      },
    );

    test.each(MATTER_KINDS)(
      "%s: a hold placed while a run deletes waits for it, and is in force after",
      async (_kind, row) => {
        await onFixture(async ({ fixture, observer, sweep, whileHeld }) => {
          const { kept, workspaceId } = await writeInOwnMatter(
            sweep,
            fixture,
            row,
          );
          await whileHeld({
            // The run's own transaction, before it commits.
            hold: async (raw) => {
              await run(
                asTestRaw<GatedTestDb>(
                  Object.assign(
                    createAggregateSavepointDatabase<typeof raw>(raw),
                    { select: raw.select.bind(raw) },
                  ),
                ),
              );
            },
            work: async () => {
              await sweep.transaction(async (raw) => {
                await placeHold(testTransaction(raw), fixture, workspaceId);
              });
            },
            beforeRelease: async () => {
              expect(
                await observer.$count(legalHolds, holdOn(workspaceId)),
              ).toBe(0);
            },
          });
          expect(await kept()).toBe(false);
          expect(await sweep.$count(legalHolds, holdOn(workspaceId))).toBe(1);
          expect((await left(sweep, fixture)).entries).toEqual([]);
        });
      },
    );

    describe("a row moved to another matter once the run has its locks", () => {
      type MovedRowOptions = {
        clients: Parameters<Parameters<typeof onFixture>[0]>[0];
        kind: (typeof MOVABLE_KINDS)[number];
        /** With the row in its new matter and the run about to delete. */
        meanwhile: (workspaceId: SafeId<"workspace">) => Promise<void>;
      };

      /** Stops the run at the room it releases first, its locks taken. */
      const runWhileRowMoves = async ({
        clients: { fixture, observer, sweep, whileHeld },
        kind,
        meanwhile,
      }: MovedRowOptions) => {
        const room = await writeInOwnMatter(
          sweep,
          fixture,
          ACCOUNT_CONTENT_ROWS.folio_collab_rooms,
        );
        const row = ACCOUNT_CONTENT_ROWS[kind];
        const { kept } = await writeInOwnMatter(sweep, fixture, row);
        const workspaceId = createSafeId<"workspace">();
        await sweep.insert(workspaces).values({
          id: workspaceId,
          organizationId: fixture.organizationId,
          name: "The matter it moves to",
          reference: "FINISH-3",
        });
        await whileHeld({
          hold: async (raw) => {
            await raw
              .select({ id: folioCollabRooms.id })
              .from(folioCollabRooms)
              .where(eq(folioCollabRooms.workspaceId, room.workspaceId))
              .for("update");
          },
          work: async () => await run(sweep),
          beforeRelease: async () => {
            await observer
              .update(row.table)
              .set({ workspaceId })
              .where(eq(row.table.userId, fixture.userId));
            await meanwhile(workspaceId);
          },
        });
        return { kept, workspaceId };
      };

      test.each(MOVABLE_KINDS)(
        "%s: stays, and a hold placed there keeps it",
        async (kind) => {
          await onFixture(async (clients) => {
            const { fixture, latecomer, sweep } = clients;
            let placing: Promise<void> | undefined;
            const { kept, workspaceId } = await runWhileRowMoves({
              clients,
              kind,
              meanwhile: async (id) => {
                placing = latecomer.db.transaction(async (raw) => {
                  await placeHold(testTransaction(raw), fixture, id);
                });
                await waitForExternalState({
                  description: "the hold waits for the run",
                  timeoutMs: WAIT_LIMIT_MS,
                  read: latecomer.waitsForSweep,
                });
              },
            });
            await placing;
            expect(await kept()).toBe(true);
            expect(await sweep.$count(legalHolds, holdOn(workspaceId))).toBe(1);
            expect((await left(sweep, fixture)).entries).toEqual([
              { failureReason: expect.stringContaining("member_removal_busy") },
            ]);
            await listFirst(sweep, fixture);
            await run(sweep);
            expect(await kept()).toBe(true);
            expect((await left(sweep, fixture)).entries).toEqual([
              { failureReason: null },
            ]);
          });
        },
      );

      test.each(MOVABLE_KINDS)("%s: goes with the next run", async (kind) => {
        await onFixture(async (clients) => {
          const { fixture, sweep } = clients;
          const { kept } = await runWhileRowMoves({
            clients,
            kind,
            meanwhile: async () => undefined,
          });
          expect(await kept()).toBe(true);
          await listFirst(sweep, fixture);
          await run(sweep);
          expect(await kept()).toBe(false);
          expect((await left(sweep, fixture)).entries).toEqual([]);
        });
      });
    });

    test("a claimed document moved to another matter while the run waits is released by the next run", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        const { from, move } = await claimToMove(sweep, fixture);
        await whileHeld({
          hold: move,
          work: async () => await run(sweep),
        });
        expect(await from.kept()).toBe(true);
        expect((await left(sweep, fixture)).entries).toEqual([
          { failureReason: expect.stringContaining("member_removal_busy") },
        ]);
        await listFirst(sweep, fixture);
        await run(sweep);
        expect(await from.kept()).toBe(false);
        expect((await left(sweep, fixture)).entries).toEqual([]);
      });
    });

    test("a claimed document moved to another matter while its owner's deletion waits is released by the next try", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        const { from, move } = await claimToMove(sweep, fixture);
        const release = async () =>
          await Result.tryPromise(
            async () =>
              await sweep.transaction(async (raw) => {
                const tx = testTransaction(raw);
                await openAccountDeletion({
                  tx,
                  organizationIds: [fixture.organizationId],
                  userId: fixture.userId,
                });
                return await releaseFolioCollabSeedClaims({
                  tx,
                  currentUserId: fixture.userId,
                });
              }),
          );
        const refused = await whileHeld({ hold: move, work: release });
        expect(
          Result.isError(refused) && HandlerError.is(refused.error.cause)
            ? refused.error.cause
            : refused,
        ).toMatchObject({
          status: 409,
          code: MEMBER_REMOVAL_BUSY_CODE,
          retryable: true,
        });
        expect(await from.kept()).toBe(true);

        expect(await release()).toEqual(Result.ok(1));
        expect(await from.kept()).toBe(false);
      });
    });

    test("a document someone else claims while the run waits stays theirs", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        const { workspaceId } = await writeInOwnMatter(
          sweep,
          fixture,
          ACCOUNT_CONTENT_ROWS.folio_collab_rooms,
        );
        const colleagueId = mintAuthProviderId<"user">();
        await sweep.insert(user).values({
          id: colleagueId,
          name: "Colleague",
          email: `${colleagueId}@finish.test`,
        });
        try {
          await whileHeld({
            hold: async (raw) => {
              await raw
                .update(folioCollabRooms)
                .set({ seedClaimedBy: colleagueId })
                .where(eq(folioCollabRooms.workspaceId, workspaceId));
            },
            work: async () => await run(sweep),
          });
          expect(
            await sweep
              .select({
                claimedBy: folioCollabRooms.seedClaimedBy,
                generation: folioCollabRooms.generation,
                state: folioCollabRooms.seedState,
              })
              .from(folioCollabRooms)
              .where(eq(folioCollabRooms.workspaceId, workspaceId)),
          ).toEqual([
            { claimedBy: colleagueId, generation: 4, state: "claimed" },
          ]);
          expect(await left(sweep, fixture)).toEqual({
            chats: 0,
            memories: 0,
            entries: [],
          });
        } finally {
          await sweep
            .delete(folioCollabRooms)
            .where(eq(folioCollabRooms.workspaceId, workspaceId));
          await sweep.delete(user).where(eq(user.id, colleagueId));
        }
      });
    });

    test("a release that waited for the fence counts from when it came free", async () => {
      await onFixture(async ({ fixture, observer, sweep, whileHeld }) => {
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
        const free: string[] = [];
        const released = await whileHeld({
          hold: async (raw) => {
            await lockLegalHoldOrganization({
              tx: testTransaction(raw),
              organizationId,
            });
          },
          work: async () =>
            await sweep.transaction(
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
            ),
          beforeRelease: async () => {
            const rows = await observer.execute<{ at: string }>(
              sql`SELECT clock_timestamp()::text AS at`,
            );
            free.push(...rows.map(({ at }) => at));
          },
        });
        expect(released.isOk()).toBe(true);
        expect(free).toHaveLength(1);
        expect(
          await sweep
            .select({
              later: sql<boolean>`${legalHolds.releasedAt} >= ${free.at(0)}::timestamptz`,
            })
            .from(legalHolds)
            .where(eq(legalHolds.id, holdId)),
        ).toEqual([{ later: true }]);
      });
    });

    test("a hold being placed is waited for, and keeps what it covers", async () => {
      await onFixture(async ({ fixture, sweep, whileHeld }) => {
        await whileHeld({
          hold: async (raw) => {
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
          },
          work: async () => await run(sweep),
        });
        expect(await left(sweep, fixture)).toEqual({
          chats: 1,
          memories: 1,
          entries: [{ failureReason: null }],
        });
      });
    });
  },
);
