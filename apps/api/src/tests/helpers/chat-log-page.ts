import type { UIMessage } from "@tanstack/ai-client";
import { panic } from "better-result";
import { expect } from "bun:test";

import { chatLocalRunRequestsOf } from "@stll/api-contract/chat-local-run-request";
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { SSE_HEARTBEAT_FRAME } from "@stll/api-contract/sse-heartbeat";
import { nextMacrotask } from "@stll/concurrency/event-loop";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import type { ChatMessagePage } from "@/api/handlers/chat/message-page";
import { clientMessageFromPageRow } from "@/api/handlers/chat/message-page";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { sseResponse } from "@/api/lib/sse";
import { reloadFromServedChatPage } from "@/api/tests/helpers/chat-live-view";
import { loadWebChat } from "@/api/tests/helpers/chat-web-client";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// A page of the web app that follows one turn's log: its own chat runtime,
// fed by the routes a page reads a turn from, or loaded from what the store
// holds.

export const THREAD_ID = "018f0000-0000-7000-8000-0000000000aa";
export const TURN_ID = toSafeId<"chatTurn">(
  "018f0000-0000-7000-8000-0000000000ab",
);
export const QUESTION = toPersistableChatMessage({
  id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000ac"),
  role: "user",
  parts: [{ type: "text", content: "Is the lease ready?" }],
});
const RUN_ID = "018f0000-0000-7000-8000-0000000000ad";

export const pathOf = (input: Parameters<typeof fetch>[0]) =>
  new URL(input instanceof Request ? input.url : input).pathname;

/** The frames of a served event stream, which are bytes. */
const framesOf = (body: ReadableStream<Uint8Array>) => body.getReader();

/**
 * The turn's log, as the send and the join routes deliver it to a page: an
 * event each time the page reads on, which it does once it applied the last.
 */
