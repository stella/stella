import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import publishSkill from "@/api/handlers/skills/publish";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  publishSkill,
  "everyone keeps the published instructions until the reviewed draft is published, once, as its own revision",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        start,
        next,
        conflict,
        draftInstructions,
        readStates,
        before,
      }) => {
        const body = "Summarize the references.";
        const drafted = await draftInstructions(body);
        const publish = (base: Date) =>
          createTestHandlerContext<Parameters<typeof publishSkill.handler>[0]>({
            ...context,
            body: v.parse(publishSkill.config.body, {
              expectedUpdatedAt: base.toISOString(),
            }),
          });
        // Both the skill's row and its emptied draft move past the draft.
        const published = new Date(next.getTime() + 1);
        const original = { number: 1, body: before.body };
        await verify({
          read: readStates,
          before: {
            everyone: { body: before.body, updatedAt: start },
            editors: { body, updatedAt: next },
            revisions: new Set([original]),
            events: new Set([drafted]),
          },
          refused: publish(start),
          refusal: conflict,
          retry: () => publish(next),
          replay: conflict,
          success: { id: skillId, updatedAt: published },
          after: {
            everyone: { body, updatedAt: published },
            editors: { body, updatedAt: published },
            revisions: new Set([original, { number: 2, body }]),
            events: new Set([
              drafted,
              {
                ...drafted,
                changes: {
                  body: {
                    old: auditedSkillBody(before.body),
                    new: auditedSkillBody(body),
                  },
                  publication: { old: "published", new: "published" },
                },
              },
              {
                ...drafted,
                action: AUDIT_ACTION.DELETE,
                changes: {
                  draft: {
                    old: {
                      changedFiles: 0,
                      fields: [],
                      instructionsChanged: true,
                    },
                    new: null,
                  },
                },
              },
            ]),
          },
        });
        const saved = await readStates();
        await publishSkill.handler(publish(published));
        deepStrictEqual(await readStates(), saved);
      },
      INSTALLED_SKILL_USE,
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
