import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { agentSkillResources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import type { LoadManagedSkillOptions } from "@/api/handlers/skills/managed-skill";
import {
  type LockedSkill,
  refreshSkillContentHash,
} from "@/api/lib/agent-skills/content-hash";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { proposeSkillSave } from "@/api/lib/agent-skills/propose-save";
import {
  originalColumns,
  type SkillResourceOriginal,
} from "@/api/lib/agent-skills/resource-originals";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

type LoadSkillForNewResourceOptions = Omit<
  LoadManagedSkillOptions,
  "action"
> & { path: string };

/**
 * Load an editable skill the caller manages that can take one more resource
 * file at `path`: under the per-skill file limit, with the path still free.
 */
export const loadSkillForNewResource = async ({
  path,
  ...options
}: LoadSkillForNewResourceOptions) =>
  await Result.gen(async function* () {
    const { safeDb, skillId } = options;
    const read = async () =>
      await loadManagedSkill({ ...options, action: "edit" });
    const skill = yield* Result.await(read());
    yield* requireEditableSkillOrigin(skill.origin);

    const existingCount = yield* Result.await(
      safeDb((tx) =>
        tx.$count(
          agentSkillResources,
          eq(agentSkillResources.skillId, skillId),
        ),
      ),
    );
    if (existingCount >= LIMITS.agentSkillResourcesPerSkill) {
      // A concurrent edit can change the path or file count after the first read.
      yield* Result.await(read());
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Skill has reached the maximum number of files",
        }),
      );
    }

    const duplicateRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({ id: agentSkillResources.id })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.skillId, skillId),
              eq(agentSkillResources.path, path),
            ),
          )
          .limit(1),
      ),
    );
    if (duplicateRows.length > 0) {
      // A concurrent edit can change the path or file count after the first read.
      yield* Result.await(read());
      return Result.err(
        new HandlerError({ status: 409, message: "File already exists" }),
      );
    }

    return Result.ok(skill);
  });

export const saveNewSkillResource = async (
  tx: Transaction,
  {
    lockedSkill,
    organizationId,
    userId,
    slug,
    content,
    path,
    source,
    recordAuditEvent,
  }: {
    lockedSkill: LockedSkill;
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    slug: string;
    content: string;
    path: string;
    source:
      | { type: "text" }
      | { type: "upload"; original: SkillResourceOriginal | undefined };
    recordAuditEvent: AuditRecorder;
  },
) => {
  const { skillId } = lockedSkill;
  const original = source.type === "upload" ? source.original : undefined;
  const sizeBytes = Buffer.byteLength(content);
  const file = {
    id: createSafeId<"agentSkillResource">(),
    skillId,
    path,
    content,
    sizeBytes,
  };
  if (lockedSkill.reviewPolicy === "second_admin") {
    const proposalId = await proposeSkillSave(tx, {
      baseSkillUpdatedAt: lockedSkill.updatedAt,
      organizationId,
      skillId,
      userId,
      recordAuditEvent,
      files: {
        resources: [
          {
            id: file.id,
            path,
            content,
            ...(original === undefined
              ? {}
              : {
                  original: {
                    mediaType: original.mediaType,
                    sha256: original.sha256,
                    sizeBytes: original.sizeBytes,
                  },
                }),
          },
        ],
        moves: [],
        deletePaths: [],
      },
      ...(original === undefined ? {} : { originalS3Key: original.s3Key }),
    });
    return { ...file, updatedAt: lockedSkill.updatedAt, proposalId };
  }
  await tx.insert(agentSkillResources).values({
    ...file,
    organizationId,
    ...(original === undefined ? {} : originalColumns(original)),
  });
  const updatedAt = await refreshSkillContentHash(tx, lockedSkill, userId);
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
    changes: { resource: { old: null, new: { path, sizeBytes } } },
    metadata: {
      slug,
      path,
      ...(source.type === "upload" ? { origin: source.type } : {}),
    },
  });
  return { ...file, updatedAt, proposalId: undefined };
};
