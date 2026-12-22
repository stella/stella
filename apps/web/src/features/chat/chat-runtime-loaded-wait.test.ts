import { afterEach, beforeEach, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { CHAT_CONTINUATION_REJECTED_ERROR_CODE } from "@stll/api-contract";
import {
  ASK_USER_TOOL_NAME,
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import {
  createChatRuntime,
  resetChatRequestStateForTests,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import { showLocalChatMessages } from "@/features/chat/chat-runtime-registry";
import { buildWireSnapshot } from "@/features/chat/chat-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A page opened on a turn that waits on the member holds the answer as the
// server stored it, which differs from what a stream carries: a stored
// reference link names its matter, a streamed one the turn's own token.

const THREAD_ID = toChatThreadId("thread-loaded-wait");
const TURN_ID = "018f0000-0000-7000-8000-0000000000b1";
const PARKED_RUN_ID = "run-parked";
const QUESTION_ID = "018f0000-0000-7000-8000-0000000000e1";
const ANSWER_ID = "018f0000-0000-7000-8000-0000000000d1";
const FIRST_CALL_ID = "call-first";
const NEXT_CALL_ID = "call-next";
const ASK_INPUT = {
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};
const ASK_ANSWER = { answers: [{ answer: "Buyer", question: "Which side?" }] };

const clientToolInterrupt = (toolCallId: string, runId: string) => ({
  id: `client_tool_${toolCallId}`,
  message: `Client tool ${ASK_USER_TOOL_NAME} is ready to run`,
  metadata: {
    input: ASK_INPUT,
    kind: "client_tool",
    "tanstack:interruptBinding": {
      generation: 0,
      interruptId: `client_tool_${toolCallId}`,
      interruptedRunId: runId,
      kind: "client-tool-execution",
      outputSchemaHash: "server-owned",
      responseSchemaHash: "server-owned",
      toolCallId,
      toolName: ASK_USER_TOOL_NAME,
      v: 1,
    },
    toolName: ASK_USER_TOOL_NAME,
  },
  reason: "tanstack:client_tool_execution",
  responseSchema: {},
  toolCallId,
});

const askCall = (id: string) =>
  ({
    arguments: JSON.stringify(ASK_INPUT),
    id,
    input: ASK_INPUT,
    name: ASK_USER_TOOL_NAME,
    state: "input-complete",
    type: "tool-call",
  }) satisfies PersistedChatMessage["parts"][number];

const question = {
  id: QUESTION_ID,
  parts: [{ content: "Draft the agreement", type: "text" }],
  role: "user",
} satisfies PersistedChatMessage;

const resumeSnapshot = {
  pendingInterrupts: [clientToolInterrupt(FIRST_CALL_ID, PARKED_RUN_ID)],
  resumeState: { runId: PARKED_RUN_ID, threadId: THREAD_ID },
};

const storedMessages: PersistedChatMessage[] = [
  question,
  {
    id: ANSWER_ID,
    metadata: { resumeSnapshot },
    parts: [
      {
        content:
          "I’ll look in [Nordwind](#stella-workspace=01a27069-77e3-776a-9586-9633a4b53e72).",
        type: "text",
      },
      askCall(FIRST_CALL_ID),
    ],
    role: "assistant",
  },
];

/** The continuation's stream: the next card, then the answer as the server
 *  holds it, then the pause on that card. */
const continuation = (runId: string) => [
  { runId, threadId: THREAD_ID, type: "RUN_STARTED" },
  {
    parentMessageId: ANSWER_ID,
    toolCallId: NEXT_CALL_ID,
    toolCallName: ASK_USER_TOOL_NAME,
    toolName: ASK_USER_TOOL_NAME,
    type: "TOOL_CALL_START",
  },
  {
    delta: JSON.stringify(ASK_INPUT),
    toolCallId: NEXT_CALL_ID,
    type: "TOOL_CALL_ARGS",
  },
  {
    input: ASK_INPUT,
    toolCallId: NEXT_CALL_ID,
    toolCallName: ASK_USER_TOOL_NAME,
    toolName: ASK_USER_TOOL_NAME,
    type: "TOOL_CALL_END",
  },
  buildWireSnapshot([
    question,
    {
      id: ANSWER_ID,
      parts: [
        {
          content: "I’ll look in [Nordwind](#stella-workspace-ref=mat_1).",
          type: "text",
        },
        { ...askCall(FIRST_CALL_ID), output: ASK_ANSWER, state: "complete" },
        {
          content: JSON.stringify(ASK_ANSWER),
          state: "complete",
          toolCallId: FIRST_CALL_ID,
          type: "tool-result",
        },
        askCall(NEXT_CALL_ID),
      ],
      role: "assistant",
    },
  ]),
  {
    finishReason: "tool_calls",
    outcome: {
      interrupts: [clientToolInterrupt(NEXT_CALL_ID, runId)],
      type: "interrupt",
    },
    runId,
    threadId: THREAD_ID,
    type: "RUN_FINISHED",
  },
];

const previousFetch = globalThis.fetch;
beforeEach(() => {
  resetChatRequestStateForTests();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
});

test("answering a card on a page opened while its turn waited shows the next card", async () => {
  const posted: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/resume")) {
        return Response.json({
          resumeSnapshot,
          turnId: TURN_ID,
          type: "transcript",
        });
      }
      posted.push(`${init?.method ?? "GET"} ${url.pathname}`);
      const body: unknown = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      );
      const runId =
        typeof body === "object" && body !== null && "runId" in body
          ? String(body.runId)
          : "run-continued";
      return new Response(
        continuation(runId)
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(""),
        {
          headers: {
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
            "Content-Type": "text/event-stream",
          },
        },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  const errors: Error[] = [];
  const runtime = createChatRuntime({
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    context: undefined,
    initialMessages: storedMessages,
    key: { scope: "global", threadId: THREAD_ID },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  const probed = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (!runtime.getSnapshot().reconnecting) {
      probed.resolve(undefined);
    }
  });
  try {
    await probed.promise;
    await runtime.addToolResult({
      output: ASK_ANSWER,
      tool: ASK_USER_TOOL_NAME,
      toolCallId: FIRST_CALL_ID,
    });
    expect(errors).toEqual([]);
    expect(posted).toEqual(["POST /v1/chat"]);
    expect(
      runtime
        .getSnapshot()
        .messages.at(-1)
        ?.parts.flatMap((part) =>
          part.type === "tool-call" ? [`${part.id} ${part.state}`] : [],
        ),
      JSON.stringify({ oracle: "chat.live.tool-parts-once" }),
    ).toEqual([`${FIRST_CALL_ID} complete`, `${NEXT_CALL_ID} input-complete`]);
  } finally {
    unsubscribe();
  }
});

// Two cards one answer asked for: their answers go to the server together.
const twoCardsSnapshot = {
  ...resumeSnapshot,
  pendingInterrupts: [FIRST_CALL_ID, NEXT_CALL_ID].map((id) =>
    clientToolInterrupt(id, PARKED_RUN_ID),
  ),
};
const twoCards: PersistedChatMessage[] = [
  question,
  {
    id: ANSWER_ID,
    metadata: { resumeSnapshot: twoCardsSnapshot },
    parts: [askCall(FIRST_CALL_ID), askCall(NEXT_CALL_ID)],
    role: "assistant",
  },
];

/** When the member answers: as the page opens, or once the client restored
 *  the interrupts the turn waits on. Each continues the turn its own way. */
const TWO_CARDS_PAGES = [{ restored: false }, { restored: true }];

/** A page on a turn that waits on both cards, and what it posts. */
const openTwoCards = async (
  restored: boolean,
  respond: () => Response,
  {
    earlier = [],
    steps = [],
    targets,
  }: {
    earlier?: PersistedChatMessage[];
    /** What the answer did before it asked. */
    steps?: readonly PersistedChatMessage["parts"][number][];
    /** Read at each send, so a test can pick another. */
    targets?: { picked?: ChatRunTarget; stored?: ChatRunTarget };
  } = {},
) => {
  const posted: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/resume")) {
        return Response.json({
          resumeSnapshot: twoCardsSnapshot,
          turnId: TURN_ID,
          type: "transcript",
        });
      }
      posted.push(typeof init?.body === "string" ? init.body : "");
      return respond();
    },
    { preconnect: previousFetch.preconnect },
  );
  const runtime = createChatRuntime({
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    context: { getRunTarget: () => targets?.picked },
    storedRunTarget: targets?.stored,
    initialMessages: [
      ...earlier,
      ...twoCards.map((message) =>
        message.role === "assistant"
          ? { ...message, parts: [...steps, ...message.parts] }
          : message,
      ),
    ],
    key: { scope: "global", threadId: THREAD_ID },
    onError: () => undefined,
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  const probed = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (!runtime.getSnapshot().reconnecting) {
      probed.resolve(undefined);
    }
  });
  await probed.promise;
  if (restored) {
    await settle();
  }
  /** Answers a card; `heard` holds what the page was told, once it was. */
  const answer = (toolCallId: string, words: string) => {
    const heard: string[] = [];
    const delivery = runtime
      .answerAskUser({
        toolCallId,
        output: { answers: [{ question: "Which side?", answer: words }] },
      })
      .then((told) => {
        heard.push(told);
        return told;
      });
    return { delivery, heard };
  };
  const cardStates = () =>
    runtime
      .getSnapshot()
      .messages.at(-1)
      ?.parts.flatMap((part) =>
        part.type === "tool-call" ? [part.state] : [],
      );
  return { answer, cardStates, posted, runtime, unsubscribe };
};

