import updateSkillProposal from "@/api/handlers/skills/proposals/update";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillProposalWorkflow } from "@/api/tests/helpers/skill-proposal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSkillProposal,
  "a member granted editing changes a colleague's proposal once, and one who only reads the skill cannot",
  async (verify, databaseUrl) => {
    await withSkillProposalWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        editorId,
        readerId,
        proposalId,
        proposedBody,
        start,
        next,
        hiddenProposal,
        conflict,
      }) => {
        const before = await read();
        const body = "Read every reference.";
        const edit = (userId: typeof editorId) =>
          createTestHandlerContext<
            Parameters<typeof updateSkillProposal.handler>[0]
          >({
            ...context(userId),
            body: { body, expectedUpdatedAt: start.toISOString() },
          });
        await verify({
          read,
          before,
          refused: edit(readerId),
          refusal: hiddenProposal,
          retry: () => edit(editorId),
          replay: conflict,
          success: { id: proposalId, updatedAt: next },
          after: {
            ...before,
            proposal: { ...before.proposal, body, updatedAt: next },
            events: new Set([
              {
                userId: editorId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: proposalId,
                changes: {
                  body: {
                    old: auditedSkillBody(proposedBody),
                    new: auditedSkillBody(body),
                  },
                },
              },
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
