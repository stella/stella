import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Logger } from "drizzle-orm";
import { eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import {
  chatMessages,
  chatThreads,
  fileChatThreads,
  legalHolds,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  NO_STORED_CHAT_RUN_TARGET,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  lockFileChatThreadMapping,
  readFileChatThreadMapping,
} from "./file-thread-mapping";
import {
  createFileChatThread,
  loadResolvedThreadMessagePage,
} from "./file-thread-shared";
import readFileThread from "./read-file-thread";
import resolveFileThread from "./resolve-file-thread";

let testDb: TestDatabase;
let ids: TestIds;
let hiddenThreadId: SafeId<"chatThread">;
let queryCount = 0;
let loggedQueries: string[] = [];

const logger: Logger = {
  logQuery: (query) => {
    queryCount += 1;
    loggedQueries.push(query);
  },
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  hiddenThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());

  await testDb.insert(chatThreads).values({
    id: hiddenThreadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Thread with inaccessible historical matter data",
    workspaceId: ids.wsA2,
    dataWorkspaceIds: [ids.wsA1, ids.wsA2],
  });
  await testDb.insert(fileChatThreads).values({
    id: toSafeId<"fileChatThread">(Bun.randomUUIDv7()),
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    entityId: ids.entityA2,
    fieldId: ids.fieldA2,
    chatThreadId: hiddenThreadId,
  });
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(eq(chatThreads.id, hiddenThreadId));
  await releaseRlsFixture();
});

const lookup = async (
  {
    workspaceId,
    entityId,
    fieldId,
  }: {
    workspaceId: SafeId<"workspace">;
    entityId: SafeId<"entity">;
    fieldId: SafeId<"field">;
  },
  mappingLookup: typeof lockFileChatThreadMapping = lockFileChatThreadMapping,
) => {
  const countedDb = markRlsDatabase(
    drizzle({
      client: testDb.$client,
      logger,
    }),
  );
  const scopedDb = createScopedDb(
    countedDb,
    [workspaceId],
    ids.orgA,
    ids.userA1,
  );

  return await scopedDb(async (tx) => {
    queryCount = 0;
    loggedQueries = [];
    const mapping = await mappingLookup(testTransaction(tx), {
      entityId,
      fieldId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId,
    });
    return { mapping, queryCount, queries: loggedQueries };
  });
};

describe("file-thread mapping lookup", () => {
  test("locks and resolves an accessible thread in one query", async () => {
    const result = await lookup({
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      fieldId: ids.fieldA1,
    });

    expect(result.queryCount).toBe(1);
    expect(result.mapping).toMatchObject({
      id: ids.fileChatThreadA1,
      mappedChatThreadId: ids.chatThreadWorkspaceA1,
      thread: { id: ids.chatThreadWorkspaceA1 },
    });
  });

  test("keeps the mapping visible when thread RLS hides the join", async () => {
    const result = await lookup({
      workspaceId: ids.wsA2,
      entityId: ids.entityA2,
      fieldId: ids.fieldA2,
    });

    expect(result.queryCount).toBe(1);
    expect(result.mapping).toMatchObject({
      mappedChatThreadId: hiddenThreadId,
      thread: null,
    });
  });

  test("the read variant resolves the same row without taking the row lock", async () => {
    // The read-only GET (`read-file-thread.ts`) runs on every document open;
    // if its lookup ever regained FOR UPDATE it would serialize document
    // opens against concurrent materializations, silently.
    const result = await lookup(
      {
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        fieldId: ids.fieldA1,
      },
      readFileChatThreadMapping,
    );

    expect(result.queryCount).toBe(1);
    expect(result.mapping).toMatchObject({
      id: ids.fileChatThreadA1,
      mappedChatThreadId: ids.chatThreadWorkspaceA1,
      thread: { id: ids.chatThreadWorkspaceA1 },
    });
    expect(
      result.queries.some((query) =>
        query.toLowerCase().includes("for update"),
      ),
    ).toBe(false);
  });
});

