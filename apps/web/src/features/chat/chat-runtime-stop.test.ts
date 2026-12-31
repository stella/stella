import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { CHAT_TURN_NOT_OWNED_ERROR_CODE } from "@stll/api-contract";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_INTENT,
  type ChatTurnIntent,
} from "@stll/api-contract/chat-turn-request";
import { requestTest as test } from "@stll/start-runtime/test-request";
import {
  type Deferred,
  deferred,
  settledWithin,
  waitFor,
} from "@stll/test-kit";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import {
  openMemberWaitKeys,
  type PersistedChatMessage,
} from "@/components/chat/chat-ui-tools";
import { isChatTurnGenerating } from "@/components/chat/chat-user-actions";
import {
  createChatRuntime,
  resetChatRequestStateForTests,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
import { showReadChatMessages } from "@/features/chat/chat-runtime-registry";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import { getDesktopLaunch } from "@/features/chat/desktop-launch";
import {
  answerAskUserAgain,
  replayFromTruncation,
} from "@/features/chat/hooks/edit-user-message";
import { nextChatThreadTick } from "@/features/chat/queries";
import { pageWorkSettled } from "@/lib/account/page-work";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import * as desktopBridge from "@/lib/desktop-bridge";
import { toSafeId } from "@/lib/safe-id";

// The composer's Stop against a server that owns the turn: the stop reaches
// the server before the page closes its request, the page reloads the thread
// only once the server has settled the turn, a refused stop keeps Stop
// available, and an answer about a turn the page has left changes nothing.

const THREAD_ID = toChatThreadId("thread-stop");
const TURN_A = toSafeId<"chatTurn">("018f0000-0000-7000-8000-00000000000a");
const TURN_B = toSafeId<"chatTurn">("018f0000-0000-7000-8000-00000000000b");
const CANCEL_PATH =
  /\/v1\/chat\/threads\/[^/]+\/turns\/(?<turnId>[^/]+)\/cancel$/u;

/** A chat request the server keeps streaming until the page closes it or the
 *  server ends it. */
type OpenChatRequest = {
  aborted: () => boolean;
  end: () => void;
  /** The server reports the run failed and closes the stream. */
  fail: () => void;
};

type Server = {
  /** Stop requests, in the order the page sent them. */
  cancels: { answer: Deferred<Response>; turnId: string }[];
  /** Settles once the page has sent `count` stop requests. */
  cancelsReceived: (count: number) => Promise<void>;
  /** Chat requests past the planned turns, held until the test answers. */
  held: Deferred<Response>[];
  firstHeld: Promise<Deferred<Response>>;
  /** Chat requests, in the order the page sent them. */
  chats: OpenChatRequest[];
  /** Everything the page asked for, in order. */
  log: string[];
};

const encoder = new TextEncoder();

/** How a served turn answers: text still streaming, a question whose run is
 *  still open, or a client call the page runs once the run has finished. */
type Answer = "client-call" | "question" | "streaming";

const CLIENT_CALL_ID = "call-draft";
const DRAFT_INPUT = { name: "NDA", source: "@title NDA" };

const STREAMED_TEXT = "Drafting";

const answerEvents = (answer: Answer, turnId: string) => {
  const runId = `run-${turnId}`;
  const messageId = `answer-${turnId}`;
  const start = [
    { runId, threadId: THREAD_ID, type: "RUN_STARTED" },
    { messageId, role: "assistant", type: "TEXT_MESSAGE_START" },
  ];
  switch (answer) {
    case "streaming":
      return [
        ...start,
        { delta: STREAMED_TEXT, messageId, type: "TEXT_MESSAGE_CONTENT" },
      ];
    case "question":
      return [
        ...start,
        {
          parentMessageId: messageId,
          toolCallId: ASK_CALL_ID,
          toolCallName: "ask-user",
          toolName: "ask-user",
          type: "TOOL_CALL_START",
        },
        {
          delta: JSON.stringify(ASK_INPUT),
          toolCallId: ASK_CALL_ID,
          type: "TOOL_CALL_ARGS",
        },
        {
          input: ASK_INPUT,
          toolCallId: ASK_CALL_ID,
          toolCallName: "ask-user",
          toolName: "ask-user",
          type: "TOOL_CALL_END",
        },
      ];
    case "client-call":
      return [
        ...start,
        {
          parentMessageId: messageId,
          toolCallId: CLIENT_CALL_ID,
          toolCallName: "create-document",
          toolName: "create-document",
          type: "TOOL_CALL_START",
        },
        {
          delta: JSON.stringify(DRAFT_INPUT),
          toolCallId: CLIENT_CALL_ID,
          type: "TOOL_CALL_ARGS",
        },
        {
          input: DRAFT_INPUT,
          toolCallId: CLIENT_CALL_ID,
          toolCallName: "create-document",
          toolName: "create-document",
          type: "TOOL_CALL_END",
        },
        {
          finishReason: "tool_calls",
          runId,
          threadId: THREAD_ID,
          type: "RUN_FINISHED",
        },
      ];
    default:
      answer satisfies never;
      return expect.unreachable(`Unhandled answer: ${String(answer)}`);
  }
};

const openChatResponse = ({
  answer,
  log,
  signal,
  turnId,
}: {
  answer: Answer;
  log: string[];
  signal: AbortSignal | null | undefined;
  turnId: string;
}): { request: OpenChatRequest; response: Response } => {
  let aborted = false;
  let end = () => {};
  let fail = () => {};
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const event of answerEvents(answer, turnId)) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
        );
      }
      if (answer === "client-call") {
        controller.close();
        return;
      }
      end = () => {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ finishReason: "stop", runId: `run-${turnId}`, threadId: THREAD_ID, type: "RUN_FINISHED" })}\n\n`,
          ),
        );
        controller.close();
      };
      fail = () => {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ message: "Run failed", runId: `run-${turnId}`, threadId: THREAD_ID, type: "RUN_ERROR" })}\n\n`,
          ),
        );
        controller.close();
      };
      signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          // An aborted stream is already settled; ending it again would throw.
          end = () => {};
          fail = () => {};
          log.push(`abort ${turnId}`);
          controller.error(new DOMException("The page aborted", "AbortError"));
        },
        { once: true },
      );
    },
  });
  return {
    request: { aborted: () => aborted, end: () => end(), fail: () => fail() },
    response: new Response(body, {
      headers: {
        [CHAT_RESPONSE_HEADER.turnId]: turnId,
        "Content-Type": "text/event-stream",
      },
    }),
  };
};

