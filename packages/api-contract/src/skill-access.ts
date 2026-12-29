/** Why a change of who has access to a skill was refused. */
export const SKILL_ACCESS_ERROR = {
  /** The skill, or the person or group the grant names, is not there. */
  notFound: "skill_access_not_found",
  /** The caller does not administer the skill, or all skills. */
  forbidden: "skill_access_forbidden",
  /** A private skill has no grants. */
  privateSkill: "skill_access_private_skill",
  /** The member would take away the last grant that administers the skill. */
  lastAdmin: "skill_access_last_admin",
  pendingDraft: "skill_access_pending_draft",
  reviewRequired: "skill_access_review_required",
  /** Everyone reads the skill's file as a billing guideline. */
  billingGuideline: "skill_access_billing_guideline",
  invalidCursor: "skill_access_invalid_cursor",
} as const;

export type SkillAccessError =
  (typeof SKILL_ACCESS_ERROR)[keyof typeof SKILL_ACCESS_ERROR];

/** A billing guideline has to come from a skill the whole organization has. */
export const BILLING_GUIDELINE_RESTRICTED_SKILL_CODE =
  "billing_guideline_restricted_skill";

type Level = "view" | "edit" | "admin";

/** A reduction gives no one new access to files. The server verifies each
 * previous grant under the skill lock before committing any changes. */
export const reducesSkillAccess = ({
  previous,
  tier,
}: {
  previous: Level | null;
  tier: Level | null;
}) =>
  previous !== null &&
  (tier === null ||
    (previous === "admin" && (tier === "edit" || tier === "view")) ||
    (previous === "edit" && tier === "view"));
