import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract";
import { sha256Hex } from "@stll/sha256/bun";

import { member, organization, user, verification } from "@/api/db/auth-schema";
import {
  accountDeletionRequests,
  chatKeptQueuedMessages,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
  legalHolds,
  outboundActions,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { endInFlightCoworkOnTx } from "@/api/handlers/chat/thread-shares/shared";
import { createSafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { endQueuedMessagesOfDeletedAccounts } from "@/api/lib/chat/deleted-accounts-queued-messages";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { takeQueuedChatMessageOnTx } from "@/api/lib/db/chat-queue-gate";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { SWEEP_ACTOR } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  type GatedTestTransaction,
  isWaiting,
  openWorks,
  someoneWaitsFor,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const AT = new Date("2026-01-01T00:00:00.000Z");
const LEASE_END = new Date("2099-01-01T00:00:00.000Z");

// timeout: A whole departure runs against PostgreSQL, twice after a refusal.
setDefaultTimeout(120_000);

/**
 * The owner's chat about a matter, with a colleague's message in its queue. Of
 * the leaver it has the messages before and after that one, or with `turn`
 * nothing but their running turn.
 */
const fixture = async (db: GatedTestDb, work: "queue" | "turn") => {
  const organizationId = mintAuthProviderId<"organization">();
  const [ownerId, leaverId, colleagueId] = [
    brandPersistedUserId(mintAuthProviderId<"user">()),
    brandPersistedUserId(mintAuthProviderId<"user">()),
    brandPersistedUserId(mintAuthProviderId<"user">()),
  ];
  const userIds = [ownerId, leaverId, colleagueId];
  const email = `${leaverId.toLowerCase()}@departure.test`;
  const leaverMemberId = mintAuthProviderIdValue();
  const workspaceId = createSafeId<"workspace">();
  const threadId = createSafeId<"chatThread">();
  const turnId = createSafeId<"chatTurn">();
  await db.insert(user).values(
    userIds.map((id) => ({
      id,
      name: "Departure fixture",
      email: `${id.toLowerCase()}@departure.test`,
    })),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Departure",
    slug: organizationId,
    createdAt: AT,
  });
  await recordNewOrganizationAccessState(db, { organizationId, now: AT });
  await db.insert(member).values([
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: ownerId,
      role: "owner",
      createdAt: AT,
    },
    {
      id: leaverMemberId,
      organizationId,
      userId: leaverId,
      role: "member",
      createdAt: AT,
    },
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: colleagueId,
      role: "member",
      createdAt: AT,
    },
  ]);
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Departure matter",
    reference: workspaceId,
  });
  await db
    .insert(workspaceMembers)
    .values(userIds.map((userId) => ({ workspaceId, userId })));
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId: ownerId,
    title: "Departure chat",
    workspaceId,
  });
  await db.insert(chatThreadShares).values({
    invitedByUserId: ownerId,
    organizationId,
    role: "cowork",
    targetKind: "matter",
    threadId,
    workspaceId,
  });
  const senders =
    work === "queue" ? [leaverId, colleagueId, leaverId] : [colleagueId];
  const queued = senders.map((userId, index) => ({
    id: createSafeId<"chatMessage">(),
    organizationId,
    threadId,
    userId,
    position: index + 1,
    request: {},
  }));
  await db.insert(chatQueuedMessages).values(queued);
  if (work === "turn") {
    const sentId = createSafeId<"chatMessage">();
    await db.insert(chatMessages).values({
      id: sentId,
      threadId,
      userId: leaverId,
      workspaceId,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Is the notice in time?" }],
      }),
    });
    await db.insert(chatTurns).values({
      id: turnId,
      organizationId,
      userId: leaverId,
      workspaceId,
      threadId,
      userMessageId: sentId,
      status: "accepted",
      leaseExpiresAt: LEASE_END,
      createdAt: AT,
    });
  }
  const code = await createConfirmationOtp({
    purpose: "delete-account",
    email,
  });
  if (Result.isError(code)) {
    return panic(code.error.message);
  }
  return {
    code: code.value,
    organizationId,
    ownerId,
    leaverId,
    leaverMemberId,
    email,
    workspaceId,
    threadId,
    turnId,
    /** The leaver's first message; with `turn`, one nobody queued. */
    headId:
      queued.find(({ userId }) => userId === leaverId)?.id ??
      createSafeId<"chatMessage">(),
    colleagueMessageId:
      queued.find(({ userId }) => userId === colleagueId)?.id ??
      panic("The colleague has a queued message"),
    cleanUp: async () => {
      await db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, organizationId));
      await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db
        .delete(accountDeletionRequests)
        .where(eq(accountDeletionRequests.userId, leaverId));
      await db.delete(user).where(inArray(user.id, userIds));
      await db
        .delete(verification)
        .where(eq(verification.identifier, `delete-account:${email}`));
    },
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

