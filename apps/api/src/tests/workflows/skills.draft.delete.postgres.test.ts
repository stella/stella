import * as v from "valibot";

import discardDraft from "@/api/handlers/skills/draft/delete";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  discardDraft,
  "discarding a draft gives its editors the published instructions back and leaves everyone else's alone",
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
        const discard = (base: Date) =>
          createTestHandlerContext<Parameters<typeof discardDraft.handler>[0]>({
            ...context,
            body: v.parse(discardDraft.config.body, {
              expectedUpdatedAt: base.toISOString(),
            }),
          });
        // The emptied draft moves on, so an editor still open on it is told.
        const discarded = new Date(next.getTime() + 1);
        const revisions = new Set([{ number: 1, body: before.body }]);
        await verify({
          read: readStates,
          before: {
            everyone: { body: before.body, updatedAt: start },
            editors: { body, updatedAt: next },
            revisions,
            events: new Set([drafted]),
          },
          refused: discard(start),
          refusal: conflict,
          retry: () => discard(next),
          replay: conflict,
          success: { id: skillId, updatedAt: discarded },
          after: {
            everyone: { body: before.body, updatedAt: discarded },
            editors: { body: before.body, updatedAt: discarded },
            revisions,
            events: new Set([
              drafted,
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
      },
      INSTALLED_SKILL_USE,
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
