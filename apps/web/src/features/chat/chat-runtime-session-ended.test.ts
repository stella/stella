import type { UIMessage } from "@tanstack/ai-client";
import { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { isChatClientRequestActive } from "@/components/chat/chat-ui-tools";
import { isChatTurnGenerating } from "@/components/chat/chat-user-actions";
import {
  createChatRuntime,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
import {
  __resetChatRequestStateForTests,
  acquireChatRuntime,
} from "@/features/chat/chat-runtime-registry";
import { CHAT_SURFACE_PRESENCE } from "@/features/chat/chat-surface-presence";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import {
  activeOrganizationId,
  buildThreadData,
} from "@/features/chat/member-wait-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { chatRefusal } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

// The session behind a chat page ends while an answer streams: it is revoked
// from another device, or it expires while the laptop sleeps. The page learns
// it when its connection drops and the reconnect is refused. It must stop at
// that first refusal, keep everything it already showed, and say the session
// ended (sign in again), not report a failed send or missing permissions.

const THREAD_ID = toChatThreadId("thread-session-ended");
const TURN_ID = toSafeId<"chatTurn">("018f0000-0000-7000-8000-0000000000e1");
const NEXT_TURN_ID = toSafeId<"chatTurn">(
  "018f0000-0000-7000-8000-0000000000e3",
);
const RUN_ID = "run-session-ended";
const ANSWER_ID = "answer-session-ended";
const USER_TEXT = "Summarise the lease";
const PARTIAL_ANSWER = "The lease runs";
const encoder = new TextEncoder();

/** What the server refuses a reconnect with once the session is gone, and
 *  for contrast, once the session lives but has lost access. */
const REFUSALS = [
  { status: 401, body: { message: "Unauthorized" } },
  { status: 403, body: { message: "Forbidden" } },
  {
    status: 403,
    body: {
      code: ORGANIZATION_SIGN_IN_REQUIRED_CODE,
      message: "Organization sign-in required",
    },
  },
] as const;

const answerEvents = [
  { type: "RUN_STARTED", runId: RUN_ID, threadId: THREAD_ID },
  { type: "TEXT_MESSAGE_START", messageId: ANSWER_ID, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: "The lease" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: ANSWER_ID, delta: " runs" },
];

/** A durable answer stream (each event carries its run-log offset) whose
 *  connection drops before the run finishes. */
const droppedAnswerStream = (headers: Record<string, string> = {}) => {
  let position = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const event = answerEvents.at(position);
        if (event === undefined) {
          controller.error(new TypeError("Connection dropped"));
          return;
        }
        controller.enqueue(
          encoder.encode(
            `id: ${position + 1}\ndata: ${JSON.stringify(event)}\n\n`,
          ),
        );
        position += 1;
      },
    }),
    { headers: { "Content-Type": "text/event-stream", ...headers } },
  );
};

type Server = {
  /** Every request the page sent, as `METHOD action`, in order. */
  log: string[];
  /** The member signs in again: the next send is answered in full. */
  signIn: () => void;
};

const NEXT_RUN_ID = "run-after-sign-in";
const NEXT_ANSWER = "Twelve months";

