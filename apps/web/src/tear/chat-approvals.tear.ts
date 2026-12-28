import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { normalizeApprovalSchema } from "@tanstack/ai/client";
import { panic } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";

import {
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
} from "@stll/api-contract";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import {
  CHAT_RESPONSE_HEADER,
  formatCommittedInterruptsHeader,
} from "@stll/api-contract/chat-response-headers";

// The reply loads this on its first use, outside the model's schedule.
import "@stll/chat/html-to-markdown";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { createChatCommandClient } from "@/features/chat/chat-fetch";
import type { ChatCommandClient } from "@/features/chat/chat-fetch";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  createChatRuntime,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import { keysOf } from "@/lib/arrays";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A turn waits for two approvals, which go to the server together. The thread
// is open in two tabs: one streamed the turn, the other loaded it. Either may
// approve or deny, send a message instead, read the thread anew, or leave; and
// responses get lost, which the page then asks for again. The pages are
// production runtimes, the server and the network are the model's.

const THREAD_ID = "thread-approvals";
const TURN_ID = "018f0000-0000-7000-8000-0000000000d1";
const NEXT_TURN_ID = "018f0000-0000-7000-8000-0000000000d2";
const ANSWER_ID = "018f0000-0000-7000-8000-0000000000c1";
const TOOL_NAME = "save_playbook";
const TOOL_INPUT = { name: "Employment terms" };

const TAB_NAMES = { streamed: "streamed", loaded: "loaded" } as const;
type Tab = keyof typeof TAB_NAMES;
const TABS = keysOf(TAB_NAMES);

const CARD_NAMES = { first: "first", second: "second" } as const;
type Card = keyof typeof CARD_NAMES;
const CARDS = keysOf(CARD_NAMES);

const approvalIdOf = (card: Card) => `approval_${card}`;

/** What the network makes of a request the page posted. */
const REPLIES = {
  /** The server decides, and the page hears it. */
  heard: "heard",
  /** The server decides, and its response is lost. */
  lost: "lost",
  /** The request never reaches the server. */
  dropped: "dropped",
  /** A check of the server refuses it, which then looks for the command's
   *  receipt, and the page hears it. */
  refused: "refused",
  /** Something ahead of the server's receipts refuses it (a sign-in check, a
   *  rate limit, a proxy), whatever became of earlier attempts. */
  turnedAway: "turnedAway",
  /** The server stores it in a turn that then fails before its stream. */
  failed: "failed",
  /** The same, and the turn asks for its approvals again. */
  givenBack: "givenBack",
} as const;
type Reply = keyof typeof REPLIES;

type Act =
  | { op: "answer"; tab: Tab; card: Card; approved: boolean }
  /** The member writes instead of answering. */
  | { op: "message"; tab: Tab }
  /** The tab reads the thread anew, as after an error or an event. */
  | { op: "read"; tab: Tab }
  | { op: "leave"; tab: Tab }
  | { op: "return"; tab: Tab }
  /** The network settles the oldest request on its way. */
  | { op: "reply"; reply: Reply };

/** One click on a card, and what the page told of it. */
type Answer = {
  readonly tab: Tab;
  /** How often the tab had read the thread. */
  readonly reading: number;
  readonly card: Card;
  readonly approved: boolean;
  delivery: ChatAnswerDelivery | null;
};

type Decision = { readonly approved: boolean; readonly tab: Tab };

type TabSnap = {
  readonly isLoading: boolean;
  readonly isViewing: boolean;
  /** The cards the tab still asks. */
  readonly openCards: readonly Card[];
  readonly reading: number;
};

type Snap = {
  answers: readonly Answer[];
  decisions: Partial<Record<Card, Decision>>;
  isSuperseded: boolean;
  /** The tabs whose requests are on their way, oldest first. */
  posted: readonly Tab[];
  tabs: Record<Tab, TabSnap>;
};

const requestSchema = v.object({
  runId: v.string(),
  resume: v.optional(v.array(v.object({ interruptId: v.string() }))),
  forwardedProps: v.object({
    message: v.object({
      role: v.picklist(["user", "assistant"]),
      parts: v.array(
        v.object({
          approval: v.optional(
            v.object({ id: v.string(), approved: v.optional(v.boolean()) }),
          ),
        }),
      ),
    }),
  }),
});
type ChatRequest = v.InferOutput<typeof requestSchema>;

