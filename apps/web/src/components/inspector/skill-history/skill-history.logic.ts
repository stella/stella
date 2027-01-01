import { panic } from "better-result";

import {
  shownSkillCopy,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  type SkillEditAccess,
  type SkillProposalReviewRefusal,
  type SkillState,
} from "@stll/api-contract";
import { roleGrantsAction } from "@stll/permissions/role-grants";

import type { SkillResourceOrigin } from "@/components/inspector/inspector-store-types";
import type { TranslationKey } from "@/i18n/types";
import type { WebApiRoutes } from "@/lib/api-contract";
import type {
  skillCommentsOptions,
  skillProposalOptions,
  skillProposalsOptions,
} from "@/lib/knowledge/queries";

// Row shapes are derived from the query factories rather than restated, so a
// server-side field rename fails to compile here instead of drifting.
export type SkillProposalSummary = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillProposalsOptions>["queryFn"]>>
>["items"][number];

export type SkillProposalDetail = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillProposalOptions>["queryFn"]>>
>;

export type SkillProposalNavigation = {
  proposalId: string | undefined;
  select: (proposalId: string | undefined) => void;
};

export type SkillCommentRow = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillCommentsOptions>["queryFn"]>>
>["items"][number];

export const canCommentOnSkill = (role: string | undefined) =>
  role !== undefined && roleGrantsAction(role, "agentSkill", "comment");

const NO_MEMBERS: readonly never[] = [];

export type SkillProposalStatus = SkillProposalSummary["status"];

export type SkillProposalDecision =
  WebApiRoutes["skills"][":skillId"]["proposals"][":proposalId"]["review"]["post"]["body"]["decision"];

export const PROPOSAL_STATUS_LABEL_KEY = {
  draft: "skillHistory.statusDraft",
  proposed: "skillHistory.statusProposed",
  scheduled: "skillHistory.statusScheduled",
  stale: "common.outOfDate",
  accepted: "skillHistory.statusAccepted",
  rejected: "skillHistory.statusRejected",
} as const satisfies Record<SkillProposalStatus, TranslationKey>;

/** Still open for changes by its author. */
export const isOpenProposalStatus = (status: SkillProposalStatus): boolean =>
  status === "draft" || status === "proposed";

/** Only another person's submitted proposal can wait for my decision. */
const awaitsMyReview = (
  proposal: Pick<SkillProposalSummary, "status" | "authorId">,
  userId: string,
  canReview: boolean,
) =>
  canReview && proposal.status === "proposed" && proposal.authorId !== userId;

export const proposalGroups = (
  proposals: readonly SkillProposalSummary[],
  userId: string,
  canReview: boolean,
) => {
  const mine: SkillProposalSummary[] = [];
  const waiting: SkillProposalSummary[] = [];
  const sent: SkillProposalSummary[] = [];
  const scheduled: SkillProposalSummary[] = [];
  const finished: SkillProposalSummary[] = [];
  const others = new Map<
    SkillProposalSummary["authorId"],
    SkillProposalSummary[]
  >();
  for (const proposal of proposals) {
    switch (proposal.status) {
      case "draft": {
        if (proposal.authorId === userId) {
          mine.push(proposal);
          break;
        }
        const drafts = others.get(proposal.authorId);
        if (drafts === undefined) {
          others.set(proposal.authorId, [proposal]);
        } else {
          drafts.push(proposal);
        }
        break;
      }
      case "proposed":
        if (awaitsMyReview(proposal, userId, canReview)) {
          waiting.push(proposal);
        } else {
          sent.push(proposal);
        }
        break;
      case "scheduled":
        scheduled.push(proposal);
        break;
      case "stale":
      case "accepted":
      case "rejected":
        finished.push(proposal);
        break;
      default:
        proposal.status satisfies never;
        return panic("Unknown proposal status");
    }
  }
  return { mine, waiting, sent, scheduled, finished, others };
};

/** Only a proposal its author submitted for review can be accepted or rejected. */
export const isReviewableProposalStatus = (
  status: SkillProposalStatus,
): boolean => status === "proposed";

type ProposalBarActionsInput = {
  status: SkillProposalStatus;
  isAuthor: boolean;
  canManage: boolean;
  /** The skill moved on since the proposal's base revision. */
  isStale: boolean;
};

type ProposalBarActions = {
  accept: boolean;
  reject: boolean;
  updateToCurrent: boolean;
};

/**
 * The review actions the proposal bar offers, mirroring what the API admits:
 * its author never accepts their own proposal, and nobody accepts one whose
 * base is out of date until it is updated to the current version, so the
 * diff shows every newer edit the proposal would undo.
 */
export const proposalBarActions = ({
  status,
  isAuthor,
  canManage,
  isStale,
}: ProposalBarActionsInput): ProposalBarActions => {
  const reviewable = canManage && isReviewableProposalStatus(status);
  return {
    accept: reviewable && !isAuthor && !isStale,
    reject: reviewable,
    updateToCurrent:
      isStale && isOpenProposalStatus(status) && (isAuthor || canManage),
  };
};

