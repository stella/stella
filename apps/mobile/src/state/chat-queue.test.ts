import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import {
  CHAT_SEND_QUEUES_INSTEAD_CODE,
  QUEUED_MESSAGE_FILES_ON_REMOVE,
} from "@stll/api-contract/chat-queue";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { ApiRequestError } from "@/state/api-request";
import {
  chatQueueHoldNotice,
  queueChatMessage,
  queuedMessageNotice,
  queuedMessageText,
  queuesInstead,
  readChatQueue,
  removeQueuedChatMessage,
  steerableQueuedText,
} from "@/state/chat-queue";
import {
  chatSendBody,
  queuedChatSend,
  sendChatMessage,
} from "@/state/chat-stream";

const refused = (code: string | undefined) =>
  ({
    error: new ApiRequestError({ message: "refused", status: 409, code }),
    undelivered: "not_sent",
  }) as const;

describe("a send the server refused", () => {
  test("is queued for each code that says the thread is busy, and only then", () => {
    for (const code of Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE)) {
      expect({ code, queues: queuesInstead(refused(code)) }).toEqual({
        code,
        queues: true,
      });
    }
    expect(queuesInstead(refused("chat_history_changed"))).toBe(false);
    expect(queuesInstead(refused(undefined))).toBe(false);
  });

  test("is not queued while an earlier attempt of it may have arrived", () => {
    for (const code of Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE)) {
      for (const undelivered of ["unknown", null] as const) {
        expect(queuesInstead({ ...refused(code), undelivered })).toBe(false);
      }
    }
  });

  test("is queued as the send forwards it, without its thread, run and what the phone knows of the thread", () => {
    const message = {
      anonymized: true,
      matterId: "0198c0de-0000-7000-8000-0000000000aa",
      messageId: "0198c0de-0000-7000-8000-0000000000bb",
      text: "Check the annex.",
    };
    const shownPlace = { kind: "local", harness: "codex" } as const;
    const {
      threadId,
      runId,
      expectedThread: _expectedThread,
      ...forwarded
    } = chatSendBody({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...message,
      shownPlace,
      runId: "0198c0de-0000-7000-8000-0000000000cc",
      threadId: "0198c0de-0000-7000-8000-0000000000dd",
    }).forwardedProps;
    expect({ threadId, runId }).toEqual({
      threadId: "0198c0de-0000-7000-8000-0000000000dd",
      runId: "0198c0de-0000-7000-8000-0000000000cc",
    });
    expect(queuedChatSend({ ...message, shownPlace })).toEqual(forwarded);
  });
});

describe("a queued message", () => {
  const text = (content: string) => ({ type: "text", content });

  test("goes back to the composer or to a running turn only as text", () => {
    expect(queuedMessageText([text("First."), text("Second.")])).toBe(
      "First.\n\nSecond.",
    );
    expect(
      queuedMessageText([text("See the file."), { type: "document" }]),
    ).toBeNull();
    expect(queuedMessageText([text("  ")])).toBeNull();
  });

  test("is handed to a running turn only raw and within one steer", () => {
    const parts = [text("Also check the annex.")];
    expect(steerableQueuedText({ parts, sendMode: "rawOverride" })).toBe(
      "Also check the annex.",
    );
    expect(steerableQueuedText({ parts, sendMode: "anonymized" })).toBeNull();
    expect(
      steerableQueuedText({
        parts: [text("a".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH + 1))],
        sendMode: "rawOverride",
      }),
    ).toBeNull();
  });
});

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
};

