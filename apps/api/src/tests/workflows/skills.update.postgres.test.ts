import { expect } from "bun:test";

import updateSkill from "@/api/handlers/skills/update";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSkill,
  "saving skill instructions refreshes the editor and current revision once, even after a stale retry and an unchanged save",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        copy,
        next,
        conflict,
        read,
        before,
        saved,
      }) => {
        const edited = "Summarize the references.";
        const edit = (base: string) =>
          createTestHandlerContext<Parameters<typeof updateSkill.handler>[0]>({
            ...context,
            body: { body: edited, expectedCopyVersion: base },
          });

        const success = {
          copyVersion: copy.edited,
          id: skillId,
          updatedAt: next,
        };
        const after = saved({
          body: edited,
          changes: {
            body: {
              old: auditedSkillBody(before.body),
              new: auditedSkillBody(edited),
            },
          },
        });
        await verify({
          read,
          before,
          refused: edit(copy.unread),
          refusal: conflict,
          retry: () => edit(copy.first),
          replay: conflict,
          success,
          after,
        });
        expect(await updateSkill.handler(edit(copy.edited))).toEqual(success);
        expect(await read()).toEqual(after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
