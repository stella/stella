import { panic, Result } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { createTestState } from "@stll/test-state";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { flowDefinitions } from "@/api/db/schema";
import { env } from "@/api/env";
import { createStartFlowRun } from "@/api/handlers/flows/runs/start";
import { isHttpStatusResponse, unwrapStatus } from "@/api/http/status";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE } from "@/api/lib/ai-config-response";
import { readCloudSide } from "@/api/lib/ai-execution/action-place";
import { createSafeId } from "@/api/lib/branded-types";
import type { MemberRunner } from "@/api/lib/desktop-runner/store";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as queuedActionAdmission from "@/api/lib/rate-limit/queued-action-admission";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const testState = createTestState({ file: import.meta.path, config: env });

afterEach(() => {
  mock.restore();
});

type FlowDefinition = typeof flowDefinitions.$inferSelect;

const AI_STEP = {
  kind: "ai",
  name: "Summarize",
  prompt: "Summarize the document.",
  includeDocuments: false,
} as const satisfies FlowDefinition["steps"][number];

const REVIEW_STEP = {
  kind: "review-gate",
  name: "Review",
  instructions: "Review the document.",
} as const satisfies FlowDefinition["steps"][number];

const readyComputer = asTestRaw<MemberRunner>({
  desktopId: "desktop-1",
  connected: true,
  harnesses: [
    {
      id: "claude-code",
      state: "ready",
      version: "1.0.0",
      capabilities: ["completion"],
      approvalModes: ["ask"],
      models: [{ id: "sonnet", label: "Sonnet", reasoningEfforts: [] }],
    },
  ],
});

type StartOptions = {
  steps: FlowDefinition["steps"];
  runners: readonly MemberRunner[];
  orgAIConfigStatus?: Exclude<OrgAIConfigStatus, "unreadable">;
};

/**
 * One manual start of a flow by a member whose organization has no key:
 * what it was refused with, or `started` once it reached the queue.
 */
const start = async ({ steps, runners, orgAIConfigStatus }: StartOptions) => {
  testState.setConfig("USE_MOCK_AI", false);
  testState.setConfig("REQUIRE_PERSONAL_AI_KEY", true);
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const definitionId = createSafeId<"flowDefinition">();
  const definition = {
    id: definitionId,
    name: "Summarize a document",
    enabled: true,
    createdByUserId: userId,
    steps,
  } satisfies Pick<
    FlowDefinition,
    "id" | "name" | "enabled" | "createdByUserId" | "steps"
  >;
  const safeDb = safeDbFromScoped(
    async (run) =>
      await run(
        transactionDouble({
          query: { flowDefinitions: { findFirst: async () => definition } },
          insert: () => panic("A refused start writes nothing"),
        }),
      ),
  );
  const queued = new Error("The start reached the queue");
  const kickoff = spyOn(
    queuedActionAdmission,
    "runQueuedKickoff",
  ).mockRejectedValue(queued);
  let computerReads = 0;
  const handler = createStartFlowRun(() => ({
    control: asTestRaw({
      readMemberRunners: async () => {
        computerReads += 1;
        return await Promise.resolve(Result.ok(runners));
      },
      countOpenCompletionRuns: async () => await Promise.resolve(Result.ok(0)),
    }),
    readAccess: async () => await Promise.resolve("allowed" as const),
    readCloud: readCloudSide,
    readSeat: async () => await Promise.resolve(Result.ok(undefined)),
  }));
  const answered = await Result.tryPromise({
    try: async () =>
      await handler.handler(
        asTestRaw({
          set: {},
          request: new Request("https://api.example.test/flows/runs"),
          route: "/v1/workspaces/:workspaceId/flows/runs",
          workspaceId: createSafeId<"workspace">(),
          user: { id: userId },
          session: { activeOrganizationId: organizationId },
          memberRole: sessionMemberRole("owner"),
          safeDb,
          body: { definitionId, inputEntityIds: [] },
          getOrgAISettings: createTestOrgAISettingsGetter({
            orgAIConfigStatus,
          }),
          recordAuditEvent: async () => {
            await Promise.resolve();
          },
          createAuditRecorder: () => async () => {
            await Promise.resolve();
          },
        }),
      ),
    catch: (error: unknown) => error,
  });
  if (kickoff.mock.calls.length > 0) {
    return { computerReads, outcome: "started" };
  }
  const response = answered.isOk() ? answered.value : null;
  return isHttpStatusResponse(response)
    ? { computerReads, outcome: unwrapStatus(response).value }
    : panic("Expected a refusal", { answered });
};

describe("a manual flow without an organization key", () => {
  test("starts when the member's computer can run its AI steps", async () => {
    expect(
      (await start({ steps: [AI_STEP, REVIEW_STEP], runners: [readyComputer] }))
        .outcome,
    ).toBe("started");
  });

  test("is refused before it starts when no computer can, saying what to do", async () => {
    const { outcome } = await start({
      steps: [REVIEW_STEP, AI_STEP],
      runners: [{ ...readyComputer, connected: false }],
    });
    expect(outcome).toMatchObject({
      code: AI_FAILURE_CODES.local_runner_no_computer,
      message: expect.stringContaining("Open stella desktop"),
    });
  });

  test("starts without any computer when no step asks a model", async () => {
    expect(await start({ steps: [REVIEW_STEP], runners: [] })).toEqual({
      computerReads: 0,
      outcome: "started",
    });
  });

  test("is refused for a member without AI access, and reads no computer", async () => {
    const { computerReads, outcome } = await start({
      steps: [AI_STEP],
      runners: [readyComputer],
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
    });
    expect(outcome).toMatchObject({
      code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
    });
    expect(computerReads).toBe(0);
  });
});
