import { Result } from "better-result";
import * as v from "valibot";

import { abortableTx } from "@/api/db/safe-db";
import { readSkillDeadlineSuggestion } from "@/api/lib/agent-skills/deadline-suggestion";
import { listSkillAccess } from "@/api/lib/agent-skills/grant-store";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";

const listAccess = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    access: "read",
    permissions: { chat: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "agent_tool_authoring",
      consumesServices: false,
    },
    description:
      "Pass skillId to list a team skill's review policy and direct and inherited grants. Organization owners and admins can instead pass groupId for a knowhow group. Continue with nextCursor as cursor until null. A null skillId in a grant covers all team skills. Use granteeName and skillName for display only. Send the target IDs, granteeType and tier to skills.access.update, or omit tier for skills.access.remove.",
    query: v.pipe(
      v.strictObject({
        cursor: v.optional(paginationCursorSchema({ maxChars: 2048 })),
        skillId: v.optional(resourceIdSchema("agentSkill")),
        groupId: v.optional(resourceIdSchema("organizationGroup")),
      }),
      v.check(
        ({ skillId, groupId }) =>
          (skillId === undefined) !== (groupId === undefined),
        "Choose exactly one of skillId and groupId.",
      ),
    ),
  },
  async function* ({ safeDb, session, user, memberRole, query }) {
    const page = yield* Result.await(
      abortableTx(
        safeDb,
        async (tx) =>
          await listSkillAccess(
            tx,
            {
              organizationId: session.activeOrganizationId,
              userId: user.id,
              memberRole,
            },
            query,
          ),
      ),
    );
    const suggestion =
      query.skillId !== undefined &&
      query.cursor === undefined &&
      page.canAdmin &&
      page.reviewPolicy === "direct"
        ? await readSkillDeadlineSuggestion({
            safeDb,
            organizationId: session.activeOrganizationId,
            skillId: query.skillId,
          })
        : null;
    return Result.ok({ ...page, suggestion });
  },
);

export default listAccess;
