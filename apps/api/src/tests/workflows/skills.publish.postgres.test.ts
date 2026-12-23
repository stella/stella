import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import publishSkill from "@/api/handlers/skills/publish";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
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
        copy,
        start,
        next,
        conflict,
        draftInstructions,
        readStates,
        before,
      }) => {
        const body = "Summarize the references.";
        const drafted = await draftInstructions(body);
        const publish = (base: string) =>
          createTestHandlerContext<Parameters<typeof publishSkill.handler>[0]>({
            ...context,
            body: v.parse(publishSkill.config.body, {
              expectedCopyVersion: base,
            }),
          });
        // Publishing writes the skill and empties its draft: one copy again.
        const published = {
          body,
          copyVersion: workingCopyVersion({ draftWrites: 2, skillWrites: 2 }),
          updatedAt: next,
        };
        const original = { number: 1, body: before.body };
        await verify({
          read: readStates,
          before: {
            everyone: {
              body: before.body,
              copyVersion: "published-1",
              updatedAt: start,
            },
            editors: { body, copyVersion: copy.drafted, updatedAt: start },
            revisions: new Set([original]),
            events: new Set([drafted]),
          },
          refused: publish(copy.first),
          refusal: conflict,
          retry: () => publish(copy.drafted),
          replay: conflict,
          success: { copyVersion: published.copyVersion, id: skillId },
          after: {
            everyone: published,
            editors: published,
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
        await publishSkill.handler(publish(published.copyVersion));
        deepStrictEqual(await readStates(), saved);
      },
      INSTALLED_SKILL_USE,
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