const removeLeaver = async (tx: GatedTestTransaction, data: Fixture) => {
  await removeOrganizationMemberInTransaction(testTransaction(tx), {
    organizationId: data.organizationId,
    memberId: data.leaverMemberId,
    userId: data.leaverId,
    actor: { type: "user", userId: data.ownerId },
  });
};

type Departure = {
  name: string;
  /** Rejects or answers with the refusal, and changes nothing then. */
  leave: (db: GatedTestDb, data: Fixture) => Promise<unknown>;
  /** Leaves up to the end, with everything it changed still held. */
  leaveAndHold: (scope: {
    data: Fixture;
    db: GatedTestDb;
    openDb: () => GatedTestDb;
    works: ReturnType<typeof openWorks>;
  }) => Promise<{ finish: () => Promise<unknown> }>;
};

const deleteAccount = async (data: Fixture): Promise<unknown> => {
  const deleted = await verifyAndDeleteUser(
    data.leaverId,
    data.email,
    data.code,
  );
  return Result.isError(deleted) ? deleted.error : null;
};

const DEPARTURES: readonly Departure[] = [
  {
    name: "removing the member",
    leave: async (db, data) =>
      await db
        .transaction(async (tx) => {
          await removeLeaver(tx, data);
        })
        .then(
          () => null,
          (error: unknown) => error,
        ),
    leaveAndHold: async ({ data, openDb, works }) => {
      const removal = works.open(
        openDb(),
        async (tx) => await removeLeaver(tx, data),
      );
      await removal.worked;
      return {
        finish: async () => {
          await removal.finish();
          await removal.done;
        },
      };
    },
  },
  {
    name: "deleting the account",
    leave: async (_db, data) => await deleteAccount(data),
    leaveAndHold: async ({ data, db, openDb, works }) => {
      // The deletion records itself last, and stops there while the table of
      // those records takes no new one.
      const pause = works.open(
        openDb(),
        async (tx) =>
          await tx.execute(
            sql`LOCK TABLE ${accountDeletionRequests} IN SHARE MODE`,
          ),
      );
      await pause.worked;
      const deletion = deleteAccount(data);
      await waitUntilWaitingOrSettled(db, {
        waits: someoneWaitsFor(await pause.pid),
        settles: deletion,
      });
      return {
        finish: async () => {
          await pause.finish();
          expect(await deletion).toBeNull();
        },
      };
    },
  },
];

/** What another transaction does to the chat, with its row held. */
const WRITERS = {
  queue: async (tx: GatedTestTransaction, data: Fixture) =>
    await takeQueuedChatMessageOnTx({
      id: data.headId,
      revision: 0,
      threadId: data.threadId,
      tx: testTransaction(tx),
    }),
  turn: async (tx: GatedTestTransaction, data: Fixture) =>
    await tx
      .update(chatTurns)
      .set({
        status: "interrupted",
        interruptionReason: "owner-lost",
        leaseExpiresAt: null,
        settledAt: AT,
      })
      .where(eq(chatTurns.id, data.turnId)),
} as const;

