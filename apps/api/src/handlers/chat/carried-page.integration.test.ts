import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { chatThreads, chatToolGrants } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import updateThread from "@/api/handlers/chat/threads/update";
import {
  FETCH_URL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "@/api/handlers/chat/tools/web-search-tools";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FETCH_URL_BLOCKED_REASON,
  FETCH_URL_STATUS,
  webSearchOutputSchema,
} from "@/api/lib/web-search/types";
import { answerTo, asks, SIDE } from "@/api/tests/helpers/answer-again-chats";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { ScriptedRun } from "@/api/tests/helpers/chat-scripted-provider";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// Search and page reads each ask the member first, and an answered approval
// goes on in another request. The page addresses a turn may read stay what its
// searches returned and what the member wrote: no fewer, and no more.

const SEARCHED = "https://searched.invalid/page";
const SEARCHED_TOO = "https://searched.invalid/other";
const FOUND_BEFORE = "https://before.invalid/page";
/** An address holding a personal detail, and as an anonymized turn sends it. */
const PERSONAL = "https://personal.invalid/find?mail=tomas.vrbicky@example.com";
const PERSONAL_SENT = "https://personal.invalid/find?mail=[EMAIL_ADDRESS_1]";
/** An address using a short name its page's title defines. The anonymizer
 *  gives both names one placeholder, restored as the full one. */
const ALIASED = "https://aliased.invalid/Harbourline";
const ALIASED_STORED = "https://aliased.invalid/Harbourline Corp.";
const ALIASED_TITLE = 'Harbourline Corp. (hereinafter "Harbourline")';
const ASKED = "https://asked.invalid/page";
const NAMED_BY_MODEL = "https://named.invalid/page";
const NAMED_BY_SNIPPET = "https://linked.invalid/page";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const FOUND_BY_QUERY = new Map([
  ["before", { title: "A page", urls: [FOUND_BEFORE] }],
  ["personal", { title: "A page", urls: [PERSONAL] }],
  ["aliased", { title: ALIASED_TITLE, urls: [ALIASED] }],
]);
const FOUND = { title: "A page", urls: [SEARCHED, SEARCHED_TOO] };

