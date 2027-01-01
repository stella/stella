import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  CHAT_DECISION_HREF_TEMPLATE,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawSources,
  chatMessages,
  chatThreads,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createChatHistoryTools } from "@/api/handlers/chat/tools/chat-history-tools";
import {
  createPastChatTools,
  PAST_CHAT_SCOPE_TYPE,
  SEARCH_ALL_PAST_CHATS_TOOL_NAME,
  SEARCH_PAST_CHATS_TOOL_NAME,
} from "@/api/handlers/chat/tools/past-chat-tools";
import type { PastChatScope } from "@/api/handlers/chat/tools/past-chat-tools";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import withdrawnLabels from "@/api/lib/case-law/withdrawn-decision-labels.gen.json";
import { EARLIER_READING_NOTE } from "@/api/lib/chat/document-reading-projection";
import {
  type ChatRefRegistry,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_ENCODING,
  type ChatRefBinding,
} from "@/api/lib/chat/ref-token";
import { LIMITS } from "@/api/lib/limits";
import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";
import { savedReading } from "@/api/tests/helpers/saved-document-reading";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { createTestWithdrawalCopyReader } from "@/api/tests/helpers/withdrawn-copy-reader";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Runs the past-chat search against PGlite under the caller's RLS scope. Every
// seeded thread mentions the same term, so what a search returns is decided
// only by ownership, the current thread, and the past-chat scope.

const TERM = "escrowclause";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

type SeedThreadArgs = {
  dataWorkspaceIds?: SafeId<"workspace">[];
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

const seedThread = async ({
  dataWorkspaceIds = [],
  userId,
  workspaceId,
}: SeedThreadArgs) => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const text = `We agreed on the ${TERM} wording.`;
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId,
    title: "Past chat",
    workspaceId,
    dataWorkspaceIds,
  });
  seededThreadIds.push(threadId);
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId,
    workspaceId,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: text }],
    }),
    createdAt: new Date(),
  });
  await testDb.execute(sql`
    INSERT INTO chat_message_search_documents (
      message_id, thread_id, role, searchable_text, tsv, created_at
    ) VALUES (
      ${messageId}, ${threadId}, 'user', ${text},
      to_tsvector('simple', unaccent(arabic_normalize(${text}))),
      now()
    )
  `);
  return { messageId, threadId };
};

let current: Awaited<ReturnType<typeof seedThread>>;
let sameMatter: Awaited<ReturnType<typeof seedThread>>;
let otherMatter: Awaited<ReturnType<typeof seedThread>>;
let globalAboutMatter: Awaited<ReturnType<typeof seedThread>>;
let globalPlain: Awaited<ReturnType<typeof seedThread>>;
let mixedMatter: Awaited<ReturnType<typeof seedThread>>;
let otherUser: Awaited<ReturnType<typeof seedThread>>;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const scoped = createScopedDb(
    testDb,
    [ids.wsA1, ids.wsA2],
    ids.orgA,
    ids.userA1,
  );
  // Production's Bun SQL driver resolves `execute` to the rows themselves with
  // `timestamptz` as `Date`; drizzle's PGlite driver resolves to `{ rows }`
  // with timestamps as strings. Present the production shape.
  const scopedRows: ScopedDb = async (run) =>
    await scoped(
      async (tx) =>
        await run(
          transactionDouble({
            select: tx.select.bind(tx),
            execute: async (query: SQL) =>
              (await tx.execute(query)).rows.map((row) =>
                typeof row["createdAt"] === "string"
                  ? Object.assign(row, {
                      createdAt: new Date(row["createdAt"]),
                    })
                  : row,
              ),
          }),
        ),
    );
  safeDb = toSafeDbMock(scopedRows);

  current = await seedThread({ userId: ids.userA1, workspaceId: ids.wsA1 });
  sameMatter = await seedThread({ userId: ids.userA1, workspaceId: ids.wsA1 });
  otherMatter = await seedThread({
    userId: ids.userA1,
    workspaceId: ids.wsA2,
    dataWorkspaceIds: [ids.wsA2],
  });
  globalAboutMatter = await seedThread({
    userId: ids.userA1,
    workspaceId: null,
    dataWorkspaceIds: [ids.wsA1],
  });
  globalPlain = await seedThread({ userId: ids.userA1, workspaceId: null });
  // Bound to the scoped matter but carrying another matter's data.
  mixedMatter = await seedThread({
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA1, ids.wsA2],
  });
  otherUser = await seedThread({ userId: ids.userA2, workspaceId: ids.wsA2 });
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const readCopies = createTestWithdrawalCopyReader(() => testDb);

