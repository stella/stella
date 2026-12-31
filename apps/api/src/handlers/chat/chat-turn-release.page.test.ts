import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  HARNESS_QUESTION_TOOL,
  type HarnessEvent,
  harnessSessionId,
} from "@stll/agent-engine";
import type { ChatLocalRunQuestion } from "@stll/api-contract/chat-local-run-question";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_STEERING } from "@stll/api-contract/chat-send-intent";
import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARING,
} from "@stll/api-contract/chat-thread-shares";
import { nextMacrotask } from "@stll/concurrency/event-loop";

import type { ChatMessagePage } from "@/api/handlers/chat/message-page";
import type getMessages from "@/api/handlers/chat/messages/list";
import { EMPTY_CHAT_THREAD_ATTACHED_FILES } from "@/api/handlers/chat/threads/list-context";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { reloadFromServedChatPage } from "@/api/tests/helpers/chat-live-view";
import {
  expectToSettleOn,
  loadPage,
  openPageThatStays,
  type Page,
  pageOf,
  pathOf,
  QUESTION,
  serveLog,
  THREAD_ID,
  TURN_ID,
  waitUntil,
} from "@/api/tests/helpers/chat-log-page";
import {
  createWebChatClient,
  inWebRequest,
  loadWebChat,
} from "@/api/tests/helpers/chat-web-client";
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
// that stayed open shows. When the turn ended before the page could read its
// log, the page reads the thread again and shows the end the store holds.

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
const LAW_QUESTION = {
  id: "law",
  header: "Governing law",
  prompt: "Which law governs the lease?",
  options: [
    { label: "Czech", description: "" },
    { label: "Slovak", description: "" },
  ],
  allowsFreeText: false,
  multiSelect: false,
  secret: false,
} as const satisfies ChatLocalRunQuestion;

const said = (delta: string, messageId = "answer"): HarnessEvent => ({
  type: "text.delta",
  messageId,
  delta,
});
const commandDone: HarnessEvent = {
  type: "tool.completed",
  toolCall: command,
  result: { content: "12 pass", status: "succeeded" },
};

type LocalTurn = { turn: string; words: string[]; events: HarnessEvent[] };

const QUESTION_TURN: LocalTurn = {
  turn: "a question the member answers",
  words: ["Before drafting: ", "Czech law governs."],
  events: [
    said("Before drafting: "),
    {
      type: "question.requested",
      request: {
        requestId: REQUEST_ID,
        toolCall: question,
        questions: [LAW_QUESTION],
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
};

const TURNS: LocalTurn[] = [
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
    turn: "two messages in a row",
    words: ["The lease ends in 2027.\n\nIt renews each year."],
    events: [
      said("The lease ends"),
      said(" in 2027.\n"),
      said("\nIt renews", "second"),
      said(" each year.", "second"),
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
  QUESTION_TURN,
];

const turnChunks = async ({ events }: LocalTurn) =>
  await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-page"),
      continuation: { type: "fresh" },
    },
    ...events,
    { type: "turn.completed", usage: null, boundary: null },
  ]);

type HandedOverTurn = {
  /** What the turn's log holds, of the released read and of the adopter. */
  log: PublicStreamChunk[];
  /** How much of the log the released read wrote. */
  released: number;
  /** The answer the store holds from the release on. */
  answer: PersistableChatMessage;
  /** The answer the store holds once the turn ended. */
  ended: PersistableChatMessage;
};

/** The turn, handed over once at each point where a task can release it. */
const handedOverTurns = async (turn: LocalTurn) => {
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
        ended: adopted.stored.responseMessage,
      });
    }
  }
  return [...turns.values()];
};

/** What the API answers a read of a thread with, as its handler returns it. */
type ThreadRead = Extract<
  Awaited<ReturnType<typeof getMessages.handler>>,
  { threadExists: boolean }
>;

