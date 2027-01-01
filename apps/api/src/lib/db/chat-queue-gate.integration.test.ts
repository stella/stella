import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS,
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
  CHAT_QUEUE_SEND_REFUSAL,
  type ChatQueueHoldReason,
  QUEUED_MESSAGE_FILES_ON_REMOVE,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatRunPlaceOf,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadShares,
  chatTurns,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { QueuedChatSend } from "@/api/handlers/chat/chat-schema";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import {
  enqueueChatMessageOnTx,
  moveQueuedChatMessageOnTx,
  parseQueuedChatSend,
  readChatQueueOnTx,
  replaceQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import pauseChatQueue from "@/api/handlers/chat/queue/pause";
import resumeChatQueue from "@/api/handlers/chat/queue/resume";
import sendQueuedChatMessageNow from "@/api/handlers/chat/queue/send-now";
import { storeQueuedSend } from "@/api/handlers/chat/queue/store-queued-send";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { unwrapStatus } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import {
  admitMemberMessageOnTx,
  type ChatQueueHoldWrite,
  expiredComputerWaitHold,
  holdChatQueueOnTx,
  holdDueChatQueueOnTx,
  readChatQueueGateOnTx,
  readDrainableChatQueueHeadOnTx,
  releaseComputerAwayHoldOfHeadOnTx,
  releaseQueueForMessageOnTx,
  resumeChatQueueOnTx,
  takeQueuedChatMessageOnTx,
  withdrawQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { readComputerAwayThreadsOfSenderOnTx } from "@/api/lib/db/chat-queue-system";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * How long a queued message waits for its sender's computer, whatever holds
 * its queue in between. The database's clock decides, so a test lets days go
 * by through moving what is stored into the past.
 */

const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

let testDb: TestDatabase;
let ids: TestIds;
let memberDb: ScopedDb;
/** The chat's owner, and a colleague it is shared with to work in. */
type Writer = "owner" | "colleague";
let writers: Record<Writer, { db: ScopedDb; userId: SafeId<"user"> }>;
const asMember = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
  await memberDb(run);
const threadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  memberDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
  writers = {
    owner: { db: memberDb, userId: ids.userA1 },
    colleague: {
      db: driverScopedDb(
        createScopedDb(testDb, [ids.wsA2], ids.orgA, ids.userA2),
      ),
      userId: ids.userA2,
    },
  };
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

const sendOf = (
  id: SafeId<"chatMessage">,
  runTarget: ChatRunTarget,
): QueuedChatSend => ({
  sendMode: CHAT_SEND_MODE.rawOverride,
  runTarget,
  message: {
    id,
    role: "user",
    parts: [{ type: "text", content: "Check the notice period" }],
  },
});

const newChat = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Notice of termination",
    workspaceId: null,
  });

  const queue = async (runTarget: ChatRunTarget = ON_COMPUTER) => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const queued = await asMember(
      async (tx) =>
        await enqueueChatMessageOnTx({
          id,
          send: sendOf(id, runTarget),
          senderUserId: ids.userA1,
          threadId,
          tx,
          uploadedFileIds: [],
        }),
    );
    expect(queued.type).toBe("queued");
    return id;
  };
  const hold = async (
    reason:
      | typeof CHAT_QUEUE_HOLD_REASON.computerAway
      | typeof CHAT_QUEUE_HOLD_REASON.member,
  ) => {
    await asMember(
      async (tx) => await holdChatQueueOnTx({ hold: { reason }, threadId, tx }),
    );
  };
  /** Move everything the queue stored `days` into the past. */
  const daysPass = async (days: number) => {
    const by = sql`make_interval(secs => ${(days * DAY_IN_MS) / 1000})`;
    await testDb
      .update(chatQueuedMessages)
      .set({
        createdAt: sql`${chatQueuedMessages.createdAt} - ${by}`,
        computerWaitStartedAt: sql`${chatQueuedMessages.computerWaitStartedAt} - ${by}`,
        computerWaitEndedAt: sql`${chatQueuedMessages.computerWaitEndedAt} - ${by}`,
      })
      .where(eq(chatQueuedMessages.threadId, threadId));
    await testDb
      .update(chatQueueHolds)
      .set({ createdAt: sql`${chatQueueHolds.createdAt} - ${by}` })
      .where(eq(chatQueueHolds.threadId, threadId));
  };
  const head = async () => {
    const read = await asMember(
      async (tx) => await readDrainableChatQueueHeadOnTx({ threadId, tx }),
    );
    return read.type === "not-due"
      ? read
      : { type: read.type, id: read.head.id, wait: read.head.computerWait };
  };
  /** The days a message has waited so far, or null while it has no wait. */
  const waitedDays = async (id: SafeId<"chatMessage">) => {
    const [row] = await testDb
      .select({
        ms: sql<
          string | null
        >`extract(epoch FROM COALESCE(${chatQueuedMessages.computerWaitEndedAt}, now()) - ${chatQueuedMessages.computerWaitStartedAt}) * 1000`,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.id, id));
    const waitedMs = row?.ms ?? null;
    return waitedMs === null
      ? null
      : Number((Number(waitedMs) / DAY_IN_MS).toFixed(2));
  };
  /** What the drain does once the computer connected, before it sends. */
  const computerConnects = async (id: SafeId<"chatMessage">) =>
    await asMember(
      async (tx) =>
        await releaseComputerAwayHoldOfHeadOnTx({
          head: { id, revision: 0 },
          threadId,
          tx,
        }),
    );
  const take = async (id: SafeId<"chatMessage">) =>
    await asMember(
      async (tx) =>
        await takeQueuedChatMessageOnTx({ id, revision: 0, threadId, tx }),
    );
  /** The drain's own hold of a head whose wait expired. */
  const expire = async (id: SafeId<"chatMessage">) => {
    await asMember(
      async (tx) =>
        await holdChatQueueOnTx({
          hold: {
            reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
            queuedMessageId: id,
            refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
          },
          threadId,
          tx,
        }),
    );
  };
  const resume = async () => {
    const resumed = await asMember(
      async (tx) =>
        await resumeChatQueueOnTx({ threadId, tx, userId: ids.userA1 }),
    );
    expect(resumed).toBe("resumed");
  };
  /** The queue's own hold, written as the turn or the refusal behind it does. */
  const heldBy = async (
    reason: ChatQueueHoldReason,
    refused: SafeId<"chatMessage">,
  ) => {
    await testDb.insert(chatQueueHolds).values({
      threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      reason,
      ...(reason === CHAT_QUEUE_HOLD_REASON.sendRefused
        ? {
            queuedMessageId: refused,
            refusalCode: CHAT_QUEUE_SEND_REFUSAL.refused,
          }
        : {}),
    });
  };
  /** A message the member sends while their computer is away. */
  const sendWhileAway = async (by: Writer = "owner") => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const stored = await storeQueuedSend({
      heldSend: {
        place: chatRunPlaceOf(ON_COMPUTER),
        threadSettings: {
          adoption: null,
          matters: { type: "created" },
          runTarget: { requested: ON_COMPUTER, resumed: false },
        },
      },
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb: toSafeDbMock(writers[by].db),
      send: sendOf(id, ON_COMPUTER),
      threadId,
      uploadedFiles: [],
      userId: writers[by].userId,
      workspaceId: null,
    });
    return { id, stored };
  };
  /** Moved to the cloud, as sharing to work in together requires. */
  const shareToWorkIn = async () => {
    await testDb
      .update(chatThreads)
      .set(storedChatRunTarget(CHAT_CLOUD_RUN_TARGET))
      .where(eq(chatThreads.id, threadId));
    await testDb.insert(chatThreadShares).values({
      id: toSafeId<"chatThreadShare">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      threadId,
      targetKind: "member",
      userId: ids.userA2,
      role: "cowork",
      invitedByUserId: ids.userA1,
    });
  };
  /** A message the member queues, as behind a turn that runs. */
  const queueAsMember = async (
    runTarget: ChatRunTarget = ON_COMPUTER,
    by: Writer = "owner",
  ) => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const stored = await storeQueuedSend({
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb: toSafeDbMock(writers[by].db),
      send: sendOf(id, runTarget),
      threadId,
      uploadedFiles: [],
      userId: writers[by].userId,
      workspaceId: null,
    });
    expect(stored.isOk()).toBe(true);
    return id;
  };
  /** A turn that runs, on the message `id`. */
  const startTurn = async (id: SafeId<"chatMessage">) => {
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [{ content: "Check the notice period", type: "text" }],
      }),
      id,
      role: "user",
      threadId,
      userId: ids.userA1,
      workspaceId: null,
    });
    await testDb.insert(chatTurns).values({
      executionId: Bun.randomUUIDv7(),
      id: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
      leaseExpiresAt: sql`now() + interval '1 hour'`,
      organizationId: ids.orgA,
      status: "running",
      threadId,
      userId: ids.userA1,
      userMessageId: id,
      workspaceId: null,
    });
  };
  const endTurn = async () => {
    await testDb
      .update(chatTurns)
      .set({
        executionId: null,
        interruptionReason: "client-disconnected",
        leaseExpiresAt: null,
        settledAt: sql`now()`,
        status: "interrupted",
      })
      .where(
        and(eq(chatTurns.threadId, threadId), eq(chatTurns.status, "running")),
      );
  };
  /** A message the member sends while it is connected: its turn starts now. */
  const sendWhileConnected = async (by: Writer = "owner") => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const admission = await writers[by].db(
      async (tx) =>
        await admitMemberMessageOnTx({ messageId: id, threadId, tx }),
    );
    return { admission, id };
  };
  /** The messages that go out by themselves from here, in order. */
  const sentByItself = async () => {
    const sent: SafeId<"chatMessage">[] = [];
    for (;;) {
      const next = await head();
      if (next.type === "not-due" || next.wait === "expired") {
        return sent;
      }
      if (next.type === "computer-away") {
        expect(await computerConnects(next.id)).toBe("released");
      }
      expect(await take(next.id)).toBe("taken");
      sent.push(next.id);
    }
  };
  /**
   * One pass of the queue's sender, the computer connected or not: it holds
   * the queue or starts the turn of the next message, which it answers.
   */
  const drain = async (connected: boolean) => {
    const next = await asMember(
      async (tx) => await readDrainableChatQueueHeadOnTx({ threadId, tx }),
    );
    if (next.type === "not-due") {
      return null;
    }
    const { computerWait, id, request, revision, userId } = next.head;
    const asSender =
      userId === ids.userA1 ? writers.owner.db : writers.colleague.db;
    const holdFor = async (write: ChatQueueHoldWrite) => {
      const held = await asSender(
        async (tx) =>
          await holdDueChatQueueOnTx({
            allowComputerAway: next.type === "computer-away",
            head: { id, revision },
            hold: write,
            threadId,
            tx,
          }),
      );
      expect(held).toBe("held");
      return null;
    };
    if (computerWait === "expired") {
      return await holdFor(expiredComputerWaitHold(id));
    }
    const { runTarget } = parseQueuedChatSend(request);
    if (runTarget?.kind === ON_COMPUTER.kind && !connected) {
      return await holdFor({ reason: CHAT_QUEUE_HOLD_REASON.computerAway });
    }
    if (next.type === "computer-away") {
      expect(
        await asSender(
          async (tx) =>
            await releaseComputerAwayHoldOfHeadOnTx({
              head: { id, revision },
              threadId,
              tx,
            }),
        ),
      ).toBe("released");
    }
    const taken = await asSender(
      async (tx) =>
        await takeQueuedChatMessageOnTx({ id, revision, threadId, tx }),
    );
    expect(taken).toBe("taken");
    await startTurn(id);
    return id;
  };
  /** What the queue's routes are called with, on message `messageId`. */
  const routeContext = ({
    by = "owner",
    messageId,
  }: { by?: Writer; messageId?: SafeId<"chatMessage"> } = {}) => ({
    params: { messageId, threadId },
    memberRole: sessionMemberRole("owner"),
    recordAuditEvent: async () => undefined,
    request: new Request("http://localhost/v1/chat/threads"),
    route: "/v1/chat/threads/:threadId/queue/:messageId" satisfies ApiRoutePath,
    safeDb: toSafeDbMock(writers[by].db),
    session: { activeOrganizationId: ids.orgA },
    user: { id: writers[by].userId },
  });
  const queued = async () =>
    (
      await testDb
        .select({ id: chatQueuedMessages.id })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId))
        .orderBy(chatQueuedMessages.position)
    ).map(({ id }) => id);
  /** The queue as the member's page reads it. */
  const shown = async () =>
    await asMember(async (tx) => await readChatQueueOnTx({ threadId, tx }));
  const edit = async (
    id: SafeId<"chatMessage">,
    runTarget: ChatRunTarget,
    expectedRevision = 0,
    by: Writer = "owner",
  ) => {
    const edited = await writers[by].db(
      async (tx) =>
        await replaceQueuedChatMessageOnTx({
          expectedRevision,
          id,
          send: sendOf(id, runTarget),
          threadId,
          tx,
        }),
    );
    expect(edited.type).toBe("changed");
  };
  return {
    computerConnects,
    daysPass,
    drain,
    edit,
    endTurn,
    expire,
    head,
    heldBy,
    hold,
    queue,
    queueAsMember,
    queued,
    resume,
    routeContext,
    sendWhileAway,
    sendWhileConnected,
    sentByItself,
    shareToWorkIn,
    shown,
    startTurn,
    take,
    threadId,
    waitedDays,
  };
};