const writeToChat = async (
  tx: GatedTestTransaction,
  data: Fixture,
  work: keyof typeof WRITERS,
) => {
  await lockChatThreadForTurnOnTx({
    threadId: data.threadId,
    tx: testTransaction(tx),
  });
  return await WRITERS[work](tx, data);
};

const expectLeaverGone = async (db: GatedTestDb, data: Fixture) => {
  expect(
    await db
      .select({
        id: chatQueuedMessages.id,
        position: chatQueuedMessages.position,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, data.threadId)),
  ).toEqual([{ id: data.colleagueMessageId, position: 1 }]);
  expect(await db.$count(member, eq(member.userId, data.leaverId))).toBe(0);
};

const holdMatter = async (db: GatedTestDb, data: Fixture) => {
  await db.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId: data.organizationId,
    scopeType: "matter",
    workspaceId: data.workspaceId,
    placedBy: data.ownerId,
    reason: "Preserve matter evidence",
  });
};

/** As an account deletion left the person before it ended their messages. */
const markDeletedEarlier = async (db: GatedTestDb, data: Fixture) => {
  await db
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.userId, data.leaverId));
  await db.delete(member).where(eq(member.userId, data.leaverId));
  await db
    .update(user)
    .set({ deletedAt: AT })
    .where(eq(user.id, data.leaverId));
};

const NEVER_ABORTED = new AbortController().signal;

/** The order of a run in which the chats come as they are listed. */
const orderThatTries = (chats: readonly Fixture[]): string => {
  const place = (threadId: string, order: string) =>
    sha256Hex(`${threadId}${order}`);
  for (let run = 0; run < 1000; run += 1) {
    const order = `run-${run}`;
    const places = chats.map(({ threadId }) => place(threadId, order));
    if (places.every((at, i) => i === 0 || (places[i - 1] ?? "") < at)) {
      return order;
    }
  }
  return panic("Some run tries the chats in this order");
};

const keptMessages = async (db: GatedTestDb, data: Fixture) =>
  await db.$count(
    chatKeptQueuedMessages,
    eq(chatKeptQueuedMessages.threadId, data.threadId),
  );

const turnStatus = async (db: GatedTestDb, data: Fixture) =>
  (
    await db
      .select({ status: chatTurns.status })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, data.threadId))
  ).map(({ status }) => status);

