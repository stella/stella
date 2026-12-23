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
import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  aiMemories,
  chatThreads,
  chatThreadShares,
  desktopRunnerRuns,
  desktopRunners,
  legalHolds,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { buildMemoryPromptParts } from "@/api/handlers/chat/memory-context";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { createRememberTool } from "@/api/handlers/chat/tools/remember-tool";
import deleteMemory from "@/api/handlers/memories/delete";
import listMemories from "@/api/handlers/memories/list";
import widenMemory from "@/api/handlers/memories/use-everywhere";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { curateAiMemories } from "@/api/lib/scheduler/tasks/memory-curator";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { extractMcpSession } from "@/api/mcp/auth";
import { AGENT_RUN_TOKEN_PURPOSE } from "@/api/mcp/constants";
import type { McpMode } from "@/api/mcp/constants";
import { listMcpTools } from "@/api/mcp/tools";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { callMcpToolOverHttp } from "@/api/tests/helpers/mcp-http-tool-call";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { buildMcpSecurityPrincipal } from "@/api/tests/security/principal";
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

const unusedScopedDb: ScopedDb = async () =>
  panic("Memory search reads through its safe handle");

type MemoryToolOptions = {
  matterId: SafeId<"workspace"> | null;
  pinnedIds?: SafeId<"workspace">[];
  refRegistry?: ReturnType<typeof createChatRefRegistry>;
};

