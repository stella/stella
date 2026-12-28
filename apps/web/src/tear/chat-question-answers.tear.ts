import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  type ChatLocalRunRequestAsk,
} from "@stll/api-contract/chat-local-run-request";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { CHAT_LOCAL_RUN_STEER_EVENT } from "@stll/api-contract/chat-run-target";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
} from "@stll/api-contract/chat-send-intent";

// The reply loads this on its first use, outside the model's schedule.
import "@stll/chat/html-to-markdown";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { openSendWaitOf } from "@/components/chat/chat-ui-tools";
import { createChatCommandClient } from "@/features/chat/chat-fetch";
import {
  type ChatSendDestination,
  chatSendDestination,
  type ChatThreadSendRead,
  type QuestionReplyRefusal,
  routeMessage,
} from "@/features/chat/chat-question-reply";
import {
  createChatRuntime,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A run on the member's computer asks questions beside its turn; the member
// answers from the card or from the composer, leaves the thread and comes
// back, and responses get lost. The page is the production runtime and the
// composer's production routing; the server and the network are the model's.

const THREAD_ID = "thread-local";

/** The thread's turns: the page loads on the first, the member starts the
 *  second once it ended. */
const RUNS = [
  { runId: "run-one", turnId: "018f0000-0000-7000-8000-0000000000d1" },
  { runId: "run-two", turnId: "018f0000-0000-7000-8000-0000000000d2" },
] as const;

const answerIdOf = ({ runId }: (typeof RUNS)[number]) => `answer-${runId}`;

/** What the runs ask, in order: several questions at once, which a message
 *  answers with the options picked and then follows, and one alone. */
const QUESTIONS = [
  {
    call: "call-one",
    id: "018f0000-0000-7000-8000-0000000000a1",
    asks: ["law", "term"],
  },
  {
    call: "call-two",
    id: "018f0000-0000-7000-8000-0000000000a2",
    asks: ["law"],
  },
] as const;

/** What the network makes of an answer the page posted. */
const REPLIES = {
  /** The server decides, and the page hears it. */
  heard: "heard",
  /** The server decides, and its response is lost. */
  lost: "lost",
  /** The request never reaches the server. */
  dropped: "dropped",
  /** The run cannot take it now, and the page hears it. */
  refused: "refused",
} as const;
type Reply = keyof typeof REPLIES;

type Act =
  | { op: "ask" }
  | { op: "close" }
  /** The member presses Send; the page still prepares the message. */
  | { op: "send" }
  /** The oldest message in preparation is ready. */
  | { op: "ready" }
  /** The member submits the shown card. */
  | { op: "submit" }
  /** The oldest answer reaches the server; its response is still out. */
  | { op: "take" }
  /** The run ends, and what it asked with it. */
  | { op: "end" }
  /** The member starts the next turn. */
  | { op: "next" }
  /** The network settles the oldest answer on its way. */
  | { op: "reply"; reply: Reply }
  | { op: "leave" }
  | { op: "return" };

type Fate =
  | "preparing"
  | "sending"
  | "sent"
  | "kept"
  | "unconfirmed"
  /** Handed to the run after its answer; it ended before it said. */
  | "unsettled"
  | "thread";

/** Words the member wrote, from the composer or on a card. */
type Words = {
  /** The question open when the member sent them. */
  readonly askedAtSend: string | null;
  /** The run going on when the member sent them. */
  readonly runAtSend: string | null;
  fate: Fate;
};

type Post = {
  readonly questionId: string;
  /** None in the options that go ahead of a message. */
  readonly words: string | null;
  /** What the run said, once the answer reached it. */
  outcome: { readonly type: "answered" | "already_resolved" } | null;
  readonly answer: (response: Response) => void;
  readonly fail: (error: Error) => void;
};

type Snap = {
  words: Record<string, Words>;
  /** The words each question took, in order. */
  taken: Record<string, readonly string[]>;
  /** The words handed to a run mid-turn, and to which. */
  steered: readonly { readonly words: string; readonly runId: string }[];
  /** The messages the thread took, in order. */
  thread: readonly string[];
  /** Where the page shows each question's answer. */
  shown: Record<string, string>;
  /** The questions an answer is on its way to. */
  posted: readonly string[];
  /** Whether the oldest of them reached the server. */
  isTaken: boolean;
  /** Runs started, and whether the last still goes on. */
  runs: number;
  isRunning: boolean;
  /** Whether the page saw the last run end, and starts another. */
  isIdle: boolean;
  /** The questions with an answer the page never heard back about. */
  unheard: readonly string[];
  openOnServer: string | null;
  /** The question card currently shown on the page, if any. */
  shownQuestion: string | null;
  preparing: number;
  viewing: boolean;
  asked: number;
};

const requestOf = (
  { asks, call, id }: (typeof QUESTIONS)[number],
  status: "pending" | "resolved",
): ChatLocalRunRequest => {
  const ask: ChatLocalRunRequestAsk = {
    kind: "question",
    questions: asks.map((asked) => ({
      id: asked,
      header: "",
      prompt: `The ${asked} of the lease?`,
      options: [],
      allowsFreeText: true,
      multiSelect: false,
      secret: false,
    })),
  };
  return status === "pending"
    ? { requestId: id, toolCallId: call, status, ask }
    : { requestId: id, toolCallId: call, status, ask };
};

const answerBodySchema = v.object({
  answer: v.object({ answers: v.record(v.string(), v.array(v.string())) }),
});
const steerBodySchema = v.object({ inputId: v.string(), text: v.string() });

const startedHeaders = ({ turnId }: (typeof RUNS)[number]) => ({
  [CHAT_RESPONSE_HEADER.turnId]: turnId,
  "Content-Type": "text/event-stream",
});

const startedEvents = (run: (typeof RUNS)[number]): unknown[] => [
  { type: "RUN_STARTED", runId: run.runId, threadId: THREAD_ID },
  {
    type: "CUSTOM",
    name: CHAT_TURN_STEERING_EVENT,
    value: { steering: CHAT_TURN_STEERING.steerable },
  },
  {
    type: "TEXT_MESSAGE_START",
    messageId: answerIdOf(run),
    role: "assistant",
  },
];

const steeredEvent = (inputId: string): unknown => ({
  type: "CUSTOM",
  name: CHAT_LOCAL_RUN_STEER_EVENT,
  value: { inputId, status: "steered" },
});

const finishedEvent = ({ runId }: (typeof RUNS)[number]): unknown => ({
  type: "RUN_FINISHED",
  runId,
  threadId: THREAD_ID,
  finishReason: "stop",
});

/** The run's answer with all it asks, as a run restates it. */
const requestsEvent = (
  run: (typeof RUNS)[number],
  requests: readonly ChatLocalRunRequest[],
): unknown => ({
  type: "TEXT_MESSAGE_START",
  messageId: answerIdOf(run),
  role: "assistant",
  metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: requests },
});