if (!databaseUrl || !runPostgresTests) {
  describe.skip("chats of a departing person (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  describe("chats of a departing person (postgres)", () => {
    describe.each([...DEPARTURES])("$name", ({ leave }) => {
      test.each(["queue", "turn"] as const)(
        "refuses while another person's chat with their %s changes, then completes",
        async (work) => {
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const { db } = openClient();
            const { db: chatDb } = openClient();
            const { db: departureDb } = openClient();
            const data = await fixture(db, work);
            const works = openWorks();
            const departed = Promise.withResolvers<undefined>();
            try {
              const chatHeld = Promise.withResolvers<undefined>();
              const writer = works.open(chatDb, async (tx) => {
                await writeToChat(tx, data, work);
                chatHeld.resolve(undefined);
                await departed.promise;
                // A chat's writer reaches for the matter with the chat held.
                await tx
                  .select({ id: workspaces.id })
                  .from(workspaces)
                  .where(eq(workspaces.id, data.workspaceId))
                  .for("share");
              });
              await Promise.race([chatHeld.promise, writer.done]);
              const leaving = leave(departureDb, data);
              await waitUntilWaitingOrSettled(db, {
                waits: someoneWaitsFor(await writer.pid),
                settles: leaving,
              });
              departed.resolve(undefined);
              await writer.worked;
              await writer.finish();
              await writer.done;
              expect(await leaving).toMatchObject({
                status: 409,
                code: MEMBER_REMOVAL_BUSY_CODE,
                retryable: true,
              });

              expect(await leave(departureDb, data)).toBeNull();
              await expectLeaverGone(db, data);
              expect(await turnStatus(db, data)).toEqual(
                work === "turn" ? ["interrupted"] : [],
              );
            } finally {
              departed.resolve(undefined);
              await works.finish();
              await data.cleanUp();
            }
          });
        },
      );
    });

    describe.each([...DEPARTURES])("$name", ({ leaveAndHold }) => {
      test.each(["queue", "turn"] as const)(
        "makes a change of the %s wait, which then finds the work ended",
        async (work) => {
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const { db } = openClient();
            const data = await fixture(db, work);
            const works = openWorks();
            try {
              const departure = await leaveAndHold({
                data,
                db,
                openDb: () => openClient().db,
                works,
              });
              const chat = works.open(openClient().db, async (tx) => {
                await lockChatThreadForTurnOnTx({
                  threadId: data.threadId,
                  tx: testTransaction(tx),
                });
                return await takeQueuedChatMessageOnTx({
                  id: data.headId,
                  revision: 0,
                  threadId: data.threadId,
                  tx: testTransaction(tx),
                });
              });
              await waitUntilWaitingOrSettled(db, {
                waits: isWaiting(await chat.pid),
                settles: chat.worked,
              });
              expect(Bun.peek.status(chat.worked)).toBe("pending");
              await departure.finish();
              await chat.worked;
              await chat.finish();
              await chat.done;
              await expectLeaverGone(db, data);
              expect(await turnStatus(db, data)).toEqual(
                work === "turn" ? ["cancelled"] : [],
              );
            } finally {
              await works.finish();
              await data.cleanUp();
            }
          });
        },
      );
    });

    test("a turn sent while the member is being removed has the removal tried again", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: pauseDb } = openClient();
        const { db: removalDb } = openClient();
        const data = await fixture(db, "turn");
        const works = openWorks();
        const removed = async () =>
          await removalDb
            .transaction(async (tx) => {
              await removeLeaver(tx, data);
            })
            .then(
              () => null,
              (error: unknown) => error,
            );
        try {
          // A chat about no matter: a turn in it waits for none the removal has.
          const [turn = panic("The turn is stored")] = await db
            .delete(chatTurns)
            .where(eq(chatTurns.id, data.turnId))
            .returning();
          await db
            .delete(chatQueuedMessages)
            .where(eq(chatQueuedMessages.threadId, data.threadId));
          await db
            .delete(chatThreadShares)
            .where(eq(chatThreadShares.threadId, data.threadId));
          await db
            .update(chatMessages)
            .set({ workspaceId: null })
            .where(eq(chatMessages.threadId, data.threadId));
          await db
            .update(chatThreads)
            .set({ workspaceId: null })
            .where(eq(chatThreads.id, data.threadId));
          await db.insert(chatThreadShares).values({
            invitedByUserId: data.ownerId,
            organizationId: data.organizationId,
            role: "cowork",
            targetKind: "member",
            threadId: data.threadId,
            userId: data.leaverId,
          });
          // The removal deletes what the member never sent after it took their
          // chats, and stops there while this table takes no write.
          const pause = works.open(
            pauseDb,
            async (tx) =>
              await tx.execute(
                sql`LOCK TABLE ${outboundActions} IN SHARE MODE`,
              ),
          );
          await pause.worked;
          const leaving = removed();
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await pause.pid),
            settles: leaving,
          });
          expect(Bun.peek.status(leaving)).toBe("pending");
          await db.insert(chatTurns).values({ ...turn, workspaceId: null });
          await pause.finish();
          await pause.done;
          expect(await leaving).toMatchObject({
            status: 409,
            code: MEMBER_REMOVAL_BUSY_CODE,
            retryable: true,
          });
          expect(await turnStatus(db, data)).toEqual(["accepted"]);

          expect(await removed()).toBeNull();
          expect(await turnStatus(db, data)).toEqual(["cancelled"]);
        } finally {
          await works.finish();
          await data.cleanUp();
        }
      });
    });

    test("a chat that starts to draw on a held matter meanwhile keeps the member's messages", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: chatDb } = openClient();
        const { db: removalDb } = openClient();
        const data = await fixture(db, "queue");
        const works = openWorks();
        const removed = async () =>
          await removalDb
            .transaction(async (tx) => {
              await removeLeaver(tx, data);
            })
            .then(
              () => null,
              (error: unknown) => error,
            );
        try {
          const heldMatterId = createSafeId<"workspace">();
          await db.insert(workspaces).values({
            id: heldMatterId,
            organizationId: data.organizationId,
            name: "Held matter",
            reference: heldMatterId,
          });
          await db.insert(workspaceMembers).values(
            [data.ownerId, data.leaverId].map((userId) => ({
              workspaceId: heldMatterId,
              userId,
            })),
          );
          await db.insert(legalHolds).values({
            id: createSafeId<"legalHold">(),
            organizationId: data.organizationId,
            scopeType: "matter",
            workspaceId: heldMatterId,
            placedBy: data.ownerId,
            reason: "Preserve matter evidence",
          });
          // A chat shared by name may draw on what everyone in it can open.
          await db
            .delete(chatThreadShares)
            .where(eq(chatThreadShares.threadId, data.threadId));
          await db.insert(chatThreadShares).values({
            invitedByUserId: data.ownerId,
            organizationId: data.organizationId,
            role: "cowork",
            targetKind: "member",
            threadId: data.threadId,
            userId: data.leaverId,
          });
          const drawing = works.open(chatDb, async (tx) => {
            await lockChatThreadForTurnOnTx({
              threadId: data.threadId,
              tx: testTransaction(tx),
            });
            await tx
              .update(chatThreads)
              .set({ dataWorkspaceIds: [heldMatterId] })
              .where(eq(chatThreads.id, data.threadId));
          });
          await drawing.worked;
          const leaving = removed();
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await drawing.pid),
            settles: leaving,
          });
          await drawing.finish();
          await drawing.done;
          expect(await leaving).toMatchObject({
            status: 409,
            code: MEMBER_REMOVAL_BUSY_CODE,
            retryable: true,
          });

          expect(await removed()).toBeNull();
          await expectLeaverGone(db, data);
          expect(
            await db.$count(
              chatKeptQueuedMessages,
              eq(chatKeptQueuedMessages.threadId, data.threadId),
            ),
          ).toBe(2);
        } finally {
          await works.finish();
          await data.cleanUp();
        }
      });
    });

    test.each([...DEPARTURES])(
      "$name keeps the messages a legal hold retains beside the queue",
      async ({ leave }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: departureDb } = openClient();
          const data = await fixture(db, "queue");
          try {
            await holdMatter(db, data);
            expect(await leave(departureDb, data)).toBeNull();
            await expectLeaverGone(db, data);
            expect(await keptMessages(db, data)).toBe(2);
          } finally {
            await data.cleanUp();
          }
        });
      },
    );

    test.each([
      { chat: "without a legal hold", kept: 0 },
      { chat: "under a legal hold", kept: 2 },
    ])(
      "messages of an account deleted earlier end in a chat $chat once its row is free",
      async ({ kept }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const { db: chatDb } = openClient();
          const { db: sweepDb } = openClient();
          const data = await fixture(db, "queue");
          const works = openWorks();
          const sweep = async () =>
            await endQueuedMessagesOfDeletedAccounts(
              asTestRaw<SchedulerDb>(sweepDb),
              { actor: SWEEP_ACTOR, order: "run", signal: NEVER_ABORTED },
            );
          const queued = async () =>
            await db.$count(
              chatQueuedMessages,
              eq(chatQueuedMessages.threadId, data.threadId),
            );
          try {
            if (kept > 0) {
              await holdMatter(db, data);
            }
            await sweep();
            expect(await queued()).toBe(3);

            await markDeletedEarlier(db, data);
            const writer = works.open(chatDb, async (tx) => {
              await lockChatThreadForTurnOnTx({
                threadId: data.threadId,
                tx: testTransaction(tx),
              });
            });
            await writer.worked;
            await sweep();
            expect(await queued()).toBe(3);
            await writer.finish();
            await writer.done;

            await sweep();
            await expectLeaverGone(db, data);
            expect(await keptMessages(db, data)).toBe(kept);
          } finally {
            await works.finish();
            await data.cleanUp();
          }
        });
      },
    );

    test("a chat that fails leaves the others to go, and does not keep its place", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const { db: sweepDb } = openClient();
        const [first, failing, last] = [
          await fixture(db, "queue"),
          await fixture(db, "queue"),
          await fixture(db, "queue"),
        ];
        const all = [first, failing, last];
        const sweep = async (order: string, chatsPerRun?: number) =>
          await endQueuedMessagesOfDeletedAccounts(
            asTestRaw<SchedulerDb>(sweepDb),
            {
              actor: SWEEP_ACTOR,
              order,
              signal: NEVER_ABORTED,
              ...(chatsPerRun !== undefined && { chatsPerRun }),
            },
          );
        const queued = async () =>
          await Promise.all(
            all.map(
              async ({ threadId }) =>
                await db.$count(
                  chatQueuedMessages,
                  eq(chatQueuedMessages.threadId, threadId),
                ),
            ),
          );
        try {
          for (const data of all) {
            // db-await-in-loop: a fixture of three
            await markDeletedEarlier(db, data);
          }
          await db.execute(
            sql.raw(`
              CREATE FUNCTION public.refuse_queue_change() RETURNS trigger
              LANGUAGE plpgsql AS $$ BEGIN
                IF OLD.thread_id = '${failing.threadId}' THEN
                  RAISE EXCEPTION 'This queue refuses the change';
                END IF;
                RETURN OLD;
              END $$
            `),
          );
          await db.execute(
            sql.raw(`
              CREATE TRIGGER refuse_queue_change BEFORE DELETE ON public.chat_queued_messages
              FOR EACH ROW EXECUTE FUNCTION public.refuse_queue_change()
            `),
          );
          // Room for one chat a run: the failing one has it once, not again.
          expect(
            await sweep(orderThatTries([failing, first, last]), 1),
          ).toEqual({ ended: 0, failed: 1 });
          expect(await queued()).toEqual([3, 3, 3]);
          expect(await sweep(orderThatTries(all))).toEqual({
            ended: 4,
            failed: 1,
          });
          expect(await queued()).toEqual([1, 3, 1]);
        } finally {
          await db.execute(
            sql.raw(
              "DROP FUNCTION IF EXISTS public.refuse_queue_change() CASCADE",
            ),
          );
          for (const data of all) {
            // db-await-in-loop: a fixture of three
            await data.cleanUp();
          }
        }
      });
    });

    test("work in a chat ends only with the chat's row held", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const data = await fixture(db, "queue");
        const end = async (tx: GatedTestTransaction) => {
          await shareLegalHoldFences({
            tx: testTransaction(tx),
            organizationIds: [data.organizationId],
          });
          return await withChatRunPings(
            async (pings) =>
              await endInFlightCoworkOnTx({
                of: { type: "member", userId: data.leaverId },
                organizationId: data.organizationId,
                pings,
                threadId: data.threadId,
                tx: testTransaction(tx),
              }),
          );
        };
        try {
          const unheld = await db.transaction(end).then(
            () => null,
            (error: unknown) => error,
          );
          expect(unheld).toMatchObject({
            message:
              "Lock the chat's row before reading what a hold keeps of it",
          });
          const ended = await db.transaction(async (tx) => {
            await shareLegalHoldFences({
              tx: testTransaction(tx),
              organizationIds: [data.organizationId],
            });
            await lockChatThreadForTurnOnTx({
              threadId: data.threadId,
              tx: testTransaction(tx),
            });
            return await end(tx);
          });
          expect(ended.queuedMessageIds).toHaveLength(2);
        } finally {
          await data.cleanUp();
        }
      });
    });
  });
}
