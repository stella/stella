import * as v from "valibot";

import retryCell from "@/api/handlers/workspaces/cells/retry";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { memberAssignmentRequiredError } from "@/api/lib/ai-config-response";
import { withExtraction } from "@/api/tests/helpers/extraction-run-workflow";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  retryCell,
  "running one cell again queues that document and column alone, a locked cell queues nothing, and a second request waits for the first",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    await withExtraction(
      actors,
      async ({ column, lockedDocument, read, idle, started }) => {
        const input = (
          by: keyof typeof people,
          entityId = ids.entityA1,
          propertyId = column,
          orgAIConfigStatus:
            | typeof ORG_AI_CONFIG_STATUS.ok
            | typeof ORG_AI_CONFIG_STATUS.memberAssignmentRequired = ORG_AI_CONFIG_STATUS.ok,
        ) =>
          request(retryCell, {
            by,
            matter: by === "stranger" ? ids.wsB1 : ids.wsA1,
            method: "POST",
            route: "/v1/workspaces/:workspaceId/cell-retry",
            getOrgAISettings: createTestOrgAISettingsGetter({
              orgAIConfigStatus,
            }),
            body: v.parse(retryCell.config.body, { entityId, propertyId }),
          });
        const { code, message, status } = memberAssignmentRequiredError();
        await expectRefusals(retryCell, read, [
          {
            input: input(
              "lawyer",
              ids.entityA1,
              column,
              ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
            ),
            refusal: { code: status, response: { code, message } },
          },
          { input: input("intern"), refusal: FORBIDDEN },
          { input: input("stranger"), refusal: NOT_FOUND },
          {
            input: input("lawyer", ids.entityA1, ids.propertyA1),
            refusal: {
              code: 400,
              response: { message: "Property is not AI-extracted" },
            },
          },
        ]);
        await verify({
          read,
          before: idle,
          refused: input("lawyer", lockedDocument),
          refusal: { code: 409, response: { message: "Cell is locked" } },
          retry: input("lawyer"),
          success: { status: "started" },
          after: started,
        });
        await expectRefusals(retryCell, read, [
          {
            input: input("lawyer"),
            refusal: {
              code: 409,
              response: {
                code: "workflow_already_running",
                message: "A workflow is already running in this matter",
              },
            },
          },
        ]);
      },
    );
  },
);
