import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";

import { waitingExtractionStarts, workspaceMembers } from "@/api/db/schema";
import startExtraction from "@/api/handlers/workspaces/workflow/start";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { memberAssignmentRequiredError } from "@/api/lib/ai-config-response";
import { withExtraction } from "@/api/tests/helpers/extraction-run-workflow";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

const chatOnly = {
  provider: "openai_compatible",
  modelId: "org-llama-70b",
} as const;

/** The organization's own server serves chat; no model of it reads PDFs. */
const OWN_SERVER_ONLY: OrgAIConfig = {
  providers: [
    {
      provider: "openai_compatible",
      baseURL: "https://models.example.test/v1",
      models: [
        {
          id: chatOnly.modelId,
          toolCalling: "supported",
          replyStart: "answer",
          contextWindowTokens: 32_768,
        },
      ],
    },
  ],
  overrideModels: { chat: chatOnly, fast: chatOnly, reasoning: chatOnly },
  decision: null,
};

testRlsWriteWorkflow(
  startExtraction,
  "an extraction queues only the document and column it was started for, a member without an AI seat, a PDF model or the matter starts none, and a second start joins the running one",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    await withExtraction(
      actors,
      async ({ column, lockedDocument, read, idle, started }) => {
        const input = (
          by: keyof typeof people,
          orgAIConfigStatus:
            | typeof ORG_AI_CONFIG_STATUS.ok
            | typeof ORG_AI_CONFIG_STATUS.memberAssignmentRequired = ORG_AI_CONFIG_STATUS.ok,
          orgAIConfig?: OrgAIConfig,
        ) =>
          request(startExtraction, {
            by,
            matter: by === "stranger" ? ids.wsB1 : ids.wsA1,
            method: "POST",
            route: "/v1/workspaces/:workspaceId/workflow/start",
            getOrgAISettings: createTestOrgAISettingsGetter({
              orgAIConfigStatus,
              ...(orgAIConfig === undefined ? {} : { orgAIConfig }),
            }),
            body: v.parse(startExtraction.config.body, {
              entityIds: [ids.entityA1],
              propertyIds: [column],
            }),
          });
        const { code, message, status } = memberAssignmentRequiredError();
        await expectRefusals(startExtraction, read, [
          { input: input("intern"), refusal: FORBIDDEN },
          { input: input("stranger"), refusal: NOT_FOUND },
          {
            input: input("lawyer", ORG_AI_CONFIG_STATUS.ok, OWN_SERVER_ONLY),
            refusal: {
              code: 403,
              response: {
                code: AI_FAILURE_CODES.role_not_configured,
                message:
                  'AI is not available for the "pdf" task on this deployment. Configure an organization-wide AI key (or include this task in the BYOK override list) in organization settings.',
              },
            },
          },
        ]);
        // The request still names the matter; the stored assignment is gone.
        const assignment = and(
          eq(workspaceMembers.workspaceId, ids.wsA1),
          eq(workspaceMembers.userId, people.lawyer.userId),
        );
        const removed = await testDb
          .delete(workspaceMembers)
          .where(assignment)
          .returning();
        try {
          await expectRefusals(startExtraction, read, [
            {
              input: input("lawyer"),
              refusal: { code: 403, response: { message: "Forbidden" } },
            },
          ]);
        } finally {
          await testDb.insert(workspaceMembers).values(removed);
        }
        await verify({
          read,
          before: idle,
          refused: input(
            "lawyer",
            ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
          ),
          refusal: { code: status, response: { code, message } },
          retry: input("lawyer"),
          success: { status: "started" },
          after: started,
        });
        await expectNoChange(startExtraction, read, {
          input: input("owner"),
          value: { status: "already-running" },
        });
        // A start behind a running one is stored as asked, so its order shows.
        await expectNoChange(startExtraction, read, {
          input: {
            ...input("lawyer"),
            body: v.parse(startExtraction.config.body, {
              entityIds: [ids.entityA1, lockedDocument],
              entityIdsOrder: [lockedDocument, ids.entityA1],
              propertyIds: [column],
            }),
          },
          value: { status: "already-running" },
        });
        deepStrictEqual(
          await testDb
            .select({ entityIds: waitingExtractionStarts.entityIds })
            .from(waitingExtractionStarts)
            .where(
              and(
                eq(waitingExtractionStarts.workspaceId, ids.wsA1),
                eq(waitingExtractionStarts.requestedBy, people.lawyer.userId),
              ),
            ),
          [{ entityIds: [lockedDocument, ids.entityA1] }],
        );
      },
    );
  },
);
