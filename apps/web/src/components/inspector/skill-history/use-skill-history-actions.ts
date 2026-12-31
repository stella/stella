import { useRef, useState } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { SKILL_PROPOSAL_ANSWER_WAIT_MS } from "@stll/api-contract/agent-skills";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  useIsMounted,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

import { createSerializedSaver } from "./serialized-save";
import { proposalReviewRefusalNotice } from "./skill-history.logic";
import type {
  SkillProposalDecision,
  SkillProposalStatus,
} from "./skill-history.logic";
import { type SkillTextOwner, writeSkillCopy } from "./skill-text-owner";
import { useProposalWrites } from "./use-proposal-writes";

// The comment endpoint stores the quoted source alongside the offsets so the
// comment survives the text moving on; it is capped server-side.
/** The statuses an author may write directly, as opposed to a review decision. */
type AuthoringProposalStatus = Extract<
  SkillProposalStatus,
  "draft" | "proposed"
>;

type SkillHistoryActionsOptions = {
  proposal?: { id: string; updatedAt: string } | undefined;
  organizationId: string;
  skillId: string;
  userId: string;
};

type RuleSubmission = { summary: string; submitRule: string };

type AddCommentInput = {
  revisionId: string;
  start: number;
  end: number;
  body: string;
};

/** The skill as last read, and the owner of this window's writes to it. */
type DraftToWrite = {
  copyVersion: string;
  owner: Pick<SkillTextOwner, "beginWrite">;
};

type ReviewProposalInput = {
  proposalId: string;
  decision: SkillProposalDecision;
  lawSignalId: string | null;
};

/** What a review decision or base update, or one that lost a race, may have
 *  changed. */
const reviewedProposalKeys = (
  { organizationId, skillId, userId }: SkillHistoryActionsOptions,
  proposalId: string,
) => [
  knowledgeKeys.skills.proposals(organizationId, userId, skillId),
  knowledgeKeys.skills.proposal(organizationId, userId, skillId, proposalId),
  knowledgeKeys.skills.revisions(organizationId, userId, skillId),
  knowledgeKeys.skills.detail(organizationId, userId, skillId),
];

const proposalPatch = (
  skillId: string,
  write: ReturnType<typeof useProposalWrites>,
  report: (error: Parameters<typeof toAPIError>[0]) => void,
) => {
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
  return async (
    proposalId: string,
    patch:
      | { body: string }
      | { summary: string }
      | { status: AuthoringProposalStatus },
  ) =>
    write(async (expectedUpdatedAt) => {
      const response = await skill
        .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
        .patch({ ...patch, expectedUpdatedAt });
      if (response.error) {
        report(response.error);
        return null;
      }
      return response.data;
    });
};