const askedEvents = (
  run: (typeof RUNS)[number],
  { call }: (typeof QUESTIONS)[number],
): unknown[] => [
  {
    type: "TOOL_CALL_START",
    parentMessageId: answerIdOf(run),
    toolCallId: call,
    toolCallName: CHAT_LOCAL_RUN_QUESTION_TOOL,
    toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
  },
  { type: "TOOL_CALL_ARGS", toolCallId: call, delta: "{}" },
  {
    type: "TOOL_CALL_END",
    toolCallId: call,
    toolCallName: CHAT_LOCAL_RUN_QUESTION_TOOL,
    toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
    input: {},
  },
];

/** The server: the run's stream, its questions, and what it took. */
const createServer = () => {
  const encoder = new TextEncoder();
  let run: (typeof RUNS)[number] = RUNS[0];
  let runs = 1;
  let isRunning = true;
  let log = startedEvents(run);
  let joined: ReadableStreamDefaultController<Uint8Array> | null = null;
  const requests = new Map<
    string,
    { request: ChatLocalRunRequest; runId: string }
  >();
  const steered: { words: string; runId: string }[] = [];
  const taken = new Map<string, string[]>();
  const posts: Post[] = [];
  const unheard: string[] = [];
  const write = (event: unknown, index: number) => {
    joined?.enqueue(
      encoder.encode(
        `id: ${String(index)}\ndata: ${JSON.stringify(event)}\n\n`,
      ),
    );
  };
  const append = (events: readonly unknown[]) => {
    for (const event of events) {
      write(event, log.length);
      log.push(event);
    }
  };
  const restate = () => {
    append([
      requestsEvent(
        run,
        [...requests.values()].flatMap(({ request, runId }) =>
          runId === run.runId ? [request] : [],
        ),
      ),
    ]);
  };
  const open = () =>
    [...requests.values()].find(({ request }) => request.status === "pending")
      ?.request;
  /** The run's stream from its start, open for as long as it goes on. */
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        joined = controller;
        for (const [index, event] of log.entries()) {
          write(event, index);
        }
        if (!isRunning) {
          controller.close();
          joined = null;
        }
      },
      cancel: () => {
        joined = null;
      },
    });

  const serve = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(input.toString(), "http://localhost"), init);
    const { pathname } = new URL(request.url);
    const answered = /\/requests\/([^/]+)\/answer$/u.exec(pathname);
    if (answered !== null) {
      const { answer } = v.parse(answerBodySchema, await request.json());
      const settled = Promise.withResolvers<Response>();
      posts.push({
        questionId: answered[1] ?? panic("No question"),
        words: answer.answers["law"]?.[0] ?? null,
        outcome: null,
        answer: settled.resolve,
        fail: settled.reject,
      });
      return await settled.promise;
    }
    const steer = /\/turns\/([^/]+)\/steer$/u.exec(pathname);
    if (steer !== null) {
      if (!isRunning || steer[1] !== run.turnId) {
        return Response.json({
          steer: { type: "refused", reason: "turn_not_running" },
        });
      }
      const { inputId, text } = v.parse(steerBodySchema, await request.json());
      steered.push({
        words: /words-\d+/u.exec(text)?.[0] ?? panic("A steer without words"),
        runId: run.runId,
      });
      append([steeredEvent(inputId)]);
      return Response.json({ steer: { type: "queued" } });
    }
    if (pathname.endsWith("/join")) {
      return new Response(stream(), {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (request.method === "POST" && pathname.endsWith("/chat")) {
      run = RUNS[runs] ?? panic("No turn left");
      runs += 1;
      isRunning = true;
      log = startedEvents(run);
      return new Response(stream(), {
        headers: startedHeaders(run),
      });
    }
    return Response.json({
      type: "running",
      turnId: run.turnId,
      runId: run.runId,
    });
  };

  /** What the run says to `post`, taking its words if it still asks. */
  const decide = (post: Post) => {
    if (post.outcome === null) {
      const { questionId, words } = post;
      const isOpen = open()?.requestId === questionId && !taken.has(questionId);
      if (isOpen) {
        taken.set(questionId, words === null ? [] : [words]);
      }
      post.outcome = { type: isOpen ? "answered" : "already_resolved" };
    }
    return post.outcome;
  };
  const close = () => {
    const asked = open();
    if (asked === undefined) {
      return;
    }
    requests.set(asked.requestId, {
      request: requestOf(
        QUESTIONS.find(({ id }) => id === asked.requestId) ??
          panic("Unknown question"),
        "resolved",
      ),
      runId: run.runId,
    });
    restate();
  };
  return {
    asked: () => requests.size,
    close,
    open,
    posts,
    run: () => (isRunning ? run.runId : null),
    runs: () => runs,
    serve,
    steered,
    take: () => {
      decide(posts[0] ?? panic("No answer is on its way"));
    },
    taken,
    unheard,
    end: () => {
      close();
      append([finishedEvent(run)]);
      isRunning = false;
      joined?.close();
      joined = null;
    },
    ask: () => {
      const next = QUESTIONS[requests.size] ?? panic("No question left");
      requests.set(next.id, {
        request: requestOf(next, "pending"),
        runId: run.runId,
      });
      append(askedEvents(run, next));
      restate();
    },
    reply: (reply: Reply) => {
      const post = posts.shift() ?? panic("No answer is on its way");
      switch (reply) {
        case "heard": {
          const outcome = decide(post);
          post.answer(Response.json({ outcome }));
          break;
        }
        case "lost":
          decide(post);
          unheard.push(post.questionId);
          post.fail(new TypeError("Failed to fetch"));
          break;
        case "dropped":
          unheard.push(post.questionId);
          post.fail(new TypeError("Failed to fetch"));
          break;
        case "refused":
          post.answer(
            Response.json({ outcome: { type: "refused", reason: "run_full" } }),
          );
          break;
        default:
          reply satisfies never;
          return panic("Unknown reply");
      }
      return undefined;
    },
  };
};

type Page = {
  closed: boolean;
  readonly activity: () => number;
  readonly noteActivity: () => void;
  readonly leaveNetwork: () => void;
  readonly runtime: ReturnType<typeof createChatRuntime>;
  readonly server: ReturnType<typeof createServer>;
  /** Stops viewing the thread; `null` while the member is elsewhere. */
  leave: (() => void) | null;
  readonly preparing: {
    readonly destination: ChatSendDestination;
    readonly words: string;
  }[];
  readonly thread: string[];
  readonly words: Map<string, Words>;
};

/**
 * Answers what the page fetches with `serve`, in a process with a window: the
 * API client asks for a server request's headers where there is none. Returns
 * what puts both back.
 */
const joinNetwork = (
  serve: ReturnType<typeof createServer>["serve"],
): (() => void) => {
  const previousFetch = globalThis.fetch;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  globalThis.fetch = Object.assign(
    async (...request: Parameters<typeof serve>) => await serve(...request),
    { preconnect: previousFetch.preconnect },
  );
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {},
  });
  return () => {
    globalThis.fetch = previousFetch;
    Object.defineProperty(
      globalThis,
      "window",
      previousWindow ?? { configurable: true, value: undefined },
    );
  };
};

