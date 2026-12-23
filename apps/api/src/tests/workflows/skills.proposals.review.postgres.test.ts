import { expect } from "bun:test";

import { SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } from "@stll/api-contract";

import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import { unwrapStatus } from "@/api/http/status";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillProposalWorkflow } from "@/api/tests/helpers/skill-proposal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  reviewSkillProposal,
  "a member granted editing accepts a colleague's proposal once, and one who only reads the skill cannot",
  async (verify, databaseUrl) => {
    await withSkillProposalWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        editorId,
        readerId,
        skillId,
        proposalId,
        baseRevisionId,
        liveBody,
        proposedBody,
        start,
        next,
      }) => {
        const before = await read();
        const accept = (userId: typeof editorId) =>
          createTestHandlerContext<
            Parameters<typeof reviewSkillProposal.handler>[0]
          >({
            ...context(userId),
            body: {
              decision: "accepted",
              expectedUpdatedAt: start.toISOString(),
            },
          });
        await verify({
          read,
          before,
          refused: accept(readerId),
          // The review locks the skill, and a lock reaches only skills the
          // caller may edit.
          refusal: { code: 404, response: { message: "Skill not found" } },
          retry: accept(editorId),
          seededIds: [baseRevisionId],
          createdResponse: {
            idKey: "resultRevisionId",
            expected: (resultRevisionId) => ({
              id: proposalId,
              status: "accepted",
              resultRevisionId,
            }),
          },
          created: (resultRevisionId) => ({
            live: proposedBody,
            proposal: {
              ...before.proposal,
              status: "accepted",
              reviewerId: editorId,
              resultRevisionId,
              updatedAt: next,
            },
            revisions: [
              ...before.revisions,
              { id: resultRevisionId, body: proposedBody },
            ],
            events: new Set([
              {
                userId: editorId,
                action: AUDIT_ACTION.REVIEW,
                resourceId: proposalId,
                changes: { status: { old: "proposed", new: "accepted" } },
              },
              {
                userId: editorId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: skillId,
                changes: {
                  body: {
                    old: auditedSkillBody(liveBody),
                    new: auditedSkillBody(proposedBody),
                  },
                },
              },
            ]),
          }),
        });
        const accepted = await read();
        const again = await reviewSkillProposal.handler(accept(editorId));
        expect(unwrapStatus(again)).toEqual({
          code: 409,
          value: {
            code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
            message: "Proposal has already been decided",
          },
        });
        expect(await read()).toEqual(accepted);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
