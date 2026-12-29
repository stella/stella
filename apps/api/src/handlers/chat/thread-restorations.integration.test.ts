import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  BROWSE_WEB_TOOL_NAME,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_CONTROL_TARGET_METADATA,
  BROWSER_CONTROL_TOOL_NAME,
  BROWSER_EXTENSION_STATUS,
} from "@stll/api-contract/browser-control";
import type {
  BrowserControlCommand,
  BrowserExtensionCapability,
} from "@stll/api-contract/browser-control";
import { createTestState } from "@stll/test-state";

import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  browsingThreadIdOf,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { seedActiveChatCompaction } from "@/api/tests/helpers/chat-compaction-checkpoint";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { connectWebExtension } from "@/api/tests/helpers/chat-web-extension";
import { pageResult } from "@/api/tests/helpers/subagent-part-fixtures";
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

const NAME = "Tomáš Vrbický";
const OTHER_NAME = "Klára Hollensteiner";

/** The placeholder the model was sent behind `words`. */
const placeholderAfter = (words: string, sent: string): string =>
  /^ \[PERSON_\d+\]/u.exec(sent.split(words).at(-1) ?? "")?.[0].trim() ??
  panic(`No placeholder was sent after "${words}"`);

const answer = (text: string) =>
  ({ finishReason: "stop", text, type: "text" }) as const;

/** Recognises one name at a time, or none. */
const createDetector = () => {
  let name: string | null = NAME;
  const detect: typeof anonymizeTextFields = async ({ fields }) => {
    const found = name;
    if (found === null || !fields.some((field) => field.includes(found))) {
      return await Promise.resolve(
        Result.ok({
          entityCount: 0,
          fields: [...fields],
          redactionMap: new Map<string, string>(),
        }),
      );
    }
    return await Promise.resolve(
      Result.ok({
        entityCount: 1,
        fields: fields.map((field) => field.replaceAll(found, "[PERSON_1]")),
        redactionMap: new Map([["[PERSON_1]", found]]),
      }),
    );
  };
  return {
    detect,
    recognise: (next: string | null) => {
      name = next;
    },
  };
};

const CONNECTED_BROWSER = {
  protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
  status: BROWSER_EXTENSION_STATUS.connected,
} as const satisfies BrowserExtensionCapability;

const createChat = (browserExtension?: () => BrowserExtensionCapability) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const detector = createDetector();
  const model = installScriptedProvider({ testState });
  const harness = createApprovalHarness({
    boundaryAnonymizer: detector.detect,
    browserExtension,
    ids,
    model,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  /** Sends `text` from a page that has just loaded the chat, and answers what
   *  the model was sent. */
  const send = async (
    text: string,
    turn: ScriptedTurn = answer("Hotovo."),
  ): Promise<string> => {
    const before = model.promptsOf(threadId).length;
    const page = await harness.openWebClient(threadId);
    harness.script(threadId, [turn]);
    await page.sendUserMessage(Bun.randomUUIDv7(), text, {
      sendMode: CHAT_SEND_MODE.anonymized,
    });
    page.dispose();
    return JSON.stringify(model.promptsOf(threadId).slice(before));
  };
  return { detector, harness, model, send, threadId };
};

type Chat = ReturnType<typeof createChat>;

const messageIdsOf = async ({ harness, threadId }: Chat) =>
  (await harness.readThreadMessages(threadId)).map(({ id }) =>
    toSafeId<"chatMessage">(id),
  );

/** What a later request loads of the chat. */
const LOADED = {
  "all of it": async () => {
    await Promise.resolve();
  },
  "what a summary left": async (chat: Chat) => {
    const [question, reply, next] = await messageIdsOf(chat);
    if (!question || !reply || !next) {
      panic("seed precondition failed: three stored messages");
    }
    await seedActiveChatCompaction({
      firstKeptMessageId: next,
      firstSummarizedMessageId: question,
      lastSummarizedMessageId: reply,
      summarizedMessageCount: 2,
      testDb: fixture.testDb,
      threadId: chat.threadId,
    });
    chat.harness.compacted(chat.threadId);
  },
  "its newest messages": async ({ threadId }: Chat) => {
    const { ids, testDb } = fixture;
    await testDb
      .update(chatMessages)
      .set({ createdAt: sql`${chatMessages.createdAt} - interval '2 days'` })
      .where(inArray(chatMessages.threadId, [threadId]));
    await testDb.insert(chatMessages).values(
      Array.from({ length: LIMITS.chatSendHistoryWindowMax }, (_, index) => ({
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        threadId,
        userId: ids.userA1,
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: `Bod ${index}` }],
        }),
        createdAt: sql`now() - interval '1 day' + ${index}::int * interval '1 second'`,
      })),
    );
  },
} as const satisfies Record<string, (chat: Chat) => Promise<void>>;

