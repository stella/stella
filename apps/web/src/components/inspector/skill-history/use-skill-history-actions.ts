import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";

import { createSerializedSaver } from "./serialized-save";
import { proposalReviewRefusalNotice } from "./skill-history.logic";
import type { SkillProposalStatus } from "./skill-history.logic";

// The comment endpoint stores the quoted source alongside the offsets so the
// comment survives the text moving on; it is capped server-side.
/** The statuses an author may write directly, as opposed to a review decision. */
type AuthoringProposalStatus = Extract<
  SkillProposalStatus,
  "draft" | "proposed"
>;

type SkillHistoryActionsOptions = {
  organizationId: string;
  skillId: string;
  userId: string;
};

type AddCommentInput = {
  revisionId: string;
  start: number;
  end: number;
  body: string;
};

type ReviewProposalInput = {
  proposalId: string;
  decision: "accepted" | "rejected";
  /** Accept even though the skill changed since the proposal's base. */
  allowStale?: boolean;
};

/** What a review decision, or a review that lost a race, may have changed. */
const reviewedProposalKeys = (
  { organizationId, skillId, userId }: SkillHistoryActionsOptions,
  proposalId: string,
) => [
  knowledgeKeys.skills.proposals(organizationId, userId, skillId),
  knowledgeKeys.skills.proposal(organizationId, userId, skillId, proposalId),
  knowledgeKeys.skills.revisions(organizationId, userId, skillId),
  knowledgeKeys.skills.detail(organizationId, userId, skillId),
];

/**
 * Every write the skill history surface makes: comments, proposals, and the
 * proposal body/summary autosave. Each one invalidates the query keys it
 * invalidates and reports failures as a toast, so callers stay declarative.
 */