/** The cloud chat's memory search, as a turn of the member is offered it. */
const chatMemorySearch = ({
  matterId,
  pinnedIds = [],
  refRegistry = createChatRefRegistry(),
}: MemoryToolOptions) => {
  const access = featureAccessSnapshot();
  const matters = [ids.wsA1, ids.wsA2];
  const statuses = matters.map((id) => ({ id, status: "active" as const }));
  const memberTools = getChatTools({
    docxSuggestionSurface: "file-overlay",
    downloadSource: { kind: "background", reason: "test" },
    featureAccessSnapshot: access,
    hasActiveDocxEditClient: false,
    hasActiveDocxFileClient: false,
    managedAIResidency: "eu",
    memberRole: sessionMemberRole("member"),
    organizationId: ids.orgA,
    orgAIConfig: null,
    pastChatScope:
      pinnedIds.length === 0
        ? { type: PAST_CHAT_SCOPE_TYPE.allChats }
        : { type: PAST_CHAT_SCOPE_TYPE.matters, workspaceIds: pinnedIds },
    pinServerValidatedWorkspaceId: () => true,
    refRegistry,
    registryDispatch: BUSINESS_REGISTRY_DISPATCH,
    requestWorkspaceId: matterId,
    resolveCurrentExecutionContext: async () =>
      await Promise.resolve(
        Result.ok({
          accessibleWorkspaces: statuses,
          billingAccess: false,
          featureAccessSnapshot: access,
          pinServerValidatedWorkspaceId: () => true,
          role: "member",
          safeDb: memberDb(),
          scopedDb: unusedScopedDb,
          userEmail: "member@example.test",
        }),
      ),
    safeDb: memberDb(),
    scopedDb: unusedScopedDb,
    thirdPartyBoundary: { type: "raw" },
    threadId: createSafeId<"chatThread">(),
    toolDefectMemo: createChatToolDefectMemo(),
    toolWorkspaceIds: resolveToolWorkspaceIds({
      accessibleWorkspaceIds: matters,
      pinnedIds,
    }),
    userEmail: "member@example.test",
    userId: ids.userA1,
    webSearchEnabled: false,
    webSearchProviders: { urlFetcher: null, webSearchProvider: null },
    workspaceId: matterId,
    workspaceStatusById: new Map(
      statuses.map(({ id, status }) => [id, status]),
    ),
  });
  return (
    memberTools[SEARCH_MEMORY_TOOL_NAME]?.execute ??
    panic("The chat offers no memory search")
  );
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
  const execute = chatMemorySearch({ matterId });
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

describe("memory search from a coding agent and from outside clients", () => {
  const threadIds: SafeId<"chatThread">[] = [];
  const desktopId = Bun.randomUUIDv7();
  const RUN_SCOPE = "stella:read stella:chat";
  const SEEN = new Date("2026-01-01T00:00:00.000Z");

  beforeEach(async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    await testDb
      .update(user)
      .set({ emailVerified: true, memoryInAnswers: true })
      .where(inArray(user.id, [ids.userA1, ids.userA2]));
    for (const userId of [ids.userA1, ids.userA2]) {
      await testDb.insert(desktopRunners).values({
        userId,
        organizationId: ids.orgA,
        desktopId,
        deviceJkt: "jkt",
        keyId: "key",
        sessionId: Bun.randomUUIDv7(),
        instanceId: "api-elsewhere",
        connection: "connected",
        protocol: DESKTOP_RUNNER_PROTOCOL.current,
        appVersion: "1.4.0",
        sidecarVersion: "1.4.0",
        harnesses: [],
        connectedAt: SEEN,
        lastSeenAt: SEEN,
      });
    }
  });

  afterEach(async () => {
    await testDb
      .delete(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.desktopId, desktopId));
    await testDb
      .delete(desktopRunners)
      .where(eq(desktopRunners.desktopId, desktopId));
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
    threadIds.length = 0;
    await testDb
      .update(user)
      .set({ emailVerified: false, memoryInAnswers: true })
      .where(eq(user.id, ids.userA2));
  });

  type RunOptions = {
    contextMatterIds?: SafeId<"workspace">[];
    matterId?: SafeId<"workspace"> | null;
    shared?: boolean;
    state?: "running" | "lost";
    tokenMatterIds?: SafeId<"workspace">[];
    userId?: SafeId<"user">;
  };

  /** The claims of a token stella minted for a run of one chat. */
  const runClaims = async ({
    contextMatterIds = [],
    matterId = null,
    shared = false,
    state: runState = "running",
    // As minted for a chat with no pins: every matter the member can open.
    tokenMatterIds = [ids.wsA1, ids.wsA2],
    userId = ids.userA1,
  }: RunOptions) => {
    const threadId = createSafeId<"chatThread">();
    const runId = Bun.randomUUIDv7();
    threadIds.push(threadId);
    await testDb.insert(chatThreads).values({
      id: threadId,
      contextMatterIds,
      organizationId: ids.orgA,
      title: "Memo",
      userId,
      workspaceId: matterId,
    });
    if (shared) {
      await testDb.insert(chatThreadShares).values({
        invitedByUserId: userId,
        organizationId: ids.orgA,
        role: "view",
        targetKind: "member",
        threadId,
        userId: ids.userA2,
      });
    }
    await testDb.insert(desktopRunnerRuns).values({
      runId,
      userId,
      organizationId: ids.orgA,
      desktopId,
      deviceJkt: "jkt",
      harness: "codex",
      harnessVersion: "1.0.0",
      workspaceIds: tokenMatterIds,
      state: runState,
      leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      chatThreadId: threadId,
    });
    return {
      sub: userId,
      org_id: ids.orgA,
      purpose: AGENT_RUN_TOKEN_PURPOSE,
      run_id: runId,
      scope: RUN_SCOPE,
      workspace_ids: tokenMatterIds,
    };
  };

  const outsideClaims = (userId = ids.userA1) => ({
    sub: userId,
    org_id: ids.orgA,
    client_id: "outside-client",
    iat: 1_767_225_600,
    scope: RUN_SCOPE,
  });

  type Claims =
    Awaited<ReturnType<typeof runClaims>> | ReturnType<typeof outsideClaims>;

  const connect = async (claims: Claims) => {
    const session = extractMcpSession(claims).unwrap();
    const context = await buildMcpSecurityPrincipal({
      credential: session.credential,
      db: testDb,
      grantedScopes: session.scopes,
      organizationId: ids.orgA,
      tokenWorkspaceIds: session.workspaceIds?.map((id) =>
        toSafeId<"workspace">(id),
      ),
      userId: toSafeId<"user">(session.userId),
    });
    return { context, scopes: session.scopes };
  };

  const search = async (claims: Claims, mode: McpMode = "default") => {
    const { context, scopes } = await connect(claims);
    return await callMcpToolOverHttp({
      args: { query: "zebrawood" },
      context,
      mode,
      scopes,
      toolName: SEARCH_MEMORY_TOOL_NAME,
    });
  };
  const lists = async (claims: Claims, mode: McpMode = "default") => {
    const { context, scopes } = await connect(claims);
    const tools = await listMcpTools(context, mode, scopes);
    return tools.some(({ name }) => name === SEARCH_MEMORY_TOOL_NAME);
  };
  const found = async (claims: Claims, mode?: McpMode) => {
    const result = await search(claims, mode);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return asTestRaw<{ results: { content: string }[] }>(
      result.structuredContent,
    )
      .results.map(({ content }) => content)
      .toSorted();
  };
  const refusal = async (claims: Claims, mode?: McpMode) => {
    const result = await search(claims, mode);
    expect(result.isError).toBe(true);
    return JSON.stringify(result.content);
  };

  const MATTER_FACT = "The hearing bundle uses zebrawood tabs.";
  const CONFINED = "Prefers zebrawood headings in this matter.";
  const EVERYWHERE = "Prefers zebrawood headings everywhere.";
  const FIRM = "The firm binds zebrawood covers.";
  const COLLEAGUES = "A colleague likes zebrawood too.";
  const OTHER_FIRM = "Another firm avoids zebrawood.";

  const seedAll = async () => {
    const rows = [
      {
        content: MATTER_FACT,
        kind: "fact" as const,
        scope: "workspace" as const,
        sourceDataWorkspaceIds: [ids.wsA1],
        workspaceId: ids.wsA1,
      },
      {
        content: CONFINED,
        scope: "user" as const,
        sourceDataWorkspaceIds: [ids.wsA1],
        userId: ids.userA1,
      },
      { content: EVERYWHERE, scope: "user" as const, userId: ids.userA1 },
      { content: COLLEAGUES, scope: "user" as const, userId: ids.userA2 },
      { content: FIRM, scope: "organization" as const },
      {
        content: OTHER_FIRM,
        createdBy: ids.userB1,
        organizationId: ids.orgB,
        scope: "organization" as const,
      },
    ];
    await testDb.insert(aiMemories).values(
      rows.map((row) => {
        const id = createSafeId<"aiMemory">();
        memoryIds.push(id);
        return {
          id,
          createdBy: ids.userA1,
          dedupKey: sha256Hex(id),
          kind: "preference" as const,
          organizationId: ids.orgA,
          source: "tool" as const,
          ...row,
        };
      }),
    );
  };

  test("a run finds a matter's memories only from that matter's chat", async () => {
    await seedAll();
    const everything = [MATTER_FACT, CONFINED, EVERYWHERE, FIRM].toSorted();
    const unconfined = [EVERYWHERE, FIRM].toSorted();

    expect(await found(await runClaims({ matterId: ids.wsA1 }))).toEqual(
      everything,
    );
    expect(
      await found(await runClaims({ contextMatterIds: [ids.wsA1] })),
    ).toEqual(everything);
    // The token reaches the first matter in both; the chat is not about it.
    expect(await found(await runClaims({ matterId: ids.wsA2 }))).toEqual(
      unconfined,
    );
    expect(await found(await runClaims({}))).toEqual(unconfined);
    // The token carries only the pinned matter: the chat's own is unreachable.
    expect(
      await found(
        await runClaims({ matterId: ids.wsA1, tokenMatterIds: [ids.wsA2] }),
      ),
    ).toEqual(unconfined);
  });

  test("another member's run finds none of the member's memories", async () => {
    await seedAll();
    for (const matterId of [null, ids.wsA2]) {
      expect(
        await found(
          await runClaims({
            matterId,
            tokenMatterIds: [ids.wsA2],
            userId: ids.userA2,
          }),
        ),
      ).toEqual([COLLEAGUES, FIRM].toSorted());
    }
    // A chat about a matter its owner can no longer open is not theirs to use.
    expect(
      await refusal(
        await runClaims({ matterId: ids.wsA1, userId: ids.userA2 }),
      ),
    ).toContain("no longer available");
  });

  test("a client from outside finds firm memories and the member's unconfined ones", async () => {
    await seedAll();
    expect(await found(outsideClaims(), "advanced")).toEqual(
      [EVERYWHERE, FIRM].toSorted(),
    );
    expect(await found(outsideClaims(ids.userA2), "advanced")).toEqual(
      [COLLEAGUES, FIRM].toSorted(),
    );
  });

  test("the default surface serves the search to a run and to no outside client", async () => {
    const run = await runClaims({ matterId: ids.wsA1 });
    expect(await lists(run)).toBe(true);
    expect(await found(run)).toEqual([]);

    const withoutScope = { ...run, scope: "stella:read" };
    expect(await lists(withoutScope)).toBe(false);
    expect(await refusal(withoutScope)).toContain("missing_scope");

    for (const scope of ["stella:read", RUN_SCOPE]) {
      const outside = { ...outsideClaims(), scope };
      expect(await lists(outside)).toBe(false);
      expect(await refusal(outside)).toContain("unknown_tool");
    }
  });

  test("a run is refused with what to do next where its chat has no memories to use", async () => {
    await seedAll();
    expect(
      await refusal(await runClaims({ matterId: ids.wsA1, shared: true })),
    ).toContain("not shared");
    expect(
      await refusal(await runClaims({ matterId: ids.wsA1, state: "lost" })),
    ).toContain("no longer available");
    expect(
      await refusal({
        ...(await runClaims({ matterId: ids.wsA1 })),
        run_id: Bun.randomUUIDv7(),
      }),
    ).toContain("no longer available");
    const run = await runClaims({ matterId: ids.wsA1 });
    await testDb
      .update(user)
      .set({ memoryInAnswers: false })
      .where(eq(user.id, ids.userA1));
    try {
      expect(await refusal(run)).toContain("Use memory in answers");
    } finally {
      await testDb
        .update(user)
        .set({ memoryInAnswers: true })
        .where(eq(user.id, ids.userA1));
    }
  });

  test("a cloud chat finds its own matter's memories beside a pinned matter", async () => {
    await seedAll();
    const execute = chatMemorySearch({
      matterId: ids.wsA1,
      pinnedIds: [ids.wsA2],
    });
    const answer = asTestRaw<{ results: { content: string }[] }>(
      await execute({ query: "zebrawood" }),
    );
    expect(answer.results.map(({ content }) => content).toSorted()).toEqual(
      [MATTER_FACT, CONFINED, EVERYWHERE, FIRM].toSorted(),
    );
  });

  test("a memory's own links reach the chat as refs, and no raw id does", async () => {
    const refRegistry = createChatRefRegistry();
    const matterRef = refRegistry.toMatterRef(ids.wsA1);
    const memoryId = await remember(ids.wsA1, {
      content: "Zebrawood tabs in the bundle.",
      kind: "fact",
      scope: "workspace",
    });
    await testDb
      .update(aiMemories)
      .set({
        content: refRegistry.toDurableRefText(
          `Zebrawood tabs belong to ${matterRef}; see ${Bun.randomUUIDv7()}.`,
        ),
      })
      .where(eq(aiMemories.id, memoryId));
    const execute = chatMemorySearch({ matterId: ids.wsA1, refRegistry });
    const answer = asTestRaw<{
      results: { content: string; matterRef: string; memoryId: string }[];
    }>(await execute({ query: "zebrawood" }));
    const hit = answer.results.at(0) ?? panic("The memory was not found");
    // The chips read the id; everything else names the chat's own refs.
    expect(hit.memoryId).toBe(memoryId);
    expect(hit.matterRef).toBe(matterRef);
    expect(hit.content).toContain(matterRef);
    expect(hit.content).toContain("[id]");
    expect(hit.content).not.toContain(ids.wsA1);
  });

  test("pages through every match once, pinned first", async () => {
    await seedAll();
    await testDb
      .update(aiMemories)
      .set({ pinned: true })
      .where(inArray(aiMemories.content, [EVERYWHERE, FIRM]));
    const execute = chatMemorySearch({ matterId: ids.wsA1 });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: {
        nextCursor: string | null;
        results: { content: string }[];
      } = asTestRaw(
        await execute({
          query: "zebrawood",
          limit: 1,
          ...(cursor === null ? {} : { cursor }),
        }),
      );
      seen.push(...page.results.map(({ content }) => content));
      ({ nextCursor: cursor } = page);
    } while (cursor !== null && seen.length < 10);
    expect(seen.slice(0, 2).toSorted()).toEqual([EVERYWHERE, FIRM].toSorted());
    expect(seen.toSorted()).toEqual(
      [MATTER_FACT, CONFINED, EVERYWHERE, FIRM].toSorted(),
    );
  });
});
