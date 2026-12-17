import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { agentSkillResources, type ProposedSkillFiles } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { originalColumns } from "@/api/lib/agent-skills/resource-originals";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/** The caller holds the skill lock and checks the package base before any write. */
export const applyProposedSkillFiles = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    files,
    originalS3Key,
    recordAuditEvent,
  }: {
    organizationId: SafeId<"organization">;
    skillId: SafeId<"agentSkill">;
    files: ProposedSkillFiles;
    originalS3Key: string | null;
    recordAuditEvent: AuditRecorder;
  },
): Promise<void> => {
  const { resources, deletePaths, moves } = files;
  const onSkill = eq(agentSkillResources.skillId, skillId);
  if (moves.length > 0) {
    // A rename keeps the file's id and any stored original.
    const paths = moves.map(
      ({ oldPath, newPath }) => sql`WHEN ${oldPath} THEN ${newPath}`,
    );
    await tx
      .update(agentSkillResources)
      .set({
        path: sqlCaseFragment({
          operand: sql`${agentSkillResources.path}`,
          branches: paths,
          fallback: sql`${agentSkillResources.path}`,
        }),
      })
      .where(
        and(
          onSkill,
          inArray(
            agentSkillResources.path,
            moves.map(({ oldPath }) => oldPath),
          ),
        ),
      );
  }
  if (resources.length > 0) {
    await tx
      .insert(agentSkillResources)
      .values(
        resources.map(({ content, path, id, original }) => ({
          ...(id === undefined ? {} : { id }),
          content,
          organizationId,
          path,
          sizeBytes: Buffer.byteLength(content),
          skillId,
          ...(original === undefined
            ? {}
            : originalColumns({
                ...original,
                s3Key:
                  originalS3Key ??
                  panic("Missing original for a proposed skill file"),
              })),
        })),
      )
      .onConflictDoUpdate({
        target: [agentSkillResources.skillId, agentSkillResources.path],
        set: {
          content: sql`excluded.content`,
          sizeBytes: sql`excluded.size_bytes`,
        },
      });
  }
  if (deletePaths.length > 0) {
    await tx
      .delete(agentSkillResources)
      .where(and(onSkill, inArray(agentSkillResources.path, deletePaths)));
  }
  if (resources.length + deletePaths.length + moves.length > 0) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      resourceId: skillId,
      metadata: {
        writtenPaths: resources.map(({ path }) => path),
        deletedPaths: [...deletePaths],
        movedPaths: [...moves],
      },
    });
  }
};