export const useSkillHistoryActions = (options: SkillHistoryActionsOptions) => {
  const { organizationId, skillId, userId } = options;
  const t = useTranslations();
  const queryClient = useQueryClient();

  const submitIntent = useIdempotentSubmit();
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });

  const invalidate = (queryKey: readonly unknown[]) => {
    detached(
      queryClient.invalidateQueries({ queryKey }),
      "skill-history.invalidate",
    );
  };

  const report = (error: Parameters<typeof toAPIError>[0]) => {
    const apiError = toAPIError(error);
    notifyUserError(apiError, t("common.unexpectedError"), {
      description: apiError.message,
    });
  };

  const invalidateComments = () => {
    invalidate(knowledgeKeys.skills.comments(organizationId, userId, skillId));
  };
  const invalidateProposals = () => {
    invalidate(knowledgeKeys.skills.proposals(organizationId, userId, skillId));
  };

  const addComment = async ({
    revisionId,
    start,
    end,
    body,
  }: AddCommentInput) => {
    const response = await submitIntent.run({
      operation: `skills.comments:${skillId}`,
      body: {
        revisionId: toSafeId<"agentSkillRevision">(revisionId),
        rangeStart: start,
        rangeEnd: end,
        body,
      },
      send: async (creationPayload) => skill.comments.post(creationPayload),
    });
    if (response.error) {
      report(response.error);
      return;
    }
    invalidateComments();
  };

  const setCommentResolved = async (commentId: string, resolved: boolean) => {
    const response = await skill
      .comments({ commentId: toSafeId<"agentSkillComment">(commentId) })
      .patch({ resolved });
    if (response.error) {
      report(response.error);
      return;
    }
    invalidateComments();
  };

  const deleteComment = async (commentId: string) => {
    const response = await skill
      .comments({ commentId: toSafeId<"agentSkillComment">(commentId) })
      .delete();
    if (response.error) {
      report(response.error);
      return;
    }
    invalidateComments();
  };

  const { suggestImprovements, suggestingImprovements } =
    useSuggestSkillImprovements({
      invalidateProposals,
      report,
      skill,
      skillId,
      submitIntent,
    });

  /** Opens a draft branched from the current revision. Returns its id. */
  const createProposal = async (): Promise<string | null> => {
    const response = await submitIntent.run({
      operation: `skills.proposals:${skillId}`,
      body: {},
      send: async (creationPayload) => skill.proposals.post(creationPayload),
    });
    if (response.error) {
      report(response.error);
      return null;
    }
    invalidateProposals();
    return response.data.id;
  };

  // Authoring statuses only: a decision goes through `reviewProposal`.
  const setProposalStatus = async (
    proposalId: string,
    status: AuthoringProposalStatus,
  ) => {
    const response = await skill
      .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
      .patch({ status });
    if (response.error) {
      report(response.error);
      return;
    }
    invalidateProposals();
    invalidate(
      knowledgeKeys.skills.proposal(
        organizationId,
        userId,
        skillId,
        proposalId,
      ),
    );
  };

  const deleteProposal = async (proposalId: string) => {
    const response = await skill
      .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
      .delete();
    if (response.error) {
      report(response.error);
      return;
    }
    invalidateProposals();
  };

  const reviewProposal = async ({
    proposalId,
    decision,
    allowStale = false,
  }: ReviewProposalInput) => {
    const response = await skill
      .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
      .review.post({ decision, allowStale });
    const notice = response.error
      ? proposalReviewRefusalNotice(toAPIError(response.error).code)
      : null;
    if (response.error && notice === null) {
      report(response.error);
      return false;
    }
    for (const queryKey of reviewedProposalKeys(options, proposalId)) {
      invalidate(queryKey);
    }
    // A lost race: the refetch shows what changed, so the reviewer decides again.
    if (notice !== null) {
      stellaToast.add({
        title: t(notice.title),
        description: t(notice.description),
        type: "info",
      });
      return false;
    }
    return true;
  };

  const writeProposalBody = useLatestCallback(
    async (proposalId: string, body: string) => {
      const response = await skill
        .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
        .patch({ body });
      if (response.error) {
        report(response.error);
        return;
      }
      invalidate(
        knowledgeKeys.skills.proposal(
          organizationId,
          userId,
          skillId,
          proposalId,
        ),
      );
    },
  );
  const writeProposalSummary = useLatestCallback(
    async (proposalId: string, summary: string) => {
      const response = await skill
        .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
        .patch({ summary });
      if (response.error) {
        report(response.error);
        return;
      }
      invalidateProposals();
    },
  );

  const [saveProposalBody] = useState(() =>
    createSerializedSaver(writeProposalBody),
  );
  const [saveProposalSummary] = useState(() =>
    createSerializedSaver(writeProposalSummary),
  );

  return {
    addComment,
    createProposal,
    suggestImprovements,
    suggestingImprovements,
    deleteComment,
    deleteProposal,
    reviewProposal,
    saveProposalBody,
    saveProposalSummary,
    setCommentResolved,
    setProposalStatus,
  };
};

const useSuggestSkillImprovements = ({
  invalidateProposals,
  report,
  skill,
  skillId,
  submitIntent,
}: {
  invalidateProposals: () => void;
  report: (error: Parameters<typeof toAPIError>[0]) => void;
  skill: ReturnType<typeof api.skills>;
  skillId: string;
  submitIntent: ReturnType<typeof useIdempotentSubmit>;
}) => {
  const [suggestingImprovements, setSuggestingImprovements] = useState(false);
  const suggestImprovements = async (
    focus?: string,
  ): Promise<string | null> => {
    if (suggestingImprovements) {
      return null;
    }
    setSuggestingImprovements(true);
    const response = await submitIntent.run({
      operation: `skills.suggest-improvements:${skillId}`,
      body:
        focus !== undefined && focus.trim().length > 0
          ? { focus: focus.trim() }
          : {},
      send: async (payload) =>
        invokeCapability(
          "skills.proposals.suggest-improvements.create",
          async (request) =>
            skill.proposals["suggest-improvements"].post(payload, request),
        ),
    });
    setSuggestingImprovements(false);
    if (response.error) {
      report(response.error);
      return null;
    }
    invalidateProposals();
    return response.data.id;
  };
  return { suggestImprovements, suggestingImprovements };
};