const previousFetch = globalThis.fetch;

/** The stops and held requests of the running test, answered when it ends:
 *  one left open counts as unfinished work of the page in every later test. */
const unanswered = new Set<Deferred<Response>>();

const heldAnswer = (): Deferred<Response> => {
  const answer = deferred<Response>();
  unanswered.add(answer);
  return answer;
};

const answerAllRequests = async () => {
  for (const answer of unanswered) {
    answer.resolve(new Response(null, { status: 410 }));
  }
  unanswered.clear();
  await settledWithin(pageWorkSettled(new AbortController().signal), {
    description: "the page's requests to end with the test",
  });
};

/** Serves the page's chat requests as turns `turnIds`, in order, and holds
 *  every stop request until the test answers it. */
const installServer = (
  turnIds: readonly string[],
  answer: Answer = "streaming",
  beforeHold?: () => Promise<void>,
): Server => {
  const firstHeld = deferred<Deferred<Response>>();
  const cancelWaiters: { count: number; resolve: () => void }[] = [];
  const server: Server = {
    cancels: [],
    cancelsReceived: async (count) => {
      if (server.cancels.length >= count) {
        return;
      }
      const { promise, resolve } = Promise.withResolvers<undefined>();
      cancelWaiters.push({ count, resolve: () => resolve(undefined) });
      await settledWithin(promise, {
        description: `the server to receive stop request ${String(count)}`,
      });
    },
    chats: [],
    held: [],
    firstHeld: firstHeld.promise,
    log: [],
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      const cancel = CANCEL_PATH.exec(url.pathname)?.groups?.["turnId"];
      if (cancel !== undefined) {
        server.log.push(`cancel ${cancel}`);
        const stopAnswer = heldAnswer();
        server.cancels.push({ answer: stopAnswer, turnId: cancel });
        for (const waiter of cancelWaiters) {
          if (server.cancels.length >= waiter.count) {
            waiter.resolve();
          }
        }
        return await stopAnswer.promise;
      }
      const turnId = turnIds[server.chats.length];
      if (turnId === undefined) {
        await beforeHold?.();
        server.log.push("chat (held)");
        const held = heldAnswer();
        server.held.push(held);
        firstHeld.resolve(held);
        return await held.promise;
      }
      server.log.push(`chat ${turnId}`);
      const { request, response } = openChatResponse({
        answer,
        log: server.log,
        signal: init?.signal,
        turnId,
      });
      server.chats.push(request);
      return response;
    },
    { preconnect: previousFetch.preconnect },
  );
  return server;
};

/** The runtime may still be finishing a stream when the result is submitted. */
const heldContinuation = async (server: Server) => {
  const request = await settledWithin(server.firstHeld, {
    description: "the server to receive the client result",
  });
  expect(server.held).toHaveLength(1);
  return request;
};

