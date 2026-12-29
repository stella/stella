import { Result } from "better-result";
import * as v from "valibot";

import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadManagedSkill,
  requireSkillManager,
} from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import { emptySkillDraft } from "@/api/lib/agent-skills/publish-draft";
import type { WorkingSkillFolder } from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "revision", fields: ["expectedCopyVersion"] },
  description:
    "Discard all unpublished changes of a skill, its text, settings and files, " +
    "and go back to the published skill. This cannot be undone. Pass copyVersion " +
    "from skills.get with state=draft as expectedCopyVersion. A skill without " +
    "unpublished changes is left as it is.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: v.strictObject({ skillId: resourceIdSchema("agentSkill") }),
  body: v.strictObject({ expectedCopyVersion: expectedCopyVersionSchema }),
} satisfies HandlerConfig;

const discardSkillDraft = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    params: { skillId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      loadManagedSkill({
        safeDb,
        skillId,
        organizationId,
        memberRole,
        userId: user.id,
        action: "edit",
      }),
    );
    const discard = async (tx: Transaction, folder: WorkingSkillFolder) => {
      const manager = requireSkillManager({
        skill: { ...folder.published, tier: folder.tier },
        memberRole,
        userId: user.id,
        action: "edit",
      });
      if (Result.isError(manager)) {
        return manager;
      }
      return Result.ok(
        folder.draft === null
          ? folder.copyVersion
          : await emptySkillDraft(tx, folder, {
              event: "draft_discarded",
              recordAuditEvent,
            }),
      );
    };
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockSkillFolder(tx, {
          organizationId,
          skillId,
        });
        if (Result.isError(locked)) {
          return locked;
        }
        const folder = locked.value;
        const conflict = enforceWritePrecondition({
          type: "revision",
          field: "expectedCopyVersion",
          storedRevision: folder.copyVersion,
          expectedRevision: body.expectedCopyVersion,
          resource: "Skill",
          recovery: "editor",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        return await discard(tx, folder);
      }),
    );
    const copyVersion = yield* outcome;
    return Result.ok({ id: skillId, copyVersion });
  },
);

export default discardSkillDraft;
