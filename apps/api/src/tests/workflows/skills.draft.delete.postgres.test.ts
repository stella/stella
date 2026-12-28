import * as v from "valibot";

import discardDraft from "@/api/handlers/skills/draft/delete";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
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
        copy,
        start,
        conflict,
        draftInstructions,
        readStates,
        before,
      }) => {
        const body = "Summarize the references.";
        const drafted = await draftInstructions(body);
        const discard = (base: string) =>
          createTestHandlerContext<Parameters<typeof discardDraft.handler>[0]>({
            ...context,
            body: v.parse(discardDraft.config.body, {
              expectedCopyVersion: base,
            }),
          });
        // Another copy than the first, with the same text, so an editor still
        // open on the draft is told.
        const discarded = {
          body: before.body,
          copyVersion: workingCopyVersion({ draftWrites: 2, skillWrites: 1 }),
          updatedAt: start,
        };
        const revisions = new Set([{ number: 1, body: before.body }]);
        await verify({
          read: readStates,
          before: {
            everyone: {
              body: before.body,
              copyVersion: "published-1",
              updatedAt: start,
            },
            editors: { body, copyVersion: copy.drafted, updatedAt: start },
            revisions,
            events: new Set([drafted]),
          },
          refused: discard(copy.first),
          refusal: conflict,
          retry: () => discard(copy.drafted),
          replay: conflict,
          success: { copyVersion: discarded.copyVersion, id: skillId },
          after: {
            everyone: discarded,
            editors: discarded,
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
