import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { SkillCitationCheckState } from "@stll/api-contract/skill-build";

import { agentSkillDrafts, agentSkills } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { skillBuildSkillParamsSchema } from "./schema";

const config = {
  effect: "read",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBuildSkillParamsSchema,
} satisfies HandlerConfig;

/**
 * How far a skill's citations were checked: all that anyone who can read the
 * skill learns of the builds behind it. Null when no build is recorded.
 */
const getSkillCitationCheck = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session }) {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            checkedAt: agentSkills.citationsCheckedAt,
            currentContentHash: sql<
              string | null
            >`case when ${agentSkills.citationsCheckedHash} in (${agentSkills.contentHash}, ${agentSkillDrafts.contentHash}) then ${agentSkills.citationsCheckedHash} end`,
            state: sql<SkillCitationCheckState | null>`public.stella_skill_citation_check_state(${agentSkills.id})`,
          })
          .from(agentSkills)
          .leftJoin(
            agentSkillDrafts,
            eq(agentSkillDrafts.skillId, agentSkills.id),
          )
          .where(
            and(
              eq(agentSkills.id, params.skillId),
              eq(agentSkills.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1),
      ),
    );
    const skill = rows.at(0);
    if (skill === undefined) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Skill not found",
        }),
      );
    }
    return Result.ok({
      state: skill.state,
      check:
        skill.checkedAt === null ||
        skill.state === null ||
        skill.state === "not_checked"
          ? null
          : {
              checkedAt: skill.checkedAt.toISOString(),
              currentContentHash: skill.currentContentHash,
            },
    });
  },
);

export default getSkillCitationCheck;