const settled = (turnId: string, status: string) =>
  Response.json({ turn: { id: turnId, reason: "user-stop", status } });

const tick = async (times = 20) => {
  for (let index = 0; index < times; index += 1) {
    await setImmediate();
  }
};

/** How long a message takes to reach the server is the client's business. */
const waitForChats = async (server: Server, count: number) => {
  await waitFor(() => (server.chats.length >= count ? true : undefined), {
    description: `the server to receive chat request ${count}`,
  });
  expect(server.chats).toHaveLength(count);
};

type Page = {
  errors: Error[];
  /** How often a turn ended with a card open for the member. */
  memberWaits: number;
  reloads: number;
  runtime: ChatRuntime;
};

const waitForStopReload = async (page: Page) => {
  await waitFor(
    () =>
      page.reloads > 0 && page.runtime.getSnapshot().stop.status === "idle"
        ? true
        : undefined,
    { description: "the stop to settle and reload the thread" },
  );
};

const openPage = (
  initialMessages: PersistedChatMessage[] = [],
  context: Parameters<
    typeof createChatRuntime
  >[0]["context"] = CLOUD_CHAT_SURFACE,
): Page => {
  const errors: Error[] = [];
  const page: Page = {
    errors,
    memberWaits: 0,
    reloads: 0,
    runtime: createChatRuntime({
      approvalCeiling: UNREAD_APPROVAL_CEILING,
      activeTurnId: null,
      context,
      initialMessages,
      key: { scope: "global", threadId: THREAD_ID },
      onError: (error) => {
        errors.push(error);
      },
      onFinish: () => {},
      onMemberWait: () => {
        page.memberWaits += 1;
      },
      reloadThread: () => {
        page.reloads += 1;
      },
    }),
  };
  return page;
};

const send = async (page: Page, id: string) =>
  await Result.tryPromise(
    async () =>
      await sendThreadChatMessage(page.runtime, {
        content: "Draft the NDA",
        id: toSafeId<"chatMessage">(id),
      }),
  );

const QUESTION_ID = toSafeId<"chatMessage">(
  "018f0000-0000-7000-8000-0000000000c1",
);
const ASK_CALL_ID = "call-side";
const ASK_INPUT = {
  analysis: "The draft depends on the side.",
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};
const answerOf = (answer: string) => ({
  answers: [{ answer, question: "Which side?" }],
});

/** A finished turn whose reply asked a question the member answered. */
const answeredQuestion = (): PersistedChatMessage[] => [
  {
    id: QUESTION_ID,
    parts: [{ content: "Draft the NDA", type: "text" }],
    role: "user",
  },
  {
    id: "018f0000-0000-7000-8000-0000000000c2",
    parts: [
      {
        arguments: JSON.stringify(ASK_INPUT),
        id: ASK_CALL_ID,
        input: ASK_INPUT,
        name: "ask-user",
        output: answerOf("The buyer"),
        state: "complete",
        type: "tool-call",
      },
      {
        content: JSON.stringify(answerOf("The buyer")),
        state: "complete",
        toolCallId: ASK_CALL_ID,
        type: "tool-result",
      },
      { content: "Here is the draft.", type: "text" },
    ],
    role: "assistant",
  },
];

/** What the page runs for each rewrite of the stored history. */
const REWRITE = {
  [CHAT_TURN_INTENT.answerAgain]: async ({ runtime }: Page) => {
    await answerAskUserAgain({
      chat: runtime,
      output: answerOf("The seller"),
      runTarget: CHAT_CLOUD_RUN_TARGET,
      sendMode: undefined,
      toolCallId: ASK_CALL_ID,
    });
  },
  [CHAT_TURN_INTENT.edit]: async ({ runtime }: Page) => {
    await replayFromTruncation({
      chat: runtime,
      replay: async (options) =>
        await sendThreadChatMessage(
          runtime,
          { content: "Draft the lease", id: QUESTION_ID },
          options,
        ),
      runTarget: CHAT_CLOUD_RUN_TARGET,
      sendMode: undefined,
      target: { messageId: QUESTION_ID, type: "user-message" },
    });
  },
  [CHAT_TURN_INTENT.regenerate]: async ({ runtime }: Page) => {
    await runtime.reload();
  },
} as const satisfies Record<ChatTurnIntent, (page: Page) => Promise<void>>;

