import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { extractMessageWorkspaceIds } from "@/api/handlers/chat/data-scope";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { getChatRefBindings } from "@/api/lib/chat/ref-token";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { ScriptedRun } from "@/api/tests/helpers/chat-scripted-provider";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// An answer that pauses to ask its member is written by more than one run.
// The matters of all its runs belong to it, and to the thread, for as long as
// the thread keeps the answer.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

/** Reads every matter's documents and returns only how many there are. */
const COUNT_DOCUMENTS_SCRIPT = `const { matters } = await external_list_matters({});
let count = 0;
for (const matter of matters) {
  const { documents } = await external_list_documents({ matter_id: matter.id });
  count += documents.length;
}
return count;`;
/** Returns the matters themselves, as the refs its model knows them by. */
const LIST_MATTERS_SCRIPT = `const { matters } = await external_list_matters({});
return matters.map(({ id }) => id);`;
const READ_CALL_ID = "call-read";
const APPROVAL_CALL_ID = "call-delete";

const says = (text: string): ScriptedTurn => ({
  type: "step",
  text,
  toolCalls: [],
});

/** Runs a script over the matters, then asks to delete a document. */
const firstRunOf = (typescriptCode: string): ScriptedRun => [
  {
    type: "step",
    toolCalls: [
      {
        arguments: JSON.stringify({ typescriptCode }),
        toolCallId: READ_CALL_ID,
        toolName: CODE_MODE_EXECUTE_TOOL_NAME,
      },
    ],
  },
  {
    type: "step",
    toolCalls: [
      {
        arguments: approvalToolArguments("old draft"),
        toolCallId: APPROVAL_CALL_ID,
        toolName: APPROVAL_TOOL_NAME,
      },
    ],
  },
];

const FAILS_BEFORE_ITS_FIRST_WORD: ScriptedRun = [
  { type: "fail-before-output", message: "The model is overloaded" },
];

/** How the run after the approval ends; it reads no matter. */
const SECOND_RUN: Record<string, ScriptedRun> = {
  "ends its answer": [says("Deleted.")],
  "fails before its first word": FAILS_BEFORE_ITS_FIRST_WORD,
};

const isNamedIn = (value: unknown, matters: readonly string[]) => {
  const text = JSON.stringify(value);
  return matters.filter((matter) => text.includes(matter));
};

type Conversation = {
  client: WebChatClient;
  harness: ChatHarness;
  threadId: SafeId<"chatThread">;
};

const openConversation = async (): Promise<Conversation> => {
  const harness = createApprovalHarness({
    model: installScriptedProvider({ testState }),
    ids,
    safeDb,
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return { client: await harness.openWebClient(threadId), harness, threadId };
};

const mattersOfThread = async (threadId: SafeId<"chatThread">) => {
  const thread = (
    await testDb
      .select({ matters: chatThreads.dataWorkspaceIds })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
  ).at(0);
  return thread?.matters.toSorted() ?? expect.unreachable("No thread");
};

const answerOf = async ({
  harness,
  threadId,
}: Conversation): Promise<ChatMessage> =>
  (await harness.readThreadMessages(threadId)).find(({ parts }) =>
    parts.some((part) => part.type === "tool-call" && part.id === READ_CALL_ID),
  ) ?? expect.unreachable("No answer with the reading call");

describe("an answer two runs wrote", () => {
  test.each(Object.entries(SECOND_RUN))(
    "keeps the matters of its first run when the second %s, through a later edit",
    async (_ending, secondRun) => {
      const conversation = await openConversation();
      const { client, harness, threadId } = conversation;
      const read = [ids.wsA1, ids.wsA2].toSorted();
      try {
        harness.script(threadId, firstRunOf(COUNT_DOCUMENTS_SCRIPT));
        await client.sendUserMessage(
          Bun.randomUUIDv7(),
          "Count my documents, then delete the old draft",
        );
        await client.settle();
        // The first run read both matters and named neither.
        const paused = await answerOf(conversation);
        expect(isNamedIn(paused.parts, read)).toEqual([]);
        expect(extractMessageWorkspaceIds(paused).toSorted()).toEqual(read);
        expect(await mattersOfThread(threadId)).toEqual(read);

        harness.script(threadId, secondRun);
        await client.approve(APPROVAL_CALL_ID, true);
        await client.settle();
        client.takeErrors();
        const continued = await answerOf(conversation);
        expect(isNamedIn(continued.parts, read)).toEqual([]);
        expect(await mattersOfThread(threadId)).toEqual(read);

        // The member writes a next message, then edits it: the thread keeps
        // the answer above it and forms its matters anew.
        const nextMessageId = Bun.randomUUIDv7();
        harness.script(threadId, [says("You are welcome.")]);
        await client.sendUserMessage(nextMessageId, "Thanks");
        await client.settle();
        harness.script(threadId, [says("Anything else?")]);
        const edited = await harness.send(
          harness.sendContext({
            edits: true,
            message: {
              id: toSafeId<"chatMessage">(nextMessageId),
              parts: [{ type: "text", content: "Thank you" }],
              role: "user",
            },
            runId: Bun.randomUUIDv7(),
            threadId,
          }),
        );
        expect(edited).toEqual({ status: "streamed" });
        await answerOf(conversation);
        expect(await mattersOfThread(threadId)).toEqual(read);
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );

  test("keeps how its refs are read when the second run writes nothing", async () => {
    const conversation = await openConversation();
    const { client, harness, threadId } = conversation;
    try {
      harness.script(threadId, firstRunOf(LIST_MATTERS_SCRIPT));
      await client.sendUserMessage(
        Bun.randomUUIDv7(),
        "List my matters, then delete the old draft",
      );
      await client.settle();
      const paused = await answerOf(conversation);
      expect(
        paused.metadata?.refContext === undefined
          ? []
          : getChatRefBindings(paused.metadata.refContext),
      ).not.toEqual([]);

      harness.script(threadId, FAILS_BEFORE_ITS_FIRST_WORD);
      await client.approve(APPROVAL_CALL_ID, true);
      await client.settle();
      client.takeErrors();
      const { metadata } = await answerOf(conversation);
      expect(metadata?.turnOutcome?.type).toBe("failed");
      expect(metadata?.refContext).toEqual(paused.metadata?.refContext);
      expect(metadata?.refEncoding).toBe(paused.metadata?.refEncoding);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});

describe("an edit of a thread's first message", () => {
  test("takes the matters only its removed answer named off the thread", async () => {
    const conversation = await openConversation();
    const { client, harness, threadId } = conversation;
    try {
      const questionId = Bun.randomUUIDv7();
      harness.script(threadId, [
        ...firstRunOf(COUNT_DOCUMENTS_SCRIPT).slice(0, 1),
        says("Eleven."),
      ]);
      await client.sendUserMessage(questionId, "Count my documents");
      await client.settle();
      expect(await mattersOfThread(threadId)).toEqual(
        [ids.wsA1, ids.wsA2].toSorted(),
      );

      harness.script(threadId, [says("A lease is a contract.")]);
      expect(
        await harness.send(
          harness.sendContext({
            edits: true,
            message: {
              id: toSafeId<"chatMessage">(questionId),
              parts: [{ type: "text", content: "What is a lease?" }],
              role: "user",
            },
            runId: Bun.randomUUIDv7(),
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      expect(await mattersOfThread(threadId)).toEqual([]);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