const expectDone = (answer: unknown) => {
  expect(answer).toEqual({});
};

const expectOthersQueued = (answer: unknown) => {
  expect(unwrapStatus(answer)).toMatchObject({
    code: 403,
    value: { code: CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender },
  });
};

/** What the route answers when a member resumes the chat's queue. */
const resumeAs = async (
  chat: Awaited<ReturnType<typeof newChat>>,
  writer: Writer,
) =>
  await resumeChatQueue.handler(
    asTestRaw<Parameters<typeof resumeChatQueue.handler>[0]>(
      chat.routeContext({ by: writer }),
    ),
  );

const WAITED_OUT_DAYS = CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS / DAY_IN_MS;
const A_MINUTE = 60_000 / DAY_IN_MS;

const expiredChat = async () => {
  const chat = await newChat();
  const message = await chat.queue();
  await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
  await chat.daysPass(WAITED_OUT_DAYS + 1);
  await chat.expire(message);
  return { ...chat, message };
};

describe("how long a queued message waits for the computer", () => {
  test("expires after three days of waiting and no sooner", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    await chat.daysPass(WAITED_OUT_DAYS - A_MINUTE);
    expect(await chat.head()).toEqual({
      type: "computer-away",
      id: message,
      wait: "running",
    });

    await chat.daysPass(2 * A_MINUTE);
    expect(await chat.head()).toEqual({
      type: "computer-away",
      id: message,
      wait: "expired",
    });
    // A computer that connects now is too late to send it by itself.
    expect(await chat.computerConnects(message)).toBe("not-due");
    expect(await chat.take(message)).toBe("not-due");
  });

  test("starts when it waits, not when it was queued behind a turn", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await chat.daysPass(9);

    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(message)).toBe(0);
    expect(await chat.head()).toMatchObject({ wait: "running" });
  });

  test("keeps the time a resumed message has when its send fails and the computer leaves", async () => {
    const chat = await expiredChat();
    await chat.resume();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    expect(await chat.waitedDays(chat.message)).toBe(0);
    await chat.daysPass(1);

    // The computer connects, the send answers "later" for a while, it leaves.
    expect(await chat.computerConnects(chat.message)).toBe("released");
    await chat.daysPass(5);
    expect(await chat.head()).toMatchObject({ type: "due", wait: "idle" });
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(chat.message)).toBe(1);
    expect(await chat.head()).toMatchObject({ wait: "running" });
    await chat.daysPass(WAITED_OUT_DAYS - 1);
    expect(await chat.head()).toMatchObject({ wait: "expired" });
  });

  test("does not count days behind a pause, and a resume starts it again", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(1);
    await chat.hold(CHAT_QUEUE_HOLD_REASON.member);
    await chat.daysPass(7);
    expect(await chat.waitedDays(message)).toBe(1);

    await chat.resume();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(message)).toBe(0);
  });

  test("stops while a message the member sent goes ahead", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(1);

    const admitted = await asMember(
      async (tx) =>
        await admitMemberMessageOnTx({
          messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          threadId: chat.threadId,
          tx,
        }),
    );
    expect(admitted).toBe("admitted");
    await chat.daysPass(7);
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(message)).toBe(1);
    expect(await chat.head()).toMatchObject({ wait: "running" });
  });

  test("runs for each message on its own, from when it joined the queue", async () => {
    const chat = await newChat();
    const first = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(2);
    const second = await chat.queue();
    const onStella = await chat.queue(CHAT_CLOUD_RUN_TARGET);
    await chat.daysPass(0.5);

    expect(await chat.waitedDays(first)).toBe(2.5);
    expect(await chat.waitedDays(second)).toBe(0.5);
    expect(await chat.waitedDays(onStella)).toBeNull();
  });

  test("starts from the hold an older server placed", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await testDb.insert(chatQueueHolds).values({
      threadId: chat.threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      reason: CHAT_QUEUE_HOLD_REASON.computerAway,
    });
    await chat.daysPass(2);
    expect(await chat.head()).toMatchObject({ wait: "idle" });

    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(message)).toBe(2);
    expect(await chat.head()).toMatchObject({ wait: "running" });
  });
});

