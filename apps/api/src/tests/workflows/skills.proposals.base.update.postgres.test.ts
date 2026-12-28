import updateSkillProposalBase from "@/api/handlers/skills/proposals/base/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillProposalWorkflow } from "@/api/tests/helpers/skill-proposal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSkillProposalBase,
  "a member granted editing moves a proposal onto the newest revision once, and one who only reads the skill cannot",
  async (verify, databaseUrl) => {
    await withSkillProposalWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        reviseSkill,
        editorId,
        readerId,
        proposalId,
        baseRevisionId,
        start,
        next,
        hiddenProposal,
        conflict,
      }) => {
        const newest = await reviseSkill("Read the newest references.");
        const before = await read();
        const move = (userId: typeof editorId) =>
          createTestHandlerContext<
            Parameters<typeof updateSkillProposalBase.handler>[0]
          >({
            ...context(userId),
            body: { expectedUpdatedAt: start.toISOString() },
          });
        await verify({
          read,
          before,
          refused: move(readerId),
          refusal: hiddenProposal,
          retry: () => move(editorId),
          replay: conflict,
          success: {
            id: proposalId,
            updatedAt: next,
            baseRevisionId: newest,
          },
          after: {
            ...before,
            proposal: {
              ...before.proposal,
              baseRevisionId: newest,
              updatedAt: next,
            },
            events: new Set([
              {
                userId: editorId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: proposalId,
                changes: {
                  baseRevisionId: { old: baseRevisionId, new: newest },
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
