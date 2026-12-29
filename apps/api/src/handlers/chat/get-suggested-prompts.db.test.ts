import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { createTestState } from "@stll/test-state";

import { chatMessages, chatThreads, workspaces } from "@/api/db/schema";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as textGeneration from "@/api/lib/tanstack-ai-generate";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createGetSuggestedPrompts } from "./get-suggested-prompts";

const testState = createTestState({ file: import.meta.path, config: env });
const getSuggestedPrompts = createGetSuggestedPrompts(cloudOnlyCompletionDeps);

const FOLLOW_UP = "Draft a response.";
const REMOVED_HARNESS = {
  kind: "local",
  harness: "opencode",
  model: "gpt-5-codex",
};

let database: TestDatabase;
let ids: TestIds;
let model: ReturnType<
  typeof spyOn<typeof textGeneration, "generateTanStackTextForTask">
>;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  model = spyOn(
    textGeneration,
    "generateTanStackTextForTask",
  ).mockResolvedValue(FOLLOW_UP);
  testState.setConfig("AI_PROVIDER", "openrouter");
  testState.setConfig("OPENROUTER_API_KEY", "fixture-instance-key");
  testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
});

afterEach(() => {
  mock.restore();
});

afterAll(async () => {
  await releaseTestDb();
});

type ThreadOptions = {
  workspaceId?: SafeId<"workspace">;
  /** Where the thread runs, as stored; the contract may no longer read it. */
  runsOn?: Record<string, unknown>;
};

const storeThread = async ({ runsOn, workspaceId }: ThreadOptions = {}) => {
  const threadId = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Lease brief",
    userId: ids.userA1,
    workspaceId: workspaceId ?? null,
  });
  if (runsOn !== undefined) {
    await database
      .update(chatThreads)
      .set({
        chatLocalRunTarget: sql`${JSON.stringify(runsOn)}::text::jsonb`,
      })
      .where(eq(chatThreads.id, threadId));
  }
  await database.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: ids.userA1,
    role: "user",
    createdAt: new Date("2026-09-01T00:00:00Z"),
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Summarise the brief" }],
    }),
  });
  return threadId;
};

type AskOptions = {
  threadId: SafeId<"chatThread">;
  workspaceId?: SafeId<"workspace">;
  orgAIConfigStatus?: typeof ORG_AI_CONFIG_STATUS.unreadable;
};

/** The thread's owner asks; `changes` is every row the request left different. */
const ask = async ({ orgAIConfigStatus, threadId, workspaceId }: AskOptions) =>
  await changedRows(database, {
    act: async (): Promise<unknown> =>
      await getSuggestedPrompts.handler(
        createTestHandlerContext<
          Parameters<typeof getSuggestedPrompts.handler>[0]
        >({
          audit: NO_AUDIT,
          getWorkspaceAccess: async (id) =>
            (
              await database
                .select({ id: workspaces.id, status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, id))
            ).at(0) ?? null,
          memberRole: sessionMemberRole("owner"),
          ...(orgAIConfigStatus === undefined ? {} : { orgAIConfigStatus }),
          params: { threadId },
          query: workspaceId === undefined ? {} : { workspaceId },
          request: new Request("https://example.test/prompts"),
          route:
            "/v1/chat/threads/:threadId/suggested-prompts" satisfies ApiRoutePath,
          safeDb: memberSafeDb(database, {
            organizationId: ids.orgA,
            userId: ids.userA1,
            workspaceIds: [ids.wsA1],
          }),
          scopedDb: NO_DB,
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
        }),
      ),
  });

test("a thread in the cloud gets its follow-ups from the cloud model", async () => {
  const { result } = await ask({ threadId: await storeThread() });
  expect(result).toMatchObject({ prompts: [FOLLOW_UP] });
  expect(model).toHaveBeenCalledTimes(1);
});

test("an organization without an AI plan calls no model and stores nothing", async () => {
  testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
  const { changes, result } = await ask({ threadId: await storeThread() });
  expect(result).toMatchObject({
    code: 402,
    response: {
      code: "usage_limit_exceeded",
      reason: "no_entitlement",
      available: 0,
    },
  });
  expect(changes).toEqual({});
  expect(model).not.toHaveBeenCalled();
});

test.each([
  {
    runsOn: {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    },
  },
  { runsOn: REMOVED_HARNESS },
])(
  "a thread on the member's computer never gets follow-ups from a usable cloud model: $runsOn.harness",
  async ({ runsOn }) => {
    const { changes, result } = await ask({
      threadId: await storeThread({ runsOn }),
    });
    expect(result).toEqual({
      prompts: [],
      absence: {
        type: "unavailable",
        code: CHAT_LOCAL_RUN_REFUSAL.organizationOff,
      },
    });
    expect(changes).toEqual({});
    expect(model).not.toHaveBeenCalled();
  },
);

test("an archived matter answers not found, whether or not a model is available", async () => {
  const threadId = await storeThread({ workspaceId: ids.wsA1 });
  const request = { threadId, workspaceId: ids.wsA1 };
  expect((await ask(request)).result).toMatchObject({ prompts: [FOLLOW_UP] });

  await database
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, ids.wsA1));
  model.mockClear();
  for (const settings of [
    {},
    { orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable },
  ]) {
    const { changes, result } = await ask({ ...request, ...settings });
    expect(result).toMatchObject({ code: 404 });
    expect(changes).toEqual({});
  }
  expect(model).not.toHaveBeenCalled();
});
