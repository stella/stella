import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatKeptQueuedMessages,
  chatMessages,
  chatQueuedMessages,
  chatSubagentRuns,
  chatThreadPlaceholders,
  chatThreads,
  chatThreadShares,
  entityDeletionCleanupRequests,
  legalHolds,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistableChatMessage } from "@/api/handlers/chat/chat-message-parts";
import { finalizeAssistantTurn } from "@/api/handlers/chat/chat-message-persistence";
import {
  ChatTurnNotOwnedError,
  insertChatTurnAcceptanceOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import { enqueueChatMessageOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import {
  settleSubagentRun,
  startSubagentRun,
} from "@/api/handlers/chat/subagent-runs";
import deleteThread from "@/api/handlers/chat/threads/delete";
import { createSafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  expandThreadDataScope,
  expandThreadDataScopeOnTx,
} from "@/api/lib/chat/data-scope";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { EMPTY_CHAT_THREAD_NAMES_READ } from "@/api/lib/chat/thread-names";
import { createUserFileKey } from "@/api/lib/file-key";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { sweepChatSubagentRuns } from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { executeAuthorizedWorkspaceDeletion } from "@/api/lib/workspace-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  type GatedTestTransaction,
  holdOpen,
  openWork,
  someoneWaitsFor,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

// timeout: each test seeds an organization and runs a whole deletion.
setDefaultTimeout(60_000);

/** A shared chat that draws on one matter, beside a matter under a hold. */
const fixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const ownerId = mintAuthProviderId<"user">();
  const colleagueId = mintAuthProviderId<"user">();
  const matterId = createSafeId<"workspace">();
  const heldMatterId = createSafeId<"workspace">();
  const chatId = createSafeId<"chatThread">();
  const otherChatId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  const now = new Date(clock.now());
  const people = [ownerId, colleagueId];
  await db.insert(user).values(
    people.map((id) => ({
      id,
      name: "Member",
      email: `${id.toLowerCase()}@deletion.test`,
    })),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Deletion",
    slug: organizationId,
    createdAt: now,
  });
  await recordNewOrganizationAccessState(db, { organizationId, now });
  await db.insert(member).values(
    people.map((userId) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId,
      role: "owner",
      createdAt: now,
    })),
  );
  await db.insert(workspaces).values(
    [matterId, heldMatterId].map((id) => ({
      id,
      organizationId,
      name: "Matter",
      reference: id,
    })),
  );
  // A matter without a client is reached by assignment alone.
  await db.insert(workspaceMembers).values(
    [matterId, heldMatterId].flatMap((workspaceId) =>
      people.map((userId) => ({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId,
      })),
    ),
  );
  await db.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId,
    scopeType: "matter",
    workspaceId: heldMatterId,
    placedBy: ownerId,
    reason: "Preserve matter evidence",
  });
  await db.insert(chatThreads).values([
    {
      id: chatId,
      organizationId,
      userId: ownerId,
      title: "Lease",
      dataWorkspaceIds: [matterId],
    },
    { id: otherChatId, organizationId, userId: ownerId, title: "Other" },
  ]);
  await db.insert(chatThreadShares).values({
    threadId: chatId,
    organizationId,
    userId: colleagueId,
    invitedByUserId: ownerId,
    targetKind: CHAT_THREAD_SHARE_TARGET.member,
    role: CHAT_THREAD_PARTICIPANT_ROLE.cowork,
  });
  await db.insert(userFiles).values({
    id: fileId,
    userId: ownerId,
    fileName: "lease.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: sha256Hex(fileId),
    s3Key: createUserFileKey({
      organizationId,
      fileId,
      mimeType: "application/pdf",
    }),
    threadId: chatId,
  });
  return {
    organizationId,
    ownerId,
    colleagueId,
    matterId,
    heldMatterId,
    chatId,
    otherChatId,
    fileId,
    /** What is left of the chats, the file and the matter. */
    left: async () => ({
      chats: await db.$count(
        chatThreads,
        inArray(chatThreads.id, [chatId, otherChatId]),
      ),
      file: await db.$count(userFiles, eq(userFiles.id, fileId)),
      matter: await db.$count(workspaces, eq(workspaces.id, matterId)),
      objectsQueued: await db.$count(
        entityDeletionCleanupRequests,
        eq(entityDeletionCleanupRequests.organizationId, organizationId),
      ),
    }),
    cleanUp: async () => {
      await db.delete(userFiles).where(eq(userFiles.id, fileId));
      await db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, organizationId));
      await db
        .delete(entityDeletionCleanupRequests)
        .where(
          eq(entityDeletionCleanupRequests.organizationId, organizationId),
        );
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(inArray(user.id, people));
    },
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
const KEPT = { chats: 2, file: 1, matter: 1, objectsQueued: 0 };

