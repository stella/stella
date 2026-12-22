import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

import { readDraftFileTexts } from "@/api/lib/agent-skills/draft-comparison";
import { readSkillCopy } from "@/api/lib/agent-skills/skill-folder";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Read the published and the draft text of one file a skill's draft " +
    "changes. Take fileId from the files of skills.draft.get. An empty text " +
    "stands for a file that does not exist on that side; compare `version` " +
    "with the one listed there. Files kept in another format have no texts.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: v.strictObject({
    skillId: resourceIdSchema("agentSkill"),
    fileId: resourceIdSchema("agentSkillResource"),
  }),
} satisfies HandlerConfig;

const getSkillDraftFile = createSafeRootHandler(
  config,
  async function* ({ params: { fileId, skillId }, safeDb, session, user }) {
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillCopy(
            tx,
            {
              organizationId: session.activeOrganizationId,
              skillId,
              state: "draft",
            },
            async ({ published }) => {
              if (
                published.scope === "private" &&
                published.userId !== user.id
              ) {
                return Result.err(
                  new HandlerError({ status: 403, message: "Forbidden" }),
                );
              }
              const texts = await readDraftFileTexts(tx, { fileId, skillId });
              return texts === null
                ? Result.err(
                    new HandlerError({
                      status: 404,
                      code: SKILL_RESOURCE_REFUSAL_CODE.notFound,
                      message: "The draft has no text for this file.",
                    }),
                  )
                : Result.ok(texts);
            },
          ),
      ),
    );
    return Result.ok((yield* read).contents);
  },
);

export default getSkillDraftFile;
