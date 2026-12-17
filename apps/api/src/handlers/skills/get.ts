import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { toAgentSkillResponse } from "@/api/handlers/skills/response";
import { skillTier, visibleSkillTier } from "@/api/lib/agent-skills/skill-tier";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const getSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one agent skill in full: its instruction body, scope, origin, " +
    "version, license, compatibility, source URL, slash command, invocation " +
    "(`auto` or `manual`: whether the assistant may use it on its own), the " +
    "matter (`boundWorkspaceId`) or client (`boundClientId`) it is bound to, and every " +
    "resource file with its content. Pass updatedAt as expectedUpdatedAt when editing the skill or its files. A team skill is readable by each authorized " +
    "member of the organization, a bound one only by members who reach its " +
    "matter or client; a private one only by its author.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: getSkillParamsSchema,
} satisfies HandlerConfig;

const getSkill = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, safeDb, session, user }) {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: agentSkills.id,
            databaseTier: visibleSkillTier,
            scope: agentSkills.scope,
            reviewPolicy: agentSkills.reviewPolicy,
            origin: agentSkills.origin,
            userId: agentSkills.userId,
            slug: agentSkills.slug,
            name: agentSkills.name,
            description: agentSkills.description,
            version: agentSkills.version,
            license: agentSkills.license,
            compatibility: agentSkills.compatibility,
            sourceUrl: agentSkills.sourceUrl,
            contentHash: agentSkills.contentHash,
            enabled: agentSkills.enabled,
            invocation: agentSkills.invocation,
            boundWorkspaceId: agentSkills.boundWorkspaceId,
            boundClientId: agentSkills.boundClientId,
            body: agentSkills.body,
            command: agentSkills.command,
            createdAt: agentSkills.createdAt,
            updatedAt: agentSkills.updatedAt,
          })
          .from(agentSkills)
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
    if (!skill) {
      return Result.err(
        new HandlerError({ status: 404, message: "Skill not found" }),
      );
    }

    if (skill.scope === "private" && skill.userId !== user.id) {
      return Result.err(
        new HandlerError({ status: 403, message: "Forbidden" }),
      );
    }

    const resources = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: agentSkillResources.id,
            path: agentSkillResources.path,
            originalMediaType: agentSkillResources.originalMediaType,
            sizeBytes: agentSkillResources.sizeBytes,
            content: agentSkillResources.content,
          })
          .from(agentSkillResources)
          .where(eq(agentSkillResources.skillId, skill.id))
          .orderBy(asc(agentSkillResources.path))
          .limit(LIMITS.agentSkillResourcesPerSkill),
      ),
    );

    return Result.ok({
      ...toAgentSkillResponse(skill, resources),
      reviewPolicy: skill.reviewPolicy,
      tier: skillTier({ skill, userId: user.id, memberRole }) ?? "view",
    });
  },
);

export default getSkill;
