import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { startedActionsText } from "@stll/api-contract/chat-started-actions";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { createTestState } from "@stll/test-state";

import {
  chatThreads,
  chatToolGrants,
  chatTurns,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { WEB_SEARCH_TOOL_NAME } from "@/api/handlers/chat/tools/web-search-tools";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { NEWEST_CHAT_TURN_FIRST } from "@/api/lib/chat/turn-order";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// Which attempts a second model may follow when the first answers nothing.
// Each turn runs through the web app's chat runtime and the send route; calls
// are counted where they arrive.

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];
const connectorId = createSafeId<"mcpConnector">();

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  const { ids, testDb } = fixture;
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    // The approval tool is `mcp__external__delete`.
    slug: "external",
    displayName: "External",
    description: "",
    url: "https://external.example.test/mcp",
    authType: "bearer",
  });
  await testDb.insert(mcpUserConnections).values({
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
    enabled: true,
    writePolicy: "allow_writes",
  });
});

afterAll(async () => {
  const { testDb } = fixture;
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  // Its grants go with it.
  await testDb.delete(mcpConnectors).where(eq(mcpConnectors.id, connectorId));
  await releaseRlsFixture();
});

const CALL_ID = "call-under-test";
const EMPTY = { finishReason: "stop", text: "", type: "text" } as const;

const CONNECTOR_CALL = {
  arguments: approvalToolArguments("NDA"),
  toolCallId: CALL_ID,
  toolName: APPROVAL_TOOL_NAME,
  type: "tool-call",
} as const;

const SEARCH_CALL = {
  arguments: JSON.stringify({
    freshness: "any",
    jurisdiction: "global",
    maxResults: 6,
    query: "notice periods",
  }),
  toolCallId: CALL_ID,
  toolName: WEB_SEARCH_TOOL_NAME,
  type: "tool-call",
} as const;

/** What a web search meets. */
const SEARCH_ENDS = {
  answers: async () => await Promise.resolve({ results: [] }),
  "times out": async () =>
    await withTimeout(
      async () => await Promise.withResolvers<never>().promise,
      {
        label: "The search",
        timeoutMs: 1, // timeout under test
      },
    ),
} as const;