export const serveLog = () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const log: { events: Uint8Array[]; ended: boolean } = {
    events: [],
    ended: false,
  };
  let wake = Promise.withResolvers<undefined>();
  const changed = () => {
    wake.resolve(undefined);
    wake = Promise.withResolvers<undefined>();
  };
  /** What the pages answered the run's requests, by path. */
  const answers: { path: string; body: unknown }[] = [];
  /** Where each page waits for the next event; `null` while it reads. */
  const waitingAt: (number | null)[] = [];
  const served = () => {
    let sent = 0;
    return sseResponse(
      new ReadableStream<Uint8Array>({
        pull: async (response) => {
          while (sent === log.events.length && !log.ended) {
            await wake.promise;
          }
          const event = log.events.at(sent);
          if (event === undefined) {
            response.close();
            return;
          }
          sent += 1;
          response.enqueue(event);
        },
      }),
      HELD_TEST_STREAM_BINDING,
    );
  };
  // A served stream reads ahead of its page, so what a page read is counted
  // where the page reads: it asks for more once it applied the last event.
  const stream = () => {
    const page = waitingAt.push(null) - 1;
    const { body, headers } = served();
    const frames = framesOf(body ?? panic("The log was served no body"));
    let read = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull: async (reading) => {
            waitingAt[page] = read;
            const { done, value } = await frames.read();
            waitingAt[page] = null;
            if (done) {
              reading.close();
              return;
            }
            if (decoder.decode(value) !== SSE_HEARTBEAT_FRAME) {
              read += 1;
            }
            reading.enqueue(value);
          },
          cancel: async (reason) => {
            await frames.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      ),
      { headers },
    );
  };
  return {
    fetch: Object.assign(
      async (...[input, init]: Parameters<typeof fetch>) => {
        await nextMacrotask();
        const path = pathOf(input);
        if (path.endsWith("/answer")) {
          const answer =
            input instanceof Request
              ? input
              : new Request(input.toString(), init);
          answers.push({ path, body: await answer.json() });
          return Response.json({ outcome: { type: "answered" } });
        }
        return init?.method === "POST" || path.endsWith("/join")
          ? stream()
          : Response.json({ type: "running", turnId: TURN_ID, runId: RUN_ID });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
    write: (chunk: PublicStreamChunk) => {
      log.events.push(
        encoder.encode(
          `id: ${String(log.events.length + 1)}\ndata: ${JSON.stringify(chunk)}\n\n`,
        ),
      );
      changed();
    },
    end: () => {
      log.ended = true;
      changed();
    },
    answers,
    /** Whether `opened` pages follow the log and have read all of it. */
    isReadBy: (opened: number) =>
      waitingAt.length === opened &&
      waitingAt.every((read) => read === log.events.length),
  };
};

const openPage = async (
  activeTurnId: typeof TURN_ID | null,
  initialMessages: UIMessage[],
) => {
  const { createChatRuntime } = await loadWebChat();
  const errors: Error[] = [];
  const runtime = createChatRuntime({
    activeTurnId,
    approvalCeiling: {
      read: () => undefined,
      subscribe: () => () => undefined,
    },
    context: { getRunTarget: () => CHAT_CLOUD_RUN_TARGET },
    initialMessages,
    key: { scope: "global", threadId: THREAD_ID },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => undefined,
    // While a turn streams, the page publishes what it read at an interval;
    // here on the next task, so a test does not wait the interval out.
    scheduleEmit: (publish) => {
      const emit = setImmediate(publish);
      return () => {
        clearImmediate(emit);
      };
    },
  });
  return {
    close: runtime.subscribe(() => undefined),
    errors,
    isReading: () => runtime.getSnapshot().isLoading,
    /** The answer as shown; one without a part yet shows nothing. */
    answer: () =>
      runtime
        .getSnapshot()
        .messages.filter(
          ({ role, parts }) => role === "assistant" && parts.length > 0,
        )
        .map(({ id, parts, metadata }) => ({
          id,
          parts,
          requests: chatLocalRunRequestsOf(metadata),
        })),
    runtime,
  };
};

export type Page = Awaited<ReturnType<typeof openPage>>;

/** The page that sent the message and stayed open. */
export const openPageThatStays = async () => {
  const page = await openPage(null, []);
  const { sendThreadChatMessage } = await loadWebChat();
  const sent = sendThreadChatMessage(page.runtime, {
    content: "Is the lease ready?",
    id: QUESTION.id,
  });
  return { page, sent };
};

/** The page of a thread's messages, as the store holds them. */
export const pageOf = (
  activeTurnId: typeof TURN_ID | null,
  stored: readonly PersistableChatMessage[],
) =>
  ({
    activeTurnId,
    activeTurnApprovals: null,
    messages: stored.map((message) =>
      clientMessageFromPageRow(
        {
          id: message.id,
          role: message.role,
          content: chatMessageContentFromMessage(message),
          createdAt: new Date(0),
          revision: 0,
        },
        new Map(),
      ),
    ),
    olderCursor: null,
    writers: "owner",
    usedAnonymization: false,
    lastActivityAt: null,
  }) satisfies ChatMessagePage;

/**
 * A page loaded now, on a thread whose stored messages are `stored`, while
 * the turn runs or, without one, after it ended.
 */
export const loadPage = async (
  stored: readonly PersistableChatMessage[],
  runningTurnId: typeof TURN_ID | null = TURN_ID,
) => {
  const { activeTurnId, messages } = await reloadFromServedChatPage(
    asTestRaw<ChatMessagePage>(
      await Response.json(pageOf(runningTurnId, stored)).json(),
    ),
  );
  return await openPage(activeTurnId, messages);
};

/** Far more tasks than any page needs to read the log. */
const READ_TASKS = 2000;
export const waitUntil = async (reached: () => boolean) => {
  for (let task = 0; task < READ_TASKS && !reached(); task += 1) {
    await nextMacrotask();
  }
  expect(reached()).toBe(true);
};

/** Far longer than a page takes to apply and show what it read. */
const SETTLE_MS = 5000;
/**
 * `read` once it equals `expected`: a page applies an event some tasks after
 * it read it. One that shows something else keeps showing it, and fails here.
 */
export const expectToSettleOn = async (
  read: () => unknown,
  expected: () => unknown,
) => {
  const deadline = performance.now() + SETTLE_MS;
  while (!Bun.deepEquals(read(), expected()) && performance.now() < deadline) {
    await nextMacrotask();
  }
  expect(read()).toEqual(expected());
};
