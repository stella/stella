import { panic, Result } from "better-result";
import type { ReservedSQL, SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred, settledWithin } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatMessages,
  chatThreadCompactions,
  chatThreads,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import deleteThread from "@/api/handlers/chat/threads/delete";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runChatThreadCompaction } from "@/api/lib/chat/thread-compaction";
import type { ChatCompactionOutcome } from "@/api/lib/chat/thread-compaction";
import {
  lockChatOwnerStoredContentTransitionOnTx,
  lockThreadStoredContentTransitionOnTx,
} from "@/api/lib/chat/thread-stored-content-egress";
import type { WithThreadStoredContentEgress } from "@/api/lib/chat/thread-stored-content-egress";
import {
  AggregateLockBusy,
  withAggregateLock,
  withChatStoredContentEgressSessionLock,
} from "@/api/lib/db/aggregate-lock";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import {
  removeOrganizationMemberInTransaction,
  tryLockAccountMemberCleanup,
} from "@/api/lib/member-assignment-offboarding";
import { getPgErrorCode } from "@/api/lib/pg-error";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** Line failures the fence captured, for the tests that provoke one. */
const lineFailures: unknown[] = [];

/** The fence's own wait budget, as the production caller gives it. */
const EGRESS_WAIT = {
  waitMs: 60_000,
  captureLineFailure: async (failure: unknown) => {
    lineFailures.push(failure);
    await Promise.resolve();
  },
};

const SUMMARY_MARKDOWN = [
  "## Goal",
  "Continue the matter.",
  "",
  "## Constraints",
  "- None",
  "",
  "## Progress",
  "### Done",
  "- Reviewed the transcript",
  "### In Progress",
  "- None",
  "### Blocked",
  "- None",
  "",
  "## Key Decisions",
  "- None",
  "",
  "## Next Steps",
  "- Continue",
  "",
  "## Critical Context",
  "- None",
  "",
  "<read-files>",
  "</read-files>",
  "<modified-files>",
  "</modified-files>",
].join("\n");

type EgressFixture = {
  memberId: string;
  organizationId: SafeId<"organization">;
  ownerId: SafeId<"user">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  workspaceMemberId: SafeId<"workspaceMember">;
};

const seedEgressFixture = async (db: GatedTestDb): Promise<EgressFixture> => {
  const fixture: EgressFixture = {
    memberId: mintAuthProviderIdValue(),
    organizationId: mintAuthProviderId<"organization">(),
    ownerId: mintAuthProviderId<"user">(),
    userId: mintAuthProviderId<"user">(),
    workspaceId: createSafeId<"workspace">(),
    workspaceMemberId: createSafeId<"workspaceMember">(),
  };
  const { memberId, organizationId, ownerId, userId, workspaceId } = fixture;
  await db.insert(user).values([
    { email: `${userId}@example.test`, id: userId, name: "Egress lane test" },
    {
      email: `${ownerId}@example.test`,
      id: ownerId,
      name: "Egress lane owner",
    },
  ]);
  await db.insert(organization).values({
    createdAt: new Date(),
    id: organizationId,
    name: "Egress lane test",
    slug: organizationId,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values([
    {
      createdAt: new Date(),
      id: memberId,
      organizationId,
      role: "member",
      userId,
    },
    {
      createdAt: new Date(),
      id: mintAuthProviderIdValue(),
      organizationId,
      role: "owner",
      userId: ownerId,
    },
  ]);
  await db.insert(workspaces).values({
    id: workspaceId,
    name: "Egress lane test",
    organizationId,
    reference: `egress-${workspaceId}`,
  });
  await db.insert(workspaceMembers).values({
    id: fixture.workspaceMemberId,
    userId,
    workspaceId,
  });
  return fixture;
};

const seedThread = async (
  db: GatedTestDb,
  fixture: EgressFixture,
  messageCount: number,
): Promise<SafeId<"chatThread">> => {
  const threadId = createSafeId<"chatThread">();
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId: fixture.organizationId,
    title: "Egress lane test",
    userId: fixture.userId,
  });
  if (messageCount > 0) {
    const base = Date.parse("2026-03-01T00:00:00.000Z");
    await db.insert(chatMessages).values(
      Array.from({ length: messageCount }, (_, index) => ({
        content: toPersistedChatMessageContentV3({
          data: [{ content: `message ${index}`, type: "text" as const }],
        }),
        createdAt: new Date(base + index),
        id: createSafeId<"chatMessage">(),
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        threadId,
        userId: fixture.userId,
      })),
    );
  }
  return threadId;
};