type Post = {
  /** The member's action the request is an attempt of. */
  readonly commandId: string | null;
  readonly tab: Tab;
  readonly request: ChatRequest;
  readonly answer: (response: Response) => void;
  readonly fail: (error: Error) => void;
};

const streamOf = (turnId: string, events: readonly unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: {
        [CHAT_RESPONSE_HEADER.turnId]: turnId,
        "Content-Type": "text/event-stream",
      },
    },
  );

const finishedStream = (turnId: string, runId: string) =>
  streamOf(turnId, [
    { type: "RUN_STARTED", runId, threadId: THREAD_ID },
    {
      type: "RUN_FINISHED",
      finishReason: "stop",
      outcome: { type: "success" },
      runId,
      threadId: THREAD_ID,
    },
  ]);

const approvalSchema = normalizeApprovalSchema(undefined);

const interruptsOf = (runId: string) =>
  CARDS.map((card) => ({
    id: approvalIdOf(card),
    reason: "tool_call",
    toolCallId: card,
    metadata: {
      kind: "approval",
      toolName: TOOL_NAME,
      input: TOOL_INPUT,
      "tanstack:interruptBinding": {
        v: 1,
        kind: "tool-approval",
        interruptId: approvalIdOf(card),
        interruptedRunId: runId,
        generation: 0,
        toolName: TOOL_NAME,
        toolCallId: card,
        originalArgs: TOOL_INPUT,
        inputSchemaHash: "server-owned",
        approvalSchemaHash: approvalSchema.approvalSchemaHash,
        responseSchemaHash: approvalSchema.responseSchemaHash,
      },
    },
  }));

/** The turn as the first tab streams it, up to the two approvals. */
const askingStream = (runId: string) =>
  streamOf(TURN_ID, [
    { type: "RUN_STARTED", runId, threadId: THREAD_ID },
    ...CARDS.flatMap((card) => [
      {
        type: "TOOL_CALL_START",
        parentMessageId: ANSWER_ID,
        toolCallId: card,
        toolCallName: TOOL_NAME,
        toolName: TOOL_NAME,
      },
      {
        type: "TOOL_CALL_ARGS",
        delta: JSON.stringify(TOOL_INPUT),
        toolCallId: card,
      },
      {
        type: "TOOL_CALL_END",
        input: TOOL_INPUT,
        toolCallId: card,
        toolCallName: TOOL_NAME,
        toolName: TOOL_NAME,
      },
    ]),
    {
      type: "RUN_FINISHED",
      finishReason: "tool_calls",
      outcome: { type: "interrupt", interrupts: interruptsOf(runId) },
      runId,
      threadId: THREAD_ID,
    },
  ]);

const ASKED: PersistedChatMessage = {
  id: "018f0000-0000-7000-8000-0000000000b1",
  parts: [{ type: "text", content: "Save both playbooks" }],
  role: "user",
};

/** The refusal of a turn `accepted` started, which keeps the answers `kept`
 *  names. */
const failedTurnOf = (accepted: Response, kept: readonly string[]): Response =>
  Response.json(
    { message: "Too many requests" },
    {
      headers: {
        [CHAT_RESPONSE_HEADER.turnId]:
          accepted.headers.get(CHAT_RESPONSE_HEADER.turnId) ??
          panic("An accepted request names its turn"),
        ...(kept.length === 0
          ? {}
          : {
              [CHAT_RESPONSE_HEADER.interruptsCommitted]:
                formatCommittedInterruptsHeader(kept),
            }),
      },
      status: 429,
    },
  );