const createPage = (): Page => {
  const server = createServer();
  let activityCount = 0;
  const noteActivity = () => {
    activityCount += 1;
  };
  const leaveNetwork = joinNetwork(async (...request) => {
    noteActivity();
    return await server.serve(...request);
  });
  const runtime = createChatRuntime({
    commands: createChatCommandClient({
      digest: async (content) => await Promise.resolve(content),
    }),
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: toSafeId<"chatTurn">(RUNS[0].turnId),
    activeTurnSteering: CHAT_TURN_STEERING.steerable,
    context: CLOUD_CHAT_SURFACE,
    key: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
    initialMessages: [
      {
        id: "018f0000-0000-7000-8000-0000000000e1",
        parts: [{ type: "text", content: "Draft the lease" }],
        role: "user",
      },
    ],
    onError: () => undefined,
    onFinish: () => undefined,
    onTurnActivity: noteActivity,
    reloadThread: () => undefined,
    scheduleEmit: (callback) => {
      callback();
      return () => undefined;
    },
  });
  return {
    closed: false,
    activity: () => activityCount,
    noteActivity,
    leaveNetwork,
    runtime,
    server,
    leave: runtime.subscribe(noteActivity),
    preparing: [],
    thread: [],
    words: new Map(),
  };
};

const readThread = ({ runtime }: Page): ChatThreadSendRead => {
  const { isLoading, localRunQuestion, messages, turnSteering } =
    runtime.getSnapshot();
  const run = runtime.currentRun();
  const waiting = openSendWaitOf({
    actsOnTurnOf: () => true,
    localRunQuestion,
    messages,
  });
  if (waiting !== null) {
    return {
      state: {
        type: "waiting_on_member",
        steering: turnSteering,
        wait: waiting.wait,
      },
      waiting,
      run,
    };
  }
  return {
    state: isLoading
      ? { type: "working", steering: turnSteering }
      : { type: "idle" },
    waiting,
    run,
  };
};

