import { Result } from "better-result";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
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
      "List who has access to a team skill. Pass skillId for its own grants and those on all team skills, which have a null skillId. Organization owners and admins can instead pass groupId for the grants of one knowhow group. Each grant names one recipient by granteeType and its ID, and a tier: view reads and uses the skill, edit also changes and publishes it, admin also deletes it and changes who has access. Owners and admins of the organization administer every team skill without a grant. canAdmin tells whether you may change these grants with skills.access.update and skills.access.remove. Continue with nextCursor as cursor until null.",
    query: v.pipe(
      v.strictObject({
        sharing: v.optional(v.literal("yes")),
        cursor: v.optional(paginationCursorSchema()),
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
    return Result.ok(
      yield* Result.await(
        resultTx(
          safeDb,
          async (tx) =>
            await listSkillAccess(
              tx,
              {
                organizationId: session.activeOrganizationId,
                userId: user.id,
                memberRole,
              },
              { ...query, sharing: query.sharing === "yes" },
            ),
        ),
      ),
    );
  },
);

export default listAccess;