/** The server: what the thread's turn asks, and what it took. */
const createServer = () => {
  const decisions = new Map<Card, Decision>();
  let isSuperseded = false;
  const posts: Post[] = [];
  /** The commands the server accepted, and the turn each went to. */
  const receipts = new Map<string, string>();
  let askingRunId: string | null = null;

  const isAsking = () => decisions.size === 0 && !isSuperseded;
  const resumeSnapshot = () =>
    askingRunId === null || !isAsking()
      ? undefined
      : {
          pendingInterrupts: interruptsOf(askingRunId),
          resumeState: { runId: askingRunId, threadId: THREAD_ID },
        };

  /** The thread as stored, with what resumes its turn unless it was stored
   *  before the server kept that. */
  const messages = (
    stored: "resumable" | "without its run",
  ): PersistedChatMessage[] => [
    ASKED,
    {
      id: ANSWER_ID,
      metadata:
        stored === "resumable" ? { resumeSnapshot: resumeSnapshot() } : {},
      parts: CARDS.map((card) => {
        const decided = decisions.get(card);
        const id = approvalIdOf(card);
        return {
          type: "tool-call" as const,
          id: card,
          name: TOOL_NAME,
          arguments: JSON.stringify(TOOL_INPUT),
          input: TOOL_INPUT,
          ...(isAsking()
            ? {
                state: "approval-requested" as const,
                approval: { id, needsApproval: true },
              }
            : {
                state: "approval-responded" as const,
                approval: {
                  id,
                  needsApproval: true,
                  approved: decided?.approved ?? false,
                },
              }),
        };
      }),
      role: "assistant",
    },
    ...(isSuperseded
      ? [
          {
            id: "018f0000-0000-7000-8000-0000000000b2",
            parts: [{ type: "text" as const, content: "Save neither" }],
            role: "user" as const,
          },
          {
            id: "018f0000-0000-7000-8000-0000000000c2",
            parts: [{ type: "text" as const, content: "Neither is saved." }],
            role: "assistant" as const,
          },
        ]
      : []),
  ];

  /** What the server says to another attempt of a command it accepted. */
  const replayOf = ({ commandId }: Post): Response | null => {
    const receipt = commandId === null ? undefined : receipts.get(commandId);
    return receipt === undefined
      ? null
      : Response.json(
          {
            code: CHAT_COMMAND_ERROR_CODE.replayed,
            message: "Accepted before",
          },
          { headers: { [CHAT_RESPONSE_HEADER.turnId]: receipt }, status: 409 },
        );
  };

  /** The server's refusal of a command it holds no receipt of. */
  const refusalOf = (
    { commandId }: Post,
    status: number,
    body: { code?: string; message: string },
  ): Response =>
    Response.json(body, {
      headers:
        commandId === null
          ? {}
          : { [CHAT_RESPONSE_HEADER.commandNotAccepted]: commandId },
      status,
    });

  /** What the server makes of a request that reached it. */
  const decide = (post: Post): Response => {
    const replayed = replayOf(post);
    if (replayed !== null) {
      return replayed;
    }
    const { commandId, request, tab } = post;
    const accept = (turnId: string) => {
      if (commandId !== null) {
        receipts.set(commandId, turnId);
      }
      return finishedStream(turnId, request.runId);
    };
    const { message } = request.forwardedProps;
    if (message.role === "user") {
      isSuperseded ||= decisions.size === 0;
      return accept(NEXT_TURN_ID);
    }
    if (isSuperseded) {
      return refusalOf(post, 409, {
        code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
        message: "The turn was superseded",
      });
    }
    const given = CARDS.map((card) =>
      message.parts.find(({ approval }) => approval?.id === approvalIdOf(card)),
    ).map((part) => part?.approval?.approved);
    if (decisions.size > 0 || given.includes(undefined)) {
      return refusalOf(post, 400, {
        code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
        message: "The continuation does not match its awaited interaction",
      });
    }
    for (const [index, card] of CARDS.entries()) {
      decisions.set(card, {
        approved: given[index] ?? panic("No decision"),
        tab,
      });
    }
    return accept(TURN_ID);
  };

  /** What the server says of a request whose turn fails once it stored it;
   *  one it does not store is answered as any other. */
  const failTurnOf = (post: Post, reply: "failed" | "givenBack"): Response => {
    const decided = decisions.size;
    const response = decide(post);
    const isAnswer = decisions.size > decided;
    if (!response.ok) {
      return response;
    }
    // The page hears which answers are kept by the interrupts it resumed. A
    // thread loaded without its run resumes none, and reads the thread again.
    const isGivenBack =
      isAnswer &&
      reply === "givenBack" &&
      post.request.resume !== undefined &&
      post.request.resume.length > 0;
    if (isGivenBack) {
      decisions.clear();
    }
    return failedTurnOf(
      response,
      isAnswer && !isGivenBack ? CARDS.map(approvalIdOf) : [],
    );
  };

  return {
    ask: (runId: string) => {
      askingRunId = runId;
      return askingStream(runId);
    },
    decisions,
    isSuperseded: () => isSuperseded,
    messages,
    posts,
    resumeSnapshot,
    reply: (reply: Reply) => {
      const post = posts.shift() ?? panic("No request is on its way");
      switch (reply) {
        case "heard":
          post.answer(decide(post));
          return undefined;
        case "lost":
          decide(post);
          post.fail(new TypeError("Failed to fetch"));
          return undefined;
        case "dropped":
          post.fail(new TypeError("Failed to fetch"));
          return undefined;
        case "refused":
          post.answer(
            replayOf(post) ?? refusalOf(post, 403, { message: "Not allowed" }),
          );
          return undefined;
        case "turnedAway":
          post.answer(
            Response.json({ message: "Not allowed" }, { status: 403 }),
          );
          return undefined;
        case "failed":
        case "givenBack":
          post.answer(failTurnOf(post, reply));
          return undefined;
        default:
          reply satisfies never;
          return panic("Unknown reply");
      }
    },
  };
};