const openChat = async ({
  failing = [],
  searchEnds = "answers",
}: {
  failing?: readonly string[];
  searchEnds?: keyof typeof SEARCH_ENDS;
} = {}) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const searches: string[] = [];
  const harness = createApprovalHarness({
    failingApprovalNames: failing,
    grantableApprovalConnectorId: connectorId,
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    sources: {
      web: {
        urlFetcher: null,
        webSearchProvider: {
          name: "tavily",
          search: async ({ query }) => {
            searches.push(query);
            return await SEARCH_ENDS[searchEnds]();
          },
        },
      },
    },
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  const page = await harness.openWebClient(threadId);
  await page.setWebSearch(true);
  return { harness, page, searches, threadId };
};

type Chat = Awaited<ReturnType<typeof openChat>>;

const withChat = async (
  options: Parameters<typeof openChat>[0],
  run: (chat: Chat) => Promise<void>,
) => {
  const chat = await openChat(options);
  try {
    await run(chat);
  } finally {
    chat.page.dispose();
    await chat.harness.close();
  }
};

/** The call waits, on a page that has just opened the chat. */
const reopenedWith = async (
  { harness, page, threadId }: Chat,
  call: typeof CONNECTOR_CALL | typeof SEARCH_CALL,
): Promise<WebChatClient> => {
  harness.script(threadId, [call]);
  await page.sendUserMessage(Bun.randomUUIDv7(), "Go ahead");
  await harness.expectSoundWebClient({ client: page, threadId });
  page.dispose();
  harness.takeModels(threadId);
  return await harness.openWebClient(threadId);
};

/** The member always allows the connected service in this chat. */
const grantConnector = async (threadId: SafeId<"chatThread">) => {
  const { ids, testDb } = fixture;
  await testDb.insert(chatToolGrants).values({
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope: "conversation",
    chatThreadId: threadId,
    mcpConnectorId: connectorId,
  });
};

const latestTurn = async (threadId: SafeId<"chatThread">) => {
  const [turn] = await fixture.testDb
    .select({
      failureCode: chatTurns.failureCode,
      failureRetryable: chatTurns.failureRetryable,
      status: chatTurns.status,
    })
    .from(chatTurns)
    .where(eq(chatTurns.threadId, threadId))
    .orderBy(...NEWEST_CHAT_TURN_FIRST)
    .limit(1);
  return turn ?? panic("The chat has a turn");
};

const FAILED_AS_EMPTY = {
  failureCode: "empty-response",
  failureRetryable: true,
  status: "failed",
} as const;

/** What the notice of the turn's empty answer names, and as what. */
const noticeOf = (
  messages:
    readonly Parameters<typeof startedActionsText>[0][number][] | undefined,
) =>
  startedActionsText(messages ?? [], {
    title: ({ name }) => name,
    delegated: () => "delegated",
    list: (names) => names.join(", "),
    more: ({ action, count }) => `${action} +${count}`,
    done: ({ done }) => `done: ${done}`,
    unknown: ({ unknown }) => `unknown: ${unknown}`,
    mixed: ({ done, unknown }) => `done: ${done}; unknown: ${unknown}`,
  });

const DELETE_NAMED = "Delete (External)";

const resultsIn = (
  messages: readonly { parts: readonly { type: string }[] }[],
) =>
  messages
    .flatMap(({ parts }) => parts)
    .filter(({ type }) => type === "tool-result");

/**
 * Allows the waiting call and lets the model answer nothing: the turn ends as
 * failed on that model, and keeps the call's one result.
 */
const expectNoSecondModel = async (
  { harness, searches, threadId }: Chat,
  page: WebChatClient,
  notice: string,
) => {
  const callsBefore = harness.promptsOf(threadId).length;
  harness.script(threadId, [EMPTY]);
  await page.approve(CALL_ID, true);

  expect({
    modelCalls: harness.promptsOf(threadId).length - callsBefore,
    runs: harness.executions.length + searches.length,
    turn: await latestTurn(threadId),
  }).toEqual({ modelCalls: 1, runs: 1, turn: FAILED_AS_EMPTY });
  expect(
    await harness.checkWebClient({
      client: page,
      expected: { runFailure: true },
      threadId,
    }),
  ).toEqual([]);
  expect(page.runtimeState().hasError).toBe(true);
  const kept = [{ toolCallId: CALL_ID }];
  expect(resultsIn(page.messages())).toMatchObject(kept);
  const stored = await harness.readThreadMessages(threadId);
  expect(resultsIn(stored)).toMatchObject(kept);
  expect({
    shown: noticeOf(page.messages().at(-1)?.parts),
    stored: noticeOf(stored.at(-1)?.parts),
  }).toEqual({ shown: notice, stored: notice });
};

/** When the member answers, after the page has opened the chat. */
const MOMENTS = {
  "at once": async () => await Promise.resolve(),
  "once the card has looked for a standing grant": async (page, toolName) => {
    if (await page.checkStoredGrant(toolName)) {
      panic("The chat starts without a standing grant");
    }
  },
  "once the page has settled": async (page) => await page.settle(),
} as const satisfies Record<
  string,
  (page: WebChatClient, toolName: string) => Promise<void>
>;

const moments = Object.entries(MOMENTS);

describe("a second model does not follow a call that started", () => {
  describe.each([
    ["a connected service's call", CONNECTOR_CALL, `done: ${DELETE_NAMED}`],
    ["a web search", SEARCH_CALL, `done: ${WEB_SEARCH_TOOL_NAME}`],
  ] as const)("%s", (_name, call, notice) => {
    test.each(moments)("allowed %s", async (_moment, wait) => {
      await withChat({}, async (chat) => {
        const page = await reopenedWith(chat, call);
        await wait(page, call.toolName);
        await expectNoSecondModel(chat, page, notice);
        page.dispose();
      });
    });
  });

  test("a connected service's call a standing grant covers", async () => {
    await withChat({}, async (chat) => {
      const page = await reopenedWith(chat, CONNECTOR_CALL);
      await grantConnector(chat.threadId);
      await expectNoSecondModel(chat, page, `done: ${DELETE_NAMED}`);
      page.dispose();
    });
  });

  test("a call that a standing grant runs without a card", async () => {
    await withChat({}, async ({ harness, page, threadId }) => {
      await grantConnector(threadId);
      harness.script(threadId, [CONNECTOR_CALL, EMPTY]);
      await page.sendUserMessage(Bun.randomUUIDv7(), "Go ahead");
      expect(harness.promptsOf(threadId)).toHaveLength(2);
      expect(new Set(harness.takeModels(threadId)).size).toBe(1);
      expect(harness.executions).toHaveLength(1);
      expect(resultsIn(page.messages())).toMatchObject([
        { toolCallId: CALL_ID },
      ]);
      await harness.expectSoundWebClient({ client: page, threadId });
    });
  });

  test("a call that throws", async () => {
    await withChat({ failing: ["NDA"] }, async (chat) => {
      const page = await reopenedWith(chat, CONNECTOR_CALL);
      await expectNoSecondModel(chat, page, `unknown: ${DELETE_NAMED}`);
      page.dispose();
    });
  });

  test("a call that times out", async () => {
    await withChat({ searchEnds: "times out" }, async (chat) => {
      const page = await reopenedWith(chat, SEARCH_CALL);
      await expectNoSecondModel(chat, page, `unknown: ${WEB_SEARCH_TOOL_NAME}`);
      page.dispose();
    });
  });
});

/** Sends what the page does next: the first model answers nothing, and the
 *  second one, if it is asked, with a word. */
const modelCallsOf = async (
  { harness, threadId }: Chat,
  act: () => Promise<void>,
): Promise<number> => {
  const callsBefore = harness.promptsOf(threadId).length;
  harness.script(threadId, [
    EMPTY,
    { finishReason: "stop", text: "Hello.", type: "text" },
  ]);
  await act();
  return harness.promptsOf(threadId).length - callsBefore;
};

describe("a second model answers", () => {
  test("a turn that called nothing", async () => {
    await withChat({}, async (chat) => {
      const { harness, page, threadId } = chat;
      expect(
        await modelCallsOf(
          chat,
          async () => await page.sendUserMessage(Bun.randomUUIDv7(), "Hello"),
        ),
      ).toBe(2);
      expect((await latestTurn(threadId)).status).toBe("completed");
      await harness.expectSoundWebClient({ client: page, threadId });
    });
  });

  test("a turn whose call the member declined", async () => {
    await withChat({}, async (chat) => {
      const { harness, searches, threadId } = chat;
      const page = await reopenedWith(chat, SEARCH_CALL);
      expect(
        await modelCallsOf(
          chat,
          async () => await page.approve(CALL_ID, false),
        ),
      ).toBe(2);
      expect(searches).toEqual([]);
      expect((await latestTurn(threadId)).status).toBe("completed");
      await harness.expectSoundWebClient({ client: page, threadId });
      page.dispose();
    });
  });
});

test("a turn that only read completes with what it read", async () => {
  await withChat({}, async ({ harness, page, threadId }) => {
    harness.script(threadId, [
      {
        arguments: PLAIN_TOOL_ARGUMENTS,
        toolCallId: CALL_ID,
        toolName: PLAIN_TOOL_NAME,
        type: "tool-call",
      },
      EMPTY,
    ]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "List the templates");
    expect((await latestTurn(threadId)).status).toBe("completed");
    expect(resultsIn(page.messages())).toMatchObject([{ toolCallId: CALL_ID }]);
    await harness.expectSoundWebClient({ client: page, threadId });
  });
});