const open = async (
  granted: readonly string[] = [],
  sendMode: ChatSendMode = CHAT_SEND_MODE.rawOverride,
) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const safeDb = toSafeDbMock(scopedDb);
  const fetched: string[] = [];
  const harness = createApprovalHarness({
    ids,
    model: installScriptedProvider({ testState }),
    safeDb,
    scopedDb,
    testDb,
    sources: {
      web: {
        webSearchProvider: {
          name: "tavily",
          search: async ({ query }) => {
            const { title, urls } = FOUND_BY_QUERY.get(query) ?? FOUND;
            return await Promise.resolve({
              results: urls.map((url) => ({
                id: "result",
                url,
                title,
                snippet: `See also ${NAMED_BY_SNIPPET}`,
                source: "searched.invalid",
              })),
            });
          },
        },
        urlFetcher: {
          name: "native",
          fetch: async ({ url }) => {
            fetched.push(url);
            return await Promise.resolve({
              status: "ok",
              url,
              content: "Text",
              truncated: false,
              provider: "native",
            } as const);
          },
        },
      },
    },
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await updateThread.handler(
    createTestHandlerContext<Parameters<typeof updateThread.handler>[0]>({
      audit: async () => undefined,
      getWorkspaceAccess: async () => null,
      query: {},
      safeDb,
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      body: { webSearchEnabled: true },
      params: { threadId },
    }),
  );
  if (granted.length > 0) {
    await testDb.insert(chatToolGrants).values(
      granted.map((toolName) => ({
        chatThreadId: threadId,
        organizationId: ids.orgA,
        scope: "conversation" as const,
        toolName,
        userId: ids.userA1,
      })),
    );
  }
  const page = { client: await harness.openWebClient(threadId) };
  return {
    fetched,
    harness,
    page,
    threadId,
    answer: async (
      toolCallId: string,
      approved: boolean,
      ...next: ScriptedRun
    ) => {
      harness.script(threadId, next);
      await page.client.approve(toolCallId, approved);
      await harness.expectSoundWebClient({ client: page.client, threadId });
    },
    close: async () => {
      page.client.dispose();
      await harness.close();
    },
    /** The addresses the thread stores as found by its searches. */
    foundAddresses: async () =>
      (await harness.readThreadMessages(threadId))
        .flatMap(({ parts }) => parts)
        .flatMap((part) =>
          part.type === "tool-call" && part.name === WEB_SEARCH_TOOL_NAME
            ? v
                .parse(webSearchOutputSchema, part.output)
                .results.map(({ url }) => url)
            : [],
        ),
    /** The refusals the model was given for the pages it asked for. */
    refusedReads: async () =>
      (await harness.readThreadMessages(threadId))
        .flatMap(({ parts }) => parts)
        .flatMap((part) =>
          part.type === "tool-call" &&
          part.name === FETCH_URL_TOOL_NAME &&
          v.is(notOfferedSchema, part.output)
            ? [part.id]
            : [],
        ),
    reload: async () => {
      page.client.dispose();
      page.client = await harness.openWebClient(threadId);
    },
    send: async (text: string, ...next: ScriptedRun) => {
      harness.script(threadId, next);
      await page.client.sendUserMessage(Bun.randomUUIDv7(), text, { sendMode });
      await harness.expectSoundWebClient({ client: page.client, threadId });
    },
  };
};

const notOfferedSchema = v.looseObject({
  status: v.literal(FETCH_URL_STATUS.blocked),
  reason: v.literal(FETCH_URL_BLOCKED_REASON.notOffered),
});

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;

const search = (toolCallId = "call-search", query = "deadlines") => ({
  toolCalls: [
    {
      arguments: JSON.stringify({
        query,
        jurisdiction: "global",
        freshness: "any",
        maxResults: 6,
      }),
      toolCallId,
      toolName: WEB_SEARCH_TOOL_NAME,
    },
  ],
  type: "step" as const,
});

const read = (url: string, toolCallId = "call-read") => ({
  toolCalls: [
    {
      arguments: JSON.stringify({ url, maxChars: 8000 }),
      toolCallId,
      toolName: FETCH_URL_TOOL_NAME,
    },
  ],
  type: "step" as const,
});

describe("a page read the member approves", () => {
  test("follows an address the turn's search returned", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED));
      expect(chat.fetched).toEqual([]);
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("follows one after another, each in its own request", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED, "call-first"));
      await chat.answer("call-first", true, read(SEARCHED_TOO, "call-second"));
      await chat.answer("call-second", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED, SEARCHED_TOO]);
    } finally {
      await chat.close();
    }
  });

  test("follows an address of a search two requests before", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, search("call-next", "before"));
      await chat.answer("call-next", true, read(SEARCHED));
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("follows an address after the page was loaded again", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED));
      await chat.reload();
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("follows an address of a search that needed no approval", async () => {
    const chat = await open([WEB_SEARCH_TOOL_NAME]);
    try {
      await chat.send("Search", search(), read(SEARCHED));
      expect(chat.fetched).toEqual([]);
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("needs no approval of its own where one is stored", async () => {
    const chat = await open([FETCH_URL_TOOL_NAME]);
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED), DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("follows an address the member wrote", async () => {
    const chat = await open();
    try {
      await chat.send(`Read ${ASKED}`, read(ASKED));
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([ASKED]);
    } finally {
      await chat.close();
    }
  });

  test("does not run once declined", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED));
      await chat.answer("call-read", false, DONE);
      expect(chat.fetched).toEqual([]);
    } finally {
      await chat.close();
    }
  });

  test.each([
    { from: "only the model named", url: NAMED_BY_MODEL },
    { from: "only a snippet named", url: NAMED_BY_SNIPPET },
    { from: "gained a query string", url: `${SEARCHED}?q=matter` },
  ])("refuses an address that $from", async ({ url }) => {
    const chat = await open();
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(url));
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([]);
      expect(await chat.refusedReads()).toEqual(["call-read"]);
    } finally {
      await chat.close();
    }
  });

  test("refuses an address only an earlier turn's search returned", async () => {
    const chat = await open();
    try {
      await chat.send("Search", search("call-before", "before"));
      await chat.answer("call-before", true, DONE);
      expect(await chat.foundAddresses()).toEqual([FOUND_BEFORE]);
      await chat.send("Search again", search());
      await chat.answer("call-search", true, read(FOUND_BEFORE));
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([]);
      expect(await chat.refusedReads()).toEqual(["call-read"]);
    } finally {
      await chat.close();
    }
  });
});

