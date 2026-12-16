import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import type { SafeDb } from "@/api/db/safe-db";
import { CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT } from "@/api/handlers/chat/tools/chat-tool-copies";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { LIMITS } from "@/api/lib/limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import {
  createChatHistoryTools,
  EXPAND_CHAT_HISTORY_TOOL_NAME,
  SEARCH_CHAT_HISTORY_TOOL_NAME,
} from "./chat-history-tools";

const threadId = toSafeId<"chatThread">("11111111-1111-4111-8111-111111111111");
const organizationId = toSafeId<"organization">(
  "33333333-3333-4333-8333-333333333333",
);
const userId = toSafeId<"user">("44444444-4444-4444-8444-444444444444");
const hiddenMessageId = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222222",
);

const createSafeDbCapture = () => {
  const queries: SQL[] = [];
  const tx = {
    execute: async (query: SQL) => {
      queries.push(query);
      return [];
    },
  };
  const safeDb: SafeDb = async (callback) =>
    Result.ok(await callback(transactionDouble(tx)));

  return { queries, safeDb };
};

describe("chat history tools", () => {
  test("uses the schema page default when the caller omits a limit", async () => {
    const { queries, safeDb } = createSafeDbCapture();
    const tools = createChatHistoryTools({
      refRegistry: createChatRefRegistry(),
      organizationId,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      safeDb,
      threadId,
      userId,
    });
    const searchTool = tools[SEARCH_CHAT_HISTORY_TOOL_NAME];
    await searchTool.execute?.(
      { query: "earlier context" },
      asTestRaw<Parameters<NonNullable<typeof searchTool.execute>>[1]>({}),
    );
    // The ranked search follows the read of the chat's subject decision.
    const query = queries.find((candidate) =>
      new PgDialect()
        .sqlToQuery(candidate)
        .sql.includes("chat_message_search_documents"),
    );
    expect(query).toBeDefined();
    if (query === undefined) {
      return;
    }
    const compiled = new PgDialect().sqlToQuery(query);
    // The page default, times the candidates read for each hit.
    expect(compiled.params).toContain(
      LIMITS.chatHistorySearchPageSizeDefault *
        CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT,
    );
    expect(compiled.params).not.toContain(undefined);
  });

  test("preserves the tagged failure for an empty search query", async () => {
    const { safeDb } = createSafeDbCapture();
    const tools = createChatHistoryTools({
      refRegistry: createChatRefRegistry(),
      organizationId,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      safeDb,
      threadId,
      userId,
    });
    const searchTool = tools[SEARCH_CHAT_HISTORY_TOOL_NAME];

    const attempt = await Result.tryPromise(
      async () =>
        await searchTool.execute?.(
          { limit: 3, query: "  " },
          asTestRaw<Parameters<NonNullable<typeof searchTool.execute>>[1]>({}),
        ),
    );

    expect(Result.isError(attempt)).toBe(true);
    if (Result.isError(attempt)) {
      expect(attempt.error.cause).toMatchObject({
        _tag: "ChatToolError",
        kind: "invalid-input",
      });
    }
  });

  test("exclude replay-truncated messages from history search", async () => {
    const { queries, safeDb } = createSafeDbCapture();
    const tools = createChatHistoryTools({
      refRegistry: createChatRefRegistry(),
      excludedMessageIds: [hiddenMessageId],
      organizationId,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      safeDb,
      threadId,
      userId,
    });
    const searchTool = tools[SEARCH_CHAT_HISTORY_TOOL_NAME];

    await searchTool.execute?.(
      { limit: 3, query: "old branch" },
      asTestRaw<Parameters<NonNullable<typeof searchTool.execute>>[1]>({}),
    );

    // The ranked search follows the read of the chat's subject decision.
    const query = queries.find((candidate) =>
      new PgDialect()
        .sqlToQuery(candidate)
        .sql.includes("chat_message_search_documents"),
    );
    expect(query).toBeDefined();
    if (!query) {
      return;
    }

    const compiled = new PgDialect().sqlToQuery(query);
    expect(compiled.sql).toContain("message_id NOT IN");
    expect(compiled.params).toContain(hiddenMessageId);
  });

  test("does not expand a replay-truncated target message", async () => {
    const { queries, safeDb } = createSafeDbCapture();
    const tools = createChatHistoryTools({
      refRegistry: createChatRefRegistry(),
      excludedMessageIds: [hiddenMessageId],
      organizationId,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      safeDb,
      threadId,
      userId,
    });
    const expandTool = tools[EXPAND_CHAT_HISTORY_TOOL_NAME];

    const result = await expandTool.execute?.(
      { after: 2, before: 2, messageId: hiddenMessageId },
      asTestRaw<Parameters<NonNullable<typeof expandTool.execute>>[1]>({}),
    );

    expect(result).toEqual({
      targetMessageId: hiddenMessageId,
      messages: [],
    });
    expect(queries).toHaveLength(0);
  });
});
