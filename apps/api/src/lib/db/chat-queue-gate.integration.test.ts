import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { DAY_IN_MS } from "@stll/time";

import {
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  enqueueChatMessageOnTx,
  moveQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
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
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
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
let asMember: <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
const threadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  asMember = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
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
          send: {
            sendMode: CHAT_SEND_MODE.rawOverride,
            runTarget,
            message: {
              id,
              role: "user",
              parts: [{ type: "text", content: "Check the notice period" }],
            },
          },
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
  return {
    computerConnects,
    daysPass,
    expire,
    head,
    hold,
    queue,
    resume,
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
