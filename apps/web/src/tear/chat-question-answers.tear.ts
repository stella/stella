import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { setImmediate } from "node:timers/promises";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  type ChatLocalRunRequestAsk,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_TURN_STEERING,
} from "@stll/api-contract/chat-send-intent";

import { openSendWaitOf } from "@/components/chat/chat-ui-tools";
import {
  type ChatSendDestination,
  chatSendDestination,
  type ChatThreadSendRead,
  routeMessage,
} from "@/features/chat/chat-question-reply";
import { createChatRuntime } from "@/features/chat/chat-runtime";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A run on the member's computer asks questions beside its turn; the member
// answers from the card or from the composer, leaves the thread and comes
// back, and responses get lost. The page is the production runtime and the
// composer's production routing; the server and the network are the model's.

const RUN_ID = "run-local";
const THREAD_ID = "thread-local";
const ANSWER_ID = "answer-local";
const TURN_ID = "018f0000-0000-7000-8000-0000000000d1";

const QUESTIONS = [
  { call: "call-one", id: "018f0000-0000-7000-8000-0000000000a1" },
  { call: "call-two", id: "018f0000-0000-7000-8000-0000000000a2" },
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
  /** The network settles the oldest answer on its way. */
  | { op: "reply"; reply: Reply }
  | { op: "leave" }
  | { op: "return" };

type Fate =
  "preparing" | "sending" | "sent" | "kept" | "unconfirmed" | "thread";

/** Words the member wrote, from the composer or on a card. */
type Words = {
  /** The question open when the member sent them. */
  readonly askedAtSend: string | null;
  fate: Fate;
};

type Post = {
  readonly questionId: string;
  readonly words: string;
  readonly answer: (response: Response) => void;
  readonly fail: (error: Error) => void;
};

type Snap = {
  words: Record<string, Words>;
  /** The words each question took, in order. */
  taken: Record<string, readonly string[]>;
  /** The messages the thread took, in order. */
  thread: readonly string[];
  /** Where the page shows each question's answer. */
  shown: Record<string, string>;
  /** The questions an answer is on its way to. */
  posted: readonly string[];
  /** The questions with an answer the page never heard back about. */
  unheard: readonly string[];
  openOnServer: string | null;
  preparing: number;
  viewing: boolean;
  asked: number;
};

const requestOf = (
  { call, id }: (typeof QUESTIONS)[number],
  status: "pending" | "resolved",
): ChatLocalRunRequest => {
  const ask: ChatLocalRunRequestAsk = {
    kind: "question",
    questions: [
      {
        id: "law",
        header: "Governing law",
        prompt: "Which law governs the lease?",
        options: [],
        allowsFreeText: true,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  return status === "pending"
    ? { requestId: id, toolCallId: call, status, ask }
    : { requestId: id, toolCallId: call, status, ask };
};

const answerBodySchema = v.object({
  answer: v.object({
    answers: v.object({ law: v.tuple([v.string()]) }),
  }),
});

/** The server: the run's stream, its questions, and what it took. */
const createServer = () => {
  const encoder = new TextEncoder();
  const log: unknown[] = [
    { type: "RUN_STARTED", runId: RUN_ID, threadId: THREAD_ID },
    { type: "TEXT_MESSAGE_START", messageId: ANSWER_ID, role: "assistant" },
  ];
  let joined: ReadableStreamDefaultController<Uint8Array> | null = null;
  const requests = new Map<string, ChatLocalRunRequest>();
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
  const append = (...events: unknown[]) => {
    for (const event of events) {
      write(event, log.length);
      log.push(event);
    }
  };
  const restate = () => {
    append({
      type: "TEXT_MESSAGE_START",
      messageId: ANSWER_ID,
      role: "assistant",
      metadata: {
        [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [...requests.values()],
      },
    });
  };
  const open = () =>
    [...requests.values()].find(({ status }) => status === "pending");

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
        words: answer.answers.law[0],
        answer: settled.resolve,
        fail: settled.reject,
      });
      return await settled.promise;
    }
    if (pathname.endsWith("/join")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            joined = controller;
            for (const [index, event] of log.entries()) {
              write(event, index);
            }
          },
          cancel: () => {
            joined = null;
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    return Response.json({ type: "running", turnId: TURN_ID, runId: RUN_ID });
  };

  /** What the run says to `post`, taking its words if it still asks. */
  const decide = ({ questionId, words }: Post) => {
    if (open()?.requestId !== questionId || taken.has(questionId)) {
      return { type: "already_resolved" };
    }
    taken.set(questionId, [words]);
    return { type: "answered" };
  };
  const close = () => {
    const asked = open();
    if (asked === undefined) {
      return;
    }
    requests.set(
      asked.requestId,
      requestOf(
        QUESTIONS.find(({ id }) => id === asked.requestId) ??
          panic("Unknown question"),
        "resolved",
      ),
    );
    restate();
  };
  return {
    asked: () => requests.size,
    close,
    open,
    posts,
    serve,
    taken,
    unheard,
    ask: () => {
      const next = QUESTIONS[requests.size] ?? panic("No question left");
      requests.set(next.id, requestOf(next, "pending"));
      append(
        {
          type: "TOOL_CALL_START",
          parentMessageId: ANSWER_ID,
          toolCallId: next.call,
          toolCallName: CHAT_LOCAL_RUN_QUESTION_TOOL,
          toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
        },
        { type: "TOOL_CALL_ARGS", toolCallId: next.call, delta: "{}" },
        {
          type: "TOOL_CALL_END",
          toolCallId: next.call,
          toolCallName: CHAT_LOCAL_RUN_QUESTION_TOOL,
          toolName: CHAT_LOCAL_RUN_QUESTION_TOOL,
          input: {},
        },
      );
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
  const leaveNetwork = joinNetwork(server.serve);
  const runtime = createChatRuntime({
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
    context: undefined,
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
    reloadThread: () => undefined,
  });
  return {
    closed: false,
    leaveNetwork,
    runtime,
    server,
    leave: runtime.subscribe(() => undefined),
    preparing: [],
    thread: [],
    words: new Map(),
  };
};

const readThread = ({ runtime }: Page): ChatThreadSendRead => {
  const { isLoading, localRunQuestion, messages, turnSteering } =
    runtime.getSnapshot();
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
    };
  }
  return {
    state: isLoading
      ? { type: "working", steering: turnSteering }
      : { type: "idle" },
    waiting,
  };
};

const shownQuestion = ({ runtime }: Page): string | null =>
  runtime.getSnapshot().localRunQuestion?.interruptId ?? null;

const write = (page: Page): string => {
  const words = `words-${String(page.words.size)}`;
  page.words.set(words, {
    askedAtSend: shownQuestion(page),
    fate: "preparing",
  });
  return words;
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
      written.fate =
        route.reason === "answer_unconfirmed" ? "unconfirmed" : "kept";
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
  const delivery = await page.runtime.answerLocalRunQuestion(questionId, {
    law: [words],
  });
  if (delivery === "sent") {
    written.fate = "sent";
    return;
  }
  written.fate = delivery === "unknown" ? "unconfirmed" : "kept";
};

/** Lets the page hear all that is on its way to it. */
const settle = async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    await setImmediate();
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
      case "reply":
        page.server.reply(action.reply);
        break;
      case "leave":
        page.leave?.();
        page.leave = null;
        break;
      case "return":
        page.leave = page.runtime.subscribe(() => undefined);
        break;
      default:
        action satisfies never;
        return panic("Unknown action");
    }
    await settle();
    return action.op;
  },
  observe: (page) => ({
    words: structuredClone(Object.fromEntries(page.words)),
    taken: Object.fromEntries(page.server.taken),
    thread: [...page.thread],
    shown: Object.fromEntries(
      [...page.runtime.getSnapshot().questionAnswers].map(
        ([questionId, { status }]) => [questionId, status],
      ),
    ),
    posted: page.server.posts.map(({ questionId }) => questionId),
    unheard: [...page.server.unheard],
    openOnServer: page.server.open()?.requestId ?? null,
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
  maxSteps: 18,
  hosts: { chat },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.chat;
    const out: Choice<Act>[] = [];
    if (snap.openOnServer === null) {
      if (snap.asked < QUESTIONS.length) {
        out.push(choice<Act>({ op: "ask" }, 4));
      }
    } else {
      out.push(choice<Act>({ op: "close" }, 2));
      if (snap.viewing) {
        out.push(choice<Act>({ op: "submit" }, 3));
      }
    }
    if (snap.viewing) {
      out.push(choice<Act>({ op: "send" }, 3), choice<Act>({ op: "leave" }, 1));
    } else {
      out.push(choice<Act>({ op: "return" }, 3));
    }
    if (snap.preparing > 0) {
      out.push(choice<Act>({ op: "ready" }, 4));
    }
    if (snap.posted.length > 0) {
      for (const reply of Object.values(REPLIES)) {
        out.push(choice<Act>({ op: "reply", reply }, 2));
      }
    }
    return out;
  },
  act(w, action) {
    w.hosts.chat.send(action);
  },
  check(w) {
    const { posted, shown, taken, thread, unheard, words } = w.snapshots.chat;
    for (const [written, { askedAtSend, fate }] of Object.entries(words)) {
      const takers = Object.entries(taken).flatMap(([questionId, all]) =>
        all.filter((each) => each === written).map(() => questionId),
      );
      const arrivals =
        takers.length + thread.filter((each) => each === written).length;
      expect(arrivals <= 1, "words-never-sent-twice").toEqual(true);
      assert(
        takers.every((questionId) => questionId === askedAtSend),
        "answers-only-the-question-open-at-send",
        `${written} answered ${takers.join(", ")}, sent to ${String(askedAtSend)}`,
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
        fate !== "sending" || posted.length > 0,
        "words-never-lost",
        `${written} waits for nothing`,
      );
    }
    for (const [questionId, status] of Object.entries(shown)) {
      assert(
        status !== "sent" || (taken[questionId]?.length ?? 0) > 0,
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