const requestDb = (
  db: GatedTestDb,
  data: Fixture,
  userId: Fixture["ownerId"],
): SafeDb =>
  asTestRaw<SafeDb>(
    createSafeDb(
      markRlsDatabase(db),
      [data.matterId, data.heldMatterId],
      data.organizationId,
      userId,
    ),
  );

type Removal = (db: GatedTestDb, data: Fixture) => Promise<"deleted" | "held">;

const removeChat: Removal = async (db, data) => {
  const answer = await deleteThread.handler(
    createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
      audit: async () => {},
      safeDb: requestDb(db, data, data.ownerId),
      scopedDb: NO_DB,
      session: { activeOrganizationId: data.organizationId },
      user: { id: data.ownerId },
      params: { threadId: data.chatId },
      query: {},
    }),
  );
  if (Bun.deepEquals(answer, {})) {
    return "deleted";
  }
  expect(answer).toMatchObject({
    code: 409,
    response: { code: LEGAL_HOLD_ACTIVE },
  });
  return "held";
};

const removeMatter: Removal = async (db, data) => {
  const outcome = await executeAuthorizedWorkspaceDeletion(
    {
      actorUserId: data.ownerId,
      organizationId: data.organizationId,
      workspaceId: data.matterId,
      recordAuditEvent: async () => {},
      unpublishedText: { type: "ask", confirmed: undefined },
    },
    {
      database: {
        transaction: async (run) =>
          await db.transaction(async (tx) => await run(testTransaction(tx))),
      },
      enqueueCleanup: async () => {},
      flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    },
  );
  if (Result.isOk(outcome)) {
    expect(outcome.value).toEqual({ status: "deleted" });
    return "deleted";
  }
  expect(outcome.error).toBeInstanceOf(LegalHoldActiveError);
  return "held";
};

/** The chats of `data` that still have the placeholders they were given, as
 *  their owner reads them. */
const chatsWithPlaceholders = async (db: GatedTestDb, data: Fixture) => {
  const rows = Result.unwrap(
    await requestDb(
      db,
      data,
      data.ownerId,
    )(
      async (tx) =>
        await tx
          .select({ threadId: chatThreadPlaceholders.threadId })
          .from(chatThreadPlaceholders)
          .where(
            inArray(chatThreadPlaceholders.threadId, [
              data.chatId,
              data.otherChatId,
            ]),
          ),
    ),
  );
  return rows.map(({ threadId }) => threadId).toSorted();
};

const drawOnHeldMatter = async (
  tx: GatedTestTransaction,
  { heldMatterId, matterId }: Fixture,
  threadId: Fixture["chatId"],
) =>
  await expandThreadDataScopeOnTx({
    threadId,
    newWorkspaceIds: [matterId, heldMatterId],
    recordAuditEvent: async () => {},
    threadWorkspaceId: null,
    tx: testTransaction(tx),
  });

/** A turn of the chat that drew on the held matter and has not committed. */
const openTurn = async (db: GatedTestDb, data: Fixture) =>
  openWork(db, async (tx) => await drawOnHeldMatter(tx, data, data.chatId));

