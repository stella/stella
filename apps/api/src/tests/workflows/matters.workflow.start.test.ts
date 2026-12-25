import * as v from "valibot";

import startExtraction from "@/api/handlers/workspaces/workflow/start";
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

testRlsWriteWorkflow(
  startExtraction,
  "an extraction queues only the document and column it was started for, a member without an AI seat starts none, and a second start joins the running one",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    await withExtraction(actors, async ({ column, read, idle, started }) => {
      const input = (
        by: keyof typeof people,
        orgAIConfigStatus:
          | typeof ORG_AI_CONFIG_STATUS.ok
          | typeof ORG_AI_CONFIG_STATUS.memberAssignmentRequired = ORG_AI_CONFIG_STATUS.ok,
      ) =>
        request(startExtraction, {
          by,
          matter: by === "stranger" ? ids.wsB1 : ids.wsA1,
          method: "POST",
          route: "/v1/workspaces/:workspaceId/workflow/start",
          getOrgAISettings: createTestOrgAISettingsGetter({
            orgAIConfigStatus,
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
      ]);
      await verify({
        read,
        before: idle,
        refused: input("lawyer", ORG_AI_CONFIG_STATUS.memberAssignmentRequired),
        refusal: { code: status, response: { code, message } },
        retry: input("lawyer"),
        success: { status: "started" },
        after: started,
      });
      await expectNoChange(startExtraction, read, {
        input: input("owner"),
        value: { status: "already-running" },
      });
    });
  },
);