describe("a message whose wait expired", () => {
  test("does not go after another one is moved ahead of it and sent", async () => {
    const chat = await expiredChat();
    const later = await chat.queue();
    await asMember(
      async (tx) =>
        await moveQueuedChatMessageOnTx({
          beforeId: chat.message,
          id: later,
          threadId: chat.threadId,
          tx,
        }),
    );
    // The hold named the expired message, so the new head is free to go.
    expect(await chat.head()).toEqual({ type: "due", id: later, wait: "idle" });
    expect(await chat.take(later)).toBe("taken");

    expect(await chat.head()).toEqual({
      type: "due",
      id: chat.message,
      wait: "expired",
    });
    expect(
      await asMember(
        async (tx) =>
          await readChatQueueGateOnTx({ threadId: chat.threadId, tx }),
      ),
    ).toEqual({ type: "held", reason: CHAT_QUEUE_HOLD_REASON.sendRefused });
    expect(await chat.take(chat.message)).toBe("not-due");
  });

  test("does not go after a message the member sent released its hold", async () => {
    const chat = await expiredChat();
    await asMember(
      async (tx) =>
        await admitMemberMessageOnTx({
          messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          threadId: chat.threadId,
          tx,
        }),
    );

    expect(await chat.head()).toMatchObject({ type: "due", wait: "expired" });
    expect(await chat.take(chat.message)).toBe("not-due");
  });

  test("waits the full time again after Send now, and leaves the others as they were", async () => {
    const chat = await expiredChat();
    const other = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await asMember(async (tx) => {
      await releaseQueueForMessageOnTx({
        messageId: chat.message,
        threadId: chat.threadId,
        tx,
      });
    });
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);

    expect(await chat.waitedDays(chat.message)).toBe(0);
    expect(await chat.head()).toMatchObject({ wait: "running" });
    await chat.daysPass(1);
    await chat.hold(CHAT_QUEUE_HOLD_REASON.member);
    expect(await chat.waitedDays(chat.message)).toBe(1);
    expect(await chat.waitedDays(other)).toBe(1);
  });
});

