import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";

import { chatThreads } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { TableChartDecisionCaller } from "@/api/handlers/chat/table-chart-plan";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE } from "@/api/lib/ai-config-response";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { THREAD_STORED_CONTENT_SEND_MODE } from "@/api/lib/chat/thread-stored-content-send-mode";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { decideMany } from "@/api/lib/workflow/decisions/decide";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createTableChart } from "./table-chart";

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "table-chart-test-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const table = {
  headers: ["Category", "Amount"],
  rows: [
    ["One", "12"],
    ["Two", "18"],
  ],
};

const COMPUTER_TARGET: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

let ids: TestIds;
let testDb: TestDatabase;
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  ids = fixture.ids;
  testDb = fixture.testDb;
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

type TableChartCtx = Parameters<
  ReturnType<typeof createTableChart>["handler"]
>[0];

const noopAuditRecorder: AuditRecorder = async () => undefined;

const seedThread = async ({
  userId = ids.userA1,
  organizationId = ids.orgA,
  workspaceId = null,
  chatLocalRunTarget = null,
  usedAnonymization = false,
}: {
  userId?: SafeId<"user">;
  organizationId?: SafeId<"organization">;
  workspaceId?: SafeId<"workspace"> | null;
  chatLocalRunTarget?: ChatLocalRunTarget | null;
  usedAnonymization?: boolean;
} = {}) => {
  const id = createSafeId<"chatThread">();
  seededThreadIds.push(id);
  await testDb.insert(chatThreads).values({
    id,
    organizationId,
    userId,
    title: "Table chart thread",
    workspaceId,
    contextMatterIds: [],
    dataWorkspaceIds: [],
    chatLocalRunTarget,
    usedAnonymization,
  });
  return id;
};

const runTableChart = async ({
  decide,
  threadId,
  userId = ids.userA1,
  completionDeps,
  orgAIConfigStatus = ORG_AI_CONFIG_STATUS.ok,
}: {
  decide: TableChartDecisionCaller;
  threadId: SafeId<"chatThread">;
  userId?: SafeId<"user">;
  completionDeps?: Parameters<typeof createTableChart>[0]["completionDeps"];
  orgAIConfigStatus?: OrgAIConfigStatus;
}) =>
  await createTableChart({ decide, completionDeps }).handler(
    asTestRaw<TableChartCtx>({
      body: { threadId, ...table },
      createAuditRecorder: () => noopAuditRecorder,
      getActiveWorkspaceIds: async () => [ids.wsA1],
      getAccessibleWorkspaces: async () => [],
      getWorkspaceAccess: async () => null,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig,
        orgAIConfigStatus,
      }),
      recordAuditEvent: noopAuditRecorder,
      request: new Request("http://localhost/v1/chat/table-chart"),
      route: "/v1/chat/table-chart" satisfies ApiRoutePath,
      safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, userId),
      scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, userId),
      set: { headers: {} },
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
    }),
  );

describe("table chart planning", () => {
  test.each(["linked", "unscoped"] as const)(
    "forwards the caller's AI configuration, usage context, send mode and table for a %s chat",
    async (scope) => {
      const workspaceId = scope === "linked" ? ids.wsA1 : null;
      const threadId = await seedThread({ workspaceId });
      const calls: Parameters<TableChartDecisionCaller>[0][] = [];
      const result = await runTableChart({
        threadId,
        decide: async (options) => {
          calls.push(options);
          return await Promise.resolve(
            Result.ok({ decisions: {}, model: null }),
          );
        },
      });

      expect(result).toEqual({ status: "unavailable" });
      expect(calls).toHaveLength(1);
      const options = calls.at(0);
      expect(options?.orgAIConfig).toEqual(orgAIConfig);
      const expectedMatter =
        workspaceId ??
        ({
          type: "no_matter",
          reason: "unscoped_chat",
        } as const);
      expect(options?.generation.analytics?.usageMetering?.workspaceId).toEqual(
        expectedMatter,
      );
      expect(options?.usageMetering).toMatchObject({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: expectedMatter,
        actionType: "chat",
        serviceTier: "standard",
      });
      expect(options?.id).toBe("chat.table-chart");
      expect(options?.state).toEqual(table);
      expect(options?.generation.completion).toMatchObject({
        storedChat: THREAD_STORED_CONTENT_SEND_MODE.raw,
      });
    },
  );

  test("a computer chat with the computer away never calls a cloud model even when one is usable", async () => {
    const threadId = await seedThread({ chatLocalRunTarget: COMPUTER_TARGET });
    let cloudCalls = 0;
    const result = await runTableChart({
      threadId,
      decide: decideMany,
      completionDeps: (db) => {
        const base = customerCompletionDeps(db);
        return {
          ...base,
          readAccess: async () => await Promise.resolve("allowed"),
          control: {
            ...base.control,
            readMemberRunners: async () => await Promise.resolve(Result.ok([])),
            countOpenCompletionRuns: async () =>
              await Promise.resolve(Result.ok(0)),
          },
          generateObject: async () => {
            cloudCalls += 1;
            throw new Error("cloud model must not be called");
          },
        };
      },
    });

    expect(cloudCalls).toBe(0);
    expect(result).toMatchObject({
      code: 409,
      response: { code: AI_FAILURE_CODES.local_runner_no_computer },
    });
  });

  test.each([
    { place: "stella's models", chatLocalRunTarget: null },
    { place: "the member's computer", chatLocalRunTarget: COMPUTER_TARGET },
  ])(
    "a member without AI access is refused before any model in a chat on $place",
    async ({ chatLocalRunTarget }) => {
      const threadId = await seedThread({ chatLocalRunTarget });
      let decideCalls = 0;
      const result = await runTableChart({
        threadId,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
        decide: async () => {
          decideCalls += 1;
          return await Promise.resolve(
            Result.ok({ decisions: {}, model: null }),
          );
        },
      });

      expect(decideCalls).toBe(0);
      expect(result).toMatchObject({
        code: 403,
        response: { code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE },
      });
    },
  );

  test("an anonymized chat returns unavailable without calling any model", async () => {
    const threadId = await seedThread({ usedAnonymization: true });
    let decideCalls = 0;
    const result = await runTableChart({
      threadId,
      decide: async () => {
        decideCalls += 1;
        return await Promise.resolve(Result.ok({ decisions: {}, model: null }));
      },
    });

    expect(decideCalls).toBe(0);
    expect(result).toEqual({ status: "unavailable" });
  });

  test("naming a chat the member cannot see returns 404 without calling any model", async () => {
    const otherUsersThread = await seedThread({ userId: ids.userA2 });
    let decideCalls = 0;
    const result = await runTableChart({
      threadId: otherUsersThread,
      userId: ids.userA1,
      decide: async () => {
        decideCalls += 1;
        return await Promise.resolve(Result.ok({ decisions: {}, model: null }));
      },
    });

    expect(decideCalls).toBe(0);
    expect(result).toMatchObject({ code: 404 });
  });
});