const shownQuestion = ({ runtime }: Page): string | null =>
  runtime.getSnapshot().localRunQuestion?.interruptId ?? null;

const write = (page: Page): string => {
  const words = `words-${String(page.words.size)}`;
  page.words.set(words, {
    askedAtSend: shownQuestion(page),
    runAtSend: page.server.run(),
    fate: "preparing",
  });
  return words;
};

/** What a kept message's reason says of where its words may be; unless it
 *  names somewhere else, they are only with the member. */
const keptFateOf = (reason: QuestionReplyRefusal): Fate => {
  if (reason === "answer_unconfirmed") {
    return "unconfirmed";
  }
  return reason === "message_unconfirmed" ? "unsettled" : "kept";
};

/** The composer hands a prepared message to where it was sent. */
const deliver = async (page: Page) => {
  const { destination, words } =
    page.preparing.shift() ?? panic("No message in preparation");
  const written = page.words.get(words) ?? panic("Unknown words");
  written.fate = "sending";
  const route = await routeMessage({
    destination,
    message: { html: `<p>${words}</p>`, words },
    readThread: () => readThread(page),
    runtime: page.runtime,
  });
  switch (route.type) {
    case "sent":
      written.fate = "sent";
      break;
    case "kept":
      written.fate = keptFateOf(route.reason);
      break;
    case "thread":
      written.fate = "thread";
      page.thread.push(words);
      break;
    default:
      route satisfies never;
      return panic("Unknown route");
  }
  return undefined;
};