/** A colleague starts a run in the chat; the result stores how it ended. */
const startColleagueRun = async (db: GatedTestDb, data: Fixture) => {
  const safeDb = requestDb(db, data, data.colleagueId);
  const owner = {
    organizationId: data.organizationId,
    threadId: data.chatId,
    userId: data.colleagueId,
  };
  const started = await startSubagentRun({
    safeDb,
    owner,
    workspaceId: null,
    effort: "quick",
    modelId: null,
    documentScope: { type: "all" },
  });
  const run = started.unwrap();
  return async (through: SafeDb = safeDb) =>
    (
      await settleSubagentRun({
        safeDb: through,
        owner,
        run,
        status: "completed",
        documentScope: run.documentScope,
        reads: {
          type: "attributed",
          documentIds: [],
          workspaceIds: [data.heldMatterId],
        },
        transcript: [],
        refRegistry: createChatRefRegistry(),
      })
    ).unwrap();
};

/** A colleague's run that read the held matter and has not committed. */
const openRun = async (db: GatedTestDb, data: Fixture) => {
  const settle = await startColleagueRun(db, data);
  const safeDb = requestDb(db, data, data.colleagueId);
  const { opened, within } = holdOpen();
  return opened(
    settle(
      async (write, retry) =>
        await safeDb(
          async (tx) => await within(tx, async () => await write(tx)),
          retry,
        ),
    ),
  );
};

/** A deletion of the chat that has not committed. */
const openDeletion = async (db: GatedTestDb, data: Fixture) => {
  const deletion = openWork(db, async (tx) => {
    await tx.delete(userFiles).where(eq(userFiles.threadId, data.chatId));
    await tx.delete(chatThreads).where(eq(chatThreads.id, data.chatId));
  });
  await deletion.worked;
  return deletion;
};

/** Lets `open` commit once `waiting` waits for it. */
const endWhileWaiting = async (
  db: GatedTestDb,
  open: Awaited<ReturnType<typeof openDeletion>>,
  waiting: Promise<unknown>,
) => {
  await waitUntilWaitingOrSettled(db, {
    waits: someoneWaitsFor(await open.pid),
    settles: waiting,
  });
  expect(Bun.peek.status(waiting)).toBe("pending");
  await open.finish();
  await open.done;
};

/** A message `userId` queued in the chat, with a file its enqueue stored. */
const queueMessageWithFile = async (
  db: GatedTestDb,
  data: Fixture,
  userId: Fixture["ownerId"],
) => {
  const messageId = createSafeId<"chatMessage">();
  const fileId = createSafeId<"userFile">();
  await db.insert(userFiles).values({
    id: fileId,
    userId,
    fileName: "annex.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: sha256Hex(fileId),
    s3Key: createUserFileKey({
      organizationId: data.organizationId,
      fileId,
      mimeType: "application/pdf",
    }),
    threadId: data.chatId,
  });
  await db.transaction(async (tx) => {
    await enqueueChatMessageOnTx({
      id: messageId,
      send: {
        sendMode: "anonymized",
        message: {
          id: messageId,
          role: "user",
          parts: [{ type: "text", content: "See the annex." }],
        },
      },
      senderUserId: userId,
      threadId: data.chatId,
      tx: testTransaction(tx),
      uploadedFileIds: [fileId],
    });
  });
  return { messageId, fileId };
};

/** A run that ended `expiredForMs` before the sweep first deletes it. */
const endedRun = (
  data: Fixture,
  threadId: Fixture["chatId"],
  expiredForMs: number,
) => ({
  documentScope: "all" as const,
  effort: "standard" as const,
  id: createSafeId<"chatSubagentRun">(),
  leaseToken: createSafeId<"chatSubagentRunLease">(),
  organizationId: data.organizationId,
  readAttribution: "attributed" as const,
  readWorkspaceIds: [],
  status: "completed" as const,
  threadId,
  transcript: [],
  updatedAt: new Date(
    clock.now() - CHAT_SUBAGENT_RUN_RETENTION_MS - expiredForMs,
  ),
  userId: data.ownerId,
});

/** A run of a chat that ended long enough ago for the sweep to delete it. */
const expiredRun = async (
  db: GatedTestDb,
  data: Fixture,
  threadId: Fixture["chatId"],
) => {
  const run = endedRun(data, threadId, 60_000);
  await db.insert(chatSubagentRuns).values(run);
  return run.id;
};