/** The read of a thread that runs on the member's computer. */
const threadReadOf = (
  { writers: _writers, ...page }: ChatMessagePage,
  threadRevision: string,
) =>
  ({
    ...page,
    access: {
      type: CHAT_THREAD_ACCESS_TYPE.owner,
      sharing: CHAT_THREAD_SHARING.private,
    },
    activeSkill: null,
    activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
    attachedFiles: EMPTY_CHAT_THREAD_ATTACHED_FILES,
    authorship: { type: "owner" },
    context: { source: "harness", reported: null },
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    model: null,
    reasoningEffort: null,
    runTarget: {
      kind: CHAT_RUN_TARGET_KIND.local,
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    },
    runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
    threadExists: true,
    threadRevision,
    webSearchAvailable: false,
    webSearchEnabled: false,
  }) satisfies ThreadRead;

/**
 * The API of a thread whose handed-over turn ends once the page has read the
 * thread: the turn's log is gone when the page asks for it.
 */
const serveEndingTurn = ({ answer, ended }: HandedOverTurn) => {
  let hasEnded = false;
  let open = 0;
  const listeners = new Set<() => void>();
  const respond = (path: string) => {
    if (path.endsWith("/resume")) {
      hasEnded = true;
      return Response.json({ type: "transcript", turnId: TURN_ID });
    }
    return path.endsWith("/messages")
      ? Response.json(
          hasEnded
            ? threadReadOf(pageOf(null, [QUESTION, ended]), "ended")
            : threadReadOf(pageOf(TURN_ID, [QUESTION, answer]), "running"),
        )
      : Response.json({ message: "Not found" }, { status: 404 });
  };
  const count = (change: number) => {
    open += change;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        count(1);
        await nextMacrotask();
        const response = respond(pathOf(input));
        count(-1);
        return response;
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
    inFlight: () => open,
    subscribeInFlight: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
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
            await expectToSettleOn(
              () => ({ moment, read, answer: page.answer() }),
              () => ({ moment, read, answer: stayed.answer() }),
            );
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

  test("takes the member's answer to the question the turn waits on", async () => {
    const waits = (await handedOverTurns(QUESTION_TURN)).filter(({ answer }) =>
      answer.parts.some(
        (part) => part.type === "tool-call" && part.state === "input-complete",
      ),
    );
    expect(waits.length).toBeGreaterThan(0);
    for (const { log, released, answer } of waits) {
      const server = serveLog();
      installed = installTestFetch(server.fetch);
      for (const chunk of log.slice(0, released)) {
        server.write(chunk);
      }
      const page = await loadPage([QUESTION, answer]);
      await waitUntil(() => server.isReadBy(1));

      const given = { [LAW_QUESTION.id]: ["Czech"] };
      await inWebRequest(async () => {
        expect(
          await page.runtime.answerLocalRunQuestion(REQUEST_ID, given),
        ).toBe("sent");
      });
      expect(server.answers).toEqual([
        {
          path: expect.stringContaining(
            `/turns/${TURN_ID}/requests/${REQUEST_ID}/answer`,
          ),
          body: { answer: { type: "question", answers: given } },
        },
      ]);

      for (const chunk of log.slice(released)) {
        server.write(chunk);
      }
      server.end();
      await waitUntil(() => !page.isReading());
      expect(page.errors).toEqual([]);
      const [shown] = page.answer();
      expect(
        shown?.parts.flatMap((part) =>
          part.type === "text" ? [part.content] : [],
        ),
      ).toEqual(QUESTION_TURN.words);
      expect(shown?.requests.map(({ status }) => status)).toEqual(["resolved"]);
      page.close();
      installed.restore();
    }
  });
});

describe("a page loaded just before a handed-over turn ends", () => {
  test.each(TURNS)("shows the end the store holds: $turn", async (turn) => {
    for (const handedOver of await handedOverTurns(turn)) {
      const server = serveEndingTurn(handedOver);
      installed = installTestFetch(server.fetch);
      const client = await createWebChatClient({
        explainBusy: async () => await Promise.resolve(null),
        inFlight: server.inFlight,
        subscribeInFlight: server.subscribeInFlight,
        threadId: THREAD_ID,
      });
      await client.settle();
      const { messages } = await reloadFromServedChatPage(
        asTestRaw<ChatMessagePage>(
          await Response.json(
            pageOf(null, [QUESTION, handedOver.ended]),
          ).json(),
        ),
      );
      expect({
        released: handedOver.released,
        messages: client.messages(),
        errors: client.takeErrors(),
      }).toEqual({ released: handedOver.released, messages, errors: [] });
      client.dispose();
      installed.restore();
    }
  });
});