/** The shown card's submit; its own words come back unless they went. */
const submit = async (page: Page) => {
  const questionId = shownQuestion(page) ?? panic("No card is shown");
  const words = write(page);
  const written = page.words.get(words) ?? panic("Unknown words");
  written.fate = "sending";
  const { asks } =
    QUESTIONS.find(({ id }) => id === questionId) ?? panic("Unknown question");
  const delivery = await page.runtime.answerLocalRunQuestion(
    questionId,
    Object.fromEntries(
      asks.map((asked) => [asked, [asked === "law" ? words : "Two years"]]),
    ),
  );
  if (delivery === "sent") {
    written.fate = "sent";
    return;
  }
  written.fate = delivery === "unknown" ? "unconfirmed" : "kept";
};

/** Lets the page hear all that is on its way to it, including host yields. */
const settle = async (page: Page) => {
  for (let pass = 0; pass < 64; pass += 1) {
    const before = page.activity();
    for (let turn = 0; turn < 4; turn += 1) {
      await setImmediate();
    }
    await delay(0);
    await setImmediate();
    if (page.activity() === before) {
      return;
    }
  }
};

const chat = host<Page, Act, Act["op"], Snap>({
  open: createPage,
  act: async (page, action) => {
    const run = (work: Promise<unknown>) => {
      work.catch((error: unknown) => {
        if (!page.closed) {
          panic("The page failed", error);
        }
      });
    };
    switch (action.op) {
      case "ask":
        page.server.ask();
        break;
      case "close":
        page.server.close();
        break;
      case "send": {
        const destination = chatSendDestination(
          readThread(page),
          CHAT_MEMBER_SEND_ACTION.send,
        );
        page.preparing.push({ destination, words: write(page) });
        break;
      }
      case "ready":
        run(deliver(page));
        break;
      case "submit":
        run(submit(page));
        break;
      case "take":
        page.server.take();
        break;
      case "end":
        page.server.end();
        break;
      case "next":
        run(
          sendThreadChatMessage(page.runtime, {
            content: "Go on",
            id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
          }),
        );
        break;
      case "reply":
        page.server.reply(action.reply);
        break;
      case "leave":
        page.leave?.();
        page.leave = null;
        break;
      case "return":
        page.leave = page.runtime.subscribe(page.noteActivity);
        break;
      default:
        action satisfies never;
        return panic("Unknown action");
    }
    await settle(page);
    return action.op;
  },
  observe: (page) => ({
    words: structuredClone(Object.fromEntries(page.words)),
    taken: Object.fromEntries(page.server.taken),
    steered: structuredClone(page.server.steered),
    thread: [...page.thread],
    shown: Object.fromEntries(
      [...page.runtime.getSnapshot().questionAnswers].map(
        ([questionId, { status }]) => [questionId, status],
      ),
    ),
    posted: page.server.posts.map(({ questionId }) => questionId),
    isTaken: page.server.posts.some(
      ({ outcome }, index) => index === 0 && outcome !== null,
    ),
    runs: page.server.runs(),
    isRunning: page.server.run() !== null,
    isIdle: !page.runtime.getSnapshot().isLoading,
    unheard: [...page.server.unheard],
    openOnServer: page.server.open()?.requestId ?? null,
    shownQuestion: shownQuestion(page),
    preparing: page.preparing.length,
    viewing: page.leave !== null,
    asked: page.server.asked(),
  }),
  close: (page) => {
    page.closed = true;
    page.leave?.();
    page.leaveNetwork();
  },
});