const sweepRuns = async (db: GatedTestDb) => {
  await sweepChatSubagentRuns(
    asTestRaw<SchedulerTaskContext>({
      db,
      dueAt: DueSlot.of({ nextRunAt: new Date(clock.now()) }),
      logger,
      signal: new AbortController().signal,
    }),
  );
};

const NOTHING_SHOWN = {
  matters: { newWorkspaceIds: [] },
  names: {
    added: { refBindings: [], toolCallIds: [] },
    read: EMPTY_CHAT_THREAD_NAMES_READ,
  },
};

const withFixture = async (
  run: (scope: {
    data: Fixture;
    db: GatedTestDb;
    openDb: () => GatedTestDb;
  }) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL is required for Postgres tests"),
    async ({ openClient }) => {
      const { db } = openClient();
      const data = await fixture(db);
      try {
        await run({ data, db, openDb: () => openClient().db });
      } finally {
        await data.cleanUp();
      }
    },
  );
};

const DELETIONS = [
  { deletion: "deletion of the chat", remove: removeChat },
  { deletion: "deletion of a matter it draws on", remove: removeMatter },
] as const;
const WRITERS = [
  { writer: "a turn", open: openTurn },
  { writer: "a colleague's run", open: openRun },
] as const;

describe.skipIf(!runPostgresTests)(
  "a chat's deletion and its writers (postgres)",
  () => {
    describe.each([...DELETIONS])("the $deletion", ({ remove }) => {
      test("takes its placeholders along and leaves another chat's", async () => {
        await withFixture(async ({ data, db, openDb }) => {
          const chats = [data.chatId, data.otherChatId];
          Result.unwrap(
            await requestDb(
              db,
              data,
              data.ownerId,
            )(
              async (tx) =>
                await tx.insert(chatThreadPlaceholders).values(
                  chats.map((threadId) => ({
                    label: "PERSON",
                    number: 1,
                    original: "Klára Hollensteiner",
                    threadId,
                  })),
                ),
            ),
          );
          expect(await chatsWithPlaceholders(db, data)).toEqual(
            chats.toSorted(),
          );

          expect(await remove(openDb(), data)).toBe("deleted");

          expect(await chatsWithPlaceholders(db, data)).toEqual([
            data.otherChatId,
          ]);
        });
      });

      test.each([...WRITERS])(
        "waits for $writer that drew on a held matter, and keeps the chat",
        async ({ open }) => {
          await withFixture(async ({ data, db, openDb }) => {
            const work = await open(openDb(), data);
            try {
              await work.worked;
              const removal = remove(openDb(), data);
              await waitUntilWaitingOrSettled(db, {
                waits: someoneWaitsFor(await work.pid),
                settles: removal,
              });
              await work.finish();
              await work.done;
              expect(await removal).toBe("held");
              expect(await data.left()).toEqual(KEPT);
            } finally {
              await work.finish();
            }
          });
        },
      );

      test("leaves a colleague's run that ends later nothing to store", async () => {
        await withFixture(async ({ data, db, openDb }) => {
          const settle = await startColleagueRun(openDb(), data);
          expect(await remove(openDb(), data)).toBe("deleted");
          expect(await settle()).toBe(false);
          expect(
            await db.$count(
              chatSubagentRuns,
              eq(chatSubagentRuns.threadId, data.chatId),
            ),
          ).toBe(0);
        });
      });
    });

    describe.each([
      { member: "its owner", memberOf: (data: Fixture) => data.ownerId },
      { member: "a colleague", memberOf: (data: Fixture) => data.colleagueId },
    ])("a turn of $member that waits for the deletion", ({ memberOf }) => {
      test.each([
        { answer: "an answer that shows a matter", shows: true },
        { answer: "an answer that shows none", shows: false },
      ])("is refused with $answer, and stores nothing", async ({ shows }) => {
        await withFixture(async ({ data, db, openDb }) => {
          const deletion = await openDeletion(openDb(), data);
          try {
            const answerId = createSafeId<"chatMessage">();
            const settlement = finalizeAssistantTurn({
              acceptedSendMode: null,
              existingIds: new Set(),
              execution: {
                executionId: Bun.randomUUIDv7(),
                id: createSafeId<"chatTurn">(),
              },
              flushSearchRepairs: async () => {},
              outcome: { type: "completed" },
              recordAuditEvent: async () => {},
              responseMessage: toPersistableChatMessage({
                id: answerId,
                parts: [{ content: "The lease ends in May.", type: "text" }],
                role: "assistant",
              }),
              safeDb: requestDb(openDb(), data, memberOf(data)),
              shown: {
                ...NOTHING_SHOWN,
                matters: { newWorkspaceIds: shows ? [data.matterId] : [] },
              },
              threadId: data.chatId,
              userId: memberOf(data),
              workspaceId: null,
            });
            await endWhileWaiting(db, deletion, settlement);
            const settled = await settlement;
            expect(Result.isError(settled) && settled.error).toBeInstanceOf(
              ChatTurnNotOwnedError,
            );
            expect(
              await db.$count(chatMessages, eq(chatMessages.id, answerId)),
            ).toBe(0);
          } finally {
            await deletion.finish();
          }
        });
      });

      test("hears that the chat is gone when a tool read a matter", async () => {
        await withFixture(async ({ data, db, openDb }) => {
          const deletion = await openDeletion(openDb(), data);
          try {
            const recorded = expandThreadDataScope({
              newWorkspaceIds: [data.heldMatterId],
              recordAuditEvent: async () => {},
              safeDb: requestDb(openDb(), data, memberOf(data)),
              threadId: data.chatId,
              threadWorkspaceId: null,
            });
            await endWhileWaiting(db, deletion, recorded);
            const scope = await recorded;
            expect(Result.isError(scope) && scope.error).toMatchObject({
              status: 404,
              code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
            });
          } finally {
            await deletion.finish();
          }
        });
      });
    });

    describe.each([
      { member: "its owner", memberOf: (data: Fixture) => data.ownerId },
      { member: "a colleague", memberOf: (data: Fixture) => data.colleagueId },
    ])("a queued message $member removes", ({ memberOf }) => {
      test.each([...WRITERS])(
        "waits for $writer that drew on a held matter, and stays stored with its file",
        async ({ open }) => {
          await withFixture(async ({ data, db, openDb }) => {
            const userId = memberOf(data);
            const { fileId, messageId } = await queueMessageWithFile(
              db,
              data,
              userId,
            );
            const work = await open(openDb(), data);
            try {
              await work.worked;
              const removal = cancelQueuedChatMessage.handler(
                createTestHandlerContext<
                  Parameters<typeof cancelQueuedChatMessage.handler>[0]
                >({
                  audit: async () => {},
                  safeDb: requestDb(openDb(), data, userId),
                  scopedDb: NO_DB,
                  session: { activeOrganizationId: data.organizationId },
                  user: { id: userId },
                  params: { threadId: data.chatId, messageId },
                  query: { files: "delete", revision: 0 },
                }),
              );
              await endWhileWaiting(db, work, removal);
              expect(await removal).toMatchObject({
                message: { id: messageId },
              });
              expect({
                file: await db.$count(userFiles, eq(userFiles.id, fileId)),
                queued: await db.$count(
                  chatQueuedMessages,
                  eq(chatQueuedMessages.id, messageId),
                ),
                kept: await db.$count(
                  chatKeptQueuedMessages,
                  eq(chatKeptQueuedMessages.messageId, messageId),
                ),
                objectsQueued: (await data.left()).objectsQueued,
              }).toEqual({ file: 1, queued: 0, kept: 1, objectsQueued: 0 });
            } finally {
              await work.finish();
              await db.delete(userFiles).where(eq(userFiles.id, fileId));
            }
          });
        },
      );
    });

    test.each([...WRITERS])(
      "the run sweep leaves a chat in use by $writer, and clears the others",
      async ({ open }) => {
        await withFixture(async ({ data, db, openDb }) => {
          const kept = await expiredRun(db, data, data.chatId);
          const cleared = await expiredRun(db, data, data.otherChatId);
          const left = async () => {
            const rows = await db
              .select({ id: chatSubagentRuns.id })
              .from(chatSubagentRuns)
              .where(inArray(chatSubagentRuns.id, [kept, cleared]));
            return rows.map(({ id }) => id);
          };
          const work = await open(openDb(), data);
          try {
            await work.worked;
            const sweep = sweepRuns(openDb());
            await waitUntilWaitingOrSettled(db, {
              waits: someoneWaitsFor(await work.pid),
              settles: sweep,
            });
            expect(Bun.peek.status(sweep)).toBe("fulfilled");
            expect(await left()).toEqual([kept]);
            await work.finish();
            await work.done;
            // The hold the chat now draws on keeps the run from here on.
            await sweepRuns(openDb());
            expect(await left()).toEqual([kept]);
          } finally {
            await work.finish();
          }
        });
      },
    );

    test("the run sweep clears a chat it left once nothing holds it", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        const run = await expiredRun(db, data, data.otherChatId);
        const left = async () =>
          await db.$count(chatSubagentRuns, eq(chatSubagentRuns.id, run));
        const work = openWork(openDb(), async (tx) => {
          await tx
            .select({ id: chatThreads.id })
            .from(chatThreads)
            .where(eq(chatThreads.id, data.otherChatId))
            .for("update");
        });
        try {
          await work.worked;
          await sweepRuns(openDb());
          expect(await left()).toBe(1);
          await work.finish();
          await work.done;
          await sweepRuns(openDb());
          expect(await left()).toBe(0);
        } finally {
          await work.finish();
        }
      });
    });

    test("the run sweep passes a chat in use and clears every batch behind it", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        const oldest = endedRun(data, data.chatId, 120_000);
        // Two batches and more, all of one instant: their ids order them.
        const behind = Array.from({ length: 450 }, () =>
          endedRun(data, data.otherChatId, 60_000),
        );
        await db.insert(chatSubagentRuns).values([oldest, ...behind]);
        const work = await openTurn(openDb(), data);
        try {
          await work.worked;
          await sweepRuns(openDb());
          expect(
            await db.$count(
              chatSubagentRuns,
              eq(chatSubagentRuns.threadId, data.otherChatId),
            ),
          ).toBe(0);
          expect(
            await db.$count(
              chatSubagentRuns,
              eq(chatSubagentRuns.id, oldest.id),
            ),
          ).toBe(1);
        } finally {
          await work.finish();
        }
      });
    });

    test("a turn is not accepted in a chat that is gone, and hears why", async () => {
      await withFixture(async ({ data, db }) => {
        const accepted = await withChatRunPings(
          async (pings) =>
            await db.transaction(
              async (tx) =>
                await insertChatTurnAcceptanceOnTx({
                  acceptance: {
                    id: createSafeId<"chatTurn">(),
                    source: { type: "member" },
                    organizationId: data.organizationId,
                    threadId: createSafeId<"chatThread">(),
                    userId: data.ownerId,
                    userMessageId: createSafeId<"chatMessage">(),
                    workspaceId: null,
                  },
                  pings,
                  tx: testTransaction(tx),
                }),
            ),
        );
        expect(accepted).toEqual({ type: "thread-gone" });
      });
    });

    test("a chat that joins the matter while it is deleted is not deleted unchecked", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        // The deletion removes the chats' files after it read the holds and
        // before it removes the chats: a held file row stops it in between.
        const pause = openWork(openDb(), async (tx) => {
          await tx
            .select({ id: userFiles.id })
            .from(userFiles)
            .where(eq(userFiles.id, data.fileId))
            .for("update");
        });
        try {
          await pause.worked;
          const removal = removeMatter(openDb(), data);
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await pause.pid),
            settles: removal,
          });
          await db.transaction(
            async (tx) => await drawOnHeldMatter(tx, data, data.otherChatId),
          );
          await pause.finish();
          expect(await removal).toBe("held");
          expect(await data.left()).toEqual(KEPT);
        } finally {
          await pause.finish();
        }
      });
    });
  },
);
