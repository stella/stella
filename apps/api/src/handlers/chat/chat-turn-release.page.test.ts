import type { UIMessage } from "@tanstack/ai-client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  HARNESS_QUESTION_TOOL,
  type HarnessEvent,
  harnessSessionId,
} from "@stll/agent-engine";
import { chatLocalRunRequestsOf } from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";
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
import { reloadFromServedChatPage } from "@/api/tests/helpers/chat-live-view";
import { loadWebChat } from "@/api/tests/helpers/chat-web-client";
import {
  harnessChunks,
  REQUEST_ID,
} from "@/api/tests/helpers/fake-local-computer";
import {
  adoptedAnswer,
  releasedAnswer,
} from "@/api/tests/helpers/local-turn-answer";
import { installTestFetch } from "@/api/tests/helpers/test-fetch";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// The web app's own chat runtime follows a local turn that one task releases
// and another adopts. A page loaded on the way starts from the answer the
// store holds and reads the turn's log from its start; it shows what a page
// that stayed open shows.

const THREAD_ID = "018f0000-0000-7000-8000-0000000000aa";
const TURN_ID = toSafeId<"chatTurn">("018f0000-0000-7000-8000-0000000000ab");
const QUESTION = toPersistableChatMessage({
  id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000ac"),
  role: "user",
  parts: [{ type: "text", content: "Is the lease ready?" }],
});
const RUN_ID = "018f0000-0000-7000-8000-0000000000ad";

const command = {
  id: "item_7",
  name: CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution,
  input: { command: "bun test" },
};
const question = {
  id: "item_9",
  name: HARNESS_QUESTION_TOOL,
  input: { questions: ["Which law governs the lease?"] },
};

const said = (delta: string): HarnessEvent => ({
  type: "text.delta",
  messageId: "answer",
  delta,
});
const commandDone: HarnessEvent = {
  type: "tool.completed",
  toolCall: command,
  result: { content: "12 pass", status: "succeeded" },
};

const TURNS: { turn: string; words: string[]; events: HarnessEvent[] }[] = [
  {
    turn: "text on both sides of a call",
    words: ["Running the tests. ", "All tests pass."],
    events: [
      said("Running the tests. "),
      { type: "tool.started", toolCall: command },
      commandDone,
      said("All tests pass."),
    ],
  },
  {
    turn: "one text around a notice",
    words: ["The lease ends in 2027."],
    events: [
      said("The lease"),
      said(" ends"),
      { type: "notice", notice: { kind: "config_warning" } },
      said(" in 2027."),
    ],
  },
  {
    turn: "a command the member approves",
    words: ["Running the tests. ", "All tests pass."],
    events: [
      said("Running the tests. "),
      { type: "tool.started", toolCall: command },
      {
        type: "approval.requested",
        request: {
          requestId: REQUEST_ID,
          kind: "command",
          toolCall: command,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: null,
          options: [{ id: "accept", decision: "approve" }],
        },
      },
      { type: "interaction.resolved", requestId: REQUEST_ID },
      commandDone,
      said("All tests pass."),
    ],
  },
  {
    turn: "a question the member answers",
    words: ["Before drafting: ", "Czech law governs."],
    events: [
      said("Before drafting: "),
      {
        type: "question.requested",
        request: {
          requestId: REQUEST_ID,
          toolCall: question,
          questions: [],
          answerWith: "response",
        },
      },
      { type: "interaction.resolved", requestId: REQUEST_ID },
      {
        type: "tool.completed",
        toolCall: question,
        result: { content: "Czech", status: "succeeded" },
      },
      said("Czech law governs."),
    ],
  },
];

const turnChunks = async ({ words, events }: (typeof TURNS)[number]) =>
  await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-page"),
      continuation: { type: "fresh" },
    },
    ...events,
    { type: "text.completed", messageId: "answer", text: words.join("") },
    { type: "turn.completed", usage: null, boundary: null },
  ]);

type HandedOverTurn = {
  /** What the turn's log holds, of the released read and of the adopter. */
  log: PublicStreamChunk[];
  /** How much of the log the released read wrote. */
  released: number;
  /** The answer the store holds from the release on. */
  answer: PersistableChatMessage;
};

/** The turn, handed over once at each point where a task can release it. */
const handedOverTurns = async (turn: (typeof TURNS)[number]) => {
  const chunks = await turnChunks(turn);
  const turns = new Map<number, HandedOverTurn>();
  for (let cut = 1; cut < chunks.length; cut += 1) {
    const { answer, emitted, readSeq } = await releasedAnswer(chunks, cut);
    if (!turns.has(emitted.length)) {
      const adopted = await adoptedAnswer({
        chunks,
        readSeq,
        released: answer,
      });
      turns.set(emitted.length, {
        log: [...emitted, ...adopted.emitted],
        released: emitted.length,
        answer,
      });
    }
  }
  return [...turns.values()];
};