describe("a resumed queue", () => {
  test("sends no colleague's expired message, also once edited to run on stella", async () => {
    const chat = await expiredChat();
    await chat.edit(chat.message, CHAT_CLOUD_RUN_TARGET);
    await chat.shareToWorkIn();

    expectOthersQueued(await resumeAs(chat, "colleague"));
    expect((await chat.shown()).hold).toMatchObject({
      queuedMessageId: chat.message,
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
    });
    expect(await chat.drain(true)).toBeNull();

    // Of two, a member's own goes and the other's stays.
    await chat.queueAsMember(ON_COMPUTER, "colleague");
    expect(await chat.drain(false)).toBeNull();
    await chat.daysPass(WAITED_OUT_DAYS + 1);
    expect(await chat.drain(false)).toBeNull();
    expectDone(await resumeAs(chat, "owner"));
    expect(await chat.drain(true)).toBe(chat.message);
    await chat.endTurn();
    expect((await chat.shown()).items).toMatchObject([
      { refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired },
    ]);
  });

  test("sends the next message after a failed turn, not the expired one before it", async () => {
    const chat = await expiredChat();
    const { id } = await chat.sendWhileConnected();
    await chat.startTurn(id);
    // While it runs, the queue says the expired message does not follow it.
    expect((await chat.shown()).hold).toMatchObject({
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
    });
    const next = await chat.queueAsMember();
    expect((await chat.shown()).hold).toBeNull();
    await chat.endTurn();
    await chat.heldBy(CHAT_QUEUE_HOLD_REASON.turnFailed, next);

    await chat.resume();

    expect(await chat.sentByItself()).toEqual([next]);
    expect(await chat.queued()).toEqual([chat.message]);
  });
});

