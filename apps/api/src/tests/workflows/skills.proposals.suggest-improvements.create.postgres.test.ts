import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillProposals } from "@/api/db/schema";
import suggest from "@/api/handlers/skills/proposals/suggest-improvements/create";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { createSafeId } from "@/api/lib/branded-types";
import * as model from "@/api/lib/tanstack-ai-generate";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  suggest,
  "suggested improvements become one proposal to review, also when they are asked for twice, and change neither the published skill nor its draft",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        skillId,
        draftInstructions,
        readStates,
      }) => {
        await draftInstructions("Summarize the references.");
        const states = await readStates();
        const revised = "Read the references. Cite each of them.";
        const input = (id: typeof skillId) =>
          createTestHandlerContext<Parameters<typeof suggest.handler>[0]>({
            ...context,
            request: new Request("https://example.test/v1/skills", {
              method: "POST",
            }),
            modelAdmission: testModelAdmission(
              organizationId,
              "skills.suggest-improvements",
            ),
            orgAIConfig: wireOrgAIConfig({
              provider: "openai",
              apiKey: "fixture",
              chatModel: "gpt-5.4-mini",
            }),
            params: v.parse(suggest.config.params, { skillId: id }),
            body: v.parse(suggest.config.body, {}),
          });
        const read = async () => ({
          ...(await readStates()),
          proposals: await context.scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: agentSkillProposals.id,
                  authorId: agentSkillProposals.authorId,
                  body: agentSkillProposals.body,
                  status: agentSkillProposals.status,
                  summary: agentSkillProposals.summary,
                })
                .from(agentSkillProposals)
                .where(eq(agentSkillProposals.skillId, skillId)),
          ),
        });
        const summary = "Asks for citations.";
        // The model is the one boundary replaced.
        const answer = spyOn(
          model,
          "generateTanStackObjectForTask",
        ).mockResolvedValue({
          markdown: revised,
          summary: "Asks for citations.",
        });
        try {
          await verify({
            read,
            before: { ...states, proposals: [] },
            refused: input(createSafeId<"agentSkill">()),
            refusal: { code: 404, response: { message: "Skill not found" } },
            retry: () => input(skillId),
            replay: "stored-response",

            seededIds: [skillId],
            createdResponse: {
              idKey: "id",
              expected: (id) => ({ id, summary, ranOn: { target: "cloud" } }),
            },
            created: (id) => ({
              ...states,
              proposals: [
                {
                  id,
                  authorId: context.user.id,
                  body: revised,
                  status: "draft",
                  summary,
                },
              ],
            }),
          });
        } finally {
          answer.mockRestore();
        }
      },
      INSTALLED_SKILL_USE,
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
