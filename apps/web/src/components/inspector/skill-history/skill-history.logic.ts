import { panic } from "better-result";

import {
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  type SkillProposalReviewRefusal,
} from "@stll/api-contract";

import type { SkillResourceOrigin } from "@/components/inspector/inspector-store-types";
import type { TranslationKey } from "@/i18n/types";
import type {
  skillCommentsOptions,
  skillProposalsOptions,
  skillRevisionsOptions,
} from "@/lib/knowledge/queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";

// Row shapes are derived from the query factories rather than restated, so a
// server-side field rename fails to compile here instead of drifting.
export type SkillRevisionSummary = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillRevisionsOptions>["queryFn"]>>
>["items"][number];

export type SkillProposalSummary = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillProposalsOptions>["queryFn"]>>
>["items"][number];

export type SkillCommentRow = Awaited<
  ReturnType<NonNullable<ReturnType<typeof skillCommentsOptions>["queryFn"]>>
>["items"][number];

/**
 * Authoring statuses a proposal moves through. Mirrors the API's
 * `agentSkillProposals.status`; the mirror is bound at compile time because
 * every consumer indexes {@link PROPOSAL_STATUS_LABEL_KEY} with the status the
 * API client returns, so a new server-side status fails to typecheck here
 * rather than falling through to a default label.
 */
const NO_MEMBERS: readonly never[] = [];

const SKILL_PROPOSAL_STATUSES = [
  "draft",
  "proposed",
  "accepted",
  "rejected",
] as const;

export type SkillProposalStatus = (typeof SKILL_PROPOSAL_STATUSES)[number];

export const PROPOSAL_STATUS_LABEL_KEY = {
  draft: "skillHistory.statusDraft",
  proposed: "skillHistory.statusProposed",
  accepted: "skillHistory.statusAccepted",
  rejected: "skillHistory.statusRejected",
} as const satisfies Record<SkillProposalStatus, TranslationKey>;

/** Still awaiting a decision, so it counts towards the toolbar's open badge. */
export const isOpenProposalStatus = (status: SkillProposalStatus): boolean =>
  status === "draft" || status === "proposed";

/** Only a proposal its author submitted for review can be accepted or rejected. */
export const isReviewableProposalStatus = (
  status: SkillProposalStatus,
): boolean => status === "proposed";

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
): ProposalReviewRefusalNotice | null =>
  code !== undefined && isProposalReviewRefusal(code)
    ? PROPOSAL_REVIEW_REFUSAL_NOTICE[code]
    : null;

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

type CanManageSkillOptions = {
  scope: "team" | "private";
  /** Owner of a private skill; null for team skills. */
  ownerUserId: string | null;
  /** The signed-in user's role in the active organization, once loaded. */
  memberRole: string | undefined;
  userId: string;
};

/**
 * Who may edit a skill directly and decide proposals on it. Mirrors the API's
 * `canManageSkill`: an org admin or owner for a team skill, the owner for a
 * private one. The server enforces the same rule; this only decides which
 * affordances are worth rendering.
 */
export const canManageSkill = ({
  scope,
  ownerUserId,
  memberRole,
  userId,
}: CanManageSkillOptions): boolean => {
  switch (scope) {
    case "team":
      return hasOrganizationManagementAccess(memberRole);
    case "private":
      return ownerUserId === userId;
    default: {
      scope satisfies never;
      return panic(`Unhandled scope: ${String(scope)}`);
    }
  }
};

/**
 * What the signed-in user may change on a skill: its content and settings, only
 * whether it is enabled (a bundled skill they manage), or nothing. Mirrors the
 * API, which pairs the manager check with a refusal to edit bundled content.
 */
export type SkillEditAccess = "content" | "enablement" | "none";

type SkillEditAccessOptions = CanManageSkillOptions & {
  origin: SkillResourceOrigin;
};

export const skillEditAccess = ({
  origin,
  ...manageOptions
}: SkillEditAccessOptions): SkillEditAccess => {
  if (!canManageSkill(manageOptions)) {
    return "none";
  }
  return isProposableOrigin(origin) ? "content" : "enablement";
};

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