describe("a message sent while something holds the queue", () => {
  const HELD = [
    CHAT_QUEUE_HOLD_REASON.turnFailed,
    CHAT_QUEUE_HOLD_REASON.turnInterrupted,
    CHAT_QUEUE_HOLD_REASON.usageLimit,
    CHAT_QUEUE_HOLD_REASON.sendRefused,
    CHAT_QUEUE_HOLD_REASON.member,
    CHAT_QUEUE_HOLD_REASON.computerAway,
  ] as const;

  const heldChat = async (reason: ChatQueueHoldReason) => {
    const chat = await newChat();
    const first = await chat.queue();
    const second = await chat.queue();
    await chat.heldBy(reason, first);
    return { ...chat, waiting: [first, second] };
  };

  test.each(HELD)(
    "lets everything go under %s, the computer connected or away",
    async (reason) => {
      const connected = await heldChat(reason);
      expect((await connected.sendWhileConnected()).admission).toBe("admitted");
      expect(await connected.sentByItself()).toEqual(connected.waiting);

      const away = await heldChat(reason);
      const { id, stored } = await away.sendWhileAway();
      expect(stored.isOk() && stored.value).toMatchObject({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
        item: { id, position: 3 },
      });
      expect(await away.waitedDays(id)).toBe(0);
      expect(await away.sentByItself()).toEqual([...away.waiting, id]);
      expect(await away.queued()).toEqual([]);
    },
  );

  test.each(["stored", "not stored yet"] as const)(
    "is not held by an expired message, whose hold is %s",
    async (hold) => {
      const expiredHead = async () => {
        const chat = await newChat();
        const expired = await chat.queue();
        await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
        await chat.daysPass(WAITED_OUT_DAYS + 1);
        if (hold === "stored") {
          await chat.expire(expired);
        }
        return { ...chat, expired };
      };
      const connected = await expiredHead();
      expect((await connected.sendWhileConnected()).admission).toBe("admitted");
      expect(await connected.sentByItself()).toEqual([]);
      expect(await connected.queued()).toEqual([connected.expired]);
      // Its hold is gone and none is stored yet: the next one passes it too.
      expect((await connected.sendWhileConnected()).admission).toBe("admitted");

      const away = await expiredHead();
      const first = await away.sendWhileAway();
      const second = await away.sendWhileAway();
      expect(second.stored.isOk() && second.stored.value).toMatchObject({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
        item: { position: 3 },
      });
      expect(await away.queued()).toEqual([away.expired, first.id, second.id]);
      expect((await away.shown()).hold?.reason).toBe(
        CHAT_QUEUE_HOLD_REASON.computerAway,
      );
      expect(await away.sentByItself()).toEqual([first.id, second.id]);
      expect(await away.queued()).toEqual([away.expired]);
      expect((await away.shown()).hold).toMatchObject({
        refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
        queuedMessageId: away.expired,
      });

      const queueing = await expiredHead();
      const { id: running } = await queueing.sendWhileConnected();
      await queueing.startTurn(running);
      const later = await queueing.queueAsMember();
      expect(await queueing.queued()).toEqual([queueing.expired, later]);
      expect(await queueing.shown()).toMatchObject({
        hold: null,
        items: [
          { refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired },
          { refusalCode: null },
        ],
      });
      await queueing.endTurn();
      expect(await queueing.sentByItself()).toEqual([later]);

      // Queued on a free chat, it ends the hold the expired one left.
      const free = await expiredHead();
      const queued = await free.queueAsMember();
      expect((await free.shown()).hold?.refusalCode ?? null).toBeNull();
      expect(await free.sentByItself()).toEqual([queued]);
    },
  );

  test.each(["sent", "queued"] as const)(
    "goes after the one that waits behind an expired message, when it is %s",
    async (route) => {
      const chat = await newChat();
      const expired = await chat.queue();
      await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
      await chat.daysPass(2);
      const waiting = await chat.queue();
      await chat.daysPass(WAITED_OUT_DAYS - 1);

      const last =
        route === "sent"
          ? (await chat.sendWhileAway()).id
          : await chat.queueAsMember();

      expect(await chat.queued()).toEqual([expired, waiting, last]);
      expect(await chat.shown()).toMatchObject({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
        items: [
          { refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired },
          { refusalCode: null },
          { refusalCode: null },
        ],
      });
      expect(await chat.sentByItself()).toEqual([waiting, last]);
      expect(await chat.queued()).toEqual([expired]);
    },
  );

  test("rings the computer of the member whose message is next, not of the one whose message expired", async () => {
    const chat = await newChat();
    const expired = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(2);
    await chat.queue();
    await testDb
      .update(chatQueuedMessages)
      .set({ userId: ids.userA2 })
      .where(eq(chatQueuedMessages.id, expired));
    const waitingFor = async (userId: SafeId<"user">) =>
      await asMember(
        async (tx) =>
          await readComputerAwayThreadsOfSenderOnTx({
            organizationId: ids.orgA,
            tx,
            userId,
          }),
      );
    expect(await waitingFor(ids.userA2)).toContain(chat.threadId);

    await chat.daysPass(WAITED_OUT_DAYS - 1);

    expect(await waitingFor(ids.userA2)).not.toContain(chat.threadId);
    expect(await waitingFor(ids.userA1)).toContain(chat.threadId);
  });

  test("leaves the time the others have waited as it is", async () => {
    const chat = await newChat();
    const waiting = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(2);

    const { id } = await chat.sendWhileAway();

    expect(await chat.waitedDays(waiting)).toBe(2);
    expect(await chat.waitedDays(id)).toBe(0);
  });

  test("leaves the hold as it is when the queue takes no more", async () => {
    const chat = await newChat();
    const first = await chat.queue();
    for (let more = 1; more < CHAT_QUEUE_PER_SENDER_LIMIT; more += 1) {
      await chat.queue();
    }
    await chat.heldBy(CHAT_QUEUE_HOLD_REASON.turnInterrupted, first);

    const { stored } = await chat.sendWhileAway();

    expect(stored.isErr() && stored.error).toMatchObject({
      code: CHAT_QUEUE_ERROR_CODE.senderFull,
    });
    expect((await chat.shown()).hold?.reason).toBe(
      CHAT_QUEUE_HOLD_REASON.turnInterrupted,
    );
  });

  test("ends a turn whose lease lapsed, as a turn of its own would", async () => {
    const chat = await newChat();
    const waiting = await chat.queue();
    const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const turnId = toSafeId<"chatTurn">(Bun.randomUUIDv7());
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [{ content: "Earlier question", type: "text" }],
      }),
      id: userMessageId,
      role: "user",
      threadId: chat.threadId,
      userId: ids.userA1,
      workspaceId: null,
    });
    await testDb.insert(chatTurns).values({
      createdAt: sql`now() - interval '2 minutes'`,
      executionId: Bun.randomUUIDv7(),
      id: turnId,
      leaseExpiresAt: sql`now() - interval '1 minute'`,
      organizationId: ids.orgA,
      status: "running",
      threadId: chat.threadId,
      userId: ids.userA1,
      userMessageId,
      workspaceId: null,
    });

    const { id, stored } = await chat.sendWhileAway();

    expect(stored.isOk()).toBe(true);
    const [turn] = await testDb
      .select({ status: chatTurns.status })
      .from(chatTurns)
      .where(eq(chatTurns.id, turnId));
    expect(turn?.status).toBe("interrupted");
    expect(await chat.sentByItself()).toEqual([waiting, id]);
  });
});