const finishedRun = () =>
  new Response(
    [
      { runId: "run-continued", threadId: THREAD_ID, type: "RUN_STARTED" },
      {
        finishReason: "stop",
        outcome: { type: "success" },
        runId: "run-continued",
        threadId: THREAD_ID,
        type: "RUN_FINISHED",
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    {
      headers: {
        [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
        "Content-Type": "text/event-stream",
      },
    },
  );

/** Lets what the page does without a request on its way come to rest. */
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) {
    await setImmediate();
  }
};

test.each(TWO_CARDS_PAGES)(
  "the first of two cards is sent only with the request that carries both answers (restored: $restored)",
  async ({ restored }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      restored,
      finishedRun,
    );
    try {
      const answers = () =>
        [...runtime.getSnapshot().questionAnswers].map(
          ([id, { status }]) => `${id} ${status}`,
        );
      const first = answer(FIRST_CALL_ID, "Buyer words");
      expect(answers()).toEqual([`${FIRST_CALL_ID} sending`]);
      await settle();
      expect(posted).toEqual([]);
      expect(first.heard).toEqual([]);
      expect(answers()).toEqual([`${FIRST_CALL_ID} held`]);

      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "sent",
        "sent",
      ]);
      expect(answers()).toEqual([
        `${FIRST_CALL_ID} sent`,
        `${NEXT_CALL_ID} sent`,
      ]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("Buyer words");
      expect(posted[0]).toContain("Seller words");
      expect(posted[0]?.includes('"resume":[')).toBe(restored);
    } finally {
      unsubscribe();
    }
  },
);

