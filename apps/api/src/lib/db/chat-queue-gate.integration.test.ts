import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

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
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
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
  readChatQueueOnTx,
  replaceQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import { storeQueuedSend } from "@/api/handlers/chat/queue/store-queued-send";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  admitMemberMessageOnTx,
  holdChatQueueOnTx,
  readChatQueueGateOnTx,
  readDrainableChatQueueHeadOnTx,
  releaseChatQueueOnTx,
  releaseComputerAwayHoldOfHeadOnTx,
  resetComputerWaitsOnTx,
  takeQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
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
    await asMember(async (tx) => {
      await resetComputerWaitsOnTx({ threadId, tx });
      await releaseChatQueueOnTx({ threadId, tx });
    });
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
  const sendWhileAway = async () => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const stored = await storeQueuedSend({
      heldSend: {
        threadSettings: {
          adoption: null,
          matters: { type: "created" },
          runTarget: { requested: ON_COMPUTER, resumed: false },
        },
      },
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb: toSafeDbMock(memberDb),
      send: sendOf(id, ON_COMPUTER),
      threadId,
      uploadedFiles: [],
      userId: ids.userA1,
      workspaceId: null,
    });
    return { id, stored };
  };
  /** A message the member sends while it is connected: its turn starts now. */
  const sendWhileConnected = async () => {
    const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const admission = await asMember(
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
  ) => {
    const edited = await asMember(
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
    edit,
    expire,
    head,
    heldBy,
    hold,
    queue,
    queued,
    resume,
    sendWhileAway,
    sendWhileConnected,
    sentByItself,
    shown,
    take,
    threadId,
    waitedDays,
  };
};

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
      await resetComputerWaitsOnTx({
        messageId: chat.message,
        threadId: chat.threadId,
        tx,
      });
      await releaseChatQueueOnTx({ threadId: chat.threadId, tx });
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
    "goes ahead of an expired message, whose hold is %s",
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
        item: { position: 2 },
      });
      expect(await away.queued()).toEqual([first.id, second.id, away.expired]);
      expect((await away.shown()).hold?.reason).toBe(
        CHAT_QUEUE_HOLD_REASON.computerAway,
      );
      expect(await away.sentByItself()).toEqual([first.id, second.id]);
      expect(await away.queued()).toEqual([away.expired]);
      expect((await away.shown()).hold).toMatchObject({
        refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
        queuedMessageId: away.expired,
      });
    },
  );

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
              return typeof value === "function" ? value.bind(target) : value;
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