describe("what a chat shows of its waiting messages", () => {
  test("says so once the time is up, before a sweep stores the hold", async () => {
    const chat = await newChat();
    const message = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(WAITED_OUT_DAYS - A_MINUTE);
    expect((await chat.shown()).hold?.reason).toBe(
      CHAT_QUEUE_HOLD_REASON.computerAway,
    );

    await chat.daysPass(2 * A_MINUTE);
    const expired = {
      reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
      queuedMessageId: message,
      turnId: null,
    };
    expect((await chat.shown()).hold).toEqual(expired);

    // The sweep stores what was shown, and the member's click ends it.
    await chat.expire(message);
    expect((await chat.shown()).hold).toEqual(expired);
    await chat.resume();
    expect((await chat.shown()).hold).toBeNull();
  });

  test("keeps the member's pause of an expired message", async () => {
    const chat = await newChat();
    await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(WAITED_OUT_DAYS + 1);
    await chat.hold(CHAT_QUEUE_HOLD_REASON.member);

    expect((await chat.shown()).hold?.reason).toBe(
      CHAT_QUEUE_HOLD_REASON.member,
    );
  });
});

describe("a queued message edited to run elsewhere", () => {
  test("waits for the computer from the edit, and no longer once on stella", async () => {
    const chat = await newChat();
    const moved = await chat.queue(CHAT_CLOUD_RUN_TARGET);
    const kept = await chat.queue();
    await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
    await chat.daysPass(2);

    await chat.edit(moved, ON_COMPUTER);
    await chat.edit(kept, ON_COMPUTER);
    expect(await chat.waitedDays(moved)).toBe(0);
    expect(await chat.waitedDays(kept)).toBe(2);
    await chat.daysPass(WAITED_OUT_DAYS - 0.5);
    expect(await chat.head()).toMatchObject({ id: moved, wait: "running" });

    await chat.edit(moved, CHAT_CLOUD_RUN_TARGET, 1);
    expect(await chat.waitedDays(moved)).toBeNull();
    await chat.daysPass(WAITED_OUT_DAYS);
    expect(await chat.head()).toMatchObject({ id: moved, wait: "idle" });
  });

  test.each(["stored", "not stored yet"] as const)(
    "stays expired on stella and back until the member's click, its hold %s",
    async (hold) => {
      const chat = await newChat();
      const message = await chat.queue();
      await chat.hold(CHAT_QUEUE_HOLD_REASON.computerAway);
      await chat.daysPass(WAITED_OUT_DAYS + 1);
      if (hold === "stored") {
        await chat.expire(message);
      }

      await chat.edit(message, CHAT_CLOUD_RUN_TARGET);
      expect((await chat.shown()).items).toMatchObject([
        { refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired },
      ]);
      await chat.edit(message, ON_COMPUTER, 1);
      expect((await chat.shown()).items).toMatchObject([
        { refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired },
      ]);
      expect(await chat.sentByItself()).toEqual([]);

      await chat.resume();
      expect(await chat.head()).toMatchObject({ type: "due", wait: "idle" });
    },
  );
});

test("removing a queued message with its files takes the legal-hold fence before the chat's row", async () => {
  const chat = await newChat();
  const message = await chat.queue();
  const statements: string[] = [];
  const dialect = new PgDialect();
  const recording: ScopedDb = async (run) =>
    await memberDb(
      async (tx) =>
        await run(
          new Proxy(tx, {
            get: (target, key) => {
              if (key === "execute") {
                return async (statement: SQL) => {
                  statements.push(dialect.sqlToQuery(statement).sql);
                  return await target.execute(statement);
                };
              }
              const value: unknown = Reflect.get(target, key, target);
              if (typeof value !== "function") {
                return value;
              }
              const bound: unknown = value.bind(target);
              return bound;
            },
          }),
        ),
    );

  const removed = await cancelQueuedChatMessage.handler(
    asTestRaw<Parameters<typeof cancelQueuedChatMessage.handler>[0]>({
      params: { messageId: message, threadId: chat.threadId },
      query: { files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete, revision: 0 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async () => undefined,
      request: new Request("http://localhost/v1/chat/threads"),
      route:
        "/v1/chat/threads/:threadId/queue/:messageId" satisfies ApiRoutePath,
      safeDb: toSafeDbMock(recording),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );

  expect(removed).toMatchObject({ message: { id: message } });
  const fence = statements.findIndex((statement) =>
    statement.includes("pg_advisory_xact_lock_shared"),
  );
  const row = statements.findIndex(
    (statement) =>
      statement.includes("chat_threads") &&
      statement.toLowerCase().includes("for update"),
  );
  expect(fence).toBeGreaterThanOrEqual(0);
  expect(row).toBeGreaterThan(fence);
});

type QueueOperation =
  | { type: "send" | "queue"; by: Writer; on: ChatRunTarget["kind"] }
  | { type: "time"; tenths: number }
  | { type: "connect" | "leave" | "turn-ends" | "pause" }
  | { type: "resume"; by: Writer }
  | { type: "share" }
  | { type: "edit"; slot: number; on: ChatRunTarget["kind"] }
  | { type: "move"; slot: number; before: number | null }
  | { type: "remove" | "send-now"; slot: number };

const slot = fc.integer({ min: 0, max: 5 });
const by = fc.constantFrom<Writer>("owner", "owner", "colleague");
const on = fc.constantFrom<ChatRunTarget["kind"]>("local", "local", "cloud");
const queueOperation: fc.Arbitrary<QueueOperation> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ type: fc.constant("send"), by, on }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("queue"), by, on }) },
  {
    weight: 5,
    // No sum of these is three days to the tenth, where the time a test
    // takes would decide.
    arbitrary: fc.record({
      type: fc.constant("time"),
      tenths: fc.constantFrom(7, 12, 31, 31),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constantFrom(
        "connect",
        "leave",
        "turn-ends",
        "turn-ends",
        "turn-ends",
        "pause",
      ),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("resume"), by }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("share") }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("edit"), slot, on }) },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("move"),
      slot,
      before: fc.option(slot),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constantFrom("remove", "send-now"),
      slot,
    }),
  },
);