const toolsFor = (scope: PastChatScope) => {
  const refRegistry = createChatRefRegistry();
  const tools = createPastChatTools({
    organizationId: ids.orgA,
    readCopies,
    refRegistry,
    safeDb,
    scope,
    threadId: current.threadId,
    userId: ids.userA1,
  });
  return { refRegistry, tools };
};

type PastChatTools = ReturnType<typeof toolsFor>["tools"];

const runSearch = async (tool: PastChatTools[keyof PastChatTools]) => {
  const output = await tool.execute?.(
    { query: TERM, limit: 10 },
    asTestRaw<Parameters<NonNullable<typeof tool.execute>>[1]>({}),
  );
  return new Set(output?.results.map((result) => result.threadId));
};

const MATTER_A1_SCOPE = (): PastChatScope => ({
  type: PAST_CHAT_SCOPE_TYPE.matters,
  workspaceIds: [ids.wsA1],
});
const ALL_CHATS_SCOPE: PastChatScope = { type: PAST_CHAT_SCOPE_TYPE.allChats };

const expandFor = async ({
  messageId,
  refRegistry = createChatRefRegistry(),
  scope,
  copies = readCopies,
}: {
  messageId: SafeId<"chatMessage">;
  /** This chat's registry; a fresh one by default. */
  refRegistry?: ChatRefRegistry;
  scope: PastChatScope;
  copies?: typeof readCopies;
}) => {
  const expandTool = createChatHistoryTools({
    organizationId: ids.orgA,
    pastChatScope: scope,
    readCopies: copies,
    refRegistry,
    safeDb,
    threadId: current.threadId,
    userId: ids.userA1,
  })["expand-chat-history"];
  const output = await expandTool.execute?.(
    { messageId, before: 2, after: 2 },
    asTestRaw<Parameters<NonNullable<typeof expandTool.execute>>[1]>({}),
  );
  return {
    contents: output?.messages.map((message) => message.content) ?? [],
    messageIds: output?.messages.map((message) => message.messageId),
    registered: refRegistry.getRegisteredWorkspaceIds(),
  };
};

/**
 * A chat whose code-mode result showed the model `ent_1` for entity A1, as
 * its stored message records.
 */
const seedCodeModeChat = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Past chat",
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA1],
  });
  seededThreadIds.push(threadId);
  const binding = {
    kind: "entity",
    ref: "ent_1",
    entity: resourceRef({ type: RESOURCE_TYPE.ENTITY, id: ids.entityA1 }),
    workspace: resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: ids.wsA1 }),
  } satisfies ChatRefBinding;
  // Before the chat bound `ent_1`, the user typed the spelling.
  await testDb.insert(chatMessages).values({
    id: userMessageId,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ content: "Is ent_1 the latest draft?", type: "text" }],
    }),
    createdAt: new Date(Date.now() - 60_000),
  });
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "assistant",
    content: toPersistedChatMessageContentV3({
      data: [
        {
          content: "The literal ent_1 was used in the example.",
          type: "text",
        },
        {
          arguments: "{}",
          id: "call-1",
          input: {},
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
          name: "execute_typescript",
          output: { result: [{ id: "ent_1", name: "entityA1" }] },
          state: "complete",
          type: "tool-call",
        },
      ],
      metadata: {
        refContext: {
          entities: [],
          refs: [binding],
          unresolvedInputs: [],
          version: 2,
          workspaceScope: [binding.workspace],
        },
        refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
      },
    }),
    createdAt: new Date(),
  });
  return { messageId, threadId, userMessageId };
};