describe("queueing a message", () => {
  const SAID = {
    anonymized: false,
    matterId: undefined,
    text: "Check the annex.",
    threadId: "t-1",
  } as const;
  const lost = (): never => {
    throw new TypeError("Network request failed");
  };
  const answered = (status: number) => (): Response =>
    Response.json({}, { status });
  const queuedAs = (id: string) =>
    Response.json({
      item: {
        id,
        revision: 1,
        preview: SAID.text,
        attachmentCount: 0,
        sendMode: "rawOverride",
        senderUserId: SESSION.userId,
      },
    });

  const queueBodySchema = v.object({
    send: v.object({ message: v.object({ id: v.string() }) }),
  });

  /** A phone whose queueings are answered by `answers`, then all taken. */
  const openPhone = (answers: (() => Response)[]) => {
    const messageIds: string[] = [];
    const fetch: Fetch = async (_input, init) => {
      const { send } = v.parse(
        queueBodySchema,
        JSON.parse(v.parse(v.string(), init?.body)),
      );
      messageIds.push(send.message.id);
      return (answers.shift() ?? (() => queuedAs(send.message.id)))();
    };
    const commands = createChatCommandLedger({
      digest: async (content) => content,
    });
    const phone = { commands, fetch, source: sourceFor(fetch) };
    let ids = 0;
    const newMessageId = () => {
      ids += 1;
      return `message-${String(ids)}`;
    };
    const queue = async () => {
      const queued = await queueChatMessage({
        ...phone,
        ...SAID,
        newMessageId: newMessageId(),
        shownPlace: undefined,
      });
      return Result.isError(queued) ? queued.error.undelivered : "queued";
    };
    return { messageIds, newMessageId, phone, queue };
  };

  test.each([
    { name: "lost", answer: lost, undelivered: "unknown", next: "message-1" },
    {
      name: "answered by a gateway",
      answer: answered(504),
      undelivered: "unknown",
      next: "message-1",
    },
    {
      name: "refused",
      answer: answered(422),
      undelivered: "not_sent",
      next: "message-2",
    },
  ])(
    "$name, it is $undelivered and goes out next as $next",
    async ({ answer, next, undelivered }) => {
      const { messageIds, queue } = openPhone([answer]);
      expect(await queue()).toBe(undelivered);
      expect(await queue()).toBe("queued");
      expect(messageIds).toEqual(["message-1", next]);
      // Queued, the same words are a message of their own.
      expect(await queue()).toBe("queued");
      expect(messageIds.at(-1)).toBe("message-3");
    },
  );

  test("is the same message when it is sent after all", async () => {
    const { newMessageId, phone, queue } = openPhone([lost]);
    expect(await queue()).toBe("unknown");
    const sentAs: string[] = [];
    await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...phone,
      ...SAID,
      fetch: async () => new Response("{}", { status: 409 }),
      newMessageId: newMessageId(),
      onEvent: () => {},
      onMessageId: (messageId) => {
        sentAs.push(messageId);
      },
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
    });
    expect(sentAs).toEqual(["message-1"]);
  });

  test("an unanswered enqueue that reached a held queue settles when the phone reads the queue, so a later send is a message of its own", async () => {
    const { newMessageId, phone, queue } = openPhone([lost]);
    expect(await queue()).toBe("unknown");

    // The turn ended and the queue is held: resending the returned draft goes
    // out under message-1 and is refused as chat_queued_ahead; while message-1
    // stays open in the ledger, queuesInstead refuses to auto-queue it.
    const sentAs: string[] = [];
    const firstRetry = await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...phone,
      ...SAID,
      fetch: async () =>
        Response.json(
          { code: CHAT_SEND_QUEUES_INSTEAD_CODE.queuedAhead },
          { status: 409 },
        ),
      newMessageId: newMessageId(),
      onEvent: () => {},
      onMessageId: (messageId) => {
        sentAs.push(messageId);
      },
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
    });
    expect(sentAs).toEqual(["message-1"]);
    expect(Result.isError(firstRetry)).toBe(true);
    if (Result.isError(firstRetry)) {
      expect(firstRetry.error.undelivered).toBe("unknown");
      expect(queuesInstead(firstRetry.error)).toBe(false);
    }

    // Reading the queue shows message-1 owned by this member and settles it.
    const queueRead = await readChatQueue({
      commands: phone.commands,
      fetch: async () =>
        Response.json({
          items: [
            {
              id: "message-1",
              revision: 0,
              preview: SAID.text,
              attachmentCount: 0,
              sendMode: "rawOverride",
              senderUserId: SESSION.userId,
            },
          ],
          hold: { reason: "member", queuedMessageId: null },
        }),
      source: phone.source,
      threadId: SAID.threadId,
    });
    expect(Result.isOk(queueRead)).toBe(true);

    // Sending the returned draft again now goes out under a fresh message id.
    await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...phone,
      ...SAID,
      fetch: async () => new Response("{}", { status: 409 }),
      newMessageId: newMessageId(),
      onEvent: () => {},
      onMessageId: (messageId) => {
        sentAs.push(messageId);
      },
      onTurn: () => {},
      runId: "run-2",
      signal: new AbortController().signal,
    });
    expect(sentAs).toEqual(["message-1", "message-3"]);
  });

  test("reading a colleague's queued item with the same id settles nothing in the ledger", async () => {
    const { newMessageId, phone, queue } = openPhone([lost]);
    expect(await queue()).toBe("unknown");

    const queueRead = await readChatQueue({
      commands: phone.commands,
      fetch: async () =>
        Response.json({
          items: [
            {
              id: "message-1",
              revision: 0,
              preview: SAID.text,
              attachmentCount: 0,
              sendMode: "rawOverride",
              senderUserId: "colleague-user",
            },
          ],
          hold: null,
        }),
      source: phone.source,
      threadId: SAID.threadId,
    });
    expect(Result.isOk(queueRead)).toBe(true);

    // Still open under message-1 because the queued row belongs to a colleague.
    const sentAs: string[] = [];
    await sendChatMessage({
      expectedThread: CHAT_THREAD_EXPECTATION.new,
      ...phone,
      ...SAID,
      fetch: async () => new Response("{}", { status: 409 }),
      newMessageId: newMessageId(),
      onEvent: () => {},
      onMessageId: (messageId) => {
        sentAs.push(messageId);
      },
      onTurn: () => {},
      runId: "run-1",
      signal: new AbortController().signal,
    });
    expect(sentAs).toEqual(["message-1"]);
  });
});

