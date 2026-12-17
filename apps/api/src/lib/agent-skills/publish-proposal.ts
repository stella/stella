import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { type agentSkillProposals, agentSkills } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import {
  type prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { skillContentHashAfter } from "@/api/lib/agent-skills/content-hash";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { SKILL_PROPOSAL_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";

import { applyProposedSkillFiles } from "./proposed-files";

type PublishOptions = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  reviewerId: SafeId<"user">;
  previousBody: string;
  proposal: Pick<
    typeof agentSkillProposals.$inferSelect,
    "id" | "body" | "status" | "fields" | "files" | "originalS3Key"
  >;
  decidedAt: Date;
  prepared: Awaited<ReturnType<typeof prepareSkillCitations>>;
  recordAuditEvent: AuditRecorder;
};

/** Both review paths hold the skill and proposal locks and check the base first. */
export const publishSkillProposal = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    reviewerId,
    previousBody,
    proposal,
    decidedAt,
    prepared,
    recordAuditEvent,
  }: PublishOptions,
) => {
  // The revision trigger coalesces consecutive saves by the same author;
  // an accepted proposal must land as its own revision so it can be
  // linked back as the result.
  await tx.execute(sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`);

  if (proposal.files) {
    await applyProposedSkillFiles(tx, {
      organizationId,
      skillId,
      files: proposal.files,
      recordAuditEvent,
      originalS3Key: proposal.originalS3Key,
    });
  }
  const patch = { ...proposal.fields, body: proposal.body };
  await tx
    .update(agentSkills)
    .set({
      ...patch,
      contentHash: await skillContentHashAfter(tx, {
        skillId,
        patch,
      }),
      updatedBy: reviewerId,
    })
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    );

  if (proposal.body !== previousBody) {
    await rewriteSkillCitations(tx, {
      organizationId,
      skillId,
      prepared,
    });
  }
  const resultRevision = await loadLatestSkillRevision(tx, {
    skillId,
    organizationId,
  });
  if (!resultRevision) {
    panic("agent skill has no revision");
  }

  const move = await transition({
    tx,
    spec: SKILL_PROPOSAL_TRANSITIONS,
    id: proposal.id,
    options: {
      from: ["proposed", "scheduled"],
      to: "accepted",
      set: { reviewerId, decidedAt, resultRevisionId: resultRevision.id },
    },
    recordTransitionAuditEvent: async () =>
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.REVIEW,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
        resourceId: proposal.id,
        changes: { status: { old: proposal.status, new: "accepted" } },
        metadata: {
          skillId,
          resultRevisionId: resultRevision.id,
        },
      }),
  });
  if (move.type === "stale") {
    return tx.rollback();
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
    changes: {
      body: {
        old: auditedSkillBody(previousBody),
        new: auditedSkillBody(proposal.body),
      },
    },
    metadata: {
      proposalId: proposal.id,
      ...(proposal.fields
        ? { changedFields: Object.keys(proposal.fields) }
        : {}),
      ...(proposal.files
        ? {
            filesWritten: proposal.files.resources.length,
            filesMoved: proposal.files.moves.length,
            filesDeleted: proposal.files.deletePaths.length,
          }
        : {}),
      resultRevisionId: resultRevision.id,
    },
  });
  return {
    id: proposal.id,
    status: "accepted" as const,
    resultRevisionId: resultRevision.id,
  };
};
