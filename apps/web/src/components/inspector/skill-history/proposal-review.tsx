import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";
import { useIsMounted } from "@stll/ui/effects";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { skillProposalOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { ProposalBodyEditor } from "./proposal-body-editor";
import { ProposalActionBar } from "./proposal-panel";
import {
  isOpenProposalStatus,
  type SkillProposalDecision,
} from "./skill-history.logic";
import { useReadSkillAgain } from "./use-read-skill-again";
import {
  useDeleteProposal,
  useSkillHistoryActions,
} from "./use-skill-history-actions";
import { useSkillText } from "./use-skill-text";

type ProposalReviewProps = {
  canSend: boolean;
  organizationId: string;
  skillId: string;
  proposalId: string;
  userId: string;
  /**
   * Return to the live body. `adoptedBody` carries the editor markdown the
   * proposal wrote to the skill when it was accepted, or to its draft when it
   * was taken over, and is null otherwise.
   */
  onClose: (adoptedBody: string | null) => void;
};

/**
 * One proposal open for review: its body diffed against the revision it
 * branched from, plus the actions its author and the skill's managers have on
 * it. Mounted per proposal, so the summary draft and the editor start clean.
 */
export const ProposalReview = ({
  canSend,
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
  const [takingOver, setTakingOver] = useState(false);
  const editor = useRef<MarkdownHybridEditorHandle>(null);
  const { owner } = useSkillText(skillId);
  const readAgain = useReadSkillAgain(skillId);
  const { deleteProposal, deleting } = useDeleteProposal({
    organizationId,
    skillId,
    userId,
  });
  // A live change may arrive before the DELETE response and the route change.
  const proposalQuery = useQuery({
    ...skillProposalOptions(organizationId, userId, skillId, proposalId),
    enabled: !deleting,
  });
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

  const takeOver = async () => {
    if (proposal === undefined || takingOver) {
      return;
    }
    // The editor hands typing on after a pause; the last of it goes along.
    const shown = editor.current?.currentMarkdown();
    if (
      isAuthor &&
      isOpen &&
      shown !== undefined &&
      shown !== toEditorMarkdown(proposal.body)
    ) {
      actions.saveProposalBody(
        proposalId,
        toStoredMarkdown(shown, proposal.body),
      );
    }
    setTakingOver(true);
    const taken = await takeOverSettled().finally(() => setTakingOver(false));
    if (taken && isMounted()) {
      onClose(toEditorMarkdown(proposal.body));
    }
  };

  // What was typed into the skill goes first, so the server compares the
  // proposal with all of it.
  const takeOverSettled = async () => {
    const skill = (await owner.settle()) ? await readAgain() : null;
    if (skill === null) {
      notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
      return false;
    }
    return await actions.takeOverProposal(proposalId, {
      copyVersion: skill.copyVersion,
      owner,
    });
  };

  if (proposalView.type === "error") {
    return (
      <>
        <QueryViewFeedback
          message={
            APIError.is(proposalView.error) && proposalView.error.status === 404
              ? t("errors.apiCodes.skillProposalNotFound")
              : (describeUserError(
                  proposalView.error,
                  t("skillHistory.proposalLoadFailed"),
                ) ?? undefined)
          }
          view={proposalView}
        />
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
          takingOver={takingOver}
          onTakeOver={() => {
            detached(takeOver(), "skill-history.take-over-proposal");
          }}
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
            const outcome = await deleteProposal(proposalId);
            if (outcome === "done" && isMounted()) {
              onClose(null);
            }
            return outcome;
          }}
          canSend={canSend}
          onChangeStatus={(status) => {
            detached(
              actions.setProposalStatus(proposalId, status),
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
        ref={editor}
      />
    </>
  );
};
