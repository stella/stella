import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
  auditLogs,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { NO_DB } from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const start = new Date("2099-01-01T00:00:00.000Z");
// Exercise the trigger's exact 1 ms floor without relying on wall time.
const next = new Date(start.getTime() + 1);
const LIVE_BODY = "Read the references.";
const PROPOSED_BODY = "Read all references.";

const seedProposal = async (db: GatedTestDb) => {
  const {
    organizationId,
    actorUserId: ownerId,
    members,
    cleanup,
  } = await seedMemberBillingScaling(db, 4);
  const [authorId, editorId, readerId] = members
    .map(({ userId }) => userId)
    .filter((userId) => userId !== ownerId);
  if (!authorId || !editorId || !readerId) {
    return panic("Expected three members");
  }
  const database = markRlsDatabase(db);
  const asOwner = createScopedDb(database, [], organizationId, ownerId);
  const skillId = createSafeId<"agentSkill">();
  const proposalId = createSafeId<"agentSkillProposal">();
  const latestRevisionId = async () =>
    await asOwner(async (tx) => {
      const revision = await loadLatestSkillRevision(tx, {
        skillId,
        organizationId,
      });
      return revision?.id ?? panic("Expected a skill revision");
    });
  await asOwner(async (tx) => {
    await tx.insert(agentSkills).values({
      id: skillId,
      organizationId,
      userId: ownerId,
      scope: "team",
      origin: "authored",
      slug: `review-${skillId}`,
      name: "Review",
      description: "Review clauses",
      metadata: {},
      contentHash: "0".repeat(64),
      body: LIVE_BODY,
      enabled: true,
    });
  });
  // Outside the row policies: the workflows judge the proposal's writes, and
  // who may add a grant has its own tests.
  await db.insert(agentSkillGrants).values({
    organizationId,
    skillId,
    tier: "edit",
    granteeType: "user",
    granteeUserId: editorId,
  });
  const baseRevisionId = await latestRevisionId();
  await asOwner(async (tx) => {
    await tx.insert(agentSkillProposals).values({
      id: proposalId,
      skillId,
      organizationId,
      baseRevisionId,
      authorId,
      body: PROPOSED_BODY,
      status: "proposed",
      updatedAt: start,
    });
  });
  const context = (userId: SafeId<"user">) => ({
    safeDb: createSafeDb(database, [], organizationId, userId),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request: new Request("https://example.test/skill-proposal"),
      server: null,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole(userId === ownerId ? "owner" : "member"),
    params: { skillId, proposalId },
  });
  const read = async () =>
    await asOwner(async (tx) => {
      const [skill] = await tx
        .select({ body: agentSkills.body })
        .from(agentSkills)
        .where(eq(agentSkills.id, skillId));
      const [proposal] = await tx
        .select({
          body: agentSkillProposals.body,
          summary: agentSkillProposals.summary,
          status: agentSkillProposals.status,
          baseRevisionId: agentSkillProposals.baseRevisionId,
          resultRevisionId: agentSkillProposals.resultRevisionId,
          reviewerId: agentSkillProposals.reviewerId,
          updatedAt: agentSkillProposals.updatedAt,
        })
        .from(agentSkillProposals)
        .where(eq(agentSkillProposals.id, proposalId));
      return {
        live: skill?.body ?? panic("Expected the skill"),
        proposal: proposal ?? panic("Expected the proposal"),
        revisions: await tx
          .select({
            id: agentSkillRevisions.id,
            body: agentSkillRevisions.body,
          })
          .from(agentSkillRevisions)
          .where(eq(agentSkillRevisions.skillId, skillId))
          .orderBy(agentSkillRevisions.revisionNumber),
        events: new Set(
          await tx
            .select({
              userId: auditLogs.userId,
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
              changes: auditLogs.changes,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, organizationId),
                inArray(auditLogs.resourceType, [
                  AUDIT_RESOURCE_TYPE.AGENT_SKILL,
                  AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
                ]),
              ),
            ),
        ),
      };
    });
  /** Saves the skill as its own revision, as an edit by its owner does. */
  const reviseSkill = async (body: string) => {
    await asOwner(async (tx) => {
      await tx.execute(
        sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`,
      );
      await tx
        .update(agentSkills)
        .set({ body })
        .where(eq(agentSkills.id, skillId));
    });
    return await latestRevisionId();
  };
  return {
    cleanup,
    fixture: {
      ownerId,
      authorId,
      editorId,
      readerId,
      skillId,
      proposalId,
      baseRevisionId,
      liveBody: LIVE_BODY,
      proposedBody: PROPOSED_BODY,
      start,
      next,
      context,
      read,
      reviseSkill,
      // Row policies hide another person's proposal from a reader.
      hiddenProposal: {
        code: 404,
        response: {
          code: SKILL_PROPOSAL_NOT_FOUND_CODE,
          message: "Proposal not found",
        },
      },
      forbidden: { code: 403, response: { message: "Forbidden" } },
      conflict: {
        code: 409,
        response: {
          code: VERSION_CONFLICT_ERROR_CODE,
          message:
            "Proposal changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
        },
      },
    },
  };
};

type ProposalFixture = Awaited<ReturnType<typeof seedProposal>>["fixture"];

/**
 * A team skill with one proposal up for review. Its owner manages the skill,
 * one member may edit it by a grant of their own, and one may only read it.
 */
export const withSkillProposalWorkflow = async (
  databaseUrl: string,
  run: (fixture: ProposalFixture) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { cleanup, fixture } = await seedProposal(openClient().db);
    try {
      await run(fixture);
    } finally {
      await cleanup();
    }
  });
