import { afterEach, beforeEach, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import * as v from "valibot";

import { CHAT_CONTINUATION_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { setChatConsult } from "@/features/chat/chat-consult-store";
import {
  createChatRuntime,
  resetChatRequestStateForTests,
  sendThreadChatMessage,
} from "@/features/chat/chat-runtime";
import { showLocalChatMessages } from "@/features/chat/chat-runtime-registry";
import {
  buildWireSnapshot,
  commandRefusal,
  UNREAD_APPROVAL_CEILING,
  UNREADABLE_REFUSALS,
} from "@/features/chat/chat-test-fixtures";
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
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    context: CLOUD_CHAT_SURFACE,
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

/** Where turns run, read at each send, so a test can change it. */
type Targets = {
  picked?: ChatRunTarget;
  stored?: ChatRunTarget;
  ceiling?: DesktopRunnerApprovalMode;
};

/** A page on a turn that waits on both cards, and what it posts. */
const openTwoCards = async (
  restored: boolean,
  respond: (init: RequestInit | undefined) => Response,
  {
    earlier = [],
    placed = null,
    targets = {},
  }: {
    earlier?: PersistedChatMessage[];
    /** The level the server says the turn runs at. */
    placed?: DesktopRunnerApprovalMode | null;
    targets?: Targets;
  } = {},
) => {
  const posted: string[] = [];
  const commandIds: (string | null)[] = [];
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
      commandIds.push(new Headers(init?.headers).get(CHAT_COMMAND_ID_HEADER));
      return respond(init);
    },
    { preconnect: previousFetch.preconnect },
  );
  const runtime = createChatRuntime({
    activeTurnId: toSafeId<"chatTurn">(TURN_ID),
    activeTurnApprovals: placed,
    context: {
      getRunTarget: () =>
        targets.picked ?? targets.stored ?? CHAT_CLOUD_RUN_TARGET,
    },
    approvalCeiling: {
      read: () => targets.ceiling,
      subscribe: () => () => undefined,
    },
    threadRunTarget: {
      read: () => targets.stored ?? CHAT_CLOUD_RUN_TARGET,
      keep: (target) => {
        targets.stored = target;
      },
    },
    initialMessages: [...earlier, ...twoCards],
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
  return { answer, cardStates, commandIds, posted, runtime, unsubscribe };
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

const refuseAnswers = (init: RequestInit | undefined) =>
  commandRefusal(
    init,
    {
      code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
      message: "Chat continuation does not match its awaited interaction",
    },
    400,
  );

test.each(TWO_CARDS_PAGES)(
  "a refused message ends the first card's answer as unsent (restored: $restored)",
  async ({ restored }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      restored,
      refuseAnswers,
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      await settle();
      expect(first.heard).toEqual([]);

      const sent = sendThreadChatMessage(runtime, {
        content: "Something else",
        id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
      });
      await Promise.allSettled([sent]);
      await settle();
      // Restored questions close as the message goes out.
      expect(first.heard).toEqual([restored ? "closed" : "not_sent"]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).not.toContain("Buyer words");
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
      refuseAnswers,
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

test.each(
  TWO_CARDS_PAGES.flatMap(({ restored }) =>
    UNREADABLE_REFUSALS.map(({ body, name }) => ({ body, name, restored })),
  ),
)(
  "a request refused for $name the page cannot read gives both cards their answers back (restored: $restored)",
  async ({ body, restored }) => {
    const { answer, cardStates, unsubscribe } = await openTwoCards(
      restored,
      () => Response.json(body, { status: 422 }),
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

test.each(
  TWO_CARDS_PAGES.flatMap(({ restored }) =>
    [401, 429, 503].map((status) => ({ restored, status })),
  ),
)(
  "answers whose repeat is refused with $status before the server looked may have arrived, and the same again are the same command (restored: $restored)",
  async ({ restored, status }) => {
    const { answer, cardStates, commandIds, unsubscribe } = await openTwoCards(
      restored,
      () => {
        switch (commandIds.length) {
          case 1:
            throw new TypeError("Failed to fetch");
          case 2:
          case 3:
            return Response.json({ message: "Refused" }, { status });
          default:
            return finishedRun();
        }
      },
    );
    const answerBoth = async (words: string) => {
      const told = await Promise.all([
        answer(FIRST_CALL_ID, words).delivery,
        answer(NEXT_CALL_ID, "Seller words").delivery,
      ]);
      await settle();
      return told;
    };
    try {
      expect(await answerBoth("Buyer words")).toEqual(["unknown", "unknown"]);
      expect(cardStates()).toEqual(["input-complete", "input-complete"]);
      // Other words are another command.
      expect(await answerBoth("Tenant words")).toEqual(["unknown", "unknown"]);
      expect(await answerBoth("Buyer words")).toEqual(["sent", "sent"]);
      const [first, repeat, other, again] = commandIds;
      expect(new Set([first, repeat, again]).size).toBe(1);
      expect(other).not.toBe(first);
      expect(commandIds).not.toContain(null);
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

const AUTO_CLOUD = {
  kind: "cloud",
  approvals: "auto",
} as const satisfies ChatRunTarget;

/** Where an answer to a turn that ran at Full auto goes, by what changed. */
const SINCE_FULL_AUTO = [
  {
    since: "nothing",
    now: { picked: FULL_AUTO_CLOUD, ceiling: "full_auto" },
    sent: FULL_AUTO_CLOUD,
  },
  {
    since: "the level was lowered",
    now: { picked: AUTO_CLOUD, ceiling: "full_auto" },
    sent: AUTO_CLOUD,
  },
  {
    since: "the ceiling was lowered",
    now: { picked: FULL_AUTO_CLOUD, ceiling: "auto" },
    sent: AUTO_CLOUD,
  },
  {
    since: "a computer was picked",
    now: { picked: LOCAL_TARGET, ceiling: "full_auto" },
    sent: FULL_AUTO_CLOUD,
  },
  {
    since: "a computer was picked, before the ceiling is read",
    now: { picked: LOCAL_TARGET },
    sent: CHAT_CLOUD_RUN_TARGET,
  },
  {
    since: "a computer was picked and the ceiling was lowered",
    now: { picked: LOCAL_TARGET, ceiling: "auto" },
    sent: AUTO_CLOUD,
  },
] as const satisfies readonly {
  since: string;
  now: Targets;
  sent: ChatRunTarget;
}[];

const runTargetsOf = (posted: readonly string[]) =>
  posted.map(
    (body) =>
      v.parse(
        v.object({ forwardedProps: v.object({ runTarget: v.unknown() }) }),
        JSON.parse(body),
      ).forwardedProps.runTarget,
  );

test.each(SINCE_FULL_AUTO)(
  "an answer on a page opened on the turn never exceeds what is allowed now: $since",
  async ({ now, sent }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      true,
      finishedRun,
      { placed: "full_auto", targets: { stored: FULL_AUTO_CLOUD, ...now } },
    );
    try {
      const first = answer(FIRST_CALL_ID, "Buyer words");
      const second = answer(NEXT_CALL_ID, "Seller words");
      expect(await Promise.all([first.delivery, second.delivery])).toEqual([
        "sent",
        "sent",
      ]);
      expect(runTargetsOf(posted)).toEqual([sent]);
      // The turn's steps in the browser go on at the level it was sent.
      expect(runtime.browserGate.levelFor(NEXT_CALL_ID)).toBe(sent.approvals);
    } finally {
      unsubscribe();
    }
  },
);

test.each([
  { placed: "plan", sent: "plan" },
  { placed: "ask", sent: "ask" },
  { placed: "auto", sent: "auto" },
  { placed: null, sent: "ask" },
] as const)(
  "an answer to a turn placed at $placed goes at $sent once its chat was raised",
  async ({ placed, sent }) => {
    const { answer, posted, runtime, unsubscribe } = await openTwoCards(
      true,
      finishedRun,
      {
        placed,
        targets: {
          picked: FULL_AUTO_CLOUD,
          stored: FULL_AUTO_CLOUD,
          ceiling: "full_auto",
        },
      },
    );
    try {
      expect(runtime.browserGate.levelFor(FIRST_CALL_ID)).toBe(sent);
      const answers = [
        answer(FIRST_CALL_ID, "Buyer words"),
        answer(NEXT_CALL_ID, "Seller words"),
      ];
      expect(
        await Promise.all(answers.map(async ({ delivery }) => await delivery)),
      ).toEqual(["sent", "sent"]);
      expect(runTargetsOf(posted)).toEqual([
        { kind: "cloud", approvals: sent },
      ]);
      expect(runtime.browserGate.levelFor(NEXT_CALL_ID)).toBe(sent);
    } finally {
      unsubscribe();
    }
  },
);

/** Sends a message at `sentAt`, then answers the card its turn shows. */
const answerOwnTurn = async (sentAt: ChatRunTarget, now: Targets) => {
  const targets: Targets = { picked: sentAt, stored: CHAT_CLOUD_RUN_TARGET };
  const page = await openTwoCards(false, finishedRun, { targets });
  await sendThreadChatMessage(page.runtime, {
    content: "Something else",
    id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2"),
  });
  const show = (callId: string) => {
    showLocalChatMessages(page.runtime, () => [
      question,
      { id: ANSWER_ID, parts: [askCall(callId)], role: "assistant" },
    ]);
  };
  show(FIRST_CALL_ID);
  Object.assign(targets, now);
  expect(await page.answer(FIRST_CALL_ID, "Buyer words").delivery).toBe("sent");
  return { ...page, show, targets };
};

test.each(SINCE_FULL_AUTO)(
  "an answer to a turn this page sent never exceeds what is allowed now: $since",
  async ({ now, sent }) => {
    const { posted, runtime, unsubscribe } = await answerOwnTurn(
      FULL_AUTO_CLOUD,
      now,
    );
    try {
      expect(runTargetsOf(posted)).toEqual([FULL_AUTO_CLOUD, sent]);
      expect(runtime.browserGate.levelFor(FIRST_CALL_ID)).toBe(sent.approvals);
    } finally {
      unsubscribe();
    }
  },
);

const CONSULT: ChatConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: LOCAL_TARGET.model },
  ],
};

/** Sends a consult with a computer picked, and shows the card its turn asks. */
const consultWithComputerPicked = async (
  { runtime }: Awaited<ReturnType<typeof openTwoCards>>,
  targets: Targets,
) => {
  const id = toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e2");
  targets.picked = LOCAL_TARGET;
  setChatConsult({ scope: "global", threadId: THREAD_ID }, CONSULT);
  await sendThreadChatMessage(runtime, { content: "Something else", id });
  showLocalChatMessages(runtime, () => [
    { ...question, id },
    { id: ANSWER_ID, parts: [askCall(FIRST_CALL_ID)], role: "assistant" },
  ]);
};

test.each([
  { kind: "cloud", stored: "plan", runs: "plan" },
  { kind: "cloud", stored: "ask", runs: "ask" },
  { kind: "cloud", stored: "auto", runs: "ask" },
  { kind: "cloud", stored: "full_auto", runs: "ask" },
  { kind: "local", stored: "plan", runs: "plan" },
  { kind: "local", stored: "ask", runs: "ask" },
  { kind: "local", stored: "auto", runs: "ask" },
  { kind: "local", stored: "full_auto", runs: "ask" },
] as const)(
  "a consult sent with a computer picked runs at $runs on a thread stored at $stored ($kind)",
  async ({ kind, runs, stored }) => {
    const targets: Targets = {
      stored:
        kind === "cloud"
          ? { kind, approvals: stored }
          : { ...LOCAL_TARGET, approvals: stored },
      ceiling: "full_auto",
    };
    const page = await openTwoCards(false, finishedRun, { targets });
    try {
      await consultWithComputerPicked(page, targets);
      expect(page.runtime.browserGate.levelFor(FIRST_CALL_ID)).toBe(runs);
      expect(await page.answer(FIRST_CALL_ID, "Buyer words").delivery).toBe(
        "sent",
      );
      expect(runTargetsOf(page.posted.slice(1))).toEqual([
        { kind: "cloud", approvals: runs },
      ]);
    } finally {
      page.unsubscribe();
    }
  },
);

/** The server's answer to a send, by what the page learns of it. */
const SEND_OUTCOMES = {
  accepted: finishedRun,
  refused: () =>
    Response.json({ message: "The chat could not be sent" }, { status: 422 }),
} as const satisfies Record<string, () => Response>;

test.each([
  { stored: "auto", sentAt: "plan", outcome: "accepted", runs: "plan" },
  { stored: "plan", sentAt: "auto", outcome: "accepted", runs: "ask" },
  { stored: "auto", sentAt: "plan", outcome: "refused", runs: "ask" },
  { stored: "plan", sentAt: "auto", outcome: "refused", runs: "plan" },
] as const)(
  "a consult runs at $runs on a page opened at $stored after its send at $sentAt was $outcome",
  async ({ outcome, runs, sentAt, stored }) => {
    const targets: Targets = {
      picked: { kind: "cloud", approvals: sentAt },
      stored: { kind: "cloud", approvals: stored },
      ceiling: "full_auto",
    };
    let respond: () => Response = SEND_OUTCOMES[outcome];
    const page = await openTwoCards(false, () => respond(), { targets });
    try {
      await sendThreadChatMessage(page.runtime, {
        content: "Draft it for the buyer",
        id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000e3"),
      });
      respond = finishedRun;
      await consultWithComputerPicked(page, targets);
      expect(page.runtime.browserGate.levelFor(FIRST_CALL_ID)).toBe(runs);
    } finally {
      page.unsubscribe();
    }
  },
);

test("a level raised since does not raise the turn, nor one an answer lowered", async () => {
  const { answer, posted, show, targets, unsubscribe } = await answerOwnTurn(
    AUTO_CLOUD,
    { picked: FULL_AUTO_CLOUD, ceiling: "full_auto" },
  );
  try {
    show(NEXT_CALL_ID);
    targets.picked = CHAT_CLOUD_RUN_TARGET;
    expect(await answer(NEXT_CALL_ID, "Seller words").delivery).toBe("sent");
    show(FIRST_CALL_ID);
    targets.picked = FULL_AUTO_CLOUD;
    expect(await answer(FIRST_CALL_ID, "Tenant words").delivery).toBe("sent");
    expect(runTargetsOf(posted)).toEqual([
      AUTO_CLOUD,
      AUTO_CLOUD,
      CHAT_CLOUD_RUN_TARGET,
      CHAT_CLOUD_RUN_TARGET,
    ]);
  } finally {
    unsubscribe();
  }
});

test.each(TWO_CARDS_PAGES)(
  "an answer refused above the ceiling keeps its question, whose next answer is within every ceiling (restored: $restored)",
  async ({ restored }) => {
    const targets: Targets = {
      picked: FULL_AUTO_CLOUD,
      stored: FULL_AUTO_CLOUD,
      ceiling: "full_auto",
    };
    const { answer, cardStates, posted, unsubscribe } = await openTwoCards(
      restored,
      (init) =>
        posted.length > 1
          ? finishedRun()
          : commandRefusal(
              init,
              {
                code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
                message: "Above the organization's limit",
              },
              403,
            ),
      { placed: "full_auto", targets },
    );
    const answerBoth = async () =>
      await Promise.all([
        answer(FIRST_CALL_ID, "Buyer words").delivery,
        answer(NEXT_CALL_ID, "Seller words").delivery,
      ]);
    try {
      expect(await answerBoth()).toEqual(["not_sent", "not_sent"]);
      await settle();
      expect(cardStates()).toEqual(["input-complete", "input-complete"]);

      expect(await answerBoth()).toEqual(["sent", "sent"]);
      expect(runTargetsOf(posted)).toEqual([
        FULL_AUTO_CLOUD,
        CHAT_CLOUD_RUN_TARGET,
      ]);
    } finally {
      unsubscribe();
    }
  },
);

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