const materialize = async (
  requestedThreadId: SafeId<"chatThread">,
  accessibleWorkspaceIds: SafeId<"workspace">[] = [ids.wsA1],
) => {
  const scopedDb = createScopedDb(
    testDb,
    accessibleWorkspaceIds,
    ids.orgA,
    ids.userA1,
  );
  return await scopedDb(async (tx) =>
    createFileChatThread({
      tx: testTransaction(tx),
      input: {
        entityId: ids.entityA1,
        fieldId: ids.fileFieldA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
      recordAuditEvent: async () => {
        // Audit rows are covered by the handler-level tests; the adoption
        // logic under test never branches on them.
      },
      orgAIConfig: null,
      webSearchAvailable: false,
      requestedThreadId,
    }),
  );
};

// Pre-send settings changes (update-thread-model / update-thread) upsert a
// placeholder chatThreads row under the client draft id before the first
// send materializes it. The materialization used to plain-insert that same
// id: unique violation, recovery finds no file mapping, and every send
// returned 404 forever.
test("a file thread's page reports an anonymized turn stored after the thread was read", async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "agreement-a.docx",
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA1],
    usedAnonymization: true,
  });
  try {
    await testDb.insert(chatMessages).values({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text" as const, content: "It binds the lessee." }],
      }),
    });
    const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);

    const page = await scopedDb(async (tx) =>
      loadResolvedThreadMessagePage({
        tx: testTransaction(tx),
        userId: ids.userA1,
        organizationId: ids.orgA,
        orgAIConfig: null,
        webSearchAvailable: false,
        thread: {
          id: threadId,
          chatModel: null,
          chatReasoningEffort: null,
          ...NO_STORED_CHAT_RUN_TARGET,
          contextMatterIds: [],
          // As the thread was read, before the turn was stored.
          usedAnonymization: false,
          webSearchEnabled: false,
        },
      }),
    );

    expect(page.messages).toHaveLength(1);
    expect(page.usedAnonymization).toBe(true);
  } finally {
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  }
});

const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

test.each([
  {
    name: "the computer its member chose",
    stored: ON_COMPUTER,
    messages: 0,
    page: { runTarget: ON_COMPUTER, runTargetSource: "chat" },
  },
  {
    name: "the computer its answers ran on",
    stored: ON_COMPUTER,
    messages: 1,
    page: {
      runTarget: ON_COMPUTER,
      runTargetSource: "chat",
      context: { source: "harness", reported: null },
    },
  },
  {
    name: "the cloud its member chose",
    stored: chatCloudRunTarget("ask"),
    messages: 0,
    page: { runTarget: CHAT_CLOUD_RUN_TARGET, runTargetSource: "chat" },
  },
  {
    name: "the cloud, as a start, while nobody chose",
    stored: null,
    messages: 0,
    page: { runTarget: CHAT_CLOUD_RUN_TARGET, runTargetSource: "available" },
  },
  {
    name: "the cloud its messages ran in",
    stored: null,
    messages: 1,
    page: { runTarget: CHAT_CLOUD_RUN_TARGET, runTargetSource: "chat" },
  },
])(
  "both reads of a file's chat name $name",
  async ({ messages, page, stored }) => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "agreement-a.docx",
      workspaceId: ids.wsA1,
      dataWorkspaceIds: [ids.wsA1],
      ...(stored === null
        ? NO_STORED_CHAT_RUN_TARGET
        : storedChatRunTarget(stored)),
    });
    await testDb.insert(fileChatThreads).values({
      id: toSafeId<"fileChatThread">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      entityId: ids.entityA1,
      fieldId: ids.fileFieldA1,
      chatThreadId: threadId,
    });
    const file = { entityId: ids.entityA1, fieldId: ids.fileFieldA1 };
    const context = {
      safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    };
    try {
      if (messages > 0) {
        await testDb.insert(chatMessages).values({
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
          role: "assistant",
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text" as const, content: "It binds the lessee." }],
          }),
        });
      }
      const read = await readFileThread.handler(
        createTestHandlerContext<Parameters<typeof readFileThread.handler>[0]>({
          ...context,
          audit: NO_AUDIT,
          query: file,
        }),
      );
      const resolved = await resolveFileThread.handler(
        createTestHandlerContext<
          Parameters<typeof resolveFileThread.handler>[0]
        >({ ...context, audit: async () => undefined, body: file }),
      );
      expect(read).toMatchObject({ threadId, ...page });
      expect(resolved).toMatchObject({ threadId, ...page });
    } finally {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    }
  },
);

