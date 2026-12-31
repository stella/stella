/**
 * "Use memory in answers" (`user.memory_in_answers`), driven against a real
 * (PGlite) database through the scoped role: off, chat reads no memory into
 * its prompt and nothing a person writes may become memory; the choice is
 * stored on the account and holds after a reload.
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
import { aiMemories, chatThreads, organizationSettings } from "@/api/db/schema";
import { env } from "@/api/env";
import { buildMemoryPromptParts } from "@/api/handlers/chat/memory-context";
import listMemories from "@/api/handlers/memories/list";
import { createSafeId } from "@/api/lib/branded-types";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { isThreadMemoryEnabled } from "@/api/lib/memory/memory-access";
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
let originalUser: { emailVerified: boolean; memoryInAnswers: boolean };
let featureAccessSnapshot: FeatureAccessSnapshot;
const state = createTestState({ file: import.meta.path, config: env });
const originalGrants = env.API_FEATURE_ACCESS_GRANTS;

/** A fresh scoped handle for userA1, as each request opens one. */
const userA1Db = () =>
  safeDbFromScoped(
    async <T>(run: (tx: Transaction) => Promise<T>) =>
      await scopedQuery(
        [],
        ids.orgA,
        async (tx) => await run(testTransaction(tx)),
        ids.userA1,
      ),
  );

const memberFeatureAccess = () =>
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
          grants: {
            [AI_MEMORY_FEATURE_ID]: [
              { type: "organization", organizationId: ids.orgA },
            ],
          },
        }),
      ],
    ]),
  });

state.beforeAll(async () => {
  ({ testDb, ids, scopedQuery } = await getRlsFixture());
  originalUser =
    (
      await testDb
        .select({
          emailVerified: user.emailVerified,
          memoryInAnswers: user.memoryInAnswers,
        })
        .from(user)
        .where(eq(user.id, ids.userA1))
    ).at(0) ?? panic("Memory fixture user missing");
  featureAccessSnapshot = memberFeatureAccess();
});

const PREFERENCE = "Prefers OSCOLA citations in every memo.";
const PERCENT_NOTE = "Asks for 100% of the fee upfront.";
const memoryIds = [createSafeId<"aiMemory">(), createSafeId<"aiMemory">()];
const threadId = createSafeId<"chatThread">();

const setMemoryInAnswers = async (enabled: boolean) => {
  await testDb
    .update(user)
    .set({ memoryInAnswers: enabled })
    .where(eq(user.id, ids.userA1));
};

const memoryPrompt = async () => {
  const prompt = await buildMemoryPromptParts({
    contextMode: CHAT_THREAD_CONTEXT_MODE.private,
    contextMatterIds: [],
    featureAccessSnapshot,
    hydrateRefs: (text) => text,
    organizationId: ids.orgA,
    safeDb: userA1Db(),
    userId: ids.userA1,
    workspaceId: null,
  });
  return Result.isOk(prompt)
    ? prompt.value.block
    : panic("Memory prompt read failed", { cause: prompt.error });
};

const searchMemories = async (q: string) => {
  const response = await listMemories.handler(
    createTestHandlerContext<Parameters<typeof listMemories.handler>[0]>({
      audit: NO_AUDIT,
      featureAccessSnapshot,
      query: { query: q, scope: "user" },
      safeDb: userA1Db(),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  return asTestRaw<{ items: { content: string }[] }>(response).items.map(
    ({ content }) => content,
  );
};

beforeEach(async () => {
  // The memory invitation admits verified addresses only.
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  state.setConfig("FEATURE_AI_MEMORY", true);
  state.setConfig("API_FEATURE_ACCESS_GRANTS", {
    ...originalGrants,
    [AI_MEMORY_FEATURE_ID]: [
      { type: "organization", organizationId: ids.orgA },
    ],
  });
  await testDb.insert(aiMemories).values(
    [PREFERENCE, PERCENT_NOTE].map((content, index) => ({
      id: memoryIds[index] ?? panic("memory id missing"),
      organizationId: ids.orgA,
      scope: "user" as const,
      userId: ids.userA1,
      kind: "preference" as const,
      content,
      dedupKey: sha256Hex(content),
      source: "user" as const,
    })),
  );
  await testDb
    .insert(organizationSettings)
    .values({
      organizationId: ids.orgA,
      memoryExtractionEnabled: true,
      memoryExtractionEnabledAt: new Date("2026-01-01T00:00:00.000Z"),
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: {
        memoryExtractionEnabled: true,
        memoryExtractionEnabledAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Memory in answers",
    workspaceId: null,
    dataWorkspaceIds: [],
  });
});

afterEach(async () => {
  await testDb.update(user).set(originalUser).where(eq(user.id, ids.userA1));
  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  await testDb.delete(aiMemories).where(inArray(aiMemories.id, memoryIds));
});

afterAll(async () => {
  await releaseRlsFixture();
});

describe("Use memory in answers", () => {
  test("is on for an account until it is turned off, and stays off after a reload", async () => {
    const before = await userA1Db()(
      async (tx) => await readMemoryInAnswers(tx, ids.userA1),
    );
    expect(before).toEqual(Result.ok(true));

    await setMemoryInAnswers(false);

    // A new request reads the stored choice, through the scoped role.
    const after = await userA1Db()(
      async (tx) => await readMemoryInAnswers(tx, ids.userA1),
    );
    expect(after).toEqual(Result.ok(false));
  });

  test("off, chat reads no memory into its prompt", async () => {
    expect(await memoryPrompt()).toContain(PREFERENCE);

    await setMemoryInAnswers(false);
    expect(await memoryPrompt()).toBe("");

    await setMemoryInAnswers(true);
    expect(await memoryPrompt()).toContain(PREFERENCE);
  });

  test("off, nothing written into the person's thread may become memory", async () => {
    const eligible = async () =>
      await testDb.transaction(
        async (tx) =>
          await isThreadMemoryEnabled({
            tx: testTransaction(tx),
            threadId,
            userId: ids.userA1,
          }),
      );
    expect(await eligible()).toBe(true);

    await setMemoryInAnswers(false);
    expect(await eligible()).toBe(false);
    // Compaction checkpoints ask for the thread's owner.
    expect(
      await testDb.transaction(
        async (tx) =>
          await isThreadMemoryEnabled({ tx: testTransaction(tx), threadId }),
      ),
    ).toBe(false);
  });

  test("search matches words anywhere in a memory, ignoring case, and takes % literally", async () => {
    expect(await searchMemories("oscola")).toEqual([PREFERENCE]);
    expect(await searchMemories("100%")).toEqual([PERCENT_NOTE]);
    expect(await searchMemories("%")).toEqual([PERCENT_NOTE]);
    expect(await searchMemories("arbitration")).toEqual([]);
  });
});