/** Where a run starts: anywhere, or with one message or two expired or
 *  about to, so most runs act on a queue that has some. */
const queueStart = fc.constantFrom<QueueOperation[]>(
  [],
  [
    { type: "send", by: "owner", on: "local" },
    { type: "time", tenths: 31 },
  ],
  [
    { type: "send", by: "owner", on: "local" },
    { type: "share" },
    { type: "queue", by: "colleague", on: "local" },
    { type: "time", tenths: 31 },
  ],
  [
    { type: "send", by: "owner", on: "local" },
    { type: "time", tenths: 12 },
    { type: "send", by: "owner", on: "local" },
    { type: "time", tenths: 12 },
    { type: "time", tenths: 7 },
  ],
);

type ModelMessage = {
  by: Writer;
  id: SafeId<"chatMessage">;
  on: ChatRunTarget["kind"];
  revision: number;
  /** Tenths of a day spent waiting for the computer. */
  waited: number;
};

/**
 * What a member may rely on, said without positions, holds or clocks: a
 * message whose time is up is out of the way until its sender clicks, and
 * the others go in order.
 */
type QueueModel = {
  computer: "connected" | "away";
  hold: "none" | "member" | "computer-away" | "expired";
  queue: ModelMessage[];
  seats: "owner-only" | "shared";
  sent: SafeId<"chatMessage">[];
  turn: "none" | "running";
};

const TENTHS_WAITED_OUT = WAITED_OUT_DAYS * 10;
const hasExpired = ({ waited }: ModelMessage) => waited >= TENTHS_WAITED_OUT;

/** Send what may go now; the message sent, if any. */
const settleModel = (model: QueueModel): SafeId<"chatMessage"> | null => {
  if (model.queue.length === 0) {
    model.hold = "none";
    return null;
  }
  if (model.turn === "running" || model.hold === "member") {
    return null;
  }
  const next = model.queue.find((message) => !hasExpired(message));
  if (next === undefined) {
    model.hold = "expired";
    return null;
  }
  if (next.on === "local" && model.computer === "away") {
    model.hold = "computer-away";
    return null;
  }
  model.hold = "none";
  model.turn = "running";
  model.queue = model.queue.filter((message) => message !== next);
  model.sent.push(next.id);
  return next.id;
};

