import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_NAME_TAKEN_CODE } from "@stll/api-contract";
import { reducesSkillAccess } from "@stll/api-contract/skill-access";

import { resultTx } from "@/api/db/safe-db";
import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { shareRecipient } from "@/api/handlers/skills/access/common";
import {
  maySharePublication,
  reviewSource,
  sharedPublicationOf,
  shareParams,
} from "@/api/handlers/skills/share-source";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import { applySkillAccessChanges } from "@/api/lib/agent-skills/grant-store";
import { shareRefusal } from "@/api/lib/agent-skills/share-files";
import {
  hasPendingChanges,
  sharePublishedSkill,
  type WorkingSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";
import {
  lockSkillCapacity,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { skillCapacity } from "@/api/lib/skills/capacity";
import { SKILL_INSTALL_ERROR_CODE } from "@/api/lib/skills/install";

const config = {
  effect: "write",
  contract: "patch",
  access: "write",
  contentDelivery: {
    type: "none",
    reason:
      "Checks files on the server and saves access grants without returning file contents.",
  },
  permissions: { agentSkill: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  mcp: { type: "internal", reason: "human_confirmation" },
  params: shareParams,
  body: v.strictObject({
    reviewId: v.nullable(v.pipe(v.string(), v.length(64))),
    acknowledged: v.pipe(
      v.array(
        v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourcePathMaxChars)),
      ),
      v.maxLength(LIMITS.agentSkillResourcesPerSkill),
    ),
    changes: v.pipe(v.array(shareRecipient), v.minLength(1), v.maxLength(100)),
  }),
} satisfies HandlerConfig;

const available = async (
  tx: Transaction,
  skill: WorkingSkillFolder["published"],
) => {
  const {
    team_full: full,
    available_slug,
    command_taken,
  } = await skillCapacity(tx, "team", [skill.slug], skill.command);
  if (full) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: SKILL_INSTALL_ERROR_CODE.TEAM_LIMIT_REACHED,
        message: "Team skill limit reached for this organization",
      }),
    );
  }
  return available_slug === null || command_taken
    ? Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_NAME_TAKEN_CODE,
          message: "A team skill already has that name or command.",
        }),
      )
    : Result.ok(undefined);
};

export default createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    memberRole,
    recordAuditEvent,
    params: { skillId },
    body,
  }) {
    const organizationId = session.activeOrganizationId;
    const caller = {
      organizationId,
      userId: user.id,
      memberRole,
      recordAuditEvent,
    };
    // Verify original bytes before opening the write transaction. The parent
    // lock below protects the publication and all file digests it names.
    const source = body.changes.every(reducesSkillAccess)
      ? null
      : yield* Result.await(reviewSource({ ...caller, safeDb, skillId }));
    const accepted = new Set(body.acknowledged);
    if (
      source &&
      (source.reviewId !== body.reviewId ||
        source.files.some(
          ({ summary }) =>
            summary.status !== "clean" && !accepted.has(summary.path),
        ))
    ) {
      return Result.err(shareRefusal());
    }
    const first = source?.skill.scope === "private";
    if (
      first &&
      !body.changes.some(
        (choice) => choice.tier !== null && choice.granteeUserId !== user.id,
      )
    ) {
      return Result.err(shareRefusal());
    }
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        if (first) {
          await lockSkillCapacity(tx, {
            organizationId,
            userId: user.id,
            scope: "team",
          });
        }
        if (
          first ||
          body.changes.some(
            (choice) =>
              choice.granteeType === "organization" && choice.tier === null,
          )
        ) {
          await withAggregateLock({
            aggregate: "billingDraftSettings",
            id: { organizationId },
            tx,
          });
        }
        const locked = await lockSkillFolder(tx, { skillId, organizationId });
        if (locked.isErr()) {
          return Result.err(locked.error);
        }
        const pending = hasPendingChanges(locked.value);
        const allowed = maySharePublication(locked.value, caller, pending);
        if (allowed.isErr()) {
          return allowed;
        }
        const skill = locked.value.published;
        if (!source) {
          if (skill.scope !== "team") {
            return Result.err(shareRefusal());
          }
          return await applySkillAccessChanges(tx, caller, {
            skillId,
            first: false,
            changes: body.changes,
          });
        }
        const draftVersion = pending ? locked.value.draft?.copyWrites : null;
        if (source.draftVersion !== draftVersion) {
          return Result.err(shareRefusal());
        }
        const reviewed = new Map(
          source.files.map((file) => [file.summary.path, file]),
        );
        const current = locked.value.publishedFiles;
        const matches =
          current.length === reviewed.size &&
          current.every(({ path, digest, textSha256 }) => {
            const file = reviewed.get(path);
            return file?.digest === digest && file.textSha256 === textSha256;
          });
        if (
          !matches ||
          sharedPublicationOf(skill) !== sharedPublicationOf(source.skill)
        ) {
          return Result.err(shareRefusal());
        }
        if (first) {
          const room = await available(tx, skill);
          if (room.isErr()) {
            return room;
          }
          await sharePublishedSkill(tx, skill, recordAuditEvent);
        }
        return await applySkillAccessChanges(tx, caller, {
          skillId,
          first,
          changes: body.changes,
        });
      }),
    );
    return Result.ok({ success: true });
  },
);
