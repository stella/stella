import { Result } from "better-result";
import * as v from "valibot";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadSkillForNewResource,
  saveNewSkillResource,
} from "@/api/handlers/skills/resources/new-resource-skill";
import { lockSkillForResourceWrite } from "@/api/lib/agent-skills/content-hash";
import {
  RESOURCE_PATH_MAX_CHARS,
  RESOURCE_PATH_PATTERN,
} from "@/api/lib/agent-skills/resource-path";
import {
  RESOURCE_WRITE_GUIDANCE,
  skillConflict,
} from "@/api/lib/agent-skills/write-base";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const createSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const createSkillResourceBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  path: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(RESOURCE_PATH_MAX_CHARS),
  ),
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    `${RESOURCE_WRITE_GUIDANCE}Add one text file to an agent skill at a path such as ` +
    "references/checklist.md. A path already used in the skill is a 409, a skill at its file " +
    "limit is refused, and bundled skills cannot be edited. Team skills " +
    "require Edit or Admin access, private ones their author. Use " +
    "skills.resources.upload for a DOCX or PDF whose text must be extracted " +
    "first.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: createSkillResourceParamsSchema,
  body: createSkillResourceBodySchema,
} satisfies HandlerConfig;

const createSkillResource = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const path = body.path.trim();
    if (
      !path ||
      path.length > RESOURCE_PATH_MAX_CHARS ||
      !RESOURCE_PATH_PATTERN.test(path)
    ) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid resource path" }),
      );
    }

    const skill = yield* Result.await(
      loadSkillForNewResource({
        safeDb,
        skillId: params.skillId,
        expectedUpdatedAt: body.expectedUpdatedAt,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        path,
      }),
    );

    const inserted = yield* Result.await(
      abortableTx(
        safeDb,
        async (tx) =>
          await withAggregateSavepoint(tx, async (innerTx) => {
            const lockedSkill = await lockSkillForResourceWrite(
              innerTx,
              params.skillId,
              session.activeOrganizationId,
            );
            const conflict = skillConflict(
              lockedSkill.updatedAt,
              body.expectedUpdatedAt,
            );
            if (conflict) {
              abortTransaction(conflict);
            }

            return await saveNewSkillResource(innerTx, {
              lockedSkill,
              organizationId: session.activeOrganizationId,
              userId: user.id,
              slug: skill.slug,
              path,
              recordAuditEvent,
              content: body.content,
              source: { type: "text" },
            });
          }),
      ),
    );

    return Result.ok(inserted);
  },
);

export default createSkillResource;