describe("file-thread materialization with an occupied draft id", () => {
  test("adopts a same-owner placeholder and maps it", async () => {
    const draftId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: draftId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "New chat",
      workspaceId: ids.wsA1,
      dataWorkspaceIds: [ids.wsA1],
      chatModel: "placeholder-model",
    });

    try {
      const result = await materialize(draftId);

      expect(result).toMatchObject({ ok: true, chatThreadId: draftId });
      // The placeholder row was adopted, not recreated: its pre-send model
      // survives, while the title becomes the file's name.
      const adopted = await testDb.query.chatThreads.findFirst({
        where: { id: { eq: draftId } },
        columns: { title: true, chatModel: true },
      });
      expect(adopted).toEqual({
        title: "agreement-a.docx",
        chatModel: "placeholder-model",
      });
      // ...and is mapped, so a re-resolve finds it instead of 404ing.
      const mapped = await testDb
        .select({ chatThreadId: fileChatThreads.chatThreadId })
        .from(fileChatThreads)
        .where(eq(fileChatThreads.chatThreadId, draftId));
      expect(mapped).toHaveLength(1);
    } finally {
      await testDb
        .delete(fileChatThreads)
        .where(eq(fileChatThreads.chatThreadId, draftId));
      await testDb.delete(chatThreads).where(eq(chatThreads.id, draftId));
    }
  });

  test("never adopts a foreign-owner occupant", async () => {
    const foreignId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: foreignId,
      organizationId: ids.orgA,
      userId: ids.userA2,
      title: "Someone else's thread",
      workspaceId: ids.wsA1,
      dataWorkspaceIds: [ids.wsA1],
    });

    try {
      // Thread RLS hides another user's row, so the occupant lookup misses
      // and the insert collides; the handler's unique-violation recovery
      // turns that into a 404. What must never happen is a silent adoption
      // that maps someone else's thread onto this file. (The explicit
      // owner check in the adoption branch backstops any future widening
      // of thread visibility.)
      const result = await Result.tryPromise(
        async () => await materialize(foreignId),
      );
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.cause).toMatchObject({
          cause: { code: "23505" },
        });
      }
      const mapped = await testDb
        .select({ id: fileChatThreads.id })
        .from(fileChatThreads)
        .where(eq(fileChatThreads.chatThreadId, foreignId));
      expect(mapped).toHaveLength(0);
    } finally {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, foreignId));
    }
  });

  test("never adopts the same user's draft from another accessible workspace", async () => {
    const otherThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: otherThreadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Other matter draft",
      workspaceId: ids.wsA2,
      dataWorkspaceIds: [ids.wsA2],
    });

    try {
      // Administrators and users assigned to both matters can see this row,
      // but a file-thread materialization for wsA1 must not claim it.
      const result = await materialize(otherThreadId, [ids.wsA1, ids.wsA2]);
      expect(result).toMatchObject({
        ok: false,
        status: 409,
        message: "Thread id already in use",
      });

      const occupant = await testDb.query.chatThreads.findFirst({
        where: { id: { eq: otherThreadId } },
        columns: { title: true, workspaceId: true },
      });
      expect(occupant).toEqual({
        title: "Other matter draft",
        workspaceId: ids.wsA2,
      });
      const mapped = await testDb
        .select({ id: fileChatThreads.id })
        .from(fileChatThreads)
        .where(eq(fileChatThreads.chatThreadId, otherThreadId));
      expect(mapped).toHaveLength(0);
    } finally {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, otherThreadId));
    }
  });
});

describe("opening a file whose chat the member can no longer open", () => {
  test("gives the file a new chat and keeps the old one under the matter's hold", async () => {
    // The old chat moved to a matter closed to the member; only its file link
    // still ties it to the held matter of the file.
    const oldThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    const linkId = toSafeId<"fileChatThread">(Bun.randomUUIDv7());
    const holdId = toSafeId<"legalHold">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: oldThreadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Supply agreement questions",
      workspaceId: ids.wsA2,
      dataWorkspaceIds: [ids.wsA2],
    });
    await testDb.insert(fileChatThreads).values({
      id: linkId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      entityId: ids.entityA1,
      fieldId: ids.fileFieldA1,
      chatThreadId: oldThreadId,
    });
    await testDb.insert(legalHolds).values({
      id: holdId,
      organizationId: ids.orgA,
      scopeType: "matter",
      workspaceId: ids.wsA1,
      placedBy: ids.userA2,
      reason: "Preserve the supply dispute record",
    });
    const openFile = async () =>
      await resolveFileThread.handler(
        createTestHandlerContext<
          Parameters<typeof resolveFileThread.handler>[0]
        >({
          audit: async () => undefined,
          body: { entityId: ids.entityA1, fieldId: ids.fileFieldA1 },
          safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          workspaceId: ids.wsA1,
        }),
      );
    const linksOfFile = async () =>
      await testDb
        .select({
          chatThreadId: fileChatThreads.chatThreadId,
          detached: isNotNull(fileChatThreads.detachedAt),
        })
        .from(fileChatThreads)
        .where(eq(fileChatThreads.fieldId, ids.fileFieldA1));
    let newThreadId: SafeId<"chatThread"> | undefined;
    try {
      const opened = await openFile();
      const link = (await linksOfFile()).find(
        ({ chatThreadId }) => chatThreadId !== oldThreadId,
      );
      newThreadId = link?.chatThreadId;
      expect(newThreadId).toBeDefined();
      expect(opened).toMatchObject({ threadId: newThreadId });
      // Opened again, the file still has the new chat and no third one.
      expect(await openFile()).toMatchObject({ threadId: newThreadId });

      const held = await testDb.transaction(
        async (tx) =>
          await requireNoHold({
            tx: testTransaction(tx),
            organizationId: ids.orgA,
            target: { type: "thread", threadId: oldThreadId },
          }),
      );
      expect(Result.isError(held)).toBe(true);
      expect(await linksOfFile()).toEqual(
        expect.arrayContaining([
          { chatThreadId: oldThreadId, detached: true },
          { chatThreadId: newThreadId, detached: false },
        ]),
      );
    } finally {
      await testDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
      for (const threadId of [oldThreadId, newThreadId]) {
        if (threadId !== undefined) {
          await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
        }
      }
    }
  });
});