describe("the composer's Stop", () => {
  beforeEach(() => {
    resetChatRequestStateForTests();
  });
  afterEach(async () => {
    try {
      await answerAllRequests();
    } finally {
      globalThis.fetch = previousFetch;
      mock.restore();
    }
  });

  test("stops the turn on the server, then closes the request and reloads", async () => {
    const server = installServer([TURN_A]);
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000001");
    await tick();

    page.runtime.stop();
    // Shown stopped at once, while the server has not answered.
    expect(page.runtime.getSnapshot()).toMatchObject({
      stop: { status: "pending", turnId: TURN_A },
      turnAbandoned: true,
    });
    await tick();
    expect(server.log).toEqual([`chat ${TURN_A}`, `cancel ${TURN_A}`]);
    expect(server.chats[0]?.aborted()).toBe(false);

    server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();
    expect(server.log).toEqual([
      `chat ${TURN_A}`,
      `cancel ${TURN_A}`,
      `abort ${TURN_A}`,
    ]);
    expect(page.reloads).toBe(1);
    expect(page.runtime.getSnapshot().stop).toEqual({ status: "idle" });
    expect(await sent).toEqual(Result.ok(undefined));
  });

  for (const streamFailsFirst of [true, false]) {
    test(`a stopped turn keeps its question when the ${streamFailsFirst ? "stream" : "stop"} settles first`, async () => {
      const server = installServer([TURN_A], "question");
      const page = openPage();
      const sent = send(page, "018f0000-0000-7000-8000-000000000001");
      await waitFor(
        () =>
          openMemberWaitKeys(page.runtime.getSnapshot()).includes(
            `part:${ASK_CALL_ID}`,
          )
            ? true
            : undefined,
        { description: "the question to reach the member" },
      );
      page.runtime.stop();
      await server.cancelsReceived(1);
      expect(page.memberWaits).toBe(0);
      expect(server.chats[0]?.aborted()).toBe(false);
      if (streamFailsFirst) {
        server.chats[0]?.fail();
        await sent;
        expect(page.runtime.getSnapshot().stop.status).toBe("pending");
        expect(page.reloads).toBe(0);
        expect(page.memberWaits).toBe(1);
      }
      server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
      await waitForStopReload(page);
      await sent;
      if (!streamFailsFirst) {
        expect(server.chats[0]?.aborted()).toBe(true);
      }
      expect(page.runtime.getSnapshot().isLoading).toBe(false);
      expect(page.reloads).toBe(1);
      expect(page.memberWaits).toBe(1);
    });
  }

  test("a failed turn's question does not wait", async () => {
    const server = installServer([TURN_A], "question");
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000001");
    await tick();
    server.chats[0]?.fail();
    await sent;
    expect(page.errors).toHaveLength(1);
    expect(page.memberWaits).toBe(0);
  });

  test("a request refused before it is sent does not inherit the last run's failure", async () => {
    const server = installServer([TURN_A], "question");
    let prepare = () => {};
    const page = openPage([], () => {
      prepare();
      return CLOUD_CHAT_SURFACE;
    });
    const failed = send(page, "018f0000-0000-7000-8000-000000000001");
    await tick();
    server.chats[0]?.fail();
    await failed;
    expect(page.memberWaits).toBe(0);

    // The read the failure began shows the question again while the next
    // message is prepared, which then fails.
    const asked = page.runtime.getSnapshot().messages;
    prepare = () => {
      showReadChatMessages(page.runtime, asked, nextChatThreadTick());
      throw new TypeError("The page cannot prepare the request");
    };
    await send(page, "018f0000-0000-7000-8000-000000000002");
    expect(server.chats).toHaveLength(1);
    expect(page.memberWaits).toBe(1);
  });

  test("Stop before response headers cancels the accepted turn once it is named", async () => {
    const server = installServer([TURN_A]);
    const serverFetch = globalThis.fetch;
    const headers = Promise.withResolvers<undefined>();
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await serverFetch(input, init);
        if (
          new URL(
            input instanceof Request ? input.url : input,
          ).pathname.endsWith("/chat")
        ) {
          await headers.promise;
        }
        return response;
      },
      { preconnect: () => undefined },
    );
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000008");
    await tick();
    page.runtime.stop();
    await tick();
    expect(server.chats.at(0)?.aborted()).toBe(false);
    expect(server.cancels).toHaveLength(0);
    headers.resolve(undefined);
    await tick();
    expect(server.cancels.map(({ turnId }) => turnId)).toEqual([TURN_A]);
    server.cancels.at(0)?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();
    expect(server.chats.at(0)?.aborted()).toBe(true);
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("Stop before the headers of a question answered again cancels the new turn, not the last one", async () => {
    const server = installServer([TURN_A, TURN_B]);
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000009");
    await tick();
    server.chats.at(0)?.end();
    expect(await sent).toEqual(Result.ok(undefined));
    const input = {
      analysis: "The draft depends on the side.",
      questions: [{ question: "Which side?", reason: "It decides the draft." }],
    };
    const callId = "call-ask";
    const output = { answers: [{ answer: "Buyer", question: "Which side?" }] };
    showReadChatMessages(
      page.runtime,
      [
        {
          id: "018f0000-0000-7000-8000-000000000009",
          parts: [{ content: "Draft the NDA", type: "text" }],
          role: "user",
        },
        {
          id: "018f0000-0000-7000-8000-0000000000d1",
          parts: [
            {
              arguments: JSON.stringify(input),
              id: callId,
              input,
              name: "ask-user",
              output,
              state: "complete",
              type: "tool-call",
            },
            {
              content: JSON.stringify(output),
              state: "complete",
              toolCallId: callId,
              type: "tool-result",
            },
          ],
          role: "assistant",
        },
      ],
      nextChatThreadTick(),
    );
    const serverFetch = globalThis.fetch;
    const headers = Promise.withResolvers<undefined>();
    globalThis.fetch = Object.assign(
      async (request: RequestInfo | URL, init?: RequestInit) => {
        const response = await serverFetch(request, init);
        const url = new URL(request instanceof Request ? request.url : request);
        if (url.pathname.endsWith("/chat")) {
          await headers.promise;
        }
        return response;
      },
      { preconnect: () => undefined },
    );

    const answered = answerAskUserAgain({
      chat: page.runtime,
      output: { answers: [{ answer: "Seller", question: "Which side?" }] },
      runTarget: CHAT_CLOUD_RUN_TARGET,
      sendMode: undefined,
      toolCallId: callId,
    });
    await waitForChats(server, 2);
    page.runtime.stop();
    await tick();
    expect(server.cancels).toHaveLength(0);

    headers.resolve(undefined);
    await server.cancelsReceived(1);
    expect(server.cancels.map(({ turnId }) => turnId)).toEqual([TURN_B]);
    server.cancels.at(0)?.answer.resolve(settled(TURN_B, "cancelled"));
    expect(await answered).toEqual({ delivery: "sent", error: undefined });
  });

  test("keeps Stop available when the server refuses it", async () => {
    const server = installServer([TURN_A]);
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000002");
    await tick();

    page.runtime.stop();
    await tick();
    server.cancels[0]?.answer.resolve(
      Response.json({ message: "Unavailable" }, { status: 503 }),
    );
    await tick();

    expect(page.runtime.getSnapshot()).toMatchObject({
      stop: { status: "failed", turnId: TURN_A },
      turnAbandoned: false,
    });
    // Not presented as stopped: the request stays open and nothing reloads.
    expect(server.chats[0]?.aborted()).toBe(false);
    expect(page.reloads).toBe(0);

    page.runtime.stop();
    await tick();
    expect(server.cancels.map(({ turnId }) => turnId)).toEqual([
      TURN_A,
      TURN_A,
    ]);
    server.cancels[1]?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();
    expect(server.chats[0]?.aborted()).toBe(true);
    expect(page.reloads).toBe(1);
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("asks again when the answer to Stop is lost, and stops that same turn", async () => {
    const server = installServer([TURN_A]);
    const serverFetch = globalThis.fetch;
    let lost = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (CANCEL_PATH.test(url.pathname) && lost < 2) {
          lost += 1;
          server.log.push("cancel (lost)");
          throw new TypeError("Failed to fetch");
        }
        return await serverFetch(input, init);
      },
      { preconnect: previousFetch.preconnect },
    );
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000003");
    await tick();

    page.runtime.stop();
    await server.cancelsReceived(1);
    // Still shown stopping, never failed, while the answer is asked again.
    expect(page.runtime.getSnapshot().stop).toEqual({
      status: "pending",
      turnId: TURN_A,
    });
    server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();

    expect(server.log).toEqual([
      `chat ${TURN_A}`,
      "cancel (lost)",
      "cancel (lost)",
      `cancel ${TURN_A}`,
      `abort ${TURN_A}`,
    ]);
    expect(page.reloads).toBe(1);
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("ignores an answer about a turn the page has left", async () => {
    const server = installServer([TURN_A, TURN_B]);
    const page = openPage();
    const firstSent = send(page, "018f0000-0000-7000-8000-000000000003");
    await waitForChats(server, 1);
    page.runtime.stop();
    await server.cancelsReceived(1);
    // The server finished the turn before the stop reached it, and the user
    // sent the next message.
    server.chats[0]?.end();
    // The page refuses a message while the turn before it still runs.
    expect(await firstSent).toEqual(Result.ok(undefined));
    const secondSent = send(page, "018f0000-0000-7000-8000-000000000004");
    await waitForChats(server, 2);

    server.cancels[0]?.answer.resolve(settled(TURN_A, "completed"));
    await tick();

    expect(server.chats[1]?.aborted()).toBe(false);
    expect(page.reloads).toBe(0);
    expect(page.runtime.getSnapshot().stop).toEqual({ status: "idle" });
    server.chats[1]?.end();
    expect(await secondSent).toEqual(Result.ok(undefined));
  });

  for (const intent of Object.values(CHAT_TURN_INTENT)) {
    test(`a rewrite (${intent}) after Stop starts a turn of its own`, async () => {
      const server = installServer([TURN_A, TURN_B]);
      const page = openPage(answeredQuestion());
      const sent = send(page, "018f0000-0000-7000-8000-000000000021");
      await waitForChats(server, 1);
      page.runtime.stop();
      await server.cancelsReceived(1);
      server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
      await waitForStopReload(page);
      expect(await sent).toEqual(Result.ok(undefined));

      const rewritten = REWRITE[intent](page);
      await waitForChats(server, 2);
      server.chats[1]?.end();
      await rewritten;
      expect(page.errors).toEqual([]);
    });

    test(`Stop before a rewrite (${intent}) has its headers cancels its own turn`, async () => {
      const server = installServer([TURN_A, TURN_B]);
      const page = openPage(answeredQuestion());
      const sent = send(page, "018f0000-0000-7000-8000-000000000022");
      await waitForChats(server, 1);
      server.chats[0]?.end();
      expect(await sent).toEqual(Result.ok(undefined));

      const serverFetch = globalThis.fetch;
      const headers = Promise.withResolvers<undefined>();
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await serverFetch(input, init);
          const { pathname } = new URL(
            input instanceof Request ? input.url : input,
          );
          if (!CANCEL_PATH.test(pathname)) {
            await headers.promise;
          }
          return response;
        },
        { preconnect: () => undefined },
      );
      const rewritten = REWRITE[intent](page);
      await waitForChats(server, 2);
      page.runtime.stop();
      headers.resolve(undefined);
      await server.cancelsReceived(1);
      expect(server.cancels.map(({ turnId }) => turnId)).toEqual([TURN_B]);
      server.cancels[0]?.answer.resolve(settled(TURN_B, "cancelled"));
      await waitForStopReload(page);
      await rewritten;
      expect(page.errors).toEqual([]);
    });
  }

  test("an answer given again is closed once its card is no longer last", async () => {
    const server = installServer([TURN_A, TURN_B]);
    const page = openPage(answeredQuestion());
    const sent = send(page, "018f0000-0000-7000-8000-000000000023");
    await waitForChats(server, 1);

    // It waits for the open request to end, and the thread moves on meanwhile.
    const answered = answerAskUserAgain({
      chat: page.runtime,
      output: answerOf("The seller"),
      runTarget: CHAT_CLOUD_RUN_TARGET,
      sendMode: undefined,
      toolCallId: ASK_CALL_ID,
    });
    const later = {
      id: "018f0000-0000-7000-8000-0000000000c3",
      parts: [{ content: "Draft the lease", type: "text" }],
      role: "user",
    } satisfies PersistedChatMessage;
    showReadChatMessages(
      page.runtime,
      [...page.runtime.getSnapshot().messages, later],
      nextChatThreadTick(),
    );
    server.chats[0]?.end();

    expect(await answered).toEqual({ delivery: "closed", error: undefined });
    // The answer stored before stands, so the card shows as before.
    expect(page.runtime.getSnapshot().questionAnswers.size).toBe(0);
    await tick();
    expect(server.log).toEqual([`chat ${TURN_A}`]);
    expect(page.errors).toEqual([]);
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("keeps a stopped turn's late client result on the page", async () => {
    // A continuation would be served, so only the page can keep it back.
    const server = installServer([TURN_A, TURN_A], "client-call");
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000005");
    await tick();
    // The fixture must reach the fault: the page runs the turn's client call.
    expect(
      page.runtime
        .getSnapshot()
        .messages.flatMap(({ parts }) => parts)
        .some(
          (part) => part.type === "tool-call" && part.id === CLIENT_CALL_ID,
        ),
    ).toBe(true);
    page.runtime.stop();
    await tick();

    await page.runtime.addToolResult({
      output: { destination: "download", fileName: "NDA.docx", success: true },
      tool: "create-document",
      toolCallId: CLIENT_CALL_ID,
    });
    expect(
      await page.runtime.answerAskUser({
        output: { answers: [] },
        toolCallId: CLIENT_CALL_ID,
      }),
    ).toBe("not_sent");
    await tick();

    expect(server.log).toEqual([`chat ${TURN_A}`, `cancel ${TURN_A}`]);
    expect(await sent).toEqual(Result.ok(undefined));
    server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();
    expect(page.runtime.getSnapshot().stop).toEqual({ status: "idle" });
  });

  test("takes a refused continuation of the stopped turn quietly", async () => {
    const server = installServer([TURN_A], "client-call");
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000006");
    expect(await sent).toEqual(Result.ok(undefined));
    // The page posts the call's result, and the user stops before the
    // server answers it.
    const continuation = Result.tryPromise(
      async () =>
        await page.runtime.addToolResult({
          output: {
            destination: "download",
            fileName: "NDA.docx",
            success: true,
          },
          tool: "create-document",
          toolCallId: CLIENT_CALL_ID,
        }),
    );
    const held = await heldContinuation(server);
    page.runtime.stop();
    await server.cancelsReceived(1);
    // The server settled the stop first, so it refuses the result, and says
    // so before the page has the stop's answer.
    held.resolve(
      Response.json(
        {
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          message: "Chat turn has no durable execution owner",
        },
        { status: 409 },
      ),
    );
    expect(await continuation).toEqual(Result.ok(undefined));
    server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
    await waitForStopReload(page);

    expect(page.errors).toEqual([]);
    expect(page.runtime.getSnapshot()).toMatchObject({
      error: undefined,
      stop: { status: "idle" },
    });
    expect(page.reloads).toBe(1);
  });

  test("takes a refused continuation of a turn the server settled quietly", async () => {
    // Hold the continuation at the transport boundary until the test has
    // started listening. No number of event-loop turns can deliver it early.
    const entered = deferred();
    const release = deferred();
    const server = installServer([TURN_A], "client-call", async () => {
      entered.resolve();
      await release.promise;
    });
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000016");
    expect(await sent).toEqual(Result.ok(undefined));
    const messagesBeforeResult = page.runtime.getSnapshot().messages;
    const continuation = Result.tryPromise(
      async () =>
        await page.runtime.addToolResult({
          output: {
            destination: "download",
            fileName: "NDA.docx",
            success: true,
          },
          tool: "create-document",
          toolCallId: CLIENT_CALL_ID,
        }),
    );
    await settledWithin(entered.promise, {
      description: "the continuation to enter the transport",
    });
    expect(server.held).toHaveLength(0);
    const arrival = heldContinuation(server);
    release.resolve();
    const held = await arrival;
    // Nobody stopped the turn: the server ended it on its own, so it refuses
    // the result.
    held.resolve(
      Response.json(
        {
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          message: "Chat turn has no durable execution owner",
        },
        { status: 409 },
      ),
    );
    expect(await continuation).toEqual(Result.ok(undefined));

    expect(page.errors).toEqual([]);
    expect(page.runtime.getSnapshot().error).toBeUndefined();
    expect(page.reloads).toBe(1);
    // The refused result never became durable, so the page drops it.
    expect(page.runtime.getSnapshot().messages).toEqual(messagesBeforeResult);
    expect(server.cancels).toHaveLength(0);
  });

  test("leaving the thread closes the request and asks the server nothing", async () => {
    const server = installServer([TURN_A]);
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000007");
    // Let the client consume the queued chunks before detaching the open stream.
    await waitFor(
      () =>
        page.runtime
          .getSnapshot()
          .messages.flatMap(({ parts }) => parts)
          .find(
            (part) => part.type === "text" && part.content === STREAMED_TEXT,
          ),
      { description: "the page to receive the streamed text" },
    );

    page.runtime.leave();
    await tick();

    expect(server.log).toEqual([`chat ${TURN_A}`, `abort ${TURN_A}`]);
    expect(page.reloads).toBe(1);
    expect(page.runtime.getSnapshot().stop).toEqual({ status: "idle" });
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("a failed stop poll keeps Stop shown and reloads once the stop settles", async () => {
    const server = installServer([TURN_A]);
    const page = openPage();
    const sent = send(page, "018f0000-0000-7000-8000-000000000008");
    await tick();
    page.runtime.stop();
    await tick();
    // Another instance runs the turn: the stop is recorded, not settled.
    server.cancels[0]?.answer.resolve(
      Response.json(
        { turn: { id: TURN_A, status: "running" } },
        { status: 202 },
      ),
    );
    // The page asks again after its poll interval (500 ms).
    await server.cancelsReceived(2);
    // The fixture must reach the fault: the page asked again, and the server
    // held its request open until it accepted the stop.
    expect(server.cancels).toHaveLength(2);
    expect(server.chats[0]?.aborted()).toBe(true);
    server.cancels[1]?.answer.resolve(
      Response.json({ message: "Unavailable" }, { status: 503 }),
    );
    await tick();

    // The server holds the stop, so the turn is still shown stopping: the
    // composer keeps Stop, and a sent message waits in the queue.
    const shown = page.runtime.getSnapshot();
    expect(shown).toMatchObject({
      stop: { status: "pending", turnId: TURN_A },
      turnAbandoned: true,
    });
    expect(
      isChatTurnGenerating({
        hasError: shown.error !== undefined,
        messages: shown.messages,
        requestActive: shown.isLoading,
        sessionGenerating: shown.sessionGenerating,
        stopStatus: shown.stop.status,
      }),
    ).toBe(true);
    expect(page.reloads).toBe(0);

    await server.cancelsReceived(3);
    expect(server.cancels).toHaveLength(3);
    server.cancels[2]?.answer.resolve(settled(TURN_A, "cancelled"));
    await tick();

    expect(page.reloads).toBe(1);
    expect(page.runtime.getSnapshot().stop).toEqual({ status: "idle" });
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("Stop while the turn waits for stella desktop posts nothing, even once a computer connects", async () => {
    const server = installServer([TURN_A]);
    spyOn(desktopBridge, "openDesktopUrl").mockImplementation(() => undefined);
    const local: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    // The member's send opened stella desktop; the computer connects only
    // when the test says so.
    const connects = Promise.withResolvers<undefined>();
    const launched = getDesktopLaunch().launch(async () => {
      await connects.promise;
      return Result.ok(true);
    });
    const page: Page = {
      errors: [],
      memberWaits: 0,
      reloads: 0,
      runtime: createChatRuntime({
        approvalCeiling: UNREAD_APPROVAL_CEILING,
        activeTurnId: null,
        context: { getRunTarget: () => local },
        initialMessages: [],
        key: { scope: "global", threadId: THREAD_ID },
        onError: (error) => {
          page.errors.push(error);
        },
        onFinish: () => {},
        reloadThread: () => {
          page.reloads += 1;
        },
      }),
    };
    const sent = send(page, "018f0000-0000-7000-8000-000000000009");
    await tick();
    expect(page.runtime.getSnapshot().computerWait).toEqual({
      status: "opening_desktop",
    });

    page.runtime.stop();
    await tick();
    expect(page.runtime.getSnapshot().computerWait).toBeNull();

    connects.resolve(undefined);
    expect(await launched).toBe("connected");
    await tick();

    expect(server.log).toEqual([]);
    expect(server.cancels).toEqual([]);
    // The thread is read again, so the unsent message leaves the transcript.
    expect(page.reloads).toBe(1);
    expect(await sent).toEqual(Result.ok(undefined));
  });

  test("a continuation of an accepted turn is not held for stella desktop, and Stop cancels that turn on the server", async () => {
    const server = installServer([TURN_A], "client-call");
    spyOn(desktopBridge, "openDesktopUrl").mockImplementation(() => undefined);
    const local: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const page: Page = {
      errors: [],
      memberWaits: 0,
      reloads: 0,
      runtime: createChatRuntime({
        approvalCeiling: UNREAD_APPROVAL_CEILING,
        activeTurnId: null,
        context: { getRunTarget: () => local },
        initialMessages: [],
        key: { scope: "global", threadId: THREAD_ID },
        onError: (error) => {
          page.errors.push(error);
        },
        onFinish: () => {},
        reloadThread: () => {
          page.reloads += 1;
        },
      }),
    };
    const sent = send(page, "018f0000-0000-7000-8000-00000000000a");
    expect(await sent).toEqual(Result.ok(undefined));
    expect(server.log).toEqual([`chat ${TURN_A}`]);
    // A launch is under way when the page posts the turn's client result.
    const connects = Promise.withResolvers<undefined>();
    const launched = getDesktopLaunch().launch(async () => {
      await connects.promise;
      return Result.ok(true);
    });
    const continuation = Result.tryPromise(
      async () =>
        await page.runtime.addToolResult({
          output: {
            destination: "download",
            fileName: "NDA.docx",
            success: true,
          },
          tool: "create-document",
          toolCallId: CLIENT_CALL_ID,
        }),
    );
    // The request reaches the server while desktop is still connecting.
    const held = await heldContinuation(server);
    expect(page.runtime.getSnapshot().computerWait).toBeNull();

    page.runtime.stop();
    await server.cancelsReceived(1);
    expect(server.log).toEqual([
      `chat ${TURN_A}`,
      "chat (held)",
      `cancel ${TURN_A}`,
    ]);

    held.resolve(
      Response.json(
        {
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          message: "Chat turn has no durable execution owner",
        },
        { status: 409 },
      ),
    );
    server.cancels[0]?.answer.resolve(settled(TURN_A, "cancelled"));
    connects.resolve(undefined);
    expect(await launched).toBe("connected");
    expect(await continuation).toEqual(Result.ok(undefined));
    await waitForStopReload(page);
  });
});
