import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_ACCESS_ERROR } from "@stll/api-contract/skill-access";
import { sha256Hex } from "@stll/sha256/bun";
import { SKILL_PACKAGE_LIMITS } from "@stll/skills/format";

import type { SafeDb } from "@/api/db/safe-db-types";
import { requireSkillManager } from "@/api/handlers/skills/managed-skill";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { originalFromColumns } from "@/api/lib/agent-skills/resource-originals";
import { reviewFile, shareRefusal } from "@/api/lib/agent-skills/share-files";
import {
  readStoredSkillOriginal,
  readVerifiedSkillOriginal,
} from "@/api/lib/agent-skills/skill-export";
import {
  readSkillCopy,
  readSkillFolderFiles,
  type SkillFolder,
  skillNotFound,
} from "@/api/lib/agent-skills/skill-folder";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

export const shareParams = v.strictObject({
  skillId: resourceIdSchema("agentSkill"),
});
type Access = { userId: SafeId<"user">; memberRole: AuthorizedMemberRole };
export const maySharePublication = (
  { published: skill, tier }: Pick<SkillFolder, "published" | "tier">,
  access: Access,
  pending: boolean,
) => {
  if (
    skill.publication !== "published" ||
    (skill.scope === "private" && skill.userId !== access.userId)
  ) {
    return Result.err(skillNotFound());
  }
  const manager = requireSkillManager({
    skill: { ...skill, tier },
    action: "share",
    ...access,
  });
  if (manager.isOk() && skill.scope === "private" && pending) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: SKILL_ACCESS_ERROR.pendingDraft,
        message: "Publish or discard the draft before sharing this skill.",
      }),
    );
  }
  return manager.isErr() || skill.scope === "team"
    ? manager
    : requireEditableSkillOrigin(skill.origin);
};

export const sharedPublicationOf = (skill: SkillFolder["published"]) =>
  sha256Hex(
    JSON.stringify([
      skill.id,
      skill.scope,
      skill.copyWrites,
      skill.contentHash,
      skill.name,
      skill.boundWorkspaceId,
      skill.boundClientId,
    ]),
  );

export const reviewSource = async ({
  safeDb,
  organizationId,
  skillId,
  ...access
}: Access & {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
}) =>
  Result.gen(async function* () {
    const state = "published";
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillCopy(
            tx,
            { skillId, organizationId, state },
            async (folder) => {
              const allowed = maySharePublication(
                folder,
                access,
                folder.draft !== null,
              );
              if (allowed.isErr()) {
                return allowed;
              }
              return readSkillFolderFiles(tx, {
                skillId,
                state,
              });
            },
          ),
      ),
    );
    const { contents, skill, copyVersion, draft } = yield* read;
    // The publication version alone does not change while a draft is edited.
    const draftVersion = draft?.copyWrites ?? null;
    const files = [];
    let total = 0;
    for (const row of contents) {
      const { path, content } = row;
      const original = originalFromColumns({
        mediaType: row.originalMediaType,
        s3Key: row.originalS3Key,
        sha256: row.originalSha256,
        sizeBytes: row.originalSizeBytes,
      });
      total += original?.sizeBytes ?? row.sizeBytes;
      if (total > SKILL_PACKAGE_LIMITS.packageFilesMaxBytes) {
        return Result.err(shareRefusal());
      }
      const file = original
        ? {
            path,
            bytes: yield* Result.await(
              readVerifiedSkillOriginal(
                original,
                organizationId,
                readStoredSkillOriginal,
              ),
            ),
          }
        : { path, content };
      files.push({
        ...(await reviewFile(file)),
        textSha256: sha256Hex(content),
      });
    }
    const reviewId = sha256Hex(
      JSON.stringify([
        sharedPublicationOf(skill),
        draftVersion,
        files.map(({ summary, digest, textSha256 }) => [
          summary,
          digest,
          textSha256,
        ]),
      ]),
    );
    return Result.ok({ skill, files, reviewId, copyVersion, draftVersion });
  });