test.each(TWO_CARDS_PAGES)(
  "a message that supersedes the turn leaves the first card's words unsent (restored: $restored)",
  async ({ restored }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      restored,
      finishedRun,
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      await settle();
      expect(first.heard).toEqual([]);

      await sendThreadChatMessage(runtime, {
        content: "Something else",
        id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
      });
      expect(await first.delivery).toBe("closed");
      expect(posted).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  },
);

test.each(TWO_CARDS_PAGES)(
  "a refused request gives both cards their answers back (restored: $restored)",
  async ({ restored }) => {
    const { answer, cardStates, unsubscribe } = await openTwoCards(
      restored,
      () =>
        Response.json(
          {
            code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            message: "Chat continuation does not match its awaited interaction",
          },
          { status: 400 },
        ),
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "not_sent",
        "not_sent",
      ]);
      await settle();
      expect(cardStates()).toEqual(["input-complete", "input-complete"]);
    } finally {
      unsubscribe();
    }
  },
);

test.each(TWO_CARDS_PAGES)(
  "a request without an answer gives both cards their answers back, as ones that may have arrived (restored: $restored)",
  async ({ restored }) => {
    const { answer, cardStates, unsubscribe } = await openTwoCards(
      restored,
      () => {
        throw new TypeError("Failed to fetch");
      },
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "unknown",
        "unknown",
      ]);
      await settle();
      expect(cardStates()).toEqual(["input-complete", "input-complete"]);
    } finally {
      unsubscribe();
    }
  },
);

