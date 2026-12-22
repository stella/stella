import { spyOn } from "bun:test";
import * as v from "valibot";

import rewrite from "@/api/handlers/skills/resources/rewrite";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import * as model from "@/api/lib/tanstack-ai-generate";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  rewrite,
  "a suggested rewrite is offered for review and recorded as a read, with every file left as it was",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        skillId,
        target,
        start,
        conflict,
        read,
        before,
      }) => {
        const content = "Reference 0, checked\n";
        const input = (base: Date) =>
          createTestHandlerContext<Parameters<typeof rewrite.handler>[0]>({
            ...context,
            modelAdmission: testModelAdmission(
              organizationId,
              "skills.rewrite-resource",
            ),
            orgAIConfig: wireOrgAIConfig({
              provider: "openai",
              apiKey: "fixture",
              chatModel: "gpt-5.4-mini",
            }),
            body: v.parse(rewrite.config.body, {
              path: target.path,
              prompt: "Say that it was checked.",
              preview: {
                expectedUpdatedAt: base.toISOString(),
                state: "draft",
              },
            }),
          });
        // The model is the one boundary replaced.
        const answer = spyOn(
          model,
          "generateTanStackTextForTask",
        ).mockResolvedValue(
          JSON.stringify({
            changes: [{ type: "edit", path: target.path, content }],
          }),
        );
        try {
          await verify({
            read,
            before,
            refused: input(new Date(start.getTime() - 1)),
            refusal: conflict,
            retry: input(start),
            success: {
              updatedAt: start,
              path: target.path,
              content: target.content,
              changes: [
                {
                  path: target.path,
                  to: target.path,
                  content,
                  expectedUpdatedAt: start.toISOString(),
                },
              ],
              ranOn: { target: "cloud" },
            },
            after: {
              ...before,
              events: [
                {
                  userId: context.user.id,
                  action: AUDIT_ACTION.ACCESS,
                  resourceId: skillId,
                  changes: null,
                },
              ],
            },
          });
        } finally {
          answer.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
