import { beforeEach, describe, expect, mock, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { WORKFLOW_START_STATUSES } from "@/api/lib/workflow-queue";
import type { WorkflowStartStatus } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { createWorkflowStart } from "./start";

const startWorkflowMock = mock();

const mayChangeMatterMock = mock();

const workflowStart = createWorkflowStart({
  authorizeExtractionStart: async (options) =>
    await authorizeExtractionStart(options, {
      mayChangeMatter: mayChangeMatterMock,
    }),
  startWorkflow: startWorkflowMock,
});

type WorkflowStartCtx = Parameters<typeof workflowStart.handler>[0];

const organizationId = toSafeId<"organization">("org_test");
const userId = toSafeId<"user">("user_test");
const workspaceId = toSafeId<"workspace">("workspace_test");
const entityId = toSafeId<"entity">("entity_test");
const propertyId = toSafeId<"property">("property_test");

const body = {
  entityIds: [entityId],
  entityIdsOrder: [entityId],
  propertyIds: [propertyId],
  serviceTier: "standard" as const,
};

const { scopedDb, safeDb } = createScopedDbMock(
  {},
  { visibleResources: { entity: [entityId] } },
);

const OWN_SERVER: OrgAIConfig["providers"][number] = {
  provider: "openai_compatible",
  baseURL: "https://models.example.test/v1",
  models: [
    {
      id: "org-llama-70b",
      toolCalling: "supported",
      replyStart: "answer",
      contextWindowTokens: 32_768,
    },
  ],
};

// An organization whose only provider is its own server: no model reads
// PDFs, so the PDF task every extraction runs on has none.
const ownServerOnly: OrgAIConfig = {
  providers: [OWN_SERVER],
  overrideModels: {
    chat: { provider: "openai_compatible", modelId: "org-llama-70b" },
    fast: { provider: "openai_compatible", modelId: "org-llama-70b" },
    reasoning: { provider: "openai_compatible", modelId: "org-llama-70b" },
  },
  decision: null,
};

// The organization's own server for chat, and an OpenAI key for the PDF task.
const pdfServed: OrgAIConfig = {
  providers: [
    OWN_SERVER,
    { provider: "openai", apiKey: "test-openai-org-key" },
  ],
  overrideModels: {
    ...ownServerOnly.overrideModels,
    pdf: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
};

const startWorkspaceWorkflow = async (orgAIConfig: OrgAIConfig = pdfServed) =>
  await workflowStart.handler(
    createTestHandlerContext<WorkflowStartCtx>({
      audit: NO_AUDIT,
      body,
      orgAIConfig,
      safeDb,
      scopedDb,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      workspaceId,
    }),
  );

describe("workflow start handler", () => {
  beforeEach(() => {
    mayChangeMatterMock.mockReset();
    mayChangeMatterMock.mockResolvedValue(true);
    startWorkflowMock.mockReset();
    startWorkflowMock.mockResolvedValue({ status: "started" });
  });

  test("threads workspace identity and explicit target filters into the workflow queue", async () => {
    const result = await startWorkspaceWorkflow();

    expect(result).toEqual({ status: "started" });
    expect(startWorkflowMock).toHaveBeenCalledWith({
      authority: expect.objectContaining({
        workspaceId,
        organizationId,
        userId,
        serviceTier: "standard",
      }),
      scopedDb,
      entityIds: [entityId],
      entityIdsOrder: [entityId],
      propertyIds: [propertyId],
      extractionRunStore: requestExtractionRunStore,
      recordAuditEvent: expect.any(Function),
    });
  });

  test("refuses before starting when no model serves the PDF task", async () => {
    const result = await startWorkspaceWorkflow(ownServerOnly);

    expect(result).toMatchObject({
      code: 403,
      response: { code: AI_FAILURE_CODES.role_not_configured },
    });
    expect(startWorkflowMock).not.toHaveBeenCalled();
  });

  test("a person who may not change the matter starts nothing", async () => {
    mayChangeMatterMock.mockResolvedValue(false);

    const result = await startWorkspaceWorkflow();

    expect(result).toMatchObject({ code: 403 });
    expect(startWorkflowMock).not.toHaveBeenCalled();
  });

  test("starts when a configured model serves the PDF task", async () => {
    const result = await startWorkspaceWorkflow(pdfServed);

    expect(result).toEqual({ status: "started" });
    expect(startWorkflowMock).toHaveBeenCalledTimes(1);
  });

  test("a failed enqueue is answered as an error status, never as a started workflow", async () => {
    // Exercises the whole status set the queue can answer, so a new status
    // cannot reach the wire without this test recording which side it took:
    // clients read any 2xx as "the extraction is running".
    // Sequential by construction: one shared queue mock answers one status per
    // call.
    const outcomes = await Array.fromAsync(
      WORKFLOW_START_STATUSES,
      async (status) => {
        startWorkflowMock.mockResolvedValue({ status });
        return { status, result: await startWorkspaceWorkflow() };
      },
    );

    const rejected: WorkflowStartStatus[] = [];
    for (const { status, result } of outcomes) {
      if ("code" in result) {
        expect(result.code).toBe(status === "waiting-list-full" ? 409 : 500);
        rejected.push(status);
        continue;
      }
      // Asserted from the queue's side: the success body's status type no
      // longer admits `failed`, so it cannot be compared against the raw union.
      expect(status).toBe(result.status);
    }

    expect(rejected).toEqual(["failed", "refused", "waiting-list-full"]);
    // Declared set equals exercised set: every status the queue can answer
    // went through the handler above.
    expect(outcomes.map(({ status }) => status)).toEqual([
      ...WORKFLOW_START_STATUSES,
    ]);
  });
});