type Server = ReturnType<typeof createServer>;

type Page = {
  /** The tab's own, over all runtimes it builds. */
  readonly commands: ChatCommandClient;
  /** Stops viewing the thread; `null` while the member is elsewhere. */
  leave: (() => void) | null;
  reading: number;
  runtime: ReturnType<typeof createChatRuntime>;
};

type App = {
  readonly activity: () => number;
  readonly answers: Answer[];
  closed: boolean;
  /** Runs `work` as the tab does: what it fetches is the tab's request. */
  readonly inTab: <T>(tab: Tab, work: () => T) => T;
  readonly leaveNetwork: () => void;
  readonly pages: Record<Tab, Page>;
  readonly server: Server;
  readonly subscribe: (runtime: Page["runtime"]) => () => void;
};

/** Lets the pages hear all that is on its way to them, host yields included. */
const settle = async (activity: () => number) => {
  for (let pass = 0; pass < 64; pass += 1) {
    const before = activity();
    for (let turn = 0; turn < 4; turn += 1) {
      await setImmediate();
    }
    await delay(0);
    await setImmediate();
    if (activity() === before) {
      return;
    }
  }
};

const openCommands = () =>
  createChatCommandClient({
    digest: async (content) => await Promise.resolve(content),
  });

const createRuntime = ({
  commands,
  initialMessages,
  noteActivity,
}: {
  commands: ChatCommandClient;
  initialMessages: PersistedChatMessage[];
  noteActivity: () => void;
}) =>
  createChatRuntime({
    commands,
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: null,
    context: CLOUD_CHAT_SURFACE,
    key: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
    initialMessages,
    onError: () => undefined,
    onFinish: () => undefined,
    onTurnActivity: noteActivity,
    reloadThread: () => undefined,
    scheduleEmit: (callback) => {
      callback();
      return () => undefined;
    },
  });