/** Says that a write failed, with the server's reason when it gave one. */
const useFailureNotice = () => {
  const t = useTranslations();
  return (error: unknown) => {
    notifyUserError(
      error,
      t("common.unexpectedError"),
      APIError.is(error) ? { description: error.message } : {},
    );
  };
};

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

  const notifyFailure = useFailureNotice();
  const report = (error: Parameters<typeof toAPIError>[0]) => {
    notifyFailure(toAPIError(error));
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
      send: async (creationPayload, replay) =>
        skill.comments.post(creationPayload, replay),
    });
    if (response.error) {
      report(response.error);
      return Result.err(response.error);
    }
    invalidateComments();
    return Result.ok(undefined);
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

  const deleteComment = async (
    commentId: string,
  ): Promise<DestructiveConfirmOutcome> => {
    const response = await skill
      .comments({ commentId: toSafeId<"agentSkillComment">(commentId) })
      .delete();
    unwrapApiResponse(response);
    invalidateComments();
    return "done";
  };

  const { drafting, proposeFromNotes, suggestImprovements } =
    useDraftedProposals({
      notifyFailure,
      queryClient,
      skillId,
      submitIntent,
    });

  const createProposal = async (change?: RuleSubmission) => {
    const response = await submitIntent.run({
      operation: `skills.proposals:${skillId}`,
      body: change ?? {},
      send: async (creationPayload, replay) =>
        skill.proposals.post(creationPayload, replay),
    });
    if (response.error) {
      report(response.error);
      return null;
    }
    invalidateProposals();
    return response.data.id;
  };

  const write = useProposalWrites(
    options.proposal?.id ?? skillId,
    options.proposal?.updatedAt,
  );
  const patchProposal = proposalPatch(skillId, write, report);

  // Authoring statuses only: a decision goes through `reviewProposal`.
  const setProposalStatus = async (
    proposalId: string,
    status: AuthoringProposalStatus,
  ) => {
    if (!(await patchProposal(proposalId, { status }))) {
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

  const [baseConflictProposalId, setBaseConflictProposalId] = useState<
    string | null
  >(null);

  const notifyRefusal: NotifyRefusal = (notice) => {
    stellaToast.add({
      title: t(notice.title),
      description: t(notice.description),
      type: "info",
    });
  };

  const { reviewProposal, updateProposalToCurrent } = proposalDecisionWrites({
    baseConflictProposalId,
    onBaseConflict: setBaseConflictProposalId,
    write,
    invalidate,
    notifyRefusal,
    options,
    report,
    skill,
  });

  const writeProposalBody = useLatestCallback(
    async (proposalId: string, body: string) => {
      const saved = await patchProposal(proposalId, { body });
      if (saved === null) {
        return false;
      }
      invalidate(
        knowledgeKeys.skills.proposal(
          organizationId,
          userId,
          skillId,
          proposalId,
        ),
      );
      return true;
    },
  );
  const writeProposalSummary = useLatestCallback(
    async (proposalId: string, summary: string) => {
      if (!(await patchProposal(proposalId, { summary }))) {
        return false;
      }
      invalidateProposals();
      return true;
    },
  );

  const [proposalBody] = useState(() =>
    createSerializedSaver(writeProposalBody),
  );
  const [proposalSummary] = useState(() =>
    createSerializedSaver(writeProposalSummary),
  );

  const takeOverProposal = proposalTakeOverWrite({
    invalidate,
    isBodySaved: proposalBody.settled,
    notifyRefusal,
    failedMessage: t("common.unexpectedError"),
    notSavedMessage: t("errors.apiCodes.versionConflict"),
    options,
    queryClient,
    write,
  });

  return {
    addComment,
    createProposal,
    drafting,
    proposeFromNotes,
    suggestImprovements,
    deleteComment,
    reviewProposal,
    saveProposalBody: proposalBody.save,
    saveProposalSummary: proposalSummary.save,
    setCommentResolved,
    setProposalStatus,
    takeOverProposal,
    updateProposalToCurrent,
  };
};

type NotifyRefusal = (
  notice: NonNullable<ReturnType<typeof proposalReviewRefusalNotice>>,
) => void;

type ProposalDecisionWritesOptions = {
  baseConflictProposalId: string | null;
  onBaseConflict: (proposalId: string) => void;
  write: ReturnType<typeof useProposalWrites>;
  invalidate: (queryKey: readonly unknown[]) => void;
  options: SkillHistoryActionsOptions;
  report: (error: Parameters<typeof toAPIError>[0]) => void;
  skill: ReturnType<typeof api.skills>;
  notifyRefusal: NotifyRefusal;
};

/** Review decisions and base updates: the writes a lost race can refuse. */
const proposalDecisionWrites = ({
  baseConflictProposalId,
  onBaseConflict,
  write,
  invalidate,
  notifyRefusal,
  options,
  report,
  skill,
}: ProposalDecisionWritesOptions) => {
  /**
   * Refreshes what a refused review or base update may have changed and says
   * why it was refused. Returns whether the write went through.
   */
  const settle = (
    proposalId: string,
    error: Parameters<typeof toAPIError>[0] | null,
    lawSignalId: string | null = null,
  ): boolean => {
    const code = error ? toAPIError(error).code : undefined;
    const notice = error
      ? proposalReviewRefusalNotice(code, lawSignalId)
      : null;
    if (error && notice === null) {
      if (code === API_VERSION_CONFLICT_ERROR_CODE) {
        for (const queryKey of reviewedProposalKeys(options, proposalId)) {
          invalidate(queryKey);
        }
      }
      report(error);
      return false;
    }
    for (const queryKey of reviewedProposalKeys(options, proposalId)) {
      invalidate(queryKey);
    }
    // A lost race: the refetch shows what changed, so the reviewer decides again.
    if (notice !== null) {
      notifyRefusal(notice);
      return false;
    }
    return true;
  };

  const reviewProposal = async ({
    proposalId,
    decision,
    lawSignalId,
  }: ReviewProposalInput) => {
    const response = await skill
      .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
      .review.post(
        options.proposal
          ? { decision, expectedUpdatedAt: options.proposal.updatedAt }
          : { decision },
      );
    return settle(proposalId, response.error ?? null, lawSignalId);
  };

  /** Moves the proposal onto the skill's current revision, so its diff shows
   *  the newer edits before anyone accepts it. */
  const updateProposalToCurrent = async (proposalId: string) => {
    const expectedOverride =
      baseConflictProposalId === proposalId
        ? options.proposal?.updatedAt
        : undefined;
    const result = await write(async (expectedUpdatedAt) => {
      const response = await invokeCapability(
        "skills.proposals.base.update",
        async (request) =>
          skill
            .proposals({
              proposalId: toSafeId<"agentSkillProposal">(proposalId),
            })
            .base.put({ expectedUpdatedAt }, request),
      );
      if (
        response.error &&
        toAPIError(response.error).code === API_VERSION_CONFLICT_ERROR_CODE
      ) {
        onBaseConflict(proposalId);
      }
      settle(proposalId, response.error ?? null);
      return response.error ? null : response.data;
    }, expectedOverride);
    return result !== null;
  };

  return { reviewProposal, updateProposalToCurrent };
};

type ProposalTakeOverWriteOptions = Pick<
  ProposalDecisionWritesOptions,
  "invalidate" | "notifyRefusal" | "options" | "write"
> & {
  /** Whether the proposal is stored as it is on screen. */
  isBodySaved: (proposalId: string) => Promise<boolean>;
  failedMessage: string;
  notSavedMessage: string;
  queryClient: QueryClient;
};

/**
 * Saves the proposal's text as the skill's draft; the server takes it from
 * the proposal and says whether it may. The save goes in line with everything
 * else this window writes to the skill.
 */
const proposalTakeOverWrite = ({
  invalidate,
  isBodySaved,
  notifyRefusal,
  failedMessage,
  notSavedMessage,
  options,
  queryClient,
  write,
}: ProposalTakeOverWriteOptions) => {
  const skill = api.skills({
    skillId: toSafeId<"agentSkill">(options.skillId),
  });
  const saveAsDraft = resourceMutation({
    mutation: "takeOverSkillProposal",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      draft: { copyVersion, owner },
      expectedUpdatedAt,
      proposalId,
    }: {
      draft: DraftToWrite;
      expectedUpdatedAt: string;
      proposalId: string;
    }) =>
      await writeSkillCopy(
        owner,
        async (expectedCopyVersion) =>
          await invokeCapability("skills.update", async (request) =>
            unwrapApiResponse(
              await skill.patch(
                {
                  expectedCopyVersion,
                  proposal: {
                    expectedUpdatedAt,
                    id: toSafeId<"agentSkillProposal">(proposalId),
                  },
                },
                request,
              ),
            ),
          ),
        { base: copyVersion, replaced: [SKILL_FILE_NAME] },
      ),
  });
  return async (proposalId: string, draft: DraftToWrite): Promise<boolean> => {
    if (!(await isBodySaved(proposalId))) {
      notifyUserProblem("expected", notSavedMessage);
      return false;
    }
    const taken = await write(async (expectedUpdatedAt) => {
      const saved = await Result.tryPromise({
        try: async () =>
          await saveAsDraft({ draft, expectedUpdatedAt, proposalId }),
        catch: (cause) => cause,
      });
      if (saved.isOk()) {
        // The proposal itself was not written, so its version stays.
        return { updatedAt: expectedUpdatedAt };
      }
      // Something else changed what is on screen, so it is read again.
      for (const queryKey of reviewedProposalKeys(options, proposalId)) {
        invalidate(queryKey);
      }
      const notice = proposalReviewRefusalNotice(
        APIError.is(saved.error) ? saved.error.code : undefined,
      );
      if (notice === null) {
        notifyUserError(saved.error, failedMessage);
      } else {
        notifyRefusal(notice);
      }
      return null;
    });
    return taken !== null;
  };
};

