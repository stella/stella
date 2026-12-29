import type { AnyTextAdapter, StreamChunk } from "@tanstack/ai";
import { EventType } from "@tanstack/ai";
import { afterAll, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { compactChatMessagesForModel } from "@/api/handlers/chat/compaction";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { testModelAnalytics } from "@/api/tests/helpers/model-analytics";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreads: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  await releaseRlsFixture();
});

const ADDRESS = "tomas.vrbicky@harbourline.example";
const PLACEHOLDER = "[EMAIL_ADDRESS_1]";
const anonymized = { sendMode: CHAT_SEND_MODE.anonymized };
const answer = (text: string) =>
  ({ finishReason: "stop", text, type: "text" }) as const;

const PLACEHOLDER_TOKEN = /\[[A-Z][A-Z0-9_]*_\d+\]/gu;

/** Lists the placeholders of the transcript it reads. */
const listPlaceholders = (transcript: string): string =>
  `Wrote to ${[...new Set(transcript.match(PLACEHOLDER_TOKEN))].join(", ")}`;

const summarizerOf = (
  summarize: (transcript: string) => string,
  transcripts: string[],
) =>
  asTestRaw<AnyTextAdapter>({
    async *chatStream({
      messages,
    }: {
      messages: unknown;
    }): AsyncIterable<StreamChunk> {
      const transcript = JSON.stringify(messages);
      transcripts.push(transcript);
      const run = { runId: "summary-run", threadId: "summary-thread" };
      yield await Promise.resolve({ type: EventType.RUN_STARTED, ...run });
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "summary",
        delta: summarize(transcript),
      };
      yield { type: EventType.RUN_FINISHED, ...run, finishReason: "stop" };
    },
  });

/** A chat whose every turn after the first summarizes what came before. */
const createSummarizedChat = (summarize: (transcript: string) => string) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const model = installScriptedProvider({ testState });
  const transcripts: string[] = [];
  const harness = createApprovalHarness({
    compactMessages: async (props) =>
      await compactChatMessagesForModel({
        ...props,
        aiAnalytics: testModelAnalytics(),
        preserveTokens: 1,
        resolveTextModel: async () =>
          await Promise.resolve(
            asTestRaw<ResolvedTanStackTextModel>({
              adapter: summarizerOf(summarize, transcripts),
              keySource: "instance",
              modelId: "summary-model",
              modelOptions: {},
              provider: "openai",
            }),
          ),
        triggerTokens: 1,
      }),
    ids,
    model,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  const send = async (text: string, reply: string) => {
    const page = await harness.openWebClient(threadId);
    harness.script(threadId, [answer(reply)]);
    await page.sendUserMessage(Bun.randomUUIDv7(), text, anonymized);
    page.dispose();
  };
  return { harness, model, send, threadId, transcripts };
};

test("a summary names a value as the messages after it do, turn after turn", async () => {
  const { harness, model, send, threadId, transcripts } =
    createSummarizedChat(listPlaceholders);

  const requests = [
    `Write to ${ADDRESS}`,
    `Write to ${ADDRESS} again`,
    "Who was it?",
    `Was it ${ADDRESS}?`,
  ];
  for (const text of requests) {
    await send(text, `It went to ${PLACEHOLDER}.`);
  }

  // The first turn has no history to summarize; each later one has a longer.
  expect(transcripts).toHaveLength(requests.length - 1);
  const prompts = model.promptsOf(threadId);
  expect(prompts).toHaveLength(requests.length);
  for (const prompt of prompts.slice(1)) {
    expect(prompt.at(0)).toContain(`Wrote to ${PLACEHOLDER}`);
  }
  for (const request of [...prompts.flat(), ...transcripts]) {
    expect(request).not.toContain(ADDRESS);
    expect(new Set(request.match(PLACEHOLDER_TOKEN)).size).toBeLessThan(2);
  }
  const stored = await harness.readThreadMessages(threadId);
  expect(
    stored.filter(({ role }) => role === "assistant").map(({ parts }) => parts),
  ).toEqual(
    requests.map(() => [{ type: "text", content: `It went to ${ADDRESS}.` }]),
  );
  await harness.close();
});

test("a summary keeps a word that is spelled like a placeholder without its brackets", async () => {
  const summary = `The field EMAIL_ADDRESS_1 holds ${PLACEHOLDER}`;
  const { harness, model, send, threadId, transcripts } = createSummarizedChat(
    () => summary,
  );

  await send(`The field holds ${ADDRESS}`, "Noted.");
  await send("What does it hold?", "An address.");

  expect(transcripts).toHaveLength(1);
  expect(transcripts.at(0)).toContain(`holds ${PLACEHOLDER}`);
  expect(model.promptsOf(threadId).at(-1)?.at(0)).toContain(summary);
  await harness.close();
});

test.each([
  String.raw`\[EMAIL\_ADDRESS\_1\]`,
  String.raw`[EMAIL\_ADDRESS\_1]`,
  String.raw`\[EMAIL_ADDRESS_1\]`,
])(
  "a summary that writes a placeholder as %s names its value",
  async (spelling) => {
    const { harness, model, send, threadId } = createSummarizedChat(
      () => `It went to ${spelling}.`,
    );

    await send(`Write to ${ADDRESS}`, "Done.");
    await send("Who was it?", "An address.");

    expect(model.promptsOf(threadId).at(-1)?.at(0)).toContain(
      `It went to ${PLACEHOLDER}.`,
    );
    await harness.close();
  },
);

test("a placeholder the chat never sent stays text, and no value gets its number", async () => {
  const summary = `Asked [EMAIL_ADDRESS_2], then [EMAIL_ADDRESS _1] and ${PLACEHOLDER}`;
  const { harness, model, send, threadId } = createSummarizedChat(
    () => summary,
  );

  await send(`Write to ${ADDRESS}`, "Done.");
  await send("Now write to klara.hollensteiner@harbourline.example", "Done.");

  const [history, request] = model.promptsOf(threadId).at(-1) ?? [];
  expect(history).toContain(summary);
  expect(request).toContain("Now write to [EMAIL_ADDRESS_3]");
  await harness.close();
});
