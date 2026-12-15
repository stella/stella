import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { ANSWER_LANGUAGE_OF_QUESTION } from "@stll/locales";
import type { ChatAnswerLanguage } from "@stll/locales";
import { rejectionOf } from "@stll/property-testing/rejection";

import { user } from "@/api/db/auth-schema";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads, organizationSettings } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { buildAnswerLanguageSection } from "@/api/handlers/chat/chat-prompt";
import type { ChatSendRequest } from "@/api/handlers/chat/chat-schema";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import { readChatSendSettings } from "@/api/handlers/chat/send-settings";
import type { ChatSendSettings } from "@/api/handlers/chat/send-settings";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { getAuth } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A person's saved chat answer language reaches the prompt of their next
 * send, read from their account rather than from anything the browser
 * sends; the question's language, the default, adds nothing to it.
 */

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const streamChatMock = createChatStreamMock();

const sendMessage = createSendMessage({
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  indexThread: async () => undefined,
  loadExternalMcpTools: async () => {
    const close = async () => undefined;
    return {
      close,
      connectors: [],
      source: externalMcpToolsModule.createStellaMcpToolSource({
        closeClients: close,
        sourceTools: {},
      }),
      tools: {},
    };
  },
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChatMock,
  uploadMessageFiles: uploadMessageFilesWithRollback,
});
type SendMessageCtx = Parameters<typeof sendMessage.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
let savedLanguage: ChatAnswerLanguage;
const threadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  // The member's row-security scope, each callback in a real transaction.
  const memberScope = createScopedDb(
    testDb,
    [ids.wsA1, ids.wsA2],
    ids.orgA,
    ids.userA1,
  );
  scopedDb = async (callback) =>
    await memberScope(async (tx) => await callback(testTransaction(tx)));
  safeDb = toSafeDbMock(scopedDb);
  const [row] = await testDb
    .select({ chatAnswerLanguage: user.chatAnswerLanguage })
    .from(user)
    .where(eq(user.id, ids.userA1));
  savedLanguage = row?.chatAnswerLanguage ?? ANSWER_LANGUAGE_OF_QUESTION;
});