/** Which proposal stella is writing. */
type Drafting = "improvements" | "notes";

const useDraftedProposals = ({
  notifyFailure,
  queryClient,
  skillId,
  submitIntent,
}: {
  notifyFailure: (error: unknown) => void;
  queryClient: QueryClient;
  skillId: string;
  submitIntent: ReturnType<typeof useIdempotentSubmit>;
}) => {
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
  const [drafting, setDrafting] = useState<Drafting | null>(null);
  const settle = async (
    kind: Drafting,
    send: () => Promise<{ id: string }>,
  ): Promise<string | null> => {
    if (drafting !== null) {
      return null;
    }
    setDrafting(kind);
    const drafted = await Result.tryPromise({
      try: send,
      catch: (cause) => cause,
    });
    setDrafting(null);
    if (drafted.isErr()) {
      notifyFailure(drafted.error);
      return null;
    }
    return drafted.value.id;
  };
  const draftFromNotes = resourceMutation({
    mutation: "draftSkillProposalFromNotes",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      payload,
      replay,
    }: {
      payload: Parameters<(typeof skill.proposals)["from-comments"]["post"]>[0];
      replay: IdempotentRequest;
    }) =>
      await invokeCapability(
        "skills.proposals.from-comments.create",
        async (request) =>
          unwrapApiResponse(
            await skill.proposals["from-comments"].post(payload, {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
              fetch: { timeoutMs: SKILL_PROPOSAL_ANSWER_WAIT_MS },
            }),
          ),
      ),
  });
  const draftImprovements = resourceMutation({
    mutation: "suggestSkillImprovements",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      payload,
      replay,
    }: {
      payload: Parameters<
        (typeof skill.proposals)["suggest-improvements"]["post"]
      >[0];
      replay: IdempotentRequest;
    }) =>
      await invokeCapability(
        "skills.proposals.suggest-improvements.create",
        async (request) =>
          unwrapApiResponse(
            await skill.proposals["suggest-improvements"].post(payload, {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
              fetch: { timeoutMs: SKILL_PROPOSAL_ANSWER_WAIT_MS },
            }),
          ),
      ),
  });
  return {
    drafting,
    proposeFromNotes: async (noteIds: readonly string[]) =>
      await settle(
        "notes",
        async () =>
          await submitIntent.run({
            operation: `skills.proposals.from-comments:${skillId}`,
            body: {
              commentIds: noteIds.map((id) =>
                toSafeId<"agentSkillComment">(id),
              ),
            },
            send: async (payload, replay) =>
              await draftFromNotes({ payload, replay }),
          }),
      ),
    suggestImprovements: async () =>
      await settle(
        "improvements",
        async () =>
          await submitIntent.run({
            operation: `skills.suggest-improvements:${skillId}`,
            body: {},
            send: async (payload, replay) =>
              await draftImprovements({ payload, replay }),
          }),
      ),
  };
};