const removeEgressFixture = async (db: GatedTestDb, fixture: EgressFixture) => {
  await db
    .delete(chatThreads)
    .where(eq(chatThreads.organizationId, fixture.organizationId));
  await deleteOrganizationsForTest(db, [fixture.organizationId]);
  await db.delete(user).where(eq(user.id, fixture.userId));
  await db.delete(user).where(eq(user.id, fixture.ownerId));
};

/**
 * Every compaction transaction holds the owner's membership and locks the
 * thread row, as the scheduler's owner-access wrapper does, on a connection
 * separate from the one holding the egress fence.
 */
const ownerSafeDb = (
  db: GatedTestDb,
  { organizationId, userId }: EgressFixture,
  threadId: SafeId<"chatThread">,
) =>
  toSafeDbMock(
    async (callback) =>
      await db.transaction(async (tx) => {
        const held = await holdMemberAccessOnTx(tx, {
          organizationId,
          userId,
          workspaceIds: [],
        });
        if (held.type !== "held") {
          return panic("The compaction owner lost access");
        }
        const locked = await withAggregateLock({
          aggregate: "chatThread",
          id: { id: threadId, organizationId, userId },
          mode: "update",
          tx,
        });
        if (locked.status !== "locked") {
          return panic("The compacted thread is missing");
        }
        return await callback(tx);
      }),
  );

const backendPid = async (client: SQL | ReservedSQL): Promise<number> => {
  const rows = await client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return rows.at(0)?.pid ?? panic("Missing backend pid");
};