const applyToBoth = async (
  chat: Awaited<ReturnType<typeof newChat>>,
  model: QueueModel,
  operation: QueueOperation,
): Promise<void> => {
  const { threadId } = chat;
  const target = (kind: ChatRunTarget["kind"]) =>
    kind === "local" ? ON_COMPUTER : CHAT_CLOUD_RUN_TARGET;
  const hasRoomFor = (sender: Writer) =>
    model.queue.filter((message) => message.by === sender).length <
    CHAT_QUEUE_PER_SENDER_LIMIT;
  const joinsQueue = async (
    sender: Writer,
    kind: ChatRunTarget["kind"],
  ): Promise<void> => {
    const id = await chat.queueAsMember(target(kind), sender);
    model.queue.push({ by: sender, id, on: kind, revision: 0, waited: 0 });
  };
  if (
    "by" in operation &&
    operation.by === "colleague" &&
    model.seats === "owner-only"
  ) {
    return;
  }
  switch (operation.type) {
    case "share":
      if (model.seats === "owner-only") {
        await chat.shareToWorkIn();
        model.seats = "shared";
      }
      return;
    case "send": {
      if (!hasRoomFor(operation.by)) {
        return;
      }
      // Refused behind a running turn, a client queues it instead.
      if (model.turn === "running") {
        await joinsQueue(operation.by, operation.on);
        return;
      }
      // A chat shared to work in runs in the cloud.
      if (
        operation.on === "local" &&
        model.computer === "away" &&
        model.seats === "owner-only"
      ) {
        const { id, stored } = await chat.sendWhileAway(operation.by);
        expect(stored.isOk()).toBe(true);
        model.queue.push({
          by: operation.by,
          id,
          on: operation.on,
          revision: 0,
          waited: 0,
        });
        model.hold = "none";
        return;
      }
      const { admission, id } = await chat.sendWhileConnected(operation.by);
      expect(admission).toBe("admitted");
      await chat.startTurn(id);
      model.hold = "none";
      model.turn = "running";
      return;
    }
    case "queue":
      if (hasRoomFor(operation.by)) {
        await joinsQueue(operation.by, operation.on);
        model.hold = model.hold === "expired" ? "none" : model.hold;
      }
      return;
    case "time":
      await chat.daysPass(operation.tenths / 10);
      if (model.hold === "computer-away") {
        for (const message of model.queue) {
          message.waited += message.on === "local" ? operation.tenths : 0;
        }
      }
      return;
    case "connect":
      model.computer = "connected";
      return;
    case "leave":
      model.computer = "away";
      return;
    case "turn-ends":
      await chat.endTurn();
      model.turn = "none";
      return;
    case "pause":
      expectDone(
        await pauseChatQueue.handler(
          asTestRaw<Parameters<typeof pauseChatQueue.handler>[0]>(
            chat.routeContext(),
          ),
        ),
      );
      if (model.queue.length > 0 && model.hold !== "expired") {
        model.hold = "member";
      }
      return;
    case "resume": {
      // One that still goes by itself goes first; a member lets go only of
      // their own expired messages, and is told when none left is theirs.
      const isLeftWithExpired =
        model.queue.length > 0 && model.queue.every(hasExpired);
      const answer = await resumeAs(chat, operation.by);
      for (const message of model.queue) {
        if (
          message.by === operation.by &&
          (isLeftWithExpired || !hasExpired(message))
        ) {
          message.waited = 0;
        }
      }
      if (
        isLeftWithExpired &&
        model.hold !== "member" &&
        model.queue.every(hasExpired)
      ) {
        expectOthersQueued(answer);
        return;
      }
      expectDone(answer);
      model.hold = "none";
      return;
    }
    case "edit": {
      const message = model.queue.at(operation.slot);
      if (message === undefined) {
        return;
      }
      await chat.edit(
        message.id,
        target(operation.on),
        message.revision,
        message.by,
      );
      message.revision += 1;
      message.on = operation.on;
      if (operation.on === "cloud" && !hasExpired(message)) {
        message.waited = 0;
      }
      return;
    }
    case "move": {
      const message = model.queue.at(operation.slot);
      const before =
        operation.before === null ? null : model.queue.at(operation.before);
      if (message === undefined || before === undefined || before === message) {
        return;
      }
      const moved = await asMember(
        async (tx) =>
          await moveQueuedChatMessageOnTx({
            beforeId: before?.id ?? null,
            id: message.id,
            threadId,
            tx,
          }),
      );
      expect(moved).toBe("moved");
      const rest = model.queue.filter((other) => other !== message);
      const at = before === null ? rest.length : rest.indexOf(before);
      model.queue = [...rest.slice(0, at), message, ...rest.slice(at)];
      return;
    }
    case "remove": {
      const message = model.queue.at(operation.slot);
      if (message === undefined) {
        return;
      }
      const removed = await asMember(async (tx) => {
        await shareLegalHoldFences({ tx, organizationIds: [ids.orgA] });
        await lockChatThreadForTurnOnTx({ threadId, tx });
        return await withdrawQueuedChatMessageOnTx({
          filesOnRemove: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
          id: message.id,
          organizationId: ids.orgA,
          revision: message.revision,
          threadId,
          tx,
        });
      });
      expect(removed.type).toBe("withdrawn");
      model.queue = model.queue.filter((other) => other !== message);
      return;
    }
    case "send-now": {
      const message = model.queue.at(operation.slot);
      if (message === undefined) {
        return;
      }
      expectDone(
        await sendQueuedChatMessageNow.handler(
          asTestRaw<Parameters<typeof sendQueuedChatMessageNow.handler>[0]>(
            chat.routeContext({ by: message.by, messageId: message.id }),
          ),
        ),
      );
      // The turn it stops ends, and the message goes next.
      await chat.endTurn();
      message.waited = 0;
      model.hold = "none";
      model.turn = "none";
      model.queue = [
        message,
        ...model.queue.filter((other) => other !== message),
      ];
      return;
    }
    default:
      operation satisfies never;
      panic("Unhandled queue operation");
  }
};

const expectShownAsModel = async (
  chat: Awaited<ReturnType<typeof newChat>>,
  model: QueueModel,
) => {
  const { hold, items } = await chat.shown();
  expect(
    items.map(({ id, refusalCode }) => ({ expired: refusalCode !== null, id })),
  ).toEqual(
    model.queue.map((message) => ({
      expired: hasExpired(message),
      id: message.id,
    })),
  );
  // The end of a turn sends no expired message, so the queue says so before.
  const isLeftWithExpired =
    model.queue.length > 0 && model.queue.every(hasExpired);
  const shownHold =
    model.hold === "none" && isLeftWithExpired ? "expired" : model.hold;
  switch (shownHold) {
    case "none":
      expect(hold).toBeNull();
      return;
    case "member":
    case "computer-away":
      expect(hold?.reason).toBe(shownHold);
      return;
    case "expired":
      // Nothing but expired messages is left, and it names the first.
      expect(items.every(({ refusalCode }) => refusalCode !== null)).toBe(true);
      expect(hold).toMatchObject({
        queuedMessageId: items.at(0)?.id,
        refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
      });
      return;
    default:
      shownHold satisfies never;
      panic("Unhandled model hold");
  }
};

// timeout: generated runs of up to 25 steps, each several database round trips.
test(
  "an expired message blocks nobody, whatever happens to its queue",
  async () => {
    await assertProperty(
      "an expired message blocks nobody, whatever happens to its queue",
      fc.property(
        queueStart,
        fc.array(queueOperation, { minLength: 8, maxLength: 20 }),
        async (start, operations) => {
          const chat = await newChat();
          const model: QueueModel = {
            computer: "away",
            hold: "none",
            queue: [],
            seats: "owner-only",
            sent: [],
            turn: "none",
          };
          const sent: SafeId<"chatMessage">[] = [];
          for (const operation of [...start, ...operations]) {
            // db-await-in-loop: each step is checked against the model before the next
            await applyToBoth(chat, model, operation);
            const expected = settleModel(model);
            // db-await-in-loop: each step is checked against the model before the next
            const started = await chat.drain(model.computer === "connected");
            expect(started).toBe(expected);
            if (started !== null) {
              sent.push(started);
            }
            // db-await-in-loop: each step is checked against the model before the next
            await expectShownAsModel(chat, model);
          }
          expect(sent).toEqual(model.sent);
          expect(new Set(sent).size).toBe(sent.length);
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(240_000),
);