const openApp = async (): Promise<App> => {
  const server = createServer();
  let activityCount = 0;
  const activity = () => activityCount;
  const noteActivity = () => {
    activityCount += 1;
  };
  const currentTab = new AsyncLocalStorage<Tab>();
  let isFirst = true;
  const previousFetch = globalThis.fetch;
  const serve = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    noteActivity();
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(input.toString(), "http://localhost"), init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/resume")) {
      return Response.json({
        resumeSnapshot: server.resumeSnapshot(),
        turnId: TURN_ID,
        type: "transcript",
      });
    }
    if (request.method !== "POST" || !pathname.endsWith("/chat")) {
      return Response.json({ message: "Not found" }, { status: 404 });
    }
    const body = v.parse(requestSchema, await request.json());
    if (isFirst) {
      isFirst = false;
      return server.ask(body.runId);
    }
    const answered = Promise.withResolvers<Response>();
    server.posts.push({
      commandId: request.headers.get(CHAT_COMMAND_ID_HEADER),
      tab: currentTab.getStore() ?? panic("A request of no tab"),
      request: body,
      answer: answered.resolve,
      fail: answered.reject,
    });
    return await answered.promise;
  };
  globalThis.fetch = Object.assign(
    async (...request: Parameters<typeof serve>) => await serve(...request),
    { preconnect: previousFetch.preconnect },
  );
  const inTab: App["inTab"] = (tab, work) => currentTab.run(tab, work);
  const subscribe: App["subscribe"] = (runtime) =>
    runtime.subscribe(noteActivity);

  const streamedCommands = openCommands();
  const streamed = createRuntime({
    commands: streamedCommands,
    initialMessages: [],
    noteActivity,
  });
  const leaveStreamed = subscribe(streamed);
  await inTab("streamed", async () => {
    await sendThreadChatMessage(streamed, {
      content: "Save both playbooks",
      id: toSafeId<"chatMessage">(ASKED.id),
    });
  });
  const loadedCommands = openCommands();
  const loaded = createRuntime({
    commands: loadedCommands,
    initialMessages: server.messages("without its run"),
    noteActivity,
  });
  await settle(activity);
  return {
    activity,
    answers: [],
    closed: false,
    inTab,
    leaveNetwork: () => {
      globalThis.fetch = previousFetch;
    },
    pages: {
      streamed: {
        commands: streamedCommands,
        leave: leaveStreamed,
        reading: 0,
        runtime: streamed,
      },
      loaded: {
        commands: loadedCommands,
        leave: subscribe(loaded),
        reading: 0,
        runtime: loaded,
      },
    },
    server,
    subscribe,
  };
};

const openCardsOf = ({ runtime }: Page): Card[] => {
  const answer = runtime
    .getSnapshot()
    .messages.findLast(({ role }) => role !== "system");
  if (answer?.role !== "assistant") {
    return [];
  }
  return CARDS.filter((card) =>
    answer.parts.some(
      (part) =>
        part.type === "tool-call" &&
        part.id === card &&
        part.state === "approval-requested",
    ),
  );
};

const tabSnapOf = (page: Page): TabSnap => ({
  isLoading: page.runtime.getSnapshot().isLoading,
  isViewing: page.leave !== null,
  openCards: openCardsOf(page),
  reading: page.reading,
});

const chat = host<App, Act, Act["op"], Snap>({
  open: openApp,
  act: async (app, action) => {
    const run = (work: Promise<unknown>) => {
      work.catch((error: unknown) => {
        if (!app.closed) {
          panic("The page failed", error);
        }
      });
    };
    switch (action.op) {
      case "answer": {
        const { approved, card, tab } = action;
        const { reading, runtime } = app.pages[tab];
        const answer: Answer = {
          tab,
          reading,
          card,
          approved,
          delivery: null,
        };
        app.answers.push(answer);
        run(
          app.inTab(tab, async () => {
            answer.delivery = await runtime.resolveToolApproval({
              approved,
              id: approvalIdOf(card),
            });
          }),
        );
        break;
      }
      case "message": {
        const { runtime } = app.pages[action.tab];
        run(
          app.inTab(
            action.tab,
            async () =>
              await sendThreadChatMessage(runtime, {
                content: "Save neither",
                id: toSafeId<"chatMessage">(
                  "018f0000-0000-7000-8000-0000000000b2",
                ),
              }),
          ),
        );
        break;
      }
      case "read": {
        const page = app.pages[action.tab];
        const runtime = createRuntime({
          commands: page.commands,
          initialMessages: app.server.messages("resumable"),
          noteActivity: () => undefined,
        });
        // The new runtime is in view before the old one's view goes.
        const leave = page.leave === null ? null : app.subscribe(runtime);
        page.leave?.();
        page.leave = leave;
        page.reading += 1;
        page.runtime = runtime;
        break;
      }
      case "leave": {
        const page = app.pages[action.tab];
        page.leave?.();
        page.leave = null;
        break;
      }
      case "return": {
        const page = app.pages[action.tab];
        page.leave = app.subscribe(page.runtime);
        break;
      }
      case "reply":
        app.server.reply(action.reply);
        break;
      default:
        action satisfies never;
        return panic("Unknown action");
    }
    await settle(app.activity);
    return action.op;
  },
  observe: ({ answers, pages, server }) => ({
    answers: structuredClone(answers),
    decisions: Object.fromEntries(server.decisions),
    isSuperseded: server.isSuperseded(),
    posted: server.posts.map(({ tab }) => tab),
    tabs: {
      streamed: tabSnapOf(pages.streamed),
      loaded: tabSnapOf(pages.loaded),
    },
  }),
  close: (app) => {
    app.closed = true;
    for (const { leave } of Object.values(app.pages)) {
      leave?.();
    }
    app.leaveNetwork();
  },
});

