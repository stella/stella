import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { TANSTACK_AI_PROVIDERS } from "@stll/ai-catalog";
import type { TanStackAIProvider } from "@stll/ai-catalog";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatTurns, usageEvents } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { NEWEST_CHAT_TURN_FIRST } from "@/api/lib/chat/turn-order";
import {
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import { createPromptPrefixLedger } from "@/api/tests/helpers/chat-prompt-prefix";
import {
  REASONING_SIGNATURE,
  REASONING_TEXT,
} from "@/api/tests/helpers/provider-reasoning-answers";
import { toolCallAnswerFor } from "@/api/tests/helpers/provider-request-matrix";
import { cassetteFor } from "@/api/tests/helpers/provider-wire-cassette";
import type { ProviderWireExchange } from "@/api/tests/helpers/provider-wire-cassette";
import type { ProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import { replayedHarnessModel } from "@/api/tests/helpers/replayed-harness-model";
import {
  chatModelOf,
  renamed,
  shapeAnswerOf,
} from "@/api/tests/helpers/turn-outcome-matrix";
import {
  answersInterrupt,
  registerWireReplayedChat,
} from "@/api/tests/helpers/wire-replayed-chat";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// The turns a second model answers because the chat's own model said nothing:
// its call that asks first is answered once and only by its own answer, each
// model's call is recorded once, and what a model thought is stored with it
// and sent to it alone. A turn runs through the real send handler and
// `streamChat`, each model answered by a provider's real adapter reading a
// response off the wire (`provider-wire-replay.ts`), and the web app's own
// chat runtime reads it as the page does. Which attempts a second model may
// follow at all is in `second-model.integration.test.ts`; what every settled
// turn owes is in `turn-outcome.integration.test.ts`.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
let replay: ProviderWireReplay;

const { answersFor, cassettes, newThreadId, orgConfigOf, otherModelOf } =
  registerWireReplayedChat({
    file: import.meta.path,
    onFixture: (fixture) => {
      ({ ids, safeDb, scopedDb, testDb } = fixture);
    },
    onReplay: (active) => {
      replay = active;
    },
  });

/** What the first model thinks in these tests, apart from the second. */
const FIRST_THOUGHT = {
  text: "The draft may be one of two.",
  signature: `First${REASONING_SIGNATURE}`.replace("EqQB", () => "Zz"),
};

/** `exchanges` with what their model thinks reworded as `FIRST_THOUGHT`. */
const asFirstThought = (exchanges: readonly ProviderWireExchange[]) =>
  renamed(
    renamed(
      renamed(exchanges, REASONING_TEXT, FIRST_THOUGHT.text),
      REASONING_SIGNATURE,
      FIRST_THOUGHT.signature,
    ),
    "rs_cassette_reasoning",
    "rs_first_reasoning",
  );

// The chat model ends with `first`, which says nothing, so the second model
// answers: with a call that asks first.
const openSecondModelCall = async (
  provider: TanStackAIProvider,
  first: "empty" | "reasoning-only" = "empty",
  second: "plain" | "reasoning" = "plain",
) => {
  const threadId = newThreadId();
  replay.forgetSignedCalls();
  const answer = shapeAnswerOf(cassettes, provider, "tool-call");
  const silent = shapeAnswerOf(cassettes, provider, first);
  if ("notApplicable" in answer || "notApplicable" in silent) {
    return panic("The provider streams both answers");
  }
  const chatModel = chatModelOf(cassettes, provider);
  const secondModel = otherModelOf(provider);
  const text = cassetteFor(cassettes, provider, "text");
  const model = replayedHarnessModel({
    prompts: createPromptPrefixLedger(),
    provider,
    replay,
  });
  const harness = createApprovalHarness({
    ids,
    model,
    organizationAIConfig: orgConfigOf(provider, { fallback: true }),
    safeDb,
    scopedDb,
    testDb,
  });
  const client = await harness.openWebClient(threadId);
  replay.takeFindings();
  replay.answerSideCalls(
    answersFor(provider, asFirstThought(silent.exchanges), chatModel)
      .exchanges[0],
  );
  replay.serve(
    toolCallAnswerFor({
      cassette: answersFor(provider, answer.exchanges, secondModel),
      history: second,
      provider,
    }),
  );
  await client.sendUserMessage(Bun.randomUUIDv7(), "Delete the draft");
  await harness.expectSoundWebClient({ client, threadId });
  expect(harness.executions).toEqual([]);
  const [card, ...others] = client.cards();
  expect(others).toEqual([]);
  replay.serve(answersFor(provider, text.exchanges, secondModel));
  return {
    callId: card?.toolCallId ?? panic("The call waits on a card"),
    client,
    close: async () => {
      client.dispose();
      await harness.close();
      replay.answerSideCalls(undefined);
      replay.takeFindings();
    },
    harness,
    sentRequests: model.sentRequests,
    threadId,
  };
};

const latestTurnOf = async (threadId: SafeId<"chatThread">) => {
  const [turn] = await testDb
    .select({ runId: chatTurns.runId, status: chatTurns.status })
    .from(chatTurns)
    .where(eq(chatTurns.threadId, threadId))
    .orderBy(...NEWEST_CHAT_TURN_FIRST)
    .limit(1);
  return turn ?? panic("The thread has a turn");
};

describe.each(TANSTACK_AI_PROVIDERS)(
  "a call of the second model on %s",
  (provider) => {
    test.each([
      { approved: true, page: "reached", runs: 1 },
      { approved: false, page: "reached", runs: 0 },
      { approved: true, page: "read again", runs: 1 },
    ] as const)(
      "answered $approved on the page it $page",
      async ({ approved, page, runs }) => {
        const { callId, client, close, harness, threadId } =
          await openSecondModelCall(provider);
        try {
          if (page === "read again") {
            // The page reads its chat again when one of its settings changes.
            await client.setWebSearch(true);
          }
          await client.settle();
          const exchanges = harness.recordThread(threadId);
          await client.approve(callId, approved);
          expect(client.takeErrors()).toEqual([]);
          expect(answersInterrupt(exchanges)).toEqual([true]);
          expect(harness.executions).toHaveLength(runs);
          await harness.expectSoundWebClient({ client, threadId });
          expect((await latestTurnOf(threadId)).status).toBe("completed");
        } finally {
          await close();
        }
      },
    );
  },
);

const ATTEMPT_RUN_ID = "chat-1767000000000-k3x9q2a";

/** Stores the interrupt the thread waits on under the id of an attempt, as
 *  releases up to v0.9.148 did where the second model asked. */
const storeUnderAttempt = async (
  harness: ReturnType<typeof createApprovalHarness>,
  threadId: SafeId<"chatThread">,
) => {
  const { id } = await harness.lastAssistant(threadId);
  const [stored] = await testDb
    .update(chatMessages)
    .set({
      content: sql`regexp_replace(${chatMessages.content}::text, '("interruptedRunId": *)"[^"]+"', ${`\\1"${ATTEMPT_RUN_ID}"`})::jsonb`,
    })
    .where(eq(chatMessages.id, id))
    .returning({ content: chatMessages.content });
  expect(JSON.stringify(stored)).toContain(`"${ATTEMPT_RUN_ID}"`);
};

test.each(["its turn", "an attempt"] as const)(
  "a call of the second model stored under the run id of %s takes only its own answer, once",
  async (storedUnder) => {
    const elsewhere = await openSecondModelCall("openai");
    const otherRunId = (await latestTurnOf(elsewhere.threadId)).runId;
    const otherAsked = await elsewhere.harness.lastAssistant(
      elsewhere.threadId,
    );
    await elsewhere.close();
    const { callId, client, close, harness, threadId } =
      await openSecondModelCall("openai");
    try {
      client.dispose();
      if (storedUnder === "an attempt") {
        await storeUnderAttempt(harness, threadId);
      }
      const asked = await harness.lastAssistant(threadId);
      const interruptedRunId =
        (await latestTurnOf(threadId)).runId ?? panic("The turn has a run");
      const call = pendingApprovalCallOf(asked.parts);
      const own = {
        approvalId: call.approval.id,
        interruptedRunId,
        messageId: asked.id,
      };
      const answerWith = async ({
        approvalId,
        ...answer
      }: typeof own): Promise<unknown> =>
        await harness.sendUnchecked(
          harness.approveContext({
            ...answer,
            call: { ...call, approval: { ...call.approval, id: approvalId } },
            parts: asked.parts,
            threadId,
          }),
        );
      for (const { answer, code } of [
        {
          answer: { ...own, approvalId: "approval_of-another-call" },
          code: 400,
        },
        {
          answer: {
            ...own,
            interruptedRunId: otherRunId ?? panic("The other turn has a run"),
            messageId: otherAsked.id,
          },
          // Another chat's message is no part of this one.
          code: 409,
        },
      ]) {
        expect(await answerWith(answer)).toMatchObject({ code });
        expect(harness.executions).toEqual([]);
        expect((await latestTurnOf(threadId)).status).toBe("awaiting-user");
      }
      const opened = await harness.openWebClient(threadId);
      await opened.settle();
      await opened.approve(callId, true);
      opened.dispose();
      expect(harness.executions).toHaveLength(1);
      expect(await answerWith(own)).toMatchObject({ code: 400 });
      expect(harness.executions).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

test("a turn answered by the second model records each model's call once", async () => {
  const own = eq(usageEvents.userId, ids.userA1);
  const before = await testDb
    .select({ id: usageEvents.id })
    .from(usageEvents)
    .where(own);
  const { close, harness, threadId } = await openSecondModelCall("openai");
  try {
    await harness.awaitRunsSettled(threadId);
    const rows = await testDb
      .select({
        inputTokens: usageEvents.inputTokens,
        modelRole: usageEvents.modelRole,
        outputTokens: usageEvents.outputTokens,
      })
      .from(usageEvents)
      .where(
        and(
          own,
          notInArray(
            usageEvents.id,
            before.map(({ id }) => id),
          ),
        ),
      );
    expect(rows.map(({ modelRole }) => modelRole).toSorted()).toEqual([
      "chat",
      "reasoning",
    ]);
    const second = rows.find(({ modelRole }) => modelRole === "reasoning");
    const { metadata } = await harness.lastAssistant(threadId);
    // The message states the usage of the answer it holds, and what the whole
    // turn has spent of its budget.
    expect({
      completionTokens: metadata?.usage?.completionTokens,
      promptTokens: metadata?.usage?.promptTokens,
    }).toEqual({
      completionTokens: second?.outputTokens ?? undefined,
      promptTokens: second?.inputTokens ?? undefined,
    });
    expect(metadata?.turnSpend?.promptTokens).toBe(
      rows.reduce((sum, { inputTokens }) => sum + (inputTokens ?? 0), 0),
    );
  } finally {
    await close();
  }
});

test("a second model's call keeps the thinking before it, live and stored", async () => {
  const { callId, client, close, harness, threadId } =
    await openSecondModelCall("anthropic", "reasoning-only");
  try {
    const { parts } = await harness.lastAssistant(threadId);
    expect(parts.map(({ type }) => type)).toEqual(["thinking", "tool-call"]);
    expect(
      client
        .messages()
        .at(-1)
        ?.parts.map(({ type }) => type),
    ).toEqual(["thinking", "tool-call"]);
    await client.approve(callId, true);
    await harness.expectSoundWebClient({ client, threadId });
    expect(harness.executions).toHaveLength(1);
  } finally {
    await close();
  }
});

// Which of the providers is sent what its own model thought before a call.
const TAKES_ITS_OWN_THOUGHT = {
  anthropic: true,
  bedrock: false,
  google: true,
  mistral: false,
  openai: true,
  openrouter: false,
} as const satisfies Record<TanStackAIProvider, boolean>;

test.each(TANSTACK_AI_PROVIDERS)(
  "thinking is stored with the model that wrote it and sent to that model alone, on %s",
  async (provider) => {
    const { callId, client, close, harness, sentRequests, threadId } =
      await openSecondModelCall(provider, "reasoning-only", "reasoning");
    try {
      const { parts } = await harness.lastAssistant(threadId);
      expect(
        parts.flatMap((part) =>
          part.type === "thinking" ? [part.provenance?.model] : [],
        ),
      ).toEqual([chatModelOf(cassettes, provider), otherModelOf(provider)]);
      const before = sentRequests().length;
      await client.approve(callId, true);
      expect(client.takeErrors()).toEqual([]);
      const [request] = sentRequests().slice(before);
      const body = request?.body ?? panic("The allowed call is answered");
      expect({
        first: Object.values(FIRST_THOUGHT).filter((of) => body.includes(of)),
        own: [REASONING_TEXT, REASONING_SIGNATURE].some((of) =>
          body.includes(of),
        ),
      }).toEqual({ first: [], own: TAKES_ITS_OWN_THOUGHT[provider] });
    } finally {
      await close();
    }
  },
);

test.each([
  { knowsInterrupt: true, page: "has read the turn" },
  { knowsInterrupt: false, page: "still reads the turn" },
])(
  "a stored call whose binding names its attempt is answered on a page opened anew that $page",
  async ({ knowsInterrupt }) => {
    const { callId, client, close, harness, threadId } =
      await openSecondModelCall("openai");
    try {
      client.dispose();
      await storeUnderAttempt(harness, threadId);
      if (!knowsInterrupt) {
        harness.holdTurnReadUntilAnswer(threadId);
      }
      const opened = await harness.openWebClient(threadId);
      try {
        if (knowsInterrupt) {
          // No read of the page is open any more.
          await opened.settle();
        }
        const exchanges = harness.recordThread(threadId);
        await opened.approve(callId, true);
        expect(opened.takeErrors()).toEqual([]);
        expect(answersInterrupt(exchanges)).toEqual([knowsInterrupt]);
        expect(harness.executions).toHaveLength(1);
        expect((await latestTurnOf(threadId)).status).toBe("completed");
      } finally {
        opened.dispose();
      }
    } finally {
      await close();
    }
  },
);
