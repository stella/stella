import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  agentSkillDrafts,
  agentSkillResources,
  agentSkills,
} from "@/api/db/schema";
import generateDraft from "@/api/handlers/skills/drafts/generate";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import {
  NO_COMPUTER_REFUSAL,
  RAN_ON_COMPUTER,
  withComputerAction,
} from "@/api/tests/helpers/ai-action-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  generateDraft,
  "once a computer is connected it drafts the skill, and the library keeps only the skills it had",
  async (verify, fixture) => {
    const { ids, testDb } = fixture;
    const markdown =
      "---\nname: lease-review\ndescription: Reviews a lease.\n---\nCheck the notice period.";
    const resource = {
      path: "references/notice.md",
      content: "Thirty days is usual.",
    };
    const body = "Follow the fixture instructions.";
    const skillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
      body,
    });
    await withComputerAction(
      {
        fixture,
        actionKind: "skills.generate-draft",
        answer: JSON.stringify({ markdown, resources: [resource] }),
      },
      async ({ asked, cloudCalls, context, openDesktop }) => {
        const request = () =>
          createTestHandlerContext<Parameters<typeof generateDraft.handler>[0]>(
            {
              ...context,
              body: v.parse(generateDraft.config.body, {
                intent: "Review a lease",
                previousDraft: "Check the rent.",
                feedback: "Cover notice as well",
              }),
            },
          );
        const library = {
          skills: [{ id: skillId, body }],
          drafts: 0,
          files: 0,
        };
        await verify({
          read: async () => ({
            asked: asked().map((message) => ({
              intent: message.includes("Review a lease"),
              previous: message.includes("Check the rent."),
              feedback: message.includes("Cover notice as well"),
            })),
            cloudCalls,
            library: {
              skills: await testDb
                .select({ id: agentSkills.id, body: agentSkills.body })
                .from(agentSkills)
                .where(eq(agentSkills.organizationId, ids.orgA)),
              drafts: await testDb.$count(
                agentSkillDrafts,
                eq(agentSkillDrafts.organizationId, ids.orgA),
              ),
              files: await testDb.$count(
                agentSkillResources,
                eq(agentSkillResources.organizationId, ids.orgA),
              ),
            },
          }),
          before: { asked: [], cloudCalls: [], library },
          refused: request(),
          refusal: NO_COMPUTER_REFUSAL,
          recover: openDesktop,
          retry: request(),
          success: { markdown, resources: [resource], ranOn: RAN_ON_COMPUTER },
          after: {
            asked: [{ intent: true, previous: true, feedback: true }],
            cloudCalls: [],
            library,
          },
        });
      },
    );
  },
);