test.each(TWO_CARDS_PAGES)(
  "a page that closes with one card open says the other's words are unsent (restored: $restored)",
  async ({ restored }) => {
    const { answer, cardStates, posted, runtime, unsubscribe } =
      await openTwoCards(restored, finishedRun);
    const first = answer(FIRST_CALL_ID, "Buyer words");
    await settle();
    unsubscribe();
    expect(await first.delivery).toBe("not_sent");
    expect(posted).toEqual([]);
    // Back on the page both cards ask again, and only new words are sent.
    expect(cardStates()).toEqual(["input-complete", "input-complete"]);
    const leave = runtime.subscribe(() => undefined);
    try {
      await settle();
      const again = answer(FIRST_CALL_ID, "Tenant words");
      await settle();
      expect(posted).toEqual([]);
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([again.delivery, second.delivery])).toEqual([
        "sent",
        "sent",
      ]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("Tenant words");
      expect(posted[0]).not.toContain("Buyer words");
    } finally {
      leave();
    }
  },
);

const LOCAL_TARGET = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatLocalRunTarget;

test.each([
  { page: "opened before", stored: CHAT_CLOUD_RUN_TARGET },
  { page: "opened after", stored: LOCAL_TARGET },
])(
  "an answer goes to the cloud turn that asked, on a page $page the member picked their computer",
  async ({ stored }) => {
    const { answer, posted, unsubscribe } = await openTwoCards(
      true,
      finishedRun,
      { targets: { picked: LOCAL_TARGET, stored } },
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "sent",
        "sent",
      ]);
      expect(posted).toHaveLength(1);
      expect(JSON.parse(posted[0] ?? "{}")).toMatchObject({
        forwardedProps: { runTarget: CHAT_CLOUD_RUN_TARGET },
      });
    } finally {
      unsubscribe();
    }
  },
);

const FULL_AUTO_CLOUD = {
  kind: "cloud",
  approvals: "full_auto",
} as const satisfies ChatRunTarget;

/** A call the member's computer ran in the answer that asks. */
const computerStep = {
  ...askCall("call-computer"),
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness },
  output: ASK_ANSWER,
  state: "complete",
} satisfies PersistedChatMessage["parts"][number];

test.each([
  {
    case: "stella's models at a level that is not the default",
    ran: FULL_AUTO_CLOUD,
    picked: CHAT_CLOUD_RUN_TARGET,
    steps: [],
  },
  {
    case: "the member's computer at a level that is not the default",
    ran: { ...LOCAL_TARGET, approvals: "auto" },
    picked: LOCAL_TARGET,
    steps: [computerStep],
  },
  {
    case: "the member's computer, with stella's models picked since",
    ran: { ...LOCAL_TARGET, approvals: "auto" },
    picked: CHAT_CLOUD_RUN_TARGET,
    steps: [computerStep],
  },
] as const)(
  "an answer goes on where its turn ran: $case",
  async ({ ran, picked, steps }) => {
    const { answer, posted, unsubscribe } = await openTwoCards(
      true,
      finishedRun,
      { steps, targets: { picked, stored: ran } },
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "sent",
        "sent",
      ]);
      expect(posted).toHaveLength(1);
      expect(JSON.parse(posted[0] ?? "{}")).toHaveProperty(
        "forwardedProps.runTarget",
        ran,
      );
    } finally {
      unsubscribe();
    }
  },
);