export default test<Act, Record<string, never>, { chat: typeof chat }>({
  id: "chat-approvals",
  maxSteps: 16,
  hosts: { chat },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const { isSuperseded, posted, tabs } = w.snapshots.chat;
    const out: Choice<Act>[] = [];
    for (const tab of TABS) {
      const { isLoading, isViewing, openCards } = tabs[tab];
      if (!isViewing) {
        out.push(choice<Act>({ op: "return", tab }, 3));
        continue;
      }
      out.push(choice<Act>({ op: "leave", tab }, 1));
      for (const card of openCards) {
        out.push(
          choice<Act>({ op: "answer", tab, card, approved: true }, 4),
          choice<Act>({ op: "answer", tab, card, approved: false }, 2),
        );
      }
      if (!isLoading) {
        out.push(choice<Act>({ op: "read", tab }, 2));
        if (!isSuperseded) {
          out.push(choice<Act>({ op: "message", tab }, 1));
        }
      }
    }
    if (posted.length > 0) {
      out.push(
        choice<Act>({ op: "reply", reply: REPLIES.heard }, 8),
        choice<Act>({ op: "reply", reply: REPLIES.lost }, 2),
        choice<Act>({ op: "reply", reply: REPLIES.dropped }, 2),
        choice<Act>({ op: "reply", reply: REPLIES.refused }, 2),
        choice<Act>({ op: "reply", reply: REPLIES.turnedAway }, 2),
        choice<Act>({ op: "reply", reply: REPLIES.failed }, 2),
        choice<Act>({ op: "reply", reply: REPLIES.givenBack }, 2),
      );
    }
    return out;
  },
  act(w, action) {
    w.hosts.chat.send(action);
  },
  check(w) {
    const { answers, decisions, posted, tabs } = w.snapshots.chat;
    for (const [index, answer] of answers.entries()) {
      const { approved, card, delivery, reading, tab } = answer;
      const decided = decisions[card];
      const isTaken = decided?.tab === tab && decided.approved === approved;
      const said = `the ${tab} tab's ${approved ? "approval" : "denial"} of the ${card} card is ${String(delivery)}`;
      assert(
        delivery !== "sent" || isTaken,
        "sent-only-when-the-server-took-it",
        `${said}, and the server has ${JSON.stringify(decided ?? null)}`,
      );
      // A page that read the thread anew may answer again what arrived from
      // the one before it, without having heard so.
      const isRepeated = answers
        .slice(0, index)
        .some(
          (earlier) =>
            earlier.tab === tab &&
            earlier.reading !== reading &&
            earlier.card === card &&
            earlier.approved === approved &&
            (earlier.delivery === "sent" || earlier.delivery === "unknown"),
        );
      assert(
        (delivery !== "not_sent" && delivery !== "closed") ||
          !isTaken ||
          isRepeated ||
          answers
            .slice(index + 1)
            .some(
              (later) =>
                later.tab === tab &&
                later.card === card &&
                later.approved === approved,
            ),
        "told-unsent-only-when-unsent",
        `${said}, and the server took it`,
      );
      const shown = tabs[tab];
      assert(
        delivery !== null ||
          posted.includes(tab) ||
          (shown.reading === reading &&
            shown.isViewing &&
            shown.openCards.length > 0),
        "every-answer-ends",
        `${said}, and nothing will send it`,
      );
    }
  },
});