describe("a value sent once stays known when its turn has no answer", () => {
  test("because the model call failed", async () => {
    const chat = createChat();
    const placeholder = placeholderAfter(
      "Dopis pro",
      await chat.send(`Dopis pro ${NAME}`, {
        message: "Provider unavailable",
        type: "fail-before-output",
      }),
    );

    chat.detector.recognise(null);
    const later = await chat.send(`Ještě jednou pro ${NAME}`);

    expect(later).not.toContain(NAME);
    expect(later).toContain(`Ještě jednou pro ${placeholder}`);
    await chat.harness.close();
  });

  test("because it waits for an approval", async () => {
    const chat = createChat();
    const { harness, model, threadId } = chat;
    const callId = "call-NDA";
    const placeholder = placeholderAfter(
      "Dopis pro",
      await chat.send(`Dopis pro ${NAME}`, {
        arguments: approvalToolArguments("NDA"),
        toolCallId: callId,
        toolName: APPROVAL_TOOL_NAME,
        type: "tool-call",
      }),
    );

    chat.detector.recognise(null);
    const before = model.promptsOf(threadId).length;
    const page = await harness.openWebClient(threadId);
    harness.script(threadId, [answer("Hotovo.")]);
    await page.approve(callId, false);
    page.dispose();

    const later = JSON.stringify(model.promptsOf(threadId).slice(before));
    expect(later).not.toContain(NAME);
    expect(later).toContain(`Dopis pro ${placeholder}`);
    await harness.close();
  });
});

const ABSENT = { type: BROWSER_CONTROL_TARGET_METADATA.absent } as const;
const CLICK_COMMAND = {
  action: "click",
  page: { revision: "revision-1", url: "https://example.com/" },
  target: {
    context: ABSENT,
    href: ABSENT,
    name: "Otevřít",
    ref: "e:0:0.1",
    role: "button",
  },
} as const satisfies BrowserControlCommand;

/** Asks for something the browsing assistant looks up on a page, and answers
 *  what the assistant's model was sent. */
const browse = async (
  { harness, model, threadId }: Chat,
  turn: number,
): Promise<string> => {
  const stepId = `call-step-${turn}`;
  const browsingId = browsingThreadIdOf(threadId);
  const before = model.promptsOf(browsingId).length;
  const page = await harness.openWebClient(threadId);
  harness.script(threadId, [
    {
      arguments: JSON.stringify({ task: "Otevři spis" }),
      toolCallId: `call-browse-${turn}`,
      toolName: BROWSE_WEB_TOOL_NAME,
      type: "tool-call",
    },
  ]);
  harness.scriptBrowsing(threadId, [
    {
      arguments: JSON.stringify(CLICK_COMMAND),
      toolCallId: stepId,
      toolName: BROWSER_CONTROL_TOOL_NAME,
      type: "tool-call",
    },
  ]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Najdi spis", {
    sendMode: CHAT_SEND_MODE.anonymized,
  });
  harness.scriptBrowsing(threadId, [answer("Spis je otevřený.")]);
  harness.script(threadId, [answer("Hotovo.")]);
  await page.approve(stepId, true);
  page.dispose();
  return JSON.stringify(model.promptsOf(browsingId).slice(before));
};

describe("a value only a page the assistant read holds", () => {
  test("stays known to the chat's later requests", async () => {
    const extension = await connectWebExtension(() =>
      pageResult("spis", `Spis vede ${NAME}`),
    );
    try {
      const chat = createChat(() => CONNECTED_BROWSER);
      const first = await browse(chat, 1);
      const placeholder = placeholderAfter("Spis vede", first);
      expect(first).not.toContain(NAME);

      chat.detector.recognise(null);
      const again = await browse(chat, 2);
      expect(again).not.toContain(NAME);
      expect(again).toContain(`Spis vede ${placeholder}`);
      const later = await chat.send(`Dopis pro ${NAME}`);
      expect(later).not.toContain(NAME);
      expect(later).toContain(`Dopis pro ${placeholder}`);
      expect(extension.commands).toHaveLength(2);
      await chat.harness.close();
    } finally {
      extension.disconnect();
    }
  });
});

describe("a placeholder names one value for as long as the chat lives", () => {
  for (const [loaded, arrange] of Object.entries(LOADED)) {
    test(`a request that loads ${loaded}`, async () => {
      const chat = createChat();
      const placeholder = placeholderAfter(
        "Dopis pro",
        await chat.send(`Dopis pro ${NAME}`),
      );
      await chat.send("Děkuji");
      await arrange(chat);

      chat.detector.recognise(OTHER_NAME);
      const nextPlaceholder = placeholderAfter(
        "Kopie pro",
        await chat.send(`Kopie pro ${OTHER_NAME}`),
      );
      expect(nextPlaceholder).not.toBe(placeholder);

      chat.detector.recognise(null);
      const later = await chat.send(`Ještě jednou pro ${NAME}`);
      expect(later).not.toContain(NAME);
      expect(later).toContain(`Ještě jednou pro ${placeholder}`);
      await chat.harness.close();
    });
  }
});