describe("removing a queued message", () => {
  test("names the revision read and what becomes of its stored files", async () => {
    const routes: string[] = [];
    const fetch: Fetch = async (input, init) => {
      routes.push(
        `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
      );
      return Response.json({ message: {} });
    };
    const source = sourceFor(fetch);
    for (const files of Object.values(QUEUED_MESSAGE_FILES_ON_REMOVE)) {
      const removed = await removeQueuedChatMessage({
        fetch,
        files,
        messageId: "m-1",
        revision: 3,
        source,
        threadId: "t-1",
      });
      expect(removed.isOk()).toBe(true);
    }
    expect(routes).toEqual(
      Object.values(QUEUED_MESSAGE_FILES_ON_REMOVE).map(
        (files) =>
          `DELETE /v1/chat/threads/t-1/queue/m-1?files=${files}&revision=3`,
      ),
    );
  });
});

describe("what the queue says of messages that do not go", () => {
  const EXPIRED = "computer_away_expired";
  const expired = { id: "m-1", refusalCode: EXPIRED, senderUserId: "u-1" };
  const waiting = { id: "m-2", refusalCode: null, senderUserId: "u-1" };
  const refusedAs = (refusalCode: string) =>
    ({
      reason: "send-refused",
      queuedMessageId: "m-1",
      refusalCode,
    }) as const;
  const computerAway = {
    reason: "computer-away",
    queuedMessageId: null,
    refusalCode: null,
  } as const;
  const isViewer = (senderUserId: string) => senderUserId === "u-1";

  test("names the reason on the expired message alone while others still go", () => {
    for (const hold of [null, computerAway]) {
      expect(queuedMessageNotice({ hold, item: expired, maySend: true })).toBe(
        "notSentComputerAway",
      );
      expect(
        queuedMessageNotice({ hold, item: waiting, maySend: true }),
      ).toBeNull();
      // Whoever cannot send it is not told to.
      expect(queuedMessageNotice({ hold, item: expired, maySend: false })).toBe(
        "notSent",
      );
    }
  });

  test("marks every expired message under the queue's own notice", () => {
    const hold = refusedAs(EXPIRED);
    for (const id of ["m-1", "m-2"]) {
      expect(
        queuedMessageNotice({ hold, item: { ...expired, id }, maySend: true }),
      ).toBe("notSent");
    }
  });

  test("marks the message a hold names when the server says nothing of each", () => {
    const hold = refusedAs(EXPIRED);
    expect(
      queuedMessageNotice({ hold, item: { id: "m-1" }, maySend: true }),
    ).toBe("notSent");
    expect(
      queuedMessageNotice({ hold, item: { id: "m-2" }, maySend: true }),
    ).toBeNull();
  });

  test("speaks of the member's computer and of the first message only where that is so", () => {
    const noticeOf = (
      hold: Parameters<typeof chatQueueHoldNotice>[0]["hold"],
      items: Parameters<typeof chatQueueHoldNotice>[0]["items"],
    ) => chatQueueHoldNotice({ hold, items, maySend: isViewer });
    expect(noticeOf(refusedAs(EXPIRED), [expired])).toBe(
      "held.computer_away_expired",
    );
    expect(
      noticeOf(refusedAs(EXPIRED), [{ ...expired, senderUserId: "u-2" }]),
    ).toBe("held.member");
    expect(noticeOf(refusedAs("send_refused"), [expired, waiting])).toBe(
      "held.send-refused",
    );
    expect(noticeOf(refusedAs("send_refused"), [waiting, expired])).toBe(
      "held.member",
    );
    expect(noticeOf(computerAway, [waiting])).toBe("held.computer-away");
  });
});

describe("reading a held queue", () => {
  test("reads optional refusalCode including computer_away_expired and omitted values", async () => {
    for (const hold of [
      {
        reason: "send-refused",
        queuedMessageId: "m-1",
        refusalCode: "computer_away_expired",
      },
      { reason: "send-refused", queuedMessageId: "m-1", refusalCode: null },
      { reason: "send-refused", queuedMessageId: "m-1" },
    ]) {
      const fetch: Fetch = async () => Response.json({ items: [], hold });
      const read = await readChatQueue({
        commands: createChatCommandLedger({
          digest: async (content) => content,
        }),
        fetch,
        source: sourceFor(fetch),
        threadId: "t-1",
      });
      expect(read.isOk()).toBe(true);
      if (read.isOk()) {
        expect(read.value.hold?.reason).toBe("send-refused");
        expect(read.value.hold?.refusalCode).toBe(hold.refusalCode);
      }
    }
  });
});
