import { Result } from "better-result";
import * as v from "valibot";

import { abortTransaction } from "@/api/db/safe-db";
import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadManagedSkill,
  requireSkillManager,
} from "@/api/handlers/skills/managed-skill";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import {
  publishSkillFolder,
  SKILL_DRAFT_CONFLICT_CHOICES,
  skillNameTaken,
} from "@/api/lib/agent-skills/publish-draft";
import { readSkillFolder } from "@/api/lib/agent-skills/skill-folder";
import type { WorkingSkillFolder } from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "revision", fields: ["expectedCopyVersion"] },
  description:
    "Publish a skill's unpublished changes: from then on everyone who has the " +
    "skill gets them, in one step and as one entry of its history. The first " +
    "publication of a new skill also turns it on. Pass copyVersion from " +
    "skills.get with state=draft as expectedCopyVersion, so only what was " +
    "reviewed is published. A 409 skill_draft_conflict means the published " +
    "instructions changed since the draft changed them: compare both, then " +
    "repeat with conflict=keep_draft, or save the published ones first.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: v.strictObject({ skillId: resourceIdSchema("agentSkill") }),
  body: v.strictObject({
    expectedCopyVersion: expectedCopyVersionSchema,
    conflict: v.optional(v.picklist(SKILL_DRAFT_CONFLICT_CHOICES), "refuse"),
  }),
} satisfies HandlerConfig;

const publishSkill = createSafeRootHandler(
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
    // The law new instructions cite is read before the skill is locked; the
    // version check below proves they are still the ones being published.
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillFolder(tx, {
            organizationId,
            skillId,
            state: "draft",
          }),
      ),
    );
    const draftBody = (yield* read).draft?.body ?? null;
    const prepared =
      draftBody === null ? undefined : await prepareSkillCitations(draftBody);

    const publish = async (tx: Transaction, folder: WorkingSkillFolder) => {
      const manager = requireSkillManager({
        skill: { ...folder.published, tier: folder.tier },
        memberRole,
        userId: user.id,
        action: "edit",
      });
      if (Result.isError(manager)) {
        return manager;
      }
      const written = await Result.tryPromise(async () =>
        transactionResult(
          async (run) => await withAggregateSavepoint(tx, run),
          async (innerTx: Transaction) =>
            await publishSkillFolder(innerTx, folder, {
              editorId: user.id,
              onConflict: body.conflict,
              prepared,
              recordAuditEvent,
            }),
        ),
      );
      if (written.isOk()) {
        return written.value;
      }
      if (!isPgError(written.error.cause, PG_ERROR.UNIQUE_VIOLATION)) {
        abortTransaction(written.error.cause);
      }
      return Result.err(skillNameTaken(folder.skill.command));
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
        return await publish(tx, folder);
      }),
    );
    const copyVersion = yield* outcome;
    return Result.ok({ id: skillId, copyVersion });
  },
);

export default publishSkill;