describe("a question answered again", () => {
  test.each<{
    address: string;
    fetched: string[];
    outcome: string;
    refused: string[];
    url: string;
  }>([
    {
      address: "found before it",
      fetched: [SEARCHED],
      outcome: "follows",
      refused: [],
      url: SEARCHED,
    },
    {
      address: "only the discarded reply found",
      fetched: [],
      outcome: "refuses",
      refused: ["call-read"],
      url: FOUND_BEFORE,
    },
  ])("$outcome an address $address", async ({ fetched, refused, url }) => {
    const chat = await open([WEB_SEARCH_TOOL_NAME]);
    try {
      await chat.send("Draft it", search("call-kept"), asks(SIDE));
      chat.harness.script(chat.threadId, [search("call-late", "before"), DONE]);
      await chat.page.client.answer(SIDE.callId, answerTo(SIDE, "The buyer"));
      expect(await chat.foundAddresses()).toEqual([
        SEARCHED,
        SEARCHED_TOO,
        FOUND_BEFORE,
      ]);

      chat.harness.script(chat.threadId, [read(url)]);
      await chat.page.client.answerAgain(
        SIDE.callId,
        answerTo(SIDE, "The seller"),
      );
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual(fetched);
      expect(await chat.refusedReads()).toEqual(refused);
    } finally {
      await chat.close();
    }
  });
});

describe("a page read of an anonymized turn", () => {
  test("follows an address its search returned after each approval", async () => {
    const chat = await open([], CHAT_SEND_MODE.anonymized);
    try {
      await chat.send("Search", search());
      await chat.answer("call-search", true, read(SEARCHED));
      await chat.answer("call-read", true, DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("follows an address its search returned in one request", async () => {
    const chat = await open(
      [WEB_SEARCH_TOOL_NAME, FETCH_URL_TOOL_NAME],
      CHAT_SEND_MODE.anonymized,
    );
    try {
      await chat.send("Search", search(), read(SEARCHED), DONE);
      expect(chat.fetched).toEqual([SEARCHED]);
    } finally {
      await chat.close();
    }
  });

  test("refuses an address holding a personal detail", async () => {
    const chat = await open(
      [WEB_SEARCH_TOOL_NAME, FETCH_URL_TOOL_NAME],
      CHAT_SEND_MODE.anonymized,
    );
    try {
      await chat.send(
        "Search",
        search("call-search", "personal"),
        read(PERSONAL_SENT),
        DONE,
      );
      expect(chat.fetched).toEqual([]);
      expect(await chat.refusedReads()).toEqual(["call-read"]);
    } finally {
      await chat.close();
    }
  });

  test.each([
    { message: "Search", when: "the message names nobody" },
    {
      message: "Search for tomas.vrbicky@example.com",
      when: "the message already names someone",
    },
  ])(
    "refuses a restored address in a raw request when $when",
    async ({ message }) => {
      const chat = await open([WEB_SEARCH_TOOL_NAME, FETCH_URL_TOOL_NAME]);
      const { harness, threadId } = chat;
      try {
        const runId = `run-${Bun.randomUUIDv7()}`;
        harness.script(threadId, [
          search("call-search", "aliased"),
          {
            arguments: approvalToolArguments("NDA"),
            toolCallId: "call-waiting",
            toolName: APPROVAL_TOOL_NAME,
            type: "tool-call",
          },
        ]);
        expect(
          await harness.send(
            harness.sendContext({
              message: {
                id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
                parts: [{ content: message, type: "text" }],
                role: "user",
              },
              runId,
              sendMode: CHAT_SEND_MODE.anonymized,
              threadId,
            }),
          ),
        ).toEqual({ status: "streamed" });
        expect(await chat.foundAddresses()).toEqual([ALIASED_STORED]);

        const pending = await harness.lastAssistant(threadId);
        harness.script(threadId, [read(ALIASED_STORED), DONE]);
        expect(
          await harness.send(
            harness.approveContext({
              call: pendingApprovalCallOf(pending.parts),
              interruptedRunId: runId,
              messageId: pending.id,
              parts: pending.parts,
              threadId,
            }),
          ),
        ).toEqual({ status: "streamed" });
        expect(chat.fetched).toEqual([]);
        expect(await chat.refusedReads()).toEqual(["call-read"]);
      } finally {
        await chat.close();
      }
    },
  );
});