describe("past-chat search", () => {
  test("a matter-scoped search reads only chats about that matter", async () => {
    const { tools } = toolsFor(MATTER_A1_SCOPE());

    const found = await runSearch(tools[SEARCH_PAST_CHATS_TOOL_NAME]);

    // The mixed chat also carries another matter's data, so only the
    // approval-gated widening may return it.
    expect(found).toEqual(
      new Set([sameMatter.threadId, globalAboutMatter.threadId]),
    );
  });

  test("the widened search reads every own chat except the current one", async () => {
    const { refRegistry, tools } = toolsFor(MATTER_A1_SCOPE());

    const found = await runSearch(tools[SEARCH_ALL_PAST_CHATS_TOOL_NAME]);

    expect(found).toEqual(
      new Set([
        sameMatter.threadId,
        otherMatter.threadId,
        globalAboutMatter.threadId,
        globalPlain.threadId,
        mixedMatter.threadId,
      ]),
    );
    expect(found.has(otherUser.threadId)).toBe(false);
    // The other matter's content now sits in this turn, so it must fold into
    // the thread's data scope.
    expect(refRegistry.getRegisteredWorkspaceIds()).toContain(ids.wsA2);
  });

  test("expanding a chat inside the scope reads its thread and registers its matter", async () => {
    const expanded = await expandFor({
      messageId: otherMatter.messageId,
      scope: ALL_CHATS_SCOPE,
    });

    expect(expanded.messageIds).toEqual([otherMatter.messageId]);
    expect(expanded.registered).toContain(ids.wsA2);
  });

  test("expanding follows the matter scope, mixed chats included", async () => {
    const inScope = await expandFor({
      messageId: sameMatter.messageId,
      scope: MATTER_A1_SCOPE(),
    });
    const otherMatterChat = await expandFor({
      messageId: otherMatter.messageId,
      scope: MATTER_A1_SCOPE(),
    });
    const mixedChat = await expandFor({
      messageId: mixedMatter.messageId,
      scope: MATTER_A1_SCOPE(),
    });

    expect(inScope.messageIds).toEqual([sameMatter.messageId]);
    expect(otherMatterChat.messageIds).toEqual([]);
    expect(mixedChat.messageIds).toEqual([]);
    expect(mixedChat.registered).not.toContain(ids.wsA2);
  });

  test("expanding another user's message returns nothing", async () => {
    const expanded = await expandFor({
      messageId: otherUser.messageId,
      scope: ALL_CHATS_SCOPE,
    });

    expect(expanded.messageIds).toEqual([]);
  });

  test("expanding another chat spells its refs as this chat's refs for the same targets", async () => {
    const codeModeChat = await seedCodeModeChat();
    // In this chat `ent_1` already names another document.
    const refRegistry = createChatRefRegistry();
    expect(
      refRegistry.toEntityRef({
        entityId: ids.entityA2,
        workspaceId: ids.wsA2,
      }),
    ).toBe("ent_1");

    const expanded = await expandFor({
      messageId: codeModeChat.messageId,
      refRegistry,
      scope: ALL_CHATS_SCOPE,
    });

    expect(expanded.contents.join("\n")).toContain(
      "The literal (unavailable reference) was used in the example.",
    );
    const shown = expanded.contents.join("\n").match(/\bent_[0-9]+\b/gu) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    for (const ref of shown) {
      const resolved = refRegistry.resolveEntityRefTargets([ref]);
      expect(resolved.isOk() ? resolved.value : null).toEqual([
        { entityId: ids.entityA1, workspaceId: ids.wsA1 },
      ]);
    }
  });

  test("expanding a chat shows a note in place of a reading with review tags", async () => {
    const chat = await seedCodeModeChat();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    await testDb.insert(chatMessages).values({
      id: messageId,
      threadId: chat.threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [
          ...savedReading({ id: "tagged", text: MARKED_DOCX_TEXT.stored }),
          ...savedReading({ id: "plain", text: "PLAIN READING" }),
        ],
      }),
      createdAt: new Date("2026-06-01T10:00:00Z"),
    });

    const expanded = await expandFor({ messageId, scope: ALL_CHATS_SCOPE });

    const shown = expanded.contents.join("\n");
    expect(expanded.messageIds).toContain(messageId);
    expect(shown).toContain(EARLIER_READING_NOTE.note);
    expect(shown).toContain("PLAIN READING");
    expect(shown).not.toContain("review-");
    expect(shown).not.toContain("gross-up");
  });

  test("expanding another chat leaves a ref-shaped token its user typed naming nothing", async () => {
    const codeModeChat = await seedCodeModeChat();
    const refRegistry = createChatRefRegistry();

    const expanded = await expandFor({
      messageId: codeModeChat.userMessageId,
      refRegistry,
      scope: ALL_CHATS_SCOPE,
    });

    const userContent = expanded.contents.at(0) ?? "";
    expect(expanded.messageIds?.at(0)).toBe(codeModeChat.userMessageId);
    expect(userContent).not.toMatch(/\bent_[0-9]+\b/u);
    expect(userContent).toContain("(unavailable reference)");
  });
});