/** The database backstop refuses at once instead of waiting with the row. */
const expectEgressRefusal = async (
  write: PromiseLike<unknown>,
  description: string,
): Promise<void> => {
  const refusal = rejectionOf(write);
  await settledWithin(refusal, { description });
  expect(getPgErrorCode(await refusal)).toBe("55P03");
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("chat stored-content egress (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("chat stored-content egress (postgres)", () => {
    test("fenced transitions wait for raw provider egress and unfenced row writers are refused", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const setup = openClient();
        const writer = openClient();
        const observer = openClient();
        const egress = openClient();
        const fixture = await seedEgressFixture(setup.db);
        const { memberId, organizationId, userId, workspaceMemberId } = fixture;
        const threadId = await seedThread(setup.db, fixture, 0);
        const deletedThreadId = await seedThread(setup.db, fixture, 0);
        const reserved = await egress.sql.reserve();
        const egressPid = await backendPid(reserved);
        const writerPid = await backendPid(writer.sql);

        type FencedTransitionOptions = {
          assertUnchanged: () => Promise<void>;
          fenced: (tx: Transaction) => Promise<unknown>;
          threadId: SafeId<"chatThread">;
          unfenced: () => PromiseLike<unknown>;
        };
        // The unfenced write is a raw statement, as a cascade or a future
        // writer would issue it. The fenced write takes the egress fence
        // before any row lock, as every application path does.
        const runFencedTransition = async ({
          assertUnchanged,
          fenced,
          threadId: transitionedThreadId,
          unfenced,
        }: FencedTransitionOptions) => {
          const releaseProvider = deferred();
          const providerEntered = deferred();
          let dispatch: Promise<Result<void, AggregateLockBusy>> | undefined;
          let mutation: Promise<unknown> | undefined;
          try {
            dispatch = withChatStoredContentEgressSessionLock({
              connection: reserved,
              organizationId,
              threadId: transitionedThreadId,
              userId,
              ...EGRESS_WAIT,
              work: async () => {
                providerEntered.resolve();
                await releaseProvider.promise;
              },
            });
            await settledWithin(providerEntered.promise, {
              description: "the provider egress lane to be held",
            });
            await expectEgressRefusal(
              unfenced(),
              "the unfenced writer to be refused",
            );
            await assertUnchanged();
            mutation = writer.db.transaction(fenced);
            await waitForBlockedPid(observer.sql, {
              holdingPid: egressPid,
              waitingPid: writerPid,
            });
            await assertUnchanged();
            releaseProvider.resolve();
            expect((await dispatch).isOk()).toBe(true);
            await mutation;
          } finally {
            releaseProvider.resolve();
            await Promise.allSettled(
              [dispatch, mutation].filter(
                (pending): pending is Promise<unknown> => pending !== undefined,
              ),
            );
          }
        };

        const usedAnonymization = async () =>
          (
            await observer.db.query.chatThreads.findFirst({
              columns: { usedAnonymization: true },
              where: { id: { eq: threadId } },
            })
          )?.usedAnonymization;

        try {
          await runFencedTransition({
            assertUnchanged: async () => {
              expect(await usedAnonymization()).toBe(false);
            },
            fenced: async (tx) => {
              await lockThreadStoredContentTransitionOnTx(tx, threadId);
              await tx
                .update(chatThreads)
                .set({ usedAnonymization: true })
                .where(eq(chatThreads.id, threadId));
            },
            threadId,
            unfenced: () =>
              writer.db
                .update(chatThreads)
                .set({ usedAnonymization: true })
                .where(eq(chatThreads.id, threadId)),
          });
          expect(await usedAnonymization()).toBe(true);

          await runFencedTransition({
            assertUnchanged: async () => {
              expect(
                await observer.db.$count(
                  chatThreads,
                  eq(chatThreads.id, deletedThreadId),
                ),
              ).toBe(1);
            },
            fenced: async (tx) => {
              await lockThreadStoredContentTransitionOnTx(tx, deletedThreadId);
              await tx
                .delete(chatThreads)
                .where(eq(chatThreads.id, deletedThreadId));
            },
            threadId: deletedThreadId,
            unfenced: () =>
              writer.db
                .delete(chatThreads)
                .where(eq(chatThreads.id, deletedThreadId)),
          });
          expect(
            await observer.db.$count(
              chatThreads,
              eq(chatThreads.id, deletedThreadId),
            ),
          ).toBe(0);

          await runFencedTransition({
            assertUnchanged: async () => {
              expect(
                await observer.db.$count(
                  workspaceMembers,
                  eq(workspaceMembers.id, workspaceMemberId),
                ),
              ).toBe(1);
            },
            fenced: async (tx) => {
              await lockChatOwnerStoredContentTransitionOnTx(tx, {
                organizationId,
                userId,
              });
              await tx
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.id, workspaceMemberId));
            },
            threadId,
            unfenced: () =>
              writer.db
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.id, workspaceMemberId)),
          });
          expect(
            await observer.db.$count(
              workspaceMembers,
              eq(workspaceMembers.id, workspaceMemberId),
            ),
          ).toBe(0);

          await runFencedTransition({
            assertUnchanged: async () => {
              expect(
                await observer.db.$count(member, eq(member.id, memberId)),
              ).toBe(1);
            },
            fenced: async (tx) => {
              await lockChatOwnerStoredContentTransitionOnTx(tx, {
                organizationId,
                userId,
              });
              await tx.delete(member).where(eq(member.id, memberId));
            },
            threadId,
            unfenced: () =>
              writer.db.delete(member).where(eq(member.id, memberId)),
          });
          expect(
            await observer.db.$count(member, eq(member.id, memberId)),
          ).toBe(0);
        } finally {
          await reserved.release();
          await removeEgressFixture(setup.db, fixture);
        }
      });
    });

    test("a workspace deletion is refused while a member's compaction holds the owner fence, and its cascade keeps the membership", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const setup = openClient();
        const writer = openClient();
        const observer = openClient();
        const egress = openClient();
        const fixture = await seedEgressFixture(setup.db);
        const { organizationId, userId, workspaceId, workspaceMemberId } =
          fixture;
        const threadId = await seedThread(setup.db, fixture, 0);
        const reserved = await egress.sql.reserve();
        const releaseProvider = deferred();
        const providerEntered = deferred();
        let dispatch: Promise<Result<void, AggregateLockBusy>> | undefined;
        const membershipCount = async () =>
          await observer.db.$count(
            workspaceMembers,
            eq(workspaceMembers.id, workspaceMemberId),
          );
        try {
          dispatch = withChatStoredContentEgressSessionLock({
            connection: reserved,
            organizationId,
            threadId,
            userId,
            ...EGRESS_WAIT,
            work: async () => {
              providerEntered.resolve();
              await releaseProvider.promise;
            },
          });
          await settledWithin(providerEntered.promise, {
            description: "the provider egress lane to be held",
          });
          // The membership leaves only through the workspace's cascade, which
          // runs after the workspace row is gone.
          await expectEgressRefusal(
            writer.db.delete(workspaces).where(eq(workspaces.id, workspaceId)),
            "the workspace deletion to be refused",
          );
          expect(await membershipCount()).toBe(1);
          expect(
            await observer.db.$count(
              workspaces,
              eq(workspaces.id, workspaceId),
            ),
          ).toBe(1);
          releaseProvider.resolve();
          expect((await dispatch).isOk()).toBe(true);

          await writer.db
            .delete(workspaces)
            .where(eq(workspaces.id, workspaceId));
          expect(await membershipCount()).toBe(0);
        } finally {
          releaseProvider.resolve();
          await Promise.allSettled(
            [dispatch].filter(
              (pending): pending is Promise<Result<void, AggregateLockBusy>> =>
                pending !== undefined,
            ),
          );
          await reserved.release();
          await removeEgressFixture(setup.db, fixture);
        }
      });
    });

    test("account erasure is a busy refusal, holding no membership row, while a compaction holds the owner fence", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const setup = openClient();
        const writer = openClient();
        const observer = openClient();
        const egress = openClient();
        const fixture = await seedEgressFixture(setup.db);
        const { memberId, organizationId, userId } = fixture;
        const threadId = await seedThread(setup.db, fixture, 0);
        const reserved = await egress.sql.reserve();
        const releaseProvider = deferred();
        const providerEntered = deferred();
        let dispatch: Promise<Result<void, AggregateLockBusy>> | undefined;
        try {
          dispatch = withChatStoredContentEgressSessionLock({
            connection: reserved,
            organizationId,
            threadId,
            userId,
            ...EGRESS_WAIT,
            work: async () => {
              providerEntered.resolve();
              await releaseProvider.promise;
            },
          });
          await settledWithin(providerEntered.promise, {
            description: "the provider egress lane to be held",
          });
          const erasure = rejectionOf(
            writer.db.transaction(async (tx) => {
              await tryLockAccountMemberCleanup(tx, userId);
            }),
          );
          await settledWithin(erasure, {
            description: "account erasure to refuse without waiting",
          });
          expect(await erasure).toMatchObject({
            code: MEMBER_REMOVAL_BUSY_CODE,
            status: 409,
          });
          expect(
            await observer.db.$count(member, eq(member.id, memberId)),
          ).toBe(1);
          releaseProvider.resolve();
          expect((await dispatch).isOk()).toBe(true);

          await writer.db.transaction(async (tx) => {
            await tryLockAccountMemberCleanup(tx, userId);
          });
        } finally {
          releaseProvider.resolve();
          await Promise.allSettled(
            [dispatch].filter(
              (pending): pending is Promise<Result<void, AggregateLockBusy>> =>
                pending !== undefined,
            ),
          );
          await reserved.release();
          await removeEgressFixture(setup.db, fixture);
        }
      });
    });

    test("a compaction run completes while trigger-backed deletions meet its egress fence", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const setup = openClient();
        const writer = openClient();
        const observer = openClient();
        const egress = openClient();
        const compactor = openClient();
        const fixture = await seedEgressFixture(setup.db);
        const { memberId, organizationId, userId } = fixture;
        const cascadeThreadId = await seedThread(setup.db, fixture, 6);
        const fencedThreadId = await seedThread(setup.db, fixture, 6);
        const reserved = await egress.sql.reserve();
        const egressPid = await backendPid(reserved);
        const writerPid = await backendPid(writer.sql);

        const withStoredContentEgress: WithThreadStoredContentEgress = async ({
          organizationId: fencedOrganizationId,
          threadId,
          userId: fencedUserId,
          work,
        }) =>
          await withChatStoredContentEgressSessionLock({
            connection: reserved,
            organizationId: fencedOrganizationId,
            threadId,
            userId: fencedUserId,
            ...EGRESS_WAIT,
            work,
          });

        const runCompaction = async (
          threadId: SafeId<"chatThread">,
          beforeDispatchAuthorization: () => Promise<void>,
        ): Promise<ChatCompactionOutcome> => {
          const run = runChatThreadCompaction({
            abortSignal: new AbortController().signal,
            admission: testModelAdmission(organizationId),
            beforeDispatchAuthorization,
            extractionFeatureEnabled: false,
            managedAIResidency: "eu",
            orgAIConfig: null,
            organizationId,
            preserveTokens: 1,
            safeDb: ownerSafeDb(compactor.db, fixture, threadId),
            summarize: async () => SUMMARY_MARKDOWN,
            threadId,
            triggerTokens: 1,
            userId,
            withStoredContentEgress,
          });
          await settledWithin(run, {
            description: "the compaction run to finish",
          });
          const result = await run;
          if (Result.isError(result)) {
            return panic(`Compaction failed: ${result.error.message}`);
          }
          return result.value;
        };

        const threadCount = async (threadId: SafeId<"chatThread">) =>
          await observer.db.$count(chatThreads, eq(chatThreads.id, threadId));

        let fencedDeletion: Promise<unknown> | undefined;
        try {
          // A cascade deletes the thread and the membership without the
          // fence, after the run has read its delta and before it locks the
          // thread to authorize the dispatch.
          const cascadeOutcome = await runCompaction(
            cascadeThreadId,
            async () => {
              await expectEgressRefusal(
                writer.db
                  .delete(chatThreads)
                  .where(eq(chatThreads.id, cascadeThreadId)),
                "the unfenced thread deletion to be refused",
              );
              await expectEgressRefusal(
                writer.db.delete(member).where(eq(member.id, memberId)),
                "the unfenced membership deletion to be refused",
              );
            },
          );
          expect(cascadeOutcome.type).toBe("advanced");
          expect(await threadCount(cascadeThreadId)).toBe(1);
          await writer.db
            .delete(chatThreads)
            .where(eq(chatThreads.id, cascadeThreadId));
          expect(await threadCount(cascadeThreadId)).toBe(0);

          // The thread deletion handler's order: the fence first, holding no
          // row while it waits, so the run's row locks proceed.
          const fencedOutcome = await runCompaction(
            fencedThreadId,
            async () => {
              fencedDeletion = writer.db.transaction(async (tx) => {
                await lockThreadStoredContentTransitionOnTx(tx, fencedThreadId);
                await tx
                  .delete(chatThreads)
                  .where(eq(chatThreads.id, fencedThreadId));
              });
              await waitForBlockedPid(observer.sql, {
                holdingPid: egressPid,
                waitingPid: writerPid,
              });
            },
          );
          expect(fencedOutcome.type).toBe("advanced");
          await fencedDeletion;
          expect(await threadCount(fencedThreadId)).toBe(0);
        } finally {
          await Promise.allSettled(
            [fencedDeletion].filter(
              (pending): pending is Promise<unknown> => pending !== undefined,
            ),
          );
          await reserved.release();
          await removeEgressFixture(setup.db, fixture);
        }
      });
    });

    describe("a transaction waiting for one of the fences", () => {
      /**
       * Compactions of one member's threads on one fence session, one after
       * another as the scheduler runs them, with a model that writes until it
       * is stopped or `finishing` is set.
       */
      const openCompactions = async (
        openClient: () => { db: GatedTestDb; sql: SQL },
        fixture: EgressFixture,
      ) => {
        const { organizationId, userId } = fixture;
        const compactor = openClient();
        const reserved = await openClient().sql.reserve();
        const model = { finishing: false };
        const sent: SafeId<"chatThread">[] = [];
        const writing = deferred();
        const scheduler = new AbortController();
        const started: Promise<unknown>[] = [];
        const compact = async (threadId: SafeId<"chatThread">) => {
          const compaction = runChatThreadCompaction({
            abortSignal: scheduler.signal,
            admission: testModelAdmission(organizationId),
            extractionFeatureEnabled: false,
            managedAIResidency: "eu",
            orgAIConfig: null,
            organizationId,
            preserveTokens: 1,
            safeDb: ownerSafeDb(compactor.db, fixture, threadId),
            summarize: async (_prompt, _authority, abortSignal) => {
              sent.push(threadId);
              if (model.finishing) {
                return SUMMARY_MARKDOWN;
              }
              const stopped = deferred();
              abortSignal.addEventListener("abort", () => {
                stopped.resolve();
              });
              writing.resolve();
              await stopped.promise;
              abortSignal.throwIfAborted();
              return SUMMARY_MARKDOWN;
            },
            threadId,
            triggerTokens: 1,
            userId,
            withStoredContentEgress: async (options) =>
              await withChatStoredContentEgressSessionLock({
                connection: reserved,
                ...options,
                ...EGRESS_WAIT,
              }),
          });
          started.push(compaction);
          return await compaction;
        };
        /** Ends a model still writing, so a failed test frees its waiters. */
        const close = async () => {
          scheduler.abort();
          await Promise.allSettled(started);
          await reserved.release();
        };
        return { close, compact, model, sent, writing: writing.promise };
      };

      const checkpointCount = async (
        db: GatedTestDb,
        threadId: SafeId<"chatThread">,
      ) =>
        await db.$count(
          chatThreadCompactions,
          eq(chatThreadCompactions.threadId, threadId),
        );

      test("a member's removal stops the compaction, and nothing of theirs is sent after it", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const setup = openClient();
          const remover = openClient();
          const fixture = await seedEgressFixture(setup.db);
          const { memberId, organizationId, ownerId, userId } = fixture;
          const running = await seedThread(setup.db, fixture, 6);
          const next = await seedThread(setup.db, fixture, 6);
          const { close, compact, sent, writing } = await openCompactions(
            openClient,
            fixture,
          );
          let removal: Promise<unknown> | undefined;
          try {
            const stopped = compact(running);
            await settledWithin(writing, {
              description: "the model to be writing",
            });
            removal = remover.db.transaction(async (tx) => {
              await removeOrganizationMemberInTransaction(testTransaction(tx), {
                actor: { type: "user", userId: ownerId },
                memberId,
                organizationId,
                userId,
              });
            });
            // The same run goes straight on to the member's next thread, while
            // the removal is still under way.
            const outcome = await stopped;
            const following = compact(next);
            await settledWithin(removal, {
              description: "the removal to go through",
            });
            expect(outcome.unwrap()).toEqual({ type: "gave-way" });
            const followed = await following;
            expect(followed.isErr() ? followed.error : null).toMatchObject({
              cause: { message: "The compaction owner lost access" },
            });
            expect(sent).toEqual([running]);
            expect(await setup.db.$count(member, eq(member.id, memberId))).toBe(
              0,
            );
            expect(await checkpointCount(setup.db, running)).toBe(0);
            expect(await checkpointCount(setup.db, next)).toBe(0);
          } finally {
            await close();
            await Promise.allSettled([removal]);
            await removeEgressFixture(setup.db, fixture);
          }
        });
      });

      test("deleting a thread stops its compaction, and the member's next thread is compacted", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const setup = openClient();
          const deleter = openClient();
          const fixture = await seedEgressFixture(setup.db);
          const { organizationId, userId } = fixture;
          const running = await seedThread(setup.db, fixture, 6);
          const next = await seedThread(setup.db, fixture, 6);
          const { close, compact, model, sent, writing } =
            await openCompactions(openClient, fixture);
          let deletion:
            | Promise<Awaited<ReturnType<typeof deleteThread.handler>>>
            | undefined;
          try {
            const stopped = compact(running);
            await settledWithin(writing, {
              description: "the model to be writing",
            });
            deletion = deleteThread.handler(
              createTestHandlerContext<
                Parameters<typeof deleteThread.handler>[0]
              >({
                audit: async () => {},
                params: { threadId: running },
                query: {},
                safeDb: asTestRaw<SafeDb>(
                  createSafeDb(
                    markRlsDatabase(deleter.db),
                    [],
                    organizationId,
                    userId,
                  ),
                ),
                scopedDb: NO_DB,
                session: { activeOrganizationId: organizationId },
                user: { id: userId },
              }),
            );
            const answer = await settledWithin(deletion, {
              description: "the deletion to go through",
            });
            expect(answer).toEqual({});
            expect((await stopped).unwrap()).toEqual({ type: "gave-way" });
            expect(
              await setup.db.$count(chatThreads, eq(chatThreads.id, running)),
            ).toBe(0);

            model.finishing = true;
            expect((await compact(next)).unwrap()).toMatchObject({
              type: "advanced",
            });
            expect(sent).toEqual([running, next]);
          } finally {
            await close();
            await Promise.allSettled([deletion]);
            await removeEgressFixture(setup.db, fixture);
          }
        });
      });

      test("a compaction that made way for a member who stays is done by the next run", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const setup = openClient();
          const writer = openClient();
          const fixture = await seedEgressFixture(setup.db);
          const { organizationId, userId } = fixture;
          const threadId = await seedThread(setup.db, fixture, 6);
          const { close, compact, model, sent, writing } =
            await openCompactions(openClient, fixture);
          try {
            const stopped = compact(threadId);
            await settledWithin(writing, {
              description: "the model to be writing",
            });
            await settledWithin(
              writer.db.transaction(async (tx) => {
                await lockChatOwnerStoredContentTransitionOnTx(tx, {
                  organizationId,
                  userId,
                });
              }),
              { description: "the waiting transaction to get the fence" },
            );
            expect((await stopped).unwrap()).toEqual({ type: "gave-way" });
            expect(await checkpointCount(setup.db, threadId)).toBe(0);

            model.finishing = true;
            expect((await compact(threadId)).unwrap()).toMatchObject({
              type: "advanced",
            });
            expect(sent).toEqual([threadId, threadId]);
            expect(await checkpointCount(setup.db, threadId)).toBe(1);
          } finally {
            await close();
            await removeEgressFixture(setup.db, fixture);
          }
        });
      });
    });

    // timeout: the second egress is watched through several real one-second
    // questions of the holder, on top of opening three sessions.
    test.each(["owner", "thread"] as const)(
      "an egress queued for the holder's %s fence does not stop its call",
      async (queuedFor) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const observer = openClient();
          const first = await openClient().sql.reserve();
          const second = await openClient().sql.reserve();
          const secondPid = await backendPid(second);
          const fence = {
            organizationId: mintAuthProviderId<"organization">(),
            threadId: createSafeId<"chatThread">(),
            userId: mintAuthProviderId<"user">(),
          };
          const providerEntered = deferred();
          const releaseProvider = deferred();
          const holding = withChatStoredContentEgressSessionLock({
            connection: first,
            ...fence,
            ...EGRESS_WAIT,
            work: async ({ giveWay }) => {
              // An egress in line queues in Postgres only while the holder is in
              // a transaction.
              await first.unsafe("BEGIN");
              const outcome = await giveWay(async (stop) => {
                providerEntered.resolve();
                await releaseProvider.promise;
                return stop.aborted ? "stopped" : "undisturbed";
              });
              await first.unsafe("COMMIT");
              return outcome;
            },
          });
          let waiting: Promise<unknown> | undefined;
          try {
            await Promise.race([providerEntered.promise, holding]);
            // The owner's fence comes first, so one owner's egresses meet there.
            waiting = withChatStoredContentEgressSessionLock({
              connection: second,
              ...fence,
              ...(queuedFor === "thread" && {
                userId: mintAuthProviderId<"user">(),
              }),
              ...EGRESS_WAIT,
              work: async () => {
                await Promise.resolve();
              },
            });
            // One turn in the queue lasts a second, too short for five samples,
            // so the holder has asked during at least one whole turn.
            let samples = 0;
            await waitForExternalState({
              description: "five samples of the queued egress",
              intervalMs: 300,
              read: async () => {
                const queued = await observer.sql<
                  { pid: number }[]
                >`SELECT pid FROM pg_locks WHERE pid = ${secondPid} AND locktype = 'advisory' AND NOT granted`;
                samples += queued.length;
                return samples >= 5;
              },
            });
            releaseProvider.resolve();
            expect((await holding).unwrap()).toEqual({
              status: "settled",
              value: "undisturbed",
            });
            await waiting;
          } finally {
            releaseProvider.resolve();
            await Promise.allSettled([holding, waiting]);
            await first.release();
            await second.release();
          }
        });
      },
      30_000,
    );

    // timeout: the waiter spends its full 3 s real-clock budget before it
    // refuses, on top of opening three sessions.
    test("a second egress waits for the fence idle in Postgres and refuses at its budget", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient();
        const first = await openClient().sql.reserve();
        const second = await openClient().sql.reserve();
        const secondPid = await backendPid(second);
        const fence = {
          organizationId: mintAuthProviderId<"organization">(),
          threadId: createSafeId<"chatThread">(),
          userId: mintAuthProviderId<"user">(),
        };
        const providerEntered = deferred();
        const releaseProvider = deferred();
        const holding = withChatStoredContentEgressSessionLock({
          connection: first,
          ...fence,
          ...EGRESS_WAIT,
          work: async () => {
            providerEntered.resolve();
            await releaseProvider.promise;
          },
        });
        try {
          await providerEntered.promise;
          let secondRan = false;
          const waiting = withChatStoredContentEgressSessionLock({
            connection: second,
            ...fence,
            ...EGRESS_WAIT,
            waitMs: 3000,
            work: async () => {
              secondRan = true;
            },
          });
          // Through its wait, sampled while its tries go on: the waiter's
          // backend is never waiting inside Postgres on any lock.
          let samples = 0;
          await waitForExternalState({
            description: "five samples of the waiting egress",
            intervalMs: 300,
            read: async () => {
              const activity = await observer.sql<
                { waitEventType: string | null }[]
              >`SELECT wait_event_type AS "waitEventType" FROM pg_stat_activity WHERE pid = ${secondPid}`;
              expect(activity).toHaveLength(1);
              expect(activity.at(0)?.waitEventType).not.toBe("Lock");
              samples += 1;
              return samples >= 5;
            },
          });
          const refused = await waiting;
          expect(refused.isErr() ? refused.error : null).toBeInstanceOf(
            AggregateLockBusy,
          );
          expect(secondRan).toBe(false);
        } finally {
          releaseProvider.resolve();
          await holding;
        }
        // Released, the fence is free for the next egress at once.
        let thirdRan = false;
        await withChatStoredContentEgressSessionLock({
          connection: second,
          ...fence,
          ...EGRESS_WAIT,
          waitMs: 0,
          work: async () => {
            thirdRan = true;
          },
        });
        expect(thirdRan).toBe(true);
        await first.release();
        await second.release();
      });
    }, 30_000);

    // timeout: the egress has a 10 s real-clock budget it should barely use,
    // on top of opening three sessions.
    test("an egress gets the fence while writes to its thread overlap without a gap", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const waiter = await openClient().sql.reserve();
        const fence = {
          organizationId: mintAuthProviderId<"organization">(),
          threadId: createSafeId<"chatThread">(),
          userId: mintAuthProviderId<"user">(),
        };
        const writing = { on: true };
        const bothWrote = deferred();
        const wrote = new Set<string>();
        // One writer always waits for the key the other holds, so each commit
        // hands it straight on and a try never finds it free.
        const writer = async (name: string) => {
          const { db } = openClient();
          while (writing.on) {
            // db-await-in-loop: one writer's transactions follow each other.
            await db.transaction(async (tx) => {
              await lockThreadStoredContentTransitionOnTx(tx, fence.threadId);
              wrote.add(name);
              if (wrote.size === 2) {
                bothWrote.resolve();
              }
              await tx.execute(sql`SELECT pg_sleep(0.05)`);
            });
          }
        };
        const writers = [writer("first"), writer("second")];
        try {
          await settledWithin(bothWrote.promise, {
            description: "both writers took the thread key",
          });
          const egress = await withChatStoredContentEgressSessionLock({
            connection: waiter,
            ...fence,
            ...EGRESS_WAIT,
            waitMs: 10_000,
            work: async () => await Promise.resolve("egress ran"),
          });
          expect(egress.isOk() ? egress.value : egress.error).toBe(
            "egress ran",
          );
          // The short lock timeout ended with the try that set it.
          const budget =
            await waiter.unsafe<{ lock_timeout: string }[]>(
              "SHOW lock_timeout",
            );
          expect(budget.at(0)?.lock_timeout).not.toBe("1s");
        } finally {
          writing.on = false;
          const settled = await Promise.allSettled(writers);
          await waiter.release();
          expect(
            settled.filter((entry) => entry.status === "rejected"),
          ).toEqual([]);
        }
      });
    }, 30_000);

    // timeout: the waiter spends its full 1.5 s real-clock budget on the
    // thread key before it refuses, on top of opening three sessions.
    test("an egress that runs out on the thread key frees the owner key and leaves both lines", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient();
        const writer = openClient();
        const waiter = await openClient().sql.reserve();
        const waiterPid = await backendPid(waiter);
        const fence = {
          organizationId: mintAuthProviderId<"organization">(),
          threadId: createSafeId<"chatThread">(),
          userId: mintAuthProviderId<"user">(),
        };
        // A thread transition holds the thread key in its transaction; the
        // owner key stays free, so the waiter takes it and then waits.
        const transitionLocked = deferred();
        const endTransition = deferred();
        const transition = writer.db.transaction(async (tx) => {
          await lockThreadStoredContentTransitionOnTx(tx, fence.threadId);
          transitionLocked.resolve();
          await endTransition.promise;
        });
        try {
          await transitionLocked.promise;
          let ran = false;
          const refused = await withChatStoredContentEgressSessionLock({
            connection: waiter,
            ...fence,
            ...EGRESS_WAIT,
            waitMs: 1500,
            work: async () => {
              ran = true;
            },
          });
          const refusal = refused.isErr() ? refused.error : null;
          expect(refusal).toBeInstanceOf(AggregateLockBusy);
          expect(refusal).toMatchObject({
            aggregate: "chatStoredContentEgress",
          });
          expect(ran).toBe(false);
          // Neither fence key nor either line key outlives the refusal on the
          // session the caller keeps.
          const held = await observer.sql<{ held: number }[]>`
            SELECT count(*)::integer AS held FROM pg_locks
             WHERE locktype = 'advisory' AND pid = ${waiterPid}`;
          expect(held.at(0)?.held).toBe(0);
        } finally {
          endTransition.resolve();
          await transition;
          await waiter.release();
        }
      });
    }, 30_000);
  });
}