/** The review can close while its delete request is in flight. */
export const useDeleteProposal = ({
  organizationId,
  skillId,
  userId,
}: SkillHistoryActionsOptions) => {
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
  const queryClient = useQueryClient();
  // Removing an observed query recreates it while the router closes the review.
  const isMounted = useIsMounted();
  const forgetDeleted = useRef<(() => void) | null>(null);
  useMountEffect(() => () => forgetDeleted.current?.());

  const remove = async (
    proposalId: string,
  ): Promise<DestructiveConfirmOutcome> => {
    const response = await skill
      .proposals({ proposalId: toSafeId<"agentSkillProposal">(proposalId) })
      .delete();
    unwrapApiResponse(response);
    const forget = () => {
      queryClient.removeQueries({
        queryKey: knowledgeKeys.skills.proposal(
          organizationId,
          userId,
          skillId,
          proposalId,
        ),
        exact: true,
      });
      // The list key is also the prefix of every open proposal's detail.
      detached(
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.skills.proposals(
            organizationId,
            userId,
            skillId,
          ),
          exact: true,
        }),
        "skill-history.invalidate",
      );
    };
    if (isMounted()) {
      forgetDeleted.current = forget;
    } else {
      forget();
    }
    return "done";
  };

  const [deleting, setDeleting] = useState(false);
  return {
    deleting,
    deleteProposal: async (proposalId: string) => {
      setDeleting(true);
      return await remove(proposalId).finally(() => {
        if (isMounted() && !forgetDeleted.current) {
          setDeleting(false);
        }
      });
    },
  };
};
