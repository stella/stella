import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  createLocalChatRun,
  type LocalChatRun,
  type LocalRunContext,
} from "@/api/handlers/chat/local-run-chunks";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { EARLIER_READING_NOTE } from "@/api/lib/chat/document-reading-projection";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  createComputer,
  harnessChunks,
} from "@/api/tests/helpers/fake-local-computer";
import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";
import { savedReading } from "@/api/tests/helpers/saved-document-reading";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A chat whose earlier answers hold text with review tags goes on through the
// real send. What is checked is the request its model is handed.

// timeout: each test drives a whole turn through the send, the store and the web client.
setDefaultTimeout(120_000);

const PLAIN_READING = "The lease runs for five years.";
const MEMBER_WORDS = 'I wrote <review-delete author="me">this</review-delete>.';

let testDb: TestDatabase;
let ids: TestIds;
let scopedDb: ScopedDb;
let safeDb: SafeDb;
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

/** A stored chat with one tagged and one plain reading. */
const openChat = async (toolName: string) => {
  const threadId = createSafeId<"chatThread">();
  const answerId = createSafeId<"chatMessage">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Instalments",
    userId: ids.userA1,
  });
  seededThreadIds.push(threadId);
  await testDb.insert(chatMessages).values([
    {
      id: createSafeId<"chatMessage">(),
      threadId,
      userId: ids.userA1,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: MEMBER_WORDS }],
      }),
      createdAt: new Date("2026-06-01T10:00:00Z"),
    },
    {
      id: answerId,
      threadId,
      userId: ids.userA1,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [
          ...savedReading({
            id: "tagged",
            text: MARKED_DOCX_TEXT.stored,
            toolName,
          }),
          ...savedReading({ id: "plain", text: PLAIN_READING, toolName }),
          { type: "text", content: "Both are read." },
        ],
      }),
      createdAt: new Date("2026-06-01T10:01:00Z"),
    },
  ]);
  const local: { run: LocalChatRun | undefined } = { run: undefined };
  const harness = createApprovalHarness({
    ids,
    localRunOf: () => local.run,
    model: installScriptedProvider({ testState }),
    safeDb,
    scopedDb,
    testDb,
  });
  const client = await harness.openWebClient(threadId);
  const storedAnswer = async () =>
    JSON.stringify(
      await testDb
        .select({ content: chatMessages.content })
        .from(chatMessages)
        .where(eq(chatMessages.id, answerId)),
    );
  return { client, harness, local, storedAnswer, threadId };
};

const expectReadAsNote = (sent: string) => {
  expect(sent).not.toContain("gross-up");
  expect(sent).toContain(EARLIER_READING_NOTE.note);
  expect(sent).toContain(PLAIN_READING);
  // The member's own words are never read as a document's.
  expect(sent).toContain("<review-delete author=");
};

/** A run on the member's computer, recording what it is started with. */
const recordedLocalRun = async (threadId: SafeId<"chatThread">) => {
  const computer = createComputer();
  const started: string[] = [];
  const context: LocalRunContext = {
    ...computer.context,
    chatThreadId: threadId,
    owner: { organizationId: ids.orgA, userId: ids.userA1 },
    control: {
      ...computer.context.control,
      startRun: async (input) => {
        started.push(JSON.stringify(input));
        return await computer.context.control.startRun(input);
      },
    },
  };
  computer.events(
    await harnessChunks([
      { type: "text.completed", messageId: "answer", text: "I read it again." },
      { type: "turn.completed", usage: null, boundary: null },
    ]),
  );
  computer.finish();
  const run = createLocalChatRun(context, {
    type: "start",
    browserSiteGrants: [],
    agentPermissions: { limit: "none", stored: [] },
    target: {
      kind: "local",
      harness: "codex",
      model: "local-model",
      reasoningEffort: null,
      approvals: "ask",
    },
    network: { mode: "open" },
    auditNetworkRefusal: async () => {
      await Promise.resolve();
    },
  });
  return { run, started };
};

describe("a chat that goes on after a reading with review tags", () => {
  test("a cloud turn reads the note, and the stored answer stays", async () => {
    const { client, harness, storedAnswer, threadId } =
      await openChat("execute_typescript");
    try {
      const before = await storedAnswer();
      expect(before).toContain("gross-up");
      harness.script(threadId, [
        { finishReason: "stop", text: "I read it again.", type: "text" },
      ]);

      await client.sendUserMessage(Bun.randomUUIDv7(), "How many instalments?");
      await client.settle();

      expect(client.runtimeState().hasError).toBe(false);
      const prompts = harness.promptsOf(threadId);
      expect(prompts).toHaveLength(1);
      expectReadAsNote(JSON.stringify(prompts).replaceAll("\\", ""));
      expect(await storedAnswer()).toBe(before);
      expect(JSON.stringify(await harness.reloadView(threadId))).toContain(
        "gross-up",
      );
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("a run on the member's computer is started with the note", async () => {
    const { client, harness, local, storedAnswer, threadId } = await openChat(
      "mcp__stella__read_content_across_matters",
    );
    try {
      const before = await storedAnswer();
      const { run, started } = await recordedLocalRun(threadId);
      local.run = run;

      await client.sendUserMessage(Bun.randomUUIDv7(), "How many instalments?");
      await client.settle();

      expect(client.runtimeState().hasError).toBe(false);
      expect(started).toHaveLength(1);
      expectReadAsNote(started.join("").replaceAll("\\", ""));
      expect(await storedAnswer()).toBe(before);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
