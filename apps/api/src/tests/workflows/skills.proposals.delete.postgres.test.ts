import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";

import { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

import {
  agentSkillComments,
  agentSkillProposals,
  agentSkillRevisions,
  auditLogs,
} from "@/api/db/schema";
import deleteProposal from "@/api/handlers/skills/proposals/delete";
import { unwrapStatus } from "@/api/http/status";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

testPostgresWriteWorkflow(
  deleteProposal,
  "deleting a proposal removes only its anchored comments and preserves the original revision",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const {
        cleanup,
        skillId,
        organizationId,
        userId,
        safeDb,
        scopedDb,
        recordAuditEvent,
      } = await seedSkillExportScaling(openClient().db, 1);
      try {
        const target = createSafeId<"agentSkillProposal">();
        const sibling = createSafeId<"agentSkillProposal">();
        const commentId = createSafeId<"agentSkillComment">();
        const survivorId = createSafeId<"agentSkillComment">();
        const revisionId = await scopedDb(async (tx) => {
          const revision = await loadLatestSkillRevision(tx, {
            skillId,
            organizationId,
          });
          if (!revision) {
            return panic("Expected the initial skill revision");
          }
          await tx.insert(agentSkillProposals).values(
            [target, sibling].map((id) => ({
              id,
              skillId,
              organizationId,
              baseRevisionId: revision.id,
              authorId: userId,
              body: "Read all references.",
            })),
          );
          const anchor = {
            organizationId,
            skillId,
            revisionId: revision.id,
            authorId: userId,
            rangeStart: 0,
            rangeEnd: 4,
            anchorText: "Read",
            body: "Clarify",
          };
          await tx.insert(agentSkillComments).values([
            { ...anchor, id: commentId, proposalId: target },
            { ...anchor, id: survivorId, proposalId: sibling },
          ]);
          return revision.id;
        });
        const remove = (proposalId: typeof target) =>
          createTestHandlerContext<
            Parameters<typeof deleteProposal.handler>[0]
          >({
            audit: recordAuditEvent,
            safeDb,
            scopedDb,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("member"),
            params: { skillId, proposalId },
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            revisions: await tx
              .select({
                id: agentSkillRevisions.id,
                body: agentSkillRevisions.body,
              })
              .from(agentSkillRevisions)
              .where(eq(agentSkillRevisions.skillId, skillId)),
            proposals: new Set(
              await tx
                .select({
                  id: agentSkillProposals.id,
                  status: agentSkillProposals.status,
                })
                .from(agentSkillProposals)
                .where(eq(agentSkillProposals.skillId, skillId)),
            ),
            comments: new Set(
              await tx
                .select({
                  id: agentSkillComments.id,
                  proposalId: agentSkillComments.proposalId,
                })
                .from(agentSkillComments)
                .where(eq(agentSkillComments.skillId, skillId)),
            ),
            events: await tx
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
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
                  ),
                ),
              ),
          }));
        const revisions = [{ id: revisionId, body: "Read the references." }];
        const survivor = { id: sibling, status: "draft" } as const;
        const comment = { id: survivorId, proposalId: sibling };
        const refusal = {
          code: 404,
          response: {
            code: SKILL_PROPOSAL_NOT_FOUND_CODE,
            message: "Proposal not found",
          },
        };
        const after = {
          revisions,
          proposals: new Set([survivor]),
          comments: new Set([comment]),
          events: [
            {
              userId,
              action: AUDIT_ACTION.DELETE,
              resourceId: target,
              changes: { status: { old: "draft", new: null } },
            },
          ],
        };
        await verify({
          read,
          before: {
            revisions,
            proposals: new Set([survivor, { id: target, status: "draft" }]),
            comments: new Set([comment, { id: commentId, proposalId: target }]),
            events: [],
          },
          refused: remove(createSafeId<"agentSkillProposal">()),
          refusal,
          retry: remove(target),
          success: { ok: true },
          after,
        });
        expect(
          unwrapStatus(await deleteProposal.handler(remove(target))),
        ).toEqual({ code: refusal.code, value: refusal.response });
        expect(await read()).toEqual(after);
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