/** A whole answer to a send made after signing in again. */
const finishedAnswerStream = () =>
  new Response(
    [
      { type: "RUN_STARTED", runId: NEXT_RUN_ID, threadId: THREAD_ID },
      { type: "TEXT_MESSAGE_START", messageId: "next", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "next", delta: NEXT_ANSWER },
      { type: "TEXT_MESSAGE_END", messageId: "next" },
      { type: "RUN_FINISHED", runId: NEXT_RUN_ID, threadId: THREAD_ID },
    ]
      .map(
        (event, index) =>
          `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    {
      headers: {
        "Content-Type": "text/event-stream",
        [CHAT_RESPONSE_HEADER.turnId]: NEXT_TURN_ID,
      },
    },
  );

const requestAction = (input: RequestInfo | URL): string => {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname.split("/").at(-1) ?? "";
};

/**
 * The API once the session has ended mid-answer. `firstAnswer` serves the
 * stream the page opened while it was still signed in; every later request
 * is refused with `refusal`, as the auth layer refuses a session it no longer
 * knows.
 */
const installServer = ({
  firstAnswer,
  refusal,
}: {
  firstAnswer: "join" | "send";
  refusal: (typeof REFUSALS)[number];
}): Server => {
  let signedIn = false;
  const server: Server = {
    log: [],
    signIn: () => {
      signedIn = true;
    },
  };
  let served = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      const action = requestAction(input);
      server.log.push(`${init?.method ?? "GET"} ${action}`);
      if (!served && firstAnswer === "send" && action === "chat") {
        served = true;
        return droppedAnswerStream({ [CHAT_RESPONSE_HEADER.turnId]: TURN_ID });
      }
      if (!served && firstAnswer === "join") {
        if (action === "resume") {
          return Response.json({
            type: "running",
            turnId: TURN_ID,
            runId: RUN_ID,
          });
        }
        if (action === "join") {
          served = true;
          return droppedAnswerStream();
        }
      }
      if (signedIn && action === "chat") {
        return finishedAnswerStream();
      }
      return Response.json(refusal.body, { status: refusal.status });
    },
    { preconnect: () => undefined },
  );
  return server;
};

type Page = { errors: Error[]; reloads: () => number; runtime: ChatRuntime };

const openPage = ({
  activeTurnId,
  initialMessages,
}: {
  activeTurnId: typeof TURN_ID | null;
  initialMessages: PersistedChatMessage[];
}): Page => {
  const errors: Error[] = [];
  let reloads = 0;
  const runtime = createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId,
    context: CLOUD_CHAT_SURFACE,
    initialMessages,
    key: { scope: "global", threadId: THREAD_ID },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => {
      reloads += 1;
    },
  });
  return { errors, reloads: () => reloads, runtime };
};

type Settled = (snapshot: ReturnType<ChatRuntime["getSnapshot"]>) => boolean;

/** The page has stopped working on its request. A refused reconnect always
 *  gets it there. */
const requestStopped: Settled = (snapshot) =>
  !snapshot.isLoading && !snapshot.reconnecting && snapshot.error !== undefined;

/**
 * The send has stopped and its session has ended the run it followed. A
 * failed send queues the end of its run behind the chunks it received, so
 * the session can end the run just after the request stops.
 */
const sendStopped: Settled = (snapshot) =>
  requestStopped(snapshot) && !snapshot.sessionGenerating;

/** Resolves once `settled` holds: the change that ends it reaches the
 *  runtime's subscribers at once. */
const settle = async (runtime: ChatRuntime, settled: Settled) => {
  const stopped = () => settled(runtime.getSnapshot());
  if (stopped()) {
    return;
  }
  const done = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (stopped()) {
      done.resolve(undefined);
    }
  });
  try {
    await done.promise;
  } finally {
    unsubscribe();
  }
};

const textOf = (messages: readonly UIMessage[], role: UIMessage["role"]) =>
  messages
    .filter((message) => message.role === role)
    .flatMap(({ parts }) =>
      parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
    )
    .join("");

const previousFetch = globalThis.fetch;

describe("a chat page whose session ends while an answer streams", () => {
  beforeEach(() => {
    __resetChatRequestStateForTests();
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  test.each([
    "send",
    "resume",
    "join",
    "interrupted",
    "other turn",
    "other visitor",
  ])(
    "a page change at %s keeps the partial answer and a fresh read resumes the same turn",
    async (step) => {
      const client = new QueryClient();
      const log: string[] = [];
      let back = false;
      let dropped = false;
      let refused = false;
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const action = requestAction(input);
          log.push(`${init?.method ?? "GET"} ${action}`);
          if (back && step === "interrupted") {
            return Response.json({ message: "Forbidden" }, { status: 403 });
          }
          if (step === "send" && !dropped && action === "chat") {
            dropped = true;
            return droppedAnswerStream({
              [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
            });
          }
          if (
            dropped &&
            !back &&
            (step !== "join" || action === "join" || refused)
          ) {
            if (refused) {
              return Response.json({ message: "Forbidden" }, { status: 403 });
            }
            refused = true;
            return Response.json(
              {
                code: PAGE_MEMBER_CHANGED_CODE,
                message:
                  "Another organization or account is now open in this browser. Open this page's organization again, or reload the page.",
              },
              {
                status: 412,
                headers: {
                  [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE_READ,
                },
              },
            );
          }
          if (action === "resume") {
            return Response.json({
              type: "running",
              turnId: TURN_ID,
              runId: RUN_ID,
            });
          }
          if (action !== "join") {
            return Response.json(
              { message: "Unexpected request" },
              { status: 403 },
            );
          }
          if (!dropped) {
            dropped = true;
            return droppedAnswerStream();
          }
          return new Response(
            [
              ...answerEvents,
              {
                type: "TEXT_MESSAGE_CONTENT",
                messageId: ANSWER_ID,
                delta: " for a year.",
              },
              { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID },
              { type: "RUN_FINISHED", runId: RUN_ID, threadId: THREAD_ID },
            ]
              .map(
                (event, index) =>
                  `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
        { preconnect: () => undefined },
      );
      const read = () =>
        buildThreadData({
          activeTurnId: TURN_ID,
          messages: [
            {
              id: "question",
              role: "user",
              parts: [{ type: "text", content: USER_TEXT }],
            },
          ],
        });
      const open = (data: ReturnType<typeof read>, visitor = client) =>
        acquireChatRuntime({
          activeOrganizationId,
          queryClient: visitor,
          data,
          context: CLOUD_CHAT_SURFACE,
          key: { scope: "global", threadId: THREAD_ID },
          presence: CHAT_SURFACE_PRESENCE.shown,
        });
      const original = step === "send" ? buildThreadData() : read();
      const runtime = open(original);
      const alreadyReading = read();
      const leave = runtime.subscribe(() => undefined);
      try {
        const sent =
          step === "send"
            ? Result.tryPromise(
                async () =>
                  await sendThreadChatMessage(runtime, {
                    content: USER_TEXT,
                    id: toSafeId<"chatMessage">(
                      "018f0000-0000-7000-8000-0000000000e2",
                    ),
                  }),
              )
            : undefined;
        await settle(runtime, sendStopped);
        await sent;
        expect(chatRefusal(runtime.getSnapshot().error)).toMatchObject({
          status: 412,
          code: PAGE_MEMBER_CHANGED_CODE,
        });
        expect(textOf(runtime.getSnapshot().messages, "assistant")).toBe(
          PARTIAL_ANSWER,
        );
        expect(open(original)).toBe(runtime);
        expect(open(alreadyReading)).toBe(runtime);
        expect(log).toEqual(
          step === "send"
            ? ["POST chat", "GET resume"]
            : [
                "GET resume",
                "GET resume",
                "GET join",
                "GET resume",
                ...(step === "join" ? ["GET join"] : []),
              ],
        );
      } finally {
        leave();
      }
      back = true;
      const visitor = step === "other visitor" ? new QueryClient() : client;
      const data = read();
      const returned = open(
        step === "other turn" ? { ...data, activeTurnId: NEXT_TURN_ID } : data,
        visitor,
      );
      expect(returned).not.toBe(runtime);
      if (step === "other turn" || step === "other visitor") {
        expect(textOf(returned.getSnapshot().messages, "assistant")).toBe("");
        visitor.clear();
        return;
      }
      const shown = () => textOf(returned.getSnapshot().messages, "assistant");
      const during = [shown()];
      const close = returned.subscribe(() => {
        during.push(shown());
      });
      try {
        if (step === "interrupted") {
          await settle(returned, requestStopped);
          expect(chatRefusal(returned.getSnapshot().error)?.status).toBe(403);
          expect(shown()).toBe(PARTIAL_ANSWER);
          return;
        }
        await settle(
          returned,
          (s) =>
            !s.isLoading &&
            !s.reconnecting &&
            textOf(s.messages, "assistant").endsWith("for a year."),
        );
        expect(textOf(returned.getSnapshot().messages, "assistant")).toBe(
          `${PARTIAL_ANSWER} for a year.`,
        );
        expect(textOf(returned.getSnapshot().messages, "user")).toBe(USER_TEXT);
        for (const text of during) {
          expect(text.startsWith(PARTIAL_ANSWER)).toBe(true);
          expect(`${PARTIAL_ANSWER} for a year.`.startsWith(text)).toBe(true);
        }
        expect(log.slice(-3)).toEqual(["GET resume", "GET resume", "GET join"]);
        expect(log.filter((request) => request.startsWith("POST"))).toEqual(
          step === "send" ? ["POST chat"] : [],
        );
      } finally {
        close();
        client.clear();
      }
    },
  );

  for (const refusal of REFUSALS) {
    test(`a ${refusal.status} ${refusal.body.message} reconnect after a dropped send stops at once and keeps the transcript`, async () => {
      const server = installServer({ firstAnswer: "send", refusal });
      const page = openPage({ activeTurnId: null, initialMessages: [] });
      const unsubscribe = page.runtime.subscribe(() => undefined);
      try {
        const sent = Result.tryPromise(
          async () =>
            await sendThreadChatMessage(page.runtime, {
              content: USER_TEXT,
              id: toSafeId<"chatMessage">(
                "018f0000-0000-7000-8000-0000000000e2",
              ),
            }),
        );
        await settle(page.runtime, sendStopped);
        await sent;
        const snapshot = page.runtime.getSnapshot();

        // One send, then exactly one reconnect probe that was refused.
        expect(server.log).toEqual(["POST chat", "GET resume"]);
        expect(page.reloads()).toBe(0);
        // What the page already showed stays: the question and the part of
        // the answer that arrived before the connection dropped.
        expect(textOf(snapshot.messages, "user")).toBe(USER_TEXT);
        expect(textOf(snapshot.messages, "assistant")).toBe(PARTIAL_ANSWER);
        // The refusal reaches the page as the server's answer, so an ended
        // session reads as "sign in again" and lost access as forbidden.
        expect(chatRefusal(snapshot.error)?.status).toBe(refusal.status);
      } finally {
        unsubscribe();
      }
    });

    test(`a ${refusal.status} ${refusal.body.message} reconnect while rejoining a running turn stops at once and keeps the transcript`, async () => {
      const server = installServer({ firstAnswer: "join", refusal });
      const page = openPage({
        activeTurnId: TURN_ID,
        initialMessages: [
          {
            id: "question",
            role: "user",
            parts: [{ type: "text", content: USER_TEXT }],
          },
        ],
      });
      const unsubscribe = page.runtime.subscribe(() => undefined);
      try {
        await settle(page.runtime, requestStopped);
        const snapshot = page.runtime.getSnapshot();
        // The session ends the run it followed as the request stops, so the
        // page shows no turn running.
        expect(snapshot.sessionGenerating).toBe(false);

        // The loader's probe, the join's own probe and the join, then one
        // refused reconnect probe.
        expect(server.log).toEqual([
          "GET resume",
          "GET resume",
          "GET join",
          "GET resume",
        ]);
        expect(page.reloads()).toBe(0);
        expect(textOf(snapshot.messages, "user")).toBe(USER_TEXT);
        expect(textOf(snapshot.messages, "assistant")).toBe(PARTIAL_ANSWER);
        expect(chatRefusal(snapshot.error)?.status).toBe(refusal.status);
      } finally {
        unsubscribe();
      }
    });

    test(`after a ${refusal.status} ${refusal.body.message} reconnect while rejoining, the next answer ends its turn`, async () => {
      const server = installServer({ firstAnswer: "join", refusal });
      const page = openPage({
        activeTurnId: TURN_ID,
        initialMessages: [
          {
            id: "question",
            role: "user",
            parts: [{ type: "text", content: USER_TEXT }],
          },
        ],
      });
      const unsubscribe = page.runtime.subscribe(() => undefined);
      try {
        await settle(page.runtime, requestStopped);
        server.signIn();
        await sendThreadChatMessage(page.runtime, {
          content: "How long is the term?",
          id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e4"),
        });
        const snapshot = page.runtime.getSnapshot();

        expect(textOf(snapshot.messages, "assistant")).toEndWith(NEXT_ANSWER);
        // What the composer and the Stop button read: the turn is over, so a
        // new message is sent rather than held behind it.
        expect(
          isChatTurnGenerating({
            hasError: snapshot.error !== undefined,
            messages: snapshot.messages,
            requestActive:
              snapshot.reconnecting ||
              isChatClientRequestActive(snapshot.status),
            sessionGenerating: snapshot.sessionGenerating,
            stopStatus: snapshot.stop.status,
          }),
        ).toBe(false);
      } finally {
        unsubscribe();
      }
    });
  }

  test("the text that arrived before a dropped send shows no later than the stop", async () => {
    installServer({ firstAnswer: "send", refusal: REFUSALS[0] });
    // Every chunk outlasts the client's processing budget, so it hands the
    // rest of the stream to the next host turn after each one.
    const now = Object.getOwnPropertyDescriptor(performance, "now");
    let clock = 0;
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => (clock += 10),
    });
    const page = openPage({ activeTurnId: null, initialMessages: [] });
    // The answer as each subscriber saw it when the page first showed the
    // send as stopped.
    const shownAtStop: string[] = [];
    const unsubscribe = page.runtime.subscribe(() => {
      const snapshot = page.runtime.getSnapshot();
      if (
        shownAtStop.length === 0 &&
        snapshot.turnsStarted > 0 &&
        !snapshot.isLoading
      ) {
        shownAtStop.push(textOf(snapshot.messages, "assistant"));
      }
    });
    try {
      await Result.tryPromise(
        async () =>
          await sendThreadChatMessage(page.runtime, {
            content: USER_TEXT,
            id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e5"),
          }),
      );
      await settle(page.runtime, sendStopped);

      expect(shownAtStop).toEqual([PARTIAL_ANSWER]);
    } finally {
      unsubscribe();
      if (now !== undefined) {
        Object.defineProperty(performance, "now", now);
      }
    }
  });
});