/**
 * The turn's log, as the send and the join routes deliver it to a page: an
 * event each time the page reads on, which it does once it applied the last.
 */
const serveLog = () => {
  const encoder = new TextEncoder();
  const log: { events: Uint8Array[]; ended: boolean } = {
    events: [],
    ended: false,
  };
  let wake = Promise.withResolvers<undefined>();
  const changed = () => {
    wake.resolve(undefined);
    wake = Promise.withResolvers<undefined>();
  };
  let pages = 0;
  /** The pages that read every event and wait for the next. */
  let waiting = 0;
  const stream = () => {
    pages += 1;
    let read = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull: async (page) => {
            while (read === log.events.length && !log.ended) {
              waiting += 1;
              await wake.promise;
              waiting -= 1;
            }
            const event = log.events.at(read);
            if (event === undefined) {
              page.close();
              return;
            }
            read += 1;
            page.enqueue(event);
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };
  return {
    fetch: Object.assign(
      async (...[input, init]: Parameters<typeof fetch>) => {
        await nextMacrotask();
        const url = input instanceof Request ? input.url : String(input);
        return init?.method === "POST" || url.includes("/join")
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
    /** Whether `opened` pages follow the log and have read all of it. */
    isReadBy: (opened: number) => pages === opened && waiting === opened,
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
    context: undefined,
    initialMessages,
    key: { scope: "global", threadId: THREAD_ID },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => undefined,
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

type Page = Awaited<ReturnType<typeof openPage>>;

/** The page that sent the message and stayed open. */
const openPageThatStays = async () => {
  const page = await openPage(null, []);
  const { sendThreadChatMessage } = await loadWebChat();
  const sent = sendThreadChatMessage(page.runtime, {
    content: "Is the lease ready?",
    id: QUESTION.id,
  });
  return { page, sent };
};

/** A page loaded now, on a thread whose stored messages are `stored`. */
const loadPage = async (stored: readonly PersistableChatMessage[]) => {
  const served = {
    activeTurnId: TURN_ID,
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
  } satisfies ChatMessagePage;
  const { activeTurnId, messages } = await reloadFromServedChatPage(
    asTestRaw<ChatMessagePage>(await Response.json(served).json()),
  );
  return await openPage(activeTurnId, messages);
};

/** Far more tasks than any page needs to read the log. */
const READ_TASKS = 2000;
const waitUntil = async (reached: () => boolean) => {
  for (let task = 0; task < READ_TASKS && !reached(); task += 1) {
    await nextMacrotask();
  }
  expect(reached()).toBe(true);
};

let installed: ReturnType<typeof installTestFetch> | undefined;

beforeEach(async () => {
  (await loadWebChat()).resetChatRequestStateForTests();
});
afterEach(() => {
  installed?.restore();
  installed = undefined;
});

describe("a page loaded while a handed-over turn runs", () => {
  test.each(TURNS)(
    "shows what a page that stayed open shows: $turn",
    async (turn) => {
      for (const { log, released, answer } of await handedOverTurns(turn)) {
        const server = serveLog();
        installed = installTestFetch(server.fetch);
        const { page: stayed, sent } = await openPageThatStays();
        const loaded: { at: string; page: Page }[] = [];
        for (const [read, chunk] of log.entries()) {
          server.write(chunk);
          const at = `released after ${String(released)}, loaded after ${String(read + 1)}`;
          if (read + 1 <= released) {
            loaded.push({ at, page: await loadPage([QUESTION]) });
          }
          if (read + 1 >= released && read + 1 < log.length) {
            loaded.push({
              at: `${at}, from the released answer`,
              page: await loadPage([QUESTION, answer]),
            });
          }
          await waitUntil(() => server.isReadBy(loaded.length + 1));
          for (const { at: moment, page } of loaded) {
            expect({ moment, read, answer: page.answer() }).toEqual({
              moment,
              read,
              answer: stayed.answer(),
            });
          }
        }
        server.end();
        await sent;
        await waitUntil(() => loaded.every(({ page }) => !page.isReading()));
        const words = stayed
          .answer()
          .flatMap(({ parts }) => parts)
          .flatMap((part) => (part.type === "text" ? [part.content] : []));
        expect(words).toEqual(turn.words);
        for (const { at, page } of [
          { at: "stayed", page: stayed },
          ...loaded,
        ]) {
          expect({ at, answer: page.answer(), errors: page.errors }).toEqual({
            at,
            answer: stayed.answer(),
            errors: [],
          });
          page.close();
        }
        installed.restore();
      }
    },
  );
});