afterAll(async () => {
  await testDb
    .update(user)
    .set({ chatAnswerLanguage: savedLanguage })
    .where(eq(user.id, ids.userA1));
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

/** Saves the choice the way the profile does: through the account update
 *  hook, then into the user row. */
const saveAnswerLanguage = async (chatAnswerLanguage: ChatAnswerLanguage) => {
  const before = getAuth().options.databaseHooks.user.update.before;
  const accepted = await before({ chatAnswerLanguage }, null);
  expect(accepted.data["chatAnswerLanguage"]).toBe(chatAnswerLanguage);
  await testDb
    .update(user)
    .set({ chatAnswerLanguage })
    .where(eq(user.id, ids.userA1));
};

/** The language stored on the account row. */
const storedLanguage = async () => {
  const [row] = await testDb
    .select({ chatAnswerLanguage: user.chatAnswerLanguage })
    .from(user)
    .where(eq(user.id, ids.userA1));
  return row?.chatAnswerLanguage;
};

/** One send from the composer; returns the prompt the model received. */
const send = async (text: string) => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  const message: ChatSendRequest["message"] = {
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    parts: [{ content: text, type: "text" }],
    role: "user",
  };
  const forwardedProps = {
    contextMatterIds: [],
    message,
    runId: `run-${message.id}`,
    sendMode: CHAT_SEND_MODE.rawOverride,
    threadId,
    // The browser's own cue says English; the saved choice must win.
    userContext: {
      locale: "en",
      timezone: "Europe/Prague",
      userName: "Petra Harbrook",
    },
  };
  streamChatMock.mockClear();
  const result = await sendMessage.handler(
    asTestRaw<SendMessageCtx>({
      body: {
        threadId,
        runId: forwardedProps.runId,
        state: {},
        messages: [message],
        tools: [],
        context: [],
        forwardedProps,
        data: forwardedProps,
      },
      createAuditRecorder: () => async () => undefined,
      getAccessibleWorkspaces: async () => [
        { id: ids.wsA1, status: "active" },
        { id: ids.wsA2, status: "active" },
      ],
      getActiveWorkspaceIds: async () => [ids.wsA1, ids.wsA2],
      getWorkspaceAccess: async () => null,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
      pinServerValidatedWorkspaceId: () => false,
      recordAuditEvent: async () => undefined,
      request: new Request("http://localhost/v1/chat"),
      route: "/v1/chat" satisfies ApiRoutePath,
      headers: {},
      safeDb,
      scopedDb,
      set: { headers: {}, status: 200 },
      session: { activeOrganizationId: ids.orgA },
      // The session carries only who is asking; the handler reads the
      // stored choice itself.
      user: { id: ids.userA1, email: "member@example.test" },
    }),
  );
  expect(result).toBeInstanceOf(Response);
  return (
    asTestRaw<{ systemUntrusted?: string }[][]>(streamChatMock.mock.calls)
      .at(0)
      ?.at(0)?.systemUntrusted ?? ""
  );
};

describe("the saved chat answer language", () => {
  test("a fixed language reaches the prompt and the question's language adds nothing", async () => {
    await saveAnswerLanguage(ANSWER_LANGUAGE_OF_QUESTION);
    const sameAsQuestion = await send("What is the limitation period?");
    expect(sameAsQuestion).not.toContain("ANSWER LANGUAGE");
    expect(sameAsQuestion).toContain("User UI language (BCP-47): en");

    await saveAnswerLanguage("de");
    expect(await storedLanguage()).toBe("de");
    const fixed = await send("What is the limitation period?");
    const rule = buildAnswerLanguageSection("de");
    expect(rule).toContain("(BCP-47: de)");
    // The choice adds its section once and changes nothing else.
    expect(fixed.split(rule)).toHaveLength(2);
    expect(fixed.replace(`\n\n${rule}`, "")).toBe(sameAsQuestion);

    // Back to the question's language: the prompt is as it was.
    await saveAnswerLanguage(ANSWER_LANGUAGE_OF_QUESTION);
    expect(await send("What is the limitation period?")).toBe(sameAsQuestion);
  });

  test("the sender's settings arrive before the organization saves any of its own", async () => {
    await saveAnswerLanguage("de");
    const [account] = await testDb
      .select({ memoryInAnswers: user.memoryInAnswers })
      .from(user)
      .where(eq(user.id, ids.userA1));
    if (account === undefined) {
      throw new Error("The fixture member has no account row");
    }
    let read: ChatSendSettings | undefined;
    // An organization without a settings row yet, rolled back afterwards.
    await rejectionOf(
      testDb.transaction(async (tx) => {
        await tx
          .delete(organizationSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA));
        read = await readChatSendSettings(testTransaction(tx), {
          organizationId: ids.orgA,
          userId: ids.userA1,
        });
        tx.rollback();
      }),
    );
    expect(read).toEqual({
      aiInstructions: "",
      practiceJurisdictions: undefined,
      memoryInAnswers: account.memoryInAnswers,
      chatAnswerLanguage: "de",
    });
    await saveAnswerLanguage(ANSWER_LANGUAGE_OF_QUESTION);
  });

  test("an organization the member cannot see reads as no memory and the question's language", async () => {
    await saveAnswerLanguage("de");
    const foreign = await scopedDb(
      async (tx) =>
        await readChatSendSettings(tx, {
          organizationId: ids.orgB,
          userId: ids.userA1,
        }),
    );
    expect(foreign).toEqual({
      aiInstructions: "",
      practiceJurisdictions: undefined,
      memoryInAnswers: false,
      chatAnswerLanguage: ANSWER_LANGUAGE_OF_QUESTION,
    });
    await saveAnswerLanguage(ANSWER_LANGUAGE_OF_QUESTION);
  });

  test.each(["document", "zh", "", null, 1])(
    "the account update refuses a language outside the list: %j",
    async (chatAnswerLanguage) => {
      const before = getAuth().options.databaseHooks.user.update.before;
      expect(
        await rejectionOf(before({ chatAnswerLanguage }, null)),
      ).toMatchObject({
        status: "BAD_REQUEST",
        body: {
          message:
            "Choose a chat answer language from the list, or the language of the question",
        },
      });
    },
  );
});
