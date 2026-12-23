import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useIsMounted } from "@stll/ui/effects";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { detached } from "@/lib/detached";
import { skillProposalOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { ProposalBodyEditor } from "./proposal-body-editor";
import { ProposalActionBar } from "./proposal-panel";
import {
  isOpenProposalStatus,
  type SkillProposalDecision,
} from "./skill-history.logic";
import { useSkillHistoryActions } from "./use-skill-history-actions";

type ProposalReviewProps = {
  organizationId: string;
  skillId: string;
  proposalId: string;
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
  userId,
  onClose,
}: ProposalReviewProps) => {
  const t = useTranslations();
  const isMounted = useIsMounted();
  const [deciding, setDeciding] = useState(false);
  const [updatingBase, setUpdatingBase] = useState(false);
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

  const decide = async (decision: SkillProposalDecision) => {
    if (proposal === undefined || deciding) {
      return;
    }
    setDeciding(true);
    const decided = await actions
      .reviewProposal({
        proposalId,
        decision,
        lawSignalId: proposal.lawSignalId,
      })
      .finally(() => setDeciding(false));
    if (!decided || !isMounted()) {
      return;
    }
    onClose(decision === "accepted" ? toEditorMarkdown(proposal.body) : null);
  };

  const updateToCurrent = async () => {
    if (updatingBase) {
      return;
    }
    setUpdatingBase(true);
    await actions
      .updateProposalToCurrent(proposalId)
      .finally(() => setUpdatingBase(false));
  };

  if (proposalView.type === "error") {
    return (
      <>
        <QueryViewFeedback view={proposalView} />
        <Button onClick={() => onClose(null)} size="xs" variant="ghost">
          {t("skillHistory.backToCurrent")}
        </Button>
      </>
    );
  }

  return (
    <>
      <QueryViewFeedback view={proposalView} />
      {proposal === undefined ? null : (
        <ProposalActionBar
          deciding={deciding}
          updatingBase={updatingBase}
          proposal={proposal}
          isAuthor={isAuthor}
          onUpdateToCurrent={() => {
            detached(updateToCurrent(), "skill-history.update-proposal-base");
          }}
          onDecide={(decision) => {
            detached(decide(decision), "skill-history.review");
          }}
          onBack={() => {
            onClose(null);
          }}
          onDelete={async () => {
            const outcome = await actions.deleteProposal(proposalId);
            if (outcome === undefined && isMounted()) {
              onClose(null);
            }
            return outcome;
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