type ProposalReviewRefusalNotice = {
  title: TranslationKey;
  description: TranslationKey;
};

const PROPOSAL_REVIEW_REFUSAL_NOTICE = {
  [SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided]: {
    title: "skillHistory.reviewAlreadyDecided",
    description: "skillHistory.reviewAlreadyDecidedDescription",
  },
  [SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged]: {
    title: "skillHistory.reviewBaseChanged",
    description: "skillHistory.reviewBaseChangedDescription",
  },
  [SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.draftChanged]: {
    title: "skillHistory.takeOverDraftChanged",
    description: "skillHistory.takeOverDraftChangedDescription",
  },
  [SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted]: {
    title: "skillHistory.reviewNotSubmitted",
    description: "skillHistory.reviewNotSubmittedDescription",
  },
} as const satisfies Record<
  SkillProposalReviewRefusal,
  ProposalReviewRefusalNotice
>;

const isProposalReviewRefusal = (
  code: string,
): code is SkillProposalReviewRefusal =>
  Object.hasOwn(PROPOSAL_REVIEW_REFUSAL_NOTICE, code);

/**
 * The notice for a review the API refused because the proposal or the skill
 * moved on since the reviewer loaded it, or `null` for any other failure. A
 * refetch shows what changed, so the reviewer can decide again.
 */
export const proposalReviewRefusalNotice = (
  code: string | undefined,
  lawSignalId: string | null = null,
): ProposalReviewRefusalNotice | null => {
  // A changed law proposal or elapsed publication date cannot be forced
  // through by accepting again. Only ordinary proposals have that option.
  if (
    code === SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged &&
    lawSignalId !== null
  ) {
    return {
      title: "common.outOfDate",
      description: "skillHistory.reviewAlreadyDecidedDescription",
    };
  }
  return code !== undefined && isProposalReviewRefusal(code)
    ? PROPOSAL_REVIEW_REFUSAL_NOTICE[code]
    : null;
};

// Bodies that ship with the product are replaced wholesale on update, so the
// API refuses proposals against them.
const PROPOSABLE_BY_ORIGIN = {
  authored: true,
  bundled: false,
  default: true,
  upload: true,
  url: true,
} as const satisfies Record<SkillResourceOrigin, boolean>;

export const isProposableOrigin = (origin: SkillResourceOrigin): boolean =>
  PROPOSABLE_BY_ORIGIN[origin];

type SkillDraftSummary = { draft: { instructionsChanged: boolean } | null };

/** Whether the instructions differ from the published ones. */
export const hasDraftInstructions = (
  skill: SkillDraftSummary | undefined,
): boolean => skill?.draft?.instructionsChanged ?? false;

/** Whether the text shown is one only the skill's editors may build on. */
export const showsUnpublished = (
  skill: SkillDraftSummary | undefined,
  state: SkillState,
): boolean => state === "draft" && (skill?.draft ?? null) !== null;

type ShownSkillStateOptions = {
  access: SkillEditAccess;
  hasChanges: boolean;
  lookAtDraft: boolean;
};

/**
 * Which copy of a skill the page reads. With nothing unpublished both are the
 * same, so readers and editors share the working copy's read.
 */
export const shownSkillState = ({
  access,
  hasChanges,
  lookAtDraft,
}: ShownSkillStateOptions): SkillState =>
  hasChanges ? shownSkillCopy({ access, lookAtDraft }) : "draft";

/** `only`: one copy is open to the person, so there is none to tell apart. */
export type SkillReading = SkillState | "only";

/**
 * Which copy of a skill a person reads. Editors have the working copy alone;
 * everyone else has two copies while something is unpublished.
 */
export const skillReading = ({
  access,
  hasChanges,
  lookAtDraft,
}: ShownSkillStateOptions): SkillReading =>
  hasChanges && access !== "content"
    ? shownSkillCopy({ access, lookAtDraft })
    : "only";

type OrganizationMember = {
  userId: string;
  user: { name?: string | null | undefined; email: string };
};

/** Resolves the display name of a revision, proposal, or comment author. */
export type MemberNameLookup = (userId: string | null) => string;

type MemberNameLookupOptions = {
  members: readonly OrganizationMember[] | undefined;
  /** Shown for system writes and for authors no longer in the organization. */
  fallback: string;
};

export const createMemberNameLookup = ({
  members,
  fallback,
}: MemberNameLookupOptions): MemberNameLookup => {
  const names = new Map(
    (members ?? NO_MEMBERS).map((member) => [
      member.userId,
      member.user.name?.trim() || member.user.email,
    ]),
  );

  return (userId) =>
    userId === null ? fallback : (names.get(userId) ?? fallback);
};