const SUBJECT_TERM = "receiptclause";
const subjectClock = createTestClock();

const seedDecision = async ({ redacted }: { redacted: boolean }) => {
  const sourceId = createSafeId<"caseLawSource">();
  const decisionId = createSafeId<"caseLawDecision">();
  await testDb.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `past-chat-subject-${sourceId}`,
    name: "Past chat subject source",
  });
  await testDb.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: `past-chat-subject-${decisionId}`,
    court: "Synthetic court",
    country: "CZE",
    language: "en",
    redactedAt: redacted ? new Date(subjectClock.now()) : null,
  });
  return decisionId;
};

const seedMessage = async ({
  threadId,
  role,
  text,
  indexedText = text,
  createdAt,
}: {
  threadId: SafeId<"chatThread">;
  role: "user" | "assistant";
  text: string;
  /** The search document's text; the message's own unless it lags an edit. */
  indexedText?: string;
  createdAt: Date;
}) => {
  const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: ids.userA1,
    workspaceId: null,
    role,
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: text }],
    }),
    createdAt,
  });
  await testDb.execute(sql`
    INSERT INTO chat_message_search_documents (
      message_id, thread_id, role, searchable_text, tsv, created_at
    ) VALUES (
      ${messageId}, ${threadId}, ${role}, ${indexedText},
      to_tsvector('simple', unaccent(arabic_normalize(${indexedText}))),
      ${createdAt}
    )
  `);
  return messageId;
};

const decisionLink = (decisionId: SafeId<"caseLawDecision">) =>
  `[the judgment](${CHAT_DECISION_HREF_TEMPLATE.replace("<decisionId>", () => decisionId)})`;

type SubjectChatOptions = {
  term?: string;
  /** A legacy generated title, with the decision named only in messages. */
  legacyTitle?: boolean;
};

/**
 * A chat about one decision: the user's question, then the assistant's
 * quote, which names the term more often and so ranks first.
 */
const seedSubjectChat = async (
  decisionId: SafeId<"caseLawDecision">,
  { term = SUBJECT_TERM, legacyTitle = false }: SubjectChatOptions = {},
) => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: `Generated title on the ${term}`,
    titleSource: "ai",
    workspaceId: null,
    subjectDecisionId: legacyTitle ? null : decisionId,
  });
  seededThreadIds.push(threadId);
  const named = legacyTitle ? ` in ${decisionLink(decisionId)}` : "";
  const question = await seedMessage({
    threadId,
    role: "user",
    text: `What does the ${term} say${named}?`,
    createdAt: new Date(subjectClock.now() - 60_000),
  });
  const answer = await seedMessage({
    threadId,
    role: "assistant",
    text: `The court held that the ${term} binds the buyer; the ${term} is valid and the ${term} governs${named}.`,
    createdAt: new Date(subjectClock.now()),
  });
  return { threadId, question, answer };
};

type SearchOptions = {
  term?: string;
  limit?: number;
  copies?: typeof readCopies;
};

