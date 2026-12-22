/**
 * A memory's whole life across chats, against a real (PGlite) database through
 * the scoped role: the assistant saves it in one matter's chat, a later chat in
 * that matter recalls it, a chat about another matter never does, time passing
 * changes nothing, and deleting it ends the recall.
 */
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import { aiMemories, legalHolds } from "@/api/db/schema";
import { env } from "@/api/env";
import { buildMemoryPromptParts } from "@/api/handlers/chat/memory-context";
import { createRememberTool } from "@/api/handlers/chat/tools/remember-tool";
import { createSearchMemoryTool } from "@/api/handlers/chat/tools/search-memory-tool";
import deleteMemory from "@/api/handlers/memories/delete";
import listMemories from "@/api/handlers/memories/list";
import widenMemory from "@/api/handlers/memories/use-everywhere";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { curateAiMemories } from "@/api/lib/scheduler/tasks/memory-curator";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

type RlsFixture = Awaited<ReturnType<typeof getRlsFixture>>;

let testDb: RlsFixture["testDb"];
let ids: RlsFixture["ids"];
let scopedQuery: RlsFixture["scopedQuery"];
let originalUser: { emailVerified: boolean };
const memoryIds: SafeId<"aiMemory">[] = [];
const state = createTestState({ file: import.meta.path, config: env });

state.beforeAll(async () => {
  ({ testDb, ids, scopedQuery } = await getRlsFixture());
  originalUser =
    (
      await testDb
        .select({ emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, ids.userA1))
    ).at(0) ?? panic("Memory fixture user missing");
});

beforeEach(async () => {
  // Memory tools read the member's access live, which needs a verified address.
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
});

afterEach(async () => {
  await testDb.update(user).set(originalUser).where(eq(user.id, ids.userA1));
  await testDb.delete(aiMemories).where(inArray(aiMemories.id, memoryIds));
  memoryIds.length = 0;
});

afterAll(async () => {
  await releaseRlsFixture();
});

/** A fresh scoped handle for userA1, a member of both matters. */
const memberDb = () =>
  safeDbFromScoped(
    async <T>(run: (tx: Transaction) => Promise<T>) =>
      await scopedQuery(
        [ids.wsA1, ids.wsA2],
        ids.orgA,
        async (tx) => await run(testTransaction(tx)),
        ids.userA1,
      ),
  );

const featureAccessSnapshot = () =>
  createFeatureAccessSnapshot({
    organizationId: ids.orgA,
    userId: ids.userA1,
    decisions: new Map([
      [
        AI_MEMORY_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: AI_MEMORY_FEATURE_ID,
          organizationId: ids.orgA,
          userId: ids.userA1,
          membership: true,
          user: { email: "member@example.test", emailVerified: true },
          grants: {},
        }),
      ],
    ]),
  });

const remember = async (
  matterId: SafeId<"workspace">,
  input: {
    content: string;
    kind: "preference" | "fact";
    scope: "user" | "workspace";
  },
): Promise<SafeId<"aiMemory">> => {
  const tool = createRememberTool({
    authority: sessionMemberRole("member"),
    organizationId: ids.orgA,
    recordAuditEvent: () => undefined,
    safeDb: memberDb(),
    resolveSourceDataWorkspaceIds: () => [matterId],
    toDurableRefText: createChatRefRegistry().toDurableRefText,
    userId: ids.userA1,
    workspaceId: matterId,
    workspaceStatusById: new Map([[matterId, "active" as const]]),
  });
  const execute = tool.execute ?? panic("remember has no server handler");
  await execute(input);
  const row = (
    await testDb
      .select({ id: aiMemories.id })
      .from(aiMemories)
      .where(eq(aiMemories.content, input.content))
  ).at(0);
  const memoryId = row?.id ?? panic("The memory was not stored");
  memoryIds.push(memoryId);
  return memoryId;
};

/** What a new chat about one matter loads and can find. */
const recall = async (matterId: SafeId<"workspace">, query: string) => {
  const prompt = await buildMemoryPromptParts({
    contextMode: CHAT_THREAD_CONTEXT_MODE.private,
    contextMatterIds: [],
    featureAccessSnapshot: featureAccessSnapshot(),
    hydrateRefs: (text) => text,
    organizationId: ids.orgA,
    safeDb: memberDb(),
    userId: ids.userA1,
    workspaceId: matterId,
  });
  const tool = createSearchMemoryTool({
    contextMatterIds: [],
    contextMode: CHAT_THREAD_CONTEXT_MODE.private,
    organizationId: ids.orgA,
    refRegistry: createChatRefRegistry(),
    safeDb: memberDb(),
    userId: ids.userA1,
    workspaceId: matterId,
  });
  const execute = tool.execute ?? panic("search-memory has no server handler");
  const found = asTestRaw<{ results: { content: string }[] }>(
    await execute({ query }),
  );
  return {
    loaded: Result.isOk(prompt)
      ? prompt.value
      : panic("Memory prompt read failed", { cause: prompt.error }),
    found: found.results.map(({ content }) => content),
  };
};