export default test<Act, Record<string, never>, { chat: typeof chat }>({
  id: "chat-question-answers",
  maxSteps: 24,
  hosts: { chat },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.chat;
    const out: Choice<Act>[] = [];
    if (snap.openOnServer === null) {
      if (snap.isRunning && snap.asked < QUESTIONS.length) {
        out.push(choice<Act>({ op: "ask" }, 4));
      }
    } else {
      out.push(choice<Act>({ op: "close" }, 2));
      if (snap.viewing) {
        out.push(choice<Act>({ op: "submit" }, 3));
      }
    }
    if (snap.viewing) {
      out.push(choice<Act>({ op: "send" }, snap.openOnServer === null ? 1 : 3));
      if (snap.isRunning) {
        out.push(
          choice<Act>({ op: "leave" }, 1),
          // More often while an answer's response is out.
          choice<Act>({ op: "end" }, snap.isTaken ? 6 : 1),
        );
      } else if (snap.isIdle && snap.runs < RUNS.length) {
        out.push(choice<Act>({ op: "next" }, 6));
      }
    } else {
      out.push(choice<Act>({ op: "return" }, 3));
    }
    if (snap.preparing > 0) {
      out.push(choice<Act>({ op: "ready" }, 4));
    }
    if (snap.posted.length > 0) {
      // An answer that reached the server can only be heard of or lost.
      const replies = snap.isTaken
        ? [REPLIES.heard, REPLIES.lost]
        : Object.values(REPLIES);
      for (const reply of replies) {
        out.push(choice<Act>({ op: "reply", reply }, 2));
      }
      if (!snap.isTaken) {
        out.push(choice<Act>({ op: "take" }, 6));
      }
    }
    return out;
  },
  act(w, action) {
    w.hosts.chat.send(action);
  },
  check(w) {
    const {
      openOnServer,
      posted,
      shown,
      shownQuestion: cardQuestion,
      steered,
      taken,
      thread,
      unheard,
      viewing,
      words,
    } = w.snapshots.chat;
    assert(
      !viewing || openOnServer === null || cardQuestion === openOnServer,
      "open-question-shows-its-card",
      `server asks ${String(openOnServer)} while page shows ${String(cardQuestion)}`,
    );
    for (const [written, { askedAtSend, fate, runAtSend }] of Object.entries(
      words,
    )) {
      const takers = Object.entries(taken).flatMap(([questionId, all]) =>
        all.filter((each) => each === written).map(() => questionId),
      );
      const runs = steered.flatMap(({ runId, words: handed }) =>
        handed === written ? [runId] : [],
      );
      const messages = thread.filter((each) => each === written).length;
      const arrivals = takers.length + runs.length + messages;
      expect(arrivals <= 1, "words-never-sent-twice").toEqual(true);
      assert(
        takers.every((questionId) => questionId === askedAtSend),
        "answers-only-the-question-open-at-send",
        `${written} answered ${takers.join(", ")}, sent to ${String(askedAtSend)}`,
      );
      assert(
        askedAtSend === null || messages === 0,
        "words-for-a-question-never-become-a-message",
        `${written} was sent to ${String(askedAtSend)} and went into the thread`,
      );
      assert(
        runs.every((runId) => runId === runAtSend),
        "handed-only-to-the-run-at-send",
        `${written} went to ${runs.join(", ")}, sent in ${String(runAtSend)}`,
      );
      assert(
        fate !== "sent" || arrivals === 1,
        "never-shown-sent-before-it-is",
        `${written} reads as sent and is nowhere`,
      );
      assert(
        fate !== "kept" || arrivals === 0,
        "told-unsent-only-when-unsent",
        `${written} came back as unsent and arrived`,
      );
      // One lost answer leaves every later one to its question in doubt: the
      // same words may travel with other options.
      assert(
        fate !== "unconfirmed" ||
          (askedAtSend !== null && unheard.includes(askedAtSend)),
        "unconfirmed-only-after-a-lost-response",
        `${written} may have arrived, and every answer was heard`,
      );
      assert(
        // The run says what became of a message in its stream, which a page
        // that is left does not read.
        fate !== "sending" || posted.length > 0 || !viewing,
        "words-never-lost",
        `${written} waits for nothing`,
      );
    }
    for (const [questionId, status] of Object.entries(shown)) {
      assert(
        status !== "sent" || Object.hasOwn(taken, questionId),
        "card-never-shown-sent-before-it-is",
        `${questionId} reads as sent and holds no answer`,
      );
      assert(
        status !== "sending" || posted.includes(questionId),
        "card-never-waits-for-nothing",
        `${questionId} shows an answer on its way that is not`,
      );
    }
  },
});