describe("chat history tools and decisions no longer published", () => {
  const searchHistory = async (
    threadId: SafeId<"chatThread">,
    {
      term = SUBJECT_TERM,
      limit = 10,
      copies = readCopies,
    }: SearchOptions = {},
  ) => {
    const tool = createChatHistoryTools({
      organizationId: ids.orgA,
      pastChatScope: ALL_CHATS_SCOPE,
      readCopies: copies,
      refRegistry: createChatRefRegistry(),
      safeDb,
      threadId,
      userId: ids.userA1,
    })["search-chat-history"];
    const output = await tool.execute?.(
      { query: term, limit },
      asTestRaw<Parameters<NonNullable<typeof tool.execute>>[1]>({}),
    );
    return output?.results ?? [];
  };

  const searchPast = async ({
    term = SUBJECT_TERM,
    limit = 10,
    copies = readCopies,
  }: SearchOptions = {}) => {
    const tool = createPastChatTools({
      organizationId: ids.orgA,
      readCopies: copies,
      refRegistry: createChatRefRegistry(),
      safeDb,
      scope: ALL_CHATS_SCOPE,
      threadId: current.threadId,
      userId: ids.userA1,
    })[SEARCH_ALL_PAST_CHATS_TOOL_NAME];
    const output = await tool.execute?.(
      { query: term, limit },
      asTestRaw<Parameters<NonNullable<typeof tool.execute>>[1]>({}),
    );
    return output?.results ?? [];
  };

  test("a chat about a published decision is searched and expanded in full", async () => {
    const chat = await seedSubjectChat(await seedDecision({ redacted: false }));

    expect(
      (await searchHistory(chat.threadId)).map((hit) => hit.messageId),
    ).toEqual(expect.arrayContaining([chat.question, chat.answer]));
    const past = (await searchPast()).filter(
      (hit) => hit.threadId === chat.threadId,
    );
    expect(past.map((hit) => hit.messageId)).toEqual(
      expect.arrayContaining([chat.question, chat.answer]),
    );
    expect(past.at(0)?.threadTitle).toContain(SUBJECT_TERM);
    const expanded = await expandFor({
      messageId: chat.answer,
      scope: ALL_CHATS_SCOPE,
    });
    expect(expanded.contents.join("\n")).toContain("binds the buyer");
  });

  test("a chat about a decision no longer published keeps only the user's words", async () => {
    const chat = await seedSubjectChat(await seedDecision({ redacted: true }));

    const history = await searchHistory(chat.threadId);
    expect(history.map((hit) => hit.messageId)).toEqual([chat.question]);
    expect(JSON.stringify(history)).not.toContain("binds the buyer");

    const past = (await searchPast()).filter(
      (hit) => hit.threadId === chat.threadId,
    );
    expect(past.map((hit) => hit.messageId)).toEqual([chat.question]);
    expect(past.at(0)?.threadTitle).not.toContain(SUBJECT_TERM);

    const expanded = await expandFor({
      messageId: chat.answer,
      scope: ALL_CHATS_SCOPE,
    });
    expect(expanded.messageIds).toEqual([chat.question, chat.answer]);
    expect(expanded.contents.at(0)).toContain(SUBJECT_TERM);
    expect(expanded.contents.at(1)).toContain(withdrawnLabels.withdrawn.en);
    expect(expanded.contents.join("\n")).not.toContain("binds the buyer");
  });

  test("a hit is judged by every decision its search document names", async () => {
    const term = "lagclause";
    const seedEditedChat = async (decisionId: SafeId<"caseLawDecision">) => {
      const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: "Edited chat",
        titleSource: "user",
        workspaceId: null,
      });
      seededThreadIds.push(threadId);
      // The message no longer names the decision; its search document,
      // not yet refreshed, still does.
      const answer = await seedMessage({
        threadId,
        role: "assistant",
        text: `The ${term} governs.`,
        indexedText: `The ${term} governs, as ${decisionLink(decisionId)} held.`,
        createdAt: new Date(subjectClock.now()),
      });
      return { threadId, answer };
    };
    const shown = await seedEditedChat(await seedDecision({ redacted: false }));
    const hidden = await seedEditedChat(await seedDecision({ redacted: true }));

    expect(
      (await searchHistory(shown.threadId, { term })).map(
        (hit) => hit.messageId,
      ),
    ).toEqual([shown.answer]);
    expect(await searchHistory(hidden.threadId, { term })).toEqual([]);
    expect((await searchPast({ term })).map((hit) => hit.messageId)).toEqual([
      shown.answer,
    ]);
  });

  test("a hit hidden by the decision it names, ranked first, leaves a visible hit on the page", async () => {
    const term = "rankedclause";
    const chat = await seedSubjectChat(await seedDecision({ redacted: true }), {
      term,
      legacyTitle: true,
    });

    // Ranked first when nothing is hidden.
    const unfiltered = await searchHistory(chat.threadId, {
      term,
      limit: 1,
      copies: async (options) =>
        await readCopies({ ...options, values: [], decisionIds: [] }),
    });
    expect(unfiltered.map((hit) => hit.messageId)).toEqual([chat.answer]);

    expect(
      (await searchHistory(chat.threadId, { term, limit: 1 })).map(
        (hit) => hit.messageId,
      ),
    ).toEqual([chat.question]);
    expect(
      (await searchPast({ term, limit: 1 })).map((hit) => hit.messageId),
    ).toEqual([chat.question]);
  });

  test("ten hits in a chat about a hidden decision leave a visible hit on the page", async () => {
    const term = "subjectclause";
    const chat = await seedSubjectChat(await seedDecision({ redacted: true }), {
      term,
    });
    for (const offset of Array.from({ length: 9 }, (_, index) => index + 1)) {
      await seedMessage({
        threadId: chat.threadId,
        role: "assistant",
        text: `The ${term} applies; the ${term} binds; the ${term} governs.`,
        createdAt: new Date(subjectClock.now() + offset * 1000),
      });
    }

    expect(
      (await searchHistory(chat.threadId, { term, limit: 1 })).map(
        (hit) => hit.messageId,
      ),
    ).toEqual([chat.question]);
    expect(
      (await searchPast({ term, limit: 1 })).map((hit) => hit.messageId),
    ).toEqual([chat.question]);
  });

  test("a legacy generated title is judged by a decision named in a message the query did not match", async () => {
    const term = "unmatchedclause";
    const decisionId = await seedDecision({ redacted: true });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: `Generated title on the ${term}`,
      titleSource: "ai",
      workspaceId: null,
      subjectDecisionId: null,
    });
    seededThreadIds.push(threadId);
    await seedMessage({
      threadId,
      role: "assistant",
      text: `See ${decisionLink(decisionId)} for the holding.`,
      createdAt: new Date(subjectClock.now() - 60_000),
    });
    const question = await seedMessage({
      threadId,
      role: "user",
      text: `Does the ${term} still apply?`,
      createdAt: new Date(subjectClock.now()),
    });

    const past = await searchPast({ term });
    expect(past.map((hit) => hit.messageId)).toEqual([question]);
    expect(past.at(0)?.threadTitle).not.toContain(term);
  });

  const seedLegacyChat = async (title: string) => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title,
      titleSource: "ai",
      workspaceId: null,
      subjectDecisionId: null,
    });
    seededThreadIds.push(threadId);
    return threadId;
  };

  const syntheticIds = (count: number) =>
    Array.from({ length: count }, () => Bun.randomUUIDv7()).join(" ");

  test("a title naming a hidden decision stays masked when its chat names a published one", async () => {
    const term = "unionclause";
    const hidden = await seedDecision({ redacted: true });
    const published = await seedDecision({ redacted: false });
    const threadId = await seedLegacyChat(
      `Generated title on the ${term} in ${decisionLink(hidden)}`,
    );
    const question = await seedMessage({
      threadId,
      role: "user",
      text: `Does the ${term} still apply?`,
      createdAt: new Date(subjectClock.now() - 60_000),
    });
    await seedMessage({
      threadId,
      role: "assistant",
      text: `Compare ${decisionLink(published)}.`,
      createdAt: new Date(subjectClock.now()),
    });

    const past = await searchPast({ term });
    expect(past.map((hit) => hit.messageId)).toEqual([question]);
    expect(past.at(0)?.threadTitle).not.toContain(term);
  });

  test("a title is judged by its chat's first messages, and masked past their bound", async () => {
    const term = "messageboundclause";
    const threadId = await seedLegacyChat(`Generated title on the ${term}`);
    await seedMessage({
      threadId,
      role: "user",
      text: `Does the ${term} still apply?`,
      createdAt: new Date(subjectClock.now()),
    });
    for (const offset of Array.from(
      { length: LIMITS.chatHistorySearchTitleMessagesMax - 1 },
      (_, index) => index + 1,
    )) {
      await seedMessage({
        threadId,
        role: "assistant",
        text: `Reply ${offset}.`,
        createdAt: new Date(subjectClock.now() + offset * 1000),
      });
    }
    expect((await searchPast({ term })).at(0)?.threadTitle).toContain(term);

    await seedMessage({
      threadId,
      role: "assistant",
      text: "One reply more.",
      createdAt: new Date(subjectClock.now() + 3_600_000),
    });
    expect((await searchPast({ term })).at(0)?.threadTitle).not.toContain(term);
  });

  test("a title is masked when its chat names more identifiers than the bound", async () => {
    const term = "referenceboundclause";
    const threadId = await seedLegacyChat(`Generated title on the ${term}`);
    await seedMessage({
      threadId,
      role: "user",
      text: `Does the ${term} still apply? ${syntheticIds(LIMITS.chatHistorySearchTitleReferencesMax - 2)}`,
      createdAt: new Date(subjectClock.now()),
    });
    // Two below the bound leaves room for any identifier stored with it.
    const counted = await searchPast({ term });
    expect(counted.at(0)?.threadTitle).toContain(term);

    await seedMessage({
      threadId,
      role: "assistant",
      text: syntheticIds(4),
      createdAt: new Date(subjectClock.now() + 1000),
    });
    expect((await searchPast({ term })).at(0)?.threadTitle).not.toContain(term);
  });

  test("a legacy generated title is judged with the messages of its chat", async () => {
    const term = "legacyclause";
    const chat = await seedSubjectChat(await seedDecision({ redacted: true }), {
      term,
      legacyTitle: true,
    });

    const past = await searchPast({ term });
    expect(past.map((hit) => hit.messageId)).toEqual([chat.question]);
    expect(past.at(0)?.threadTitle).not.toContain(term);
  });

  test("an unreadable withdrawal status fails the tool call", async () => {
    const chat = await seedSubjectChat(
      await seedDecision({ redacted: false }),
      {
        term: "statusclause",
      },
    );
    const unreadable: typeof readCopies = async () => {
      throw new Error("synthetic status read failure");
    };

    expect(
      await rejectionOf(
        searchHistory(chat.threadId, {
          term: "statusclause",
          copies: unreadable,
        }),
      ),
    ).toMatchObject({
      _tag: "ChatToolError",
      message: "Failed to search chat history.",
    });
    expect(
      await rejectionOf(
        searchPast({ term: "statusclause", copies: unreadable }),
      ),
    ).toMatchObject({
      _tag: "ChatToolError",
      message: "Failed to search past chats.",
    });
    const expandTool = createChatHistoryTools({
      organizationId: ids.orgA,
      pastChatScope: ALL_CHATS_SCOPE,
      readCopies: unreadable,
      refRegistry: createChatRefRegistry(),
      safeDb,
      threadId: current.threadId,
      userId: ids.userA1,
    })["expand-chat-history"];
    expect(
      await rejectionOf(
        Promise.resolve(
          expandTool.execute?.(
            { messageId: chat.answer, before: 1, after: 1 },
            asTestRaw<Parameters<NonNullable<typeof expandTool.execute>>[1]>(
              {},
            ),
          ),
        ),
      ),
    ).toMatchObject({
      _tag: "ChatToolError",
      message: "Failed to expand chat history.",
    });

    // A transcript that could not be read adds no matter to this chat.
    const refRegistry = createChatRefRegistry();
    expect(
      await rejectionOf(
        expandFor({
          messageId: otherMatter.messageId,
          scope: ALL_CHATS_SCOPE,
          refRegistry,
          copies: unreadable,
        }),
      ),
    ).toMatchObject({ _tag: "ChatToolError" });
    expect(refRegistry.getRegisteredWorkspaceIds()).not.toContain(ids.wsA2);
  });
});
