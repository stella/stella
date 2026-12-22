import { Result } from "better-result";
import * as v from "valibot";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import { reviewedChangesSchema } from "@/api/lib/agent-skills/file-changes";
import { prepareSkillPackageWrite } from "@/api/lib/agent-skills/skill-package-store";
import {
  buildPackage,
  packageRefusal,
  readSkillSnapshot,
  type Snapshot,
} from "@/api/lib/agent-skills/skill-snapshot";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "revision", fields: ["expectedCopyVersion"] },
  description:
    "Apply one reviewed set of text file changes to a skill. Pass the copyVersion returned by skills.resources.rewrite as expectedCopyVersion on the package and each change. On version_conflict, reload the skill and review a new preview.",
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
    changes: reviewedChangesSchema,
  }),
} satisfies HandlerConfig;

const operationFor = (
  path: string,
  to: string | null,
  files: Snapshot["files"],
) => {
  if (to === null) {
    return "delete";
  }
  if (path !== to) {
    return "move";
  }
  return files.some((file) => file.path === path) ? "edit" : "create";
};
export default createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    params: { skillId },
    body,
    session,
    user,
    memberRole,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const snapshot = yield* Result.await(
      readSkillSnapshot(safeDb, {
        skillId,
        organizationId,
        userId: user.id,
        expectedCopyVersion: body.expectedCopyVersion,
        originalTextOf: [],
        state: "draft",
      }),
    );
    if (
      !canManageSkill({
        memberRole,
        skill: snapshot.skill,
        spends: "update",
        userId: user.id,
      })
    ) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Editing this skill requires write access.",
        }),
      );
    }
    const changes = yield* buildPackage(snapshot, body.changes);
    const write = await prepareSkillPackageWrite({
      skillId,
      organizationId,
      userId: user.id,
      memberRole,
      changes,
      recordAuditEvent: async (tx, event) => {
        await recordAuditEvent(tx, event);
        await recordAuditEvent(
          tx,
          body.changes.map(({ path, to }) => ({
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
            resourceId: skillId,
            metadata: {
              path,
              to,
              operation: operationFor(path, to, snapshot.files),
            },
          })),
        );
      },
    });
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockSkillFolder(tx, {
          expectedCopyVersion: undefined,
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
        return await write(tx, folder);
      }),
    );
    const outcome = yield* result;
    if (outcome.type === "rejected") {
      return Result.err(packageRefusal(outcome.check));
    }
    return Result.ok({ skillId, copyVersion: outcome.copyVersion });
  },
);