test("an answer to a turn this page sent keeps the level it was sent at", async () => {
  const targets: { picked: ChatRunTarget; stored: ChatRunTarget } = {
    picked: FULL_AUTO_CLOUD,
    stored: CHAT_CLOUD_RUN_TARGET,
  };
  const { answer, posted, runtime, unsubscribe } = await openTwoCards(
    false,
    finishedRun,
    { targets },
  );
  try {
    await sendThreadChatMessage(runtime, {
      content: "Something else",
      id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
    });
    showLocalChatMessages(runtime, () => [
      question,
      { id: ANSWER_ID, parts: [askCall(FIRST_CALL_ID)], role: "assistant" },
    ]);
    targets.picked = CHAT_CLOUD_RUN_TARGET;
    expect(await answer(FIRST_CALL_ID, "Buyer words").delivery).toBe("sent");
    const sentTo = { forwardedProps: { runTarget: FULL_AUTO_CLOUD } };
    expect(posted.map((body): unknown => JSON.parse(body))).toMatchObject([
      sentTo,
      sentTo,
    ]);
  } finally {
    unsubscribe();
  }
});

test("the next message goes where the member picked, not where the last turn ran", async () => {
  const { posted, runtime, unsubscribe } = await openTwoCards(
    true,
    finishedRun,
    { targets: { picked: LOCAL_TARGET, stored: CHAT_CLOUD_RUN_TARGET } },
  );
  try {
    await sendThreadChatMessage(runtime, {
      content: "Something else",
      id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
    });
    expect(JSON.parse(posted[0] ?? "{}")).toMatchObject({
      forwardedProps: { runTarget: LOCAL_TARGET },
    });
  } finally {
    unsubscribe();
  }
});
const EARLIER_CALL_ID = "call-earlier";
const EARLIER_ANSWER_ID = "018f0000-0000-7000-8000-0000000000d0";
/** An exchange before the two cards, whose own card was answered. */
const earlierExchange = (
  card: "answered" | "asking",
): PersistedChatMessage[] => [
  { ...question, id: "018f0000-0000-7000-8000-0000000000e0" },
  {
    id: EARLIER_ANSWER_ID,
    parts:
      card === "asking"
        ? [askCall(EARLIER_CALL_ID)]
        : [
            {
              ...askCall(EARLIER_CALL_ID),
              output: ASK_ANSWER,
              state: "complete",
            },
            {
              content: JSON.stringify(ASK_ANSWER),
              state: "complete",
              toolCallId: EARLIER_CALL_ID,
              type: "tool-result",
            },
          ],
    role: "assistant",
  },
];

test.each(TWO_CARDS_PAGES)(
  "an earlier card answered again carries no answer of the cards it rewinds (restored: $restored)",
  async ({ restored }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      restored,
      finishedRun,
      { earlier: earlierExchange("answered") },
    );
    try {
      const held = answer(FIRST_CALL_ID, "Buyer words");
      await settle();
      expect(held.heard).toEqual([]);
      // As an edit of the earlier answer does: the later messages go, and
      // its card asks again.
      showLocalChatMessages(runtime, () => earlierExchange("asking"));
      const again = answer(EARLIER_CALL_ID, "Tenant words");
      expect(await Promise.all([held.delivery, again.delivery])).toEqual([
        "closed",
        "sent",
      ]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("Tenant words");
      expect(posted[0]).not.toContain("Buyer words");
      expect([...runtime.getSnapshot().questionAnswers.keys()]).toEqual([
        EARLIER_CALL_ID,
      ]);
    } finally {
      unsubscribe();
    }
  },
);

test.each(TWO_CARDS_PAGES)(
  "answers are kept only for the questions the thread shows (restored: $restored)",
  async ({ restored }) => {
    const { answer, runtime, unsubscribe } = await openTwoCards(
      restored,
      finishedRun,
    );
    try {
      await Promise.all([
        answer(FIRST_CALL_ID, "Buyer words").delivery,
        answer(NEXT_CALL_ID, "Seller words").delivery,
      ]);
      expect(runtime.getSnapshot().questionAnswers.size).toBe(2);
      showLocalChatMessages(runtime, (messages) => messages.slice(0, 1));
      expect(runtime.getSnapshot().questionAnswers.size).toBe(0);
    } finally {
      unsubscribe();
    }
  },
);
