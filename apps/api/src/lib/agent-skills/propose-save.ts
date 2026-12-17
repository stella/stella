import { panic } from "better-result";

import {
  agentSkillProposals,
  type ProposedSkillFields,
  type ProposedSkillFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";

type ProposedSave = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  baseSkillUpdatedAt: Date;
  body?: string;
  fields?: ProposedSkillFields;
  files?: ProposedSkillFiles;
  originalS3Key?: string;
};

/**
 * The caller holds the skill lock. Capture the full package timestamp after
 * any operational changes, since the revision only tracks the instructions.
 */
export const proposeSkillSave = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    userId,
    recordAuditEvent,
    baseSkillUpdatedAt,
    body,
    fields,
    files,
    originalS3Key,
  }: ProposedSave,
): Promise<SafeId<"agentSkillProposal">> => {
  const revision = await loadLatestSkillRevision(tx, {
    organizationId,
    skillId,
  });
  if (!revision) {
    panic("agent skill has no revision");
  }
  const [proposal] = await tx
    .insert(agentSkillProposals)
    .values({
      organizationId,
      skillId,
      authorId: userId,
      status: "proposed",
      baseRevisionId: revision.id,
      baseSkillUpdatedAt,
      body: body ?? revision.body,
      fields: fields && Object.keys(fields).length > 0 ? fields : null,
      files: files ?? null,
      originalS3Key: originalS3Key ?? null,
    })
    .returning({ id: agentSkillProposals.id });
  if (!proposal) {
    panic("Missing skill proposal after insert");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
    resourceId: proposal.id,
    changes: { status: { old: null, new: "proposed" } },
    metadata: { skillId, baseRevisionId: revision.id },
  });
  return proposal.id;
};
