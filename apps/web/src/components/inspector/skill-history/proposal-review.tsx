import { useQuery } from "@tanstack/react-query";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { detached } from "@/lib/detached";
import { skillProposalOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { ProposalBodyEditor } from "./proposal-body-editor";
import { ProposalActionBar } from "./proposal-panel";
import { isOpenProposalStatus } from "./skill-history.logic";
import { useSkillHistoryActions } from "./use-skill-history-actions";

type ProposalReviewProps = {
  organizationId: string;
  skillId: string;
  proposalId: string;
  canManage: boolean;
  userId: string;
  /**
   * Return to the live body. `adoptedBody` carries the editor markdown the
   * proposal wrote to the skill when it was accepted, and is null otherwise.
   */
  onClose: (adoptedBody: string | null) => void;
};

/**
 * One proposal open for review: its body diffed against the revision it
 * branched from, plus the actions its author and the skill's managers have on
 * it. Mounted per proposal, so the summary draft and the editor start clean.
 */
export const ProposalReview = ({
  organizationId,
  skillId,
  proposalId,
  canManage,
  userId,
  onClose,
}: ProposalReviewProps) => {
  const proposalQuery = useQuery(
    skillProposalOptions(organizationId, userId, skillId, proposalId),
  );
  const proposalView = queryView(proposalQuery);
  useQueryViewError(proposalView, "ProposalReview:query");
  const proposal =
    proposalView.type === "items" ? proposalView.items : undefined;

  const actions = useSkillHistoryActions({
    organizationId,
    skillId,
    userId,
    proposal,
  });
  const isAuthor = proposal?.authorId === userId;
  const isOpen =
    proposal !== undefined && isOpenProposalStatus(proposal.status);

  const decide = async (decision: "accepted" | "rejected") => {
    if (proposal === undefined) {
      return;
    }
    const decided = await actions.reviewProposal({
      proposalId,
      decision,
      allowStale: !proposal.baseIsCurrent,
    });
    if (!decided) {
      return;
    }
    onClose(decision === "accepted" ? toEditorMarkdown(proposal.body) : null);
  };

  return (
    <>
      <QueryViewFeedback view={proposalView} />
      {proposal === undefined ? null : (
        <ProposalActionBar
          canManage={canManage}
          initialSummary={proposal.summary}
          isAuthor={isAuthor}
          isStale={!proposal.baseIsCurrent}
          onAccept={() => {
            detached(decide("accepted"), "skill-history.accept");
          }}
          onBack={() => {
            onClose(null);
          }}
          onDelete={() => {
            detached(
              actions.deleteProposal(proposalId),
              "skill-history.delete-proposal",
            );
            onClose(null);
          }}
          onReject={() => {
            detached(decide("rejected"), "skill-history.reject");
          }}
          onSubmitForReview={() => {
            detached(
              actions.setProposalStatus(proposalId, "proposed"),
              "skill-history.submit-proposal",
            );
          }}
          onSummaryChange={(summary) => {
            actions.saveProposalSummary(proposalId, summary);
          }}
          status={proposal.status}
        />
      )}
      <ProposalBodyEditor
        editable={isAuthor && isOpen}
        onBodyChange={(editorMarkdown) => {
          actions.saveProposalBody(proposalId, editorMarkdown);
        }}
        proposal={proposal}
      />
    </>
  );
};