const runCurator = async () => {
  await curateAiMemories(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of({ nextRunAt: new Date("2026-12-22T02:00:00.000Z") }),
      logger: { info: () => undefined },
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );
};

const statusOf = async (memoryId: SafeId<"aiMemory">) =>
  (
    await testDb
      .select({ status: aiMemories.status })
      .from(aiMemories)
      .where(eq(aiMemories.id, memoryId))
  ).at(0)?.status;

describe("memory across chats", () => {
  test.each([
    {
      content: "The hearing bundle uses zebrawood tabs.",
      kind: "fact",
      scope: "workspace",
    },
    {
      content: "Prefers zebrawood headings in every memo.",
      kind: "preference",
      scope: "user",
    },
  ] as const)(
    "a $scope memory saved in one matter is recalled there, never in another, until deleted",
    async (memory) => {
      state.setConfig("FEATURE_AI_MEMORY", true);
      const memoryId = await remember(ids.wsA1, memory);

      const sameMatter = await recall(ids.wsA1, "zebrawood");
      expect(sameMatter.loaded).toContain(memory.content);
      expect(sameMatter.found).toEqual([memory.content]);

      const otherMatter = await recall(ids.wsA2, "zebrawood");
      expect(otherMatter.loaded).not.toContain("zebrawood");
      expect(otherMatter.found).toEqual([]);

      const removed = await deleteMemory.handler(
        createTestHandlerContext<Parameters<typeof deleteMemory.handler>[0]>({
          audit: async () => undefined,
          featureAccessSnapshot: featureAccessSnapshot(),
          getAccessibleWorkspaces: async () => [
            { id: ids.wsA1, status: "active" },
            { id: ids.wsA2, status: "active" },
          ],
          memberRole: sessionMemberRole("member"),
          params: { memoryId },
          safeDb: memberDb(),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      );
      expect(removed).toEqual({ id: memoryId });
      const afterDelete = await recall(ids.wsA1, "zebrawood");
      expect(afterDelete.loaded).not.toContain("zebrawood");
      expect(afterDelete.found).toEqual([]);
    },
  );
});

describe("using a personal memory in every matter", () => {
  const SEEDED_TEXT = "Prefers zebrawood headings in every memo.";
  const widen = async (memoryId: SafeId<"aiMemory">, content: string) =>
    await widenMemory.handler(
      createTestHandlerContext<Parameters<typeof widenMemory.handler>[0]>({
        audit: async () => undefined,
        body: { content },
        featureAccessSnapshot: featureAccessSnapshot(),
        memberRole: sessionMemberRole("member"),
        params: { memoryId },
        safeDb: memberDb(),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      }),
    );
  const stored = async (memoryId: SafeId<"aiMemory">) =>
    (
      await testDb
        .select({
          scope: aiMemories.scope,
          sources: aiMemories.sourceDataWorkspaceIds,
          userId: aiMemories.userId,
        })
        .from(aiMemories)
        .where(eq(aiMemories.id, memoryId))
    ).at(0);

  test("reaches the other matter only once its owner confirms the stored text", async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    const content = "Prefers zebrawood headings in every memo.";
    const memoryId = await remember(ids.wsA1, {
      content,
      kind: "preference",
      scope: "user",
    });

    expect(await widen(memoryId, "Some other text.")).toMatchObject({
      code: 409,
      response: { code: "memory_content_changed" },
    });
    expect((await stored(memoryId))?.sources).toEqual([ids.wsA1]);
    expect((await recall(ids.wsA2, "zebrawood")).found).toEqual([]);

    expect(await widen(memoryId, content)).toEqual({ id: memoryId });
    expect(await stored(memoryId)).toEqual({
      scope: "user",
      sources: [],
      userId: ids.userA1,
    });
    const otherMatter = await recall(ids.wsA2, "zebrawood");
    expect(otherMatter.loaded).toContain(content);
    expect(otherMatter.found).toEqual([content]);

    // Asking again changes nothing.
    expect(await widen(memoryId, content)).toEqual({ id: memoryId });
  });

  const seedPreference = async (
    row: Partial<typeof aiMemories.$inferInsert> = {},
  ) => {
    const id = createSafeId<"aiMemory">();
    memoryIds.push(id);
    await testDb.insert(aiMemories).values({
      id,
      organizationId: ids.orgA,
      scope: "user",
      userId: ids.userA1,
      kind: "preference",
      content: SEEDED_TEXT,
      source: "tool",
      dedupKey: sha256Hex(id),
      sourceDataWorkspaceIds: [ids.wsA1],
      createdBy: ids.userA1,
      ...row,
    });
    return id;
  };
  test("is refused to anyone but the owner, and for a memory not in use", async () => {
    const colleagues = await seedPreference({
      userId: ids.userA2,
      createdBy: ids.userA2,
    });
    const archived = await seedPreference({ status: "archived" });
    const suggested = await seedPreference({ status: "suggested" });

    expect(await widen(colleagues, SEEDED_TEXT)).toMatchObject({ code: 404 });
    for (const memoryId of [archived, suggested]) {
      expect(await widen(memoryId, SEEDED_TEXT)).toMatchObject({
        code: 409,
        response: { code: "memory_not_in_use" },
      });
    }
    for (const memoryId of [colleagues, archived, suggested]) {
      expect((await stored(memoryId))?.sources).toEqual([ids.wsA1]);
    }
  });

  test("is refused while a source matter is under a legal hold", async () => {
    const memoryId = await seedPreference();
    const holdId = createSafeId<"legalHold">();
    await testDb.insert(legalHolds).values({
      id: holdId,
      organizationId: ids.orgA,
      scopeType: "matter",
      workspaceId: ids.wsA1,
      placedBy: ids.userA1,
      reason: "Preserve the supply dispute record",
    });
    try {
      expect(await widen(memoryId, SEEDED_TEXT)).toMatchObject({ code: 409 });
      expect((await stored(memoryId))?.sources).toEqual([ids.wsA1]);
    } finally {
      await testDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
    expect(await widen(memoryId, SEEDED_TEXT)).toEqual({ id: memoryId });
  });

  test("the list names the matters a memory is confined to", async () => {
    const memoryId = await seedPreference();
    const page = asTestRaw<{
      items: { id: string; sourceMatters: { id: string; name: string }[] }[];
    }>(
      await listMemories.handler(
        createTestHandlerContext<Parameters<typeof listMemories.handler>[0]>({
          audit: NO_AUDIT,
          featureAccessSnapshot: featureAccessSnapshot(),
          getAccessibleWorkspaces: async () => [
            { id: ids.wsA1, status: "active" },
            { id: ids.wsA2, status: "active" },
          ],
          memberRole: sessionMemberRole("member"),
          query: { scope: "user" },
          safeDb: memberDb(),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      ),
    );
    const listed = page.items.find(({ id }) => id === memoryId);
    expect(listed?.sourceMatters.map(({ id }) => id)).toEqual([ids.wsA1]);
    expect(listed?.sourceMatters.at(0)?.name).not.toBe("");
  });

  test("never releases a matter's own memory", async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    const content = "The hearing bundle uses zebrawood tabs.";
    const memoryId = await remember(ids.wsA1, {
      content,
      kind: "fact",
      scope: "workspace",
    });

    expect(await widen(memoryId, content)).toMatchObject({ code: 404 });
    expect((await stored(memoryId))?.sources).toEqual([ids.wsA1]);
    expect((await recall(ids.wsA2, "zebrawood")).found).toEqual([]);
  });

  test("keeps the confined copy when the same memory already applies everywhere", async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    const content = "Prefers zebrawood headings in every memo.";
    const memory = { content, kind: "preference", scope: "user" } as const;
    const first = await remember(ids.wsA1, memory);
    expect(await widen(first, content)).toEqual({ id: first });
    const second = await seedPreference();

    expect(await widen(second, content)).toMatchObject({
      code: 409,
      response: { code: "memory_already_everywhere" },
    });
    expect((await stored(second))?.sources).toEqual([ids.wsA1]);
  });
});

describe("memory over time", () => {
  const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

  const seed = async (status: "active" | "stale" | "archived") => {
    const id = createSafeId<"aiMemory">();
    memoryIds.push(id);
    await testDb.insert(aiMemories).values({
      id,
      organizationId: ids.orgA,
      scope: "user",
      userId: ids.userA1,
      kind: "preference",
      content: `Untouched ${status} zebrawood preference`,
      dedupKey: sha256Hex(id),
      source: "user",
      status,
      createdAt: LONG_AGO,
      lastUsedAt: LONG_AGO,
    });
    return id;
  };

  test("no memory ages, and one an earlier release aged comes back", async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    const active = await seed("active");
    const aged = await seed("stale");
    const archived = await seed("archived");

    // In use before the sweep reaches it, in chat and in Settings alike.
    expect((await recall(ids.wsA1, "zebrawood")).loaded).toContain(
      "Untouched stale zebrawood preference",
    );
    const listed = asTestRaw<{ items: { id: string; status: string }[] }>(
      await listMemories.handler(
        createTestHandlerContext<Parameters<typeof listMemories.handler>[0]>({
          audit: NO_AUDIT,
          featureAccessSnapshot: featureAccessSnapshot(),
          query: { query: "zebrawood", status: "active" },
          safeDb: memberDb(),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      ),
    );
    expect(new Map(listed.items.map(({ id, status }) => [id, status]))).toEqual(
      new Map<string, string>([
        [active, "active"],
        [aged, "active"],
      ]),
    );

    await runCurator();
    await runCurator();
    expect(await statusOf(active)).toBe("active");
    expect(await statusOf(aged)).toBe("active");
    expect(await statusOf(archived)).toBe("archived");
  });
});
