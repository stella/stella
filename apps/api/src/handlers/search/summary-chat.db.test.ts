import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLastRunOn,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";

import { chatRunOnUserChoices, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSearchSummaryChatEndpoint } from "@/api/handlers/search/summary-chat";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { MemberRunner } from "@/api/lib/desktop-runner/store";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const audit = mock(async (_tx: unknown, _event: unknown) => {});

// timeout: PGlite database bootstrap and tenant fixture seeding
beforeAll(
  async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseRlsFixture();
});

beforeEach(async () => {
  audit.mockClear();
  await testDb.delete(chatRunOnUserChoices);
});

const LAST_ON_COMPUTER = {
  kind: "local",
  harness: "claude-code",
  model: "claude-large",
  reasoningEffort: "high",
} as const satisfies ChatLastRunOn;
const ON_COMPUTER = {
  ...LAST_ON_COMPUTER,
  approvals: "ask",
} as const satisfies ChatLocalRunTarget;

const RUNNER: MemberRunner = {
  desktopId: Bun.randomUUIDv7(),
  appVersion: "1.0.0",
  connected: true,
  lastSeenAt: new Date(0),
  harnesses: [
    {
      id: "claude-code",
      state: "ready",
      version: "1.0.0",
      capabilities: [],
      approvalModes: ["ask"],
      models: [
        {
          id: "claude-large",
          label: "Large",
          reasoningEfforts: ["low", "high"],
        },
      ],
    },
  ],
  linkedFolders: [],
  approvedFolderIds: [],
};

const endpoint = createSearchSummaryChatEndpoint({
  search: async () =>
    await Promise.resolve(
      Result.ok({
        chatCoverage: "complete",
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
        hits: [],
        nextCursor: null,
        totalCount: 0,
      }),
    ),
  flushSearchRepairs: async () =>
    await Promise.resolve({ failed: 0, repaired: 0 }),
  placeDeps: () => ({
    control: {
      readMemberRunners: async () => await Promise.resolve(Result.ok([RUNNER])),
    },
    readAccess: async () => await Promise.resolve("allowed"),
    readSeat: async () => await Promise.resolve(Result.ok(undefined)),
  }),
});

type Ctx = Parameters<typeof endpoint.handler>[0];

/** The place the chat stores, and what its creation is audited as. */
const continueInChat = async (sendMode: Ctx["body"]["sendMode"]) => {
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [], ids.orgA, ids.userA1),
  );
  const answer = await endpoint.handler(
    createTestHandlerContext<Ctx>({
      audit,
      orgAIConfig: {
        providers: [{ provider: "openai", apiKey: "test-api-key" }],
        overrideModels: {
          chat: { provider: "openai", modelId: "gpt-5.4-mini" },
          fast: { provider: "openai", modelId: "gpt-5.4-mini" },
          pdf: { provider: "openai", modelId: "gpt-5.4" },
          reasoning: { provider: "openai", modelId: "gpt-5.4" },
        },
        decision: null,
      },
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      getActiveWorkspaceIds: async () => await Promise.resolve([]),
      scopedDb,
      safeDb: toSafeDbMock(scopedDb),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      body: {
        citations: [],
        editedByUserIds: [],
        mimeTypes: [],
        query: "motion",
        sendMode,
        summary: "Nothing relevant.",
        title: "Search summary",
        types: [],
        workspaceIds: [],
      },
    }),
  );
  if (!("threadId" in answer)) {
    return panic("No chat was started");
  }
  const [thread] = await testDb
    .select({
      chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      chatCloudApprovals: chatThreads.chatCloudApprovals,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, answer.threadId));
  return { stored: thread, events: audit.mock.calls.at(0)?.[1] };
};

const remember = async (lastRunOn: ChatLastRunOn) => {
  await testDb.insert(chatRunOnUserChoices).values({
    organizationId: ids.orgA,
    userId: ids.userA1,
    lastRunOn,
  });
};

const IN_CLOUD = {
  chatLocalRunTarget: null,
  chatCloudApprovals: CHAT_CLOUD_RUN_TARGET.approvals,
};

test("the chat goes on where the member last chose, and its audit names the place", async () => {
  await remember(LAST_ON_COMPUTER);
  const onComputer = {
    chatLocalRunTarget: ON_COMPUTER,
    chatCloudApprovals: null,
  };
  expect(await continueInChat("rawOverride")).toEqual({
    stored: onComputer,
    events: expect.arrayContaining([
      expect.objectContaining({
        changes: { created: { old: null, new: onComputer } },
      }),
    ]),
  });
});

test("a cloud chosen last keeps the chat off a computer that is ready", async () => {
  await remember({ kind: "cloud" });
  expect(await continueInChat("rawOverride")).toMatchObject({
    stored: IN_CLOUD,
  });
});

test("an anonymized chat takes the place that can answer it", async () => {
  await remember(LAST_ON_COMPUTER);
  expect(await continueInChat("anonymized")).toMatchObject({
    stored: IN_CLOUD,
  });
});
