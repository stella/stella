import { MCP_HANDOFF_STEP_UP_REQUIRED } from "./mcp-web-handoff-codes";

/**
 * The error code a request answers with when its organization requires
 * two-factor authentication and the member has not set it up. Only that
 * organization refuses: the account stays signed in, its other
 * organizations keep working, and the client sends the person to set up
 * two-factor authentication.
 */
export const TWO_FACTOR_SETUP_REQUIRED_CODE = "two_factor_setup_required";

/**
 * Every refusal the two-factor settings answer with, each naming its own
 * case so the page can say what happened and what to do next.
 */
export const TWO_FACTOR_SETTINGS_REFUSAL_CODE = {
  signInRequired: MCP_HANDOFF_STEP_UP_REQUIRED,
  /**
   * Changing policy or resetting a member while the administrator is neither
   * protected by two-factor nor signed in through the organization's SSO.
   */
  enablerNotCovered: "two_factor_enabler_not_covered",
  /** Resetting two-factor for a member who is not in this organization. */
  memberNotFound: "member_not_found",
  /** Resetting one's own two-factor here instead of in account security. */
  ownTwoFactorReset: "own_two_factor_reset",
  /** Resetting two-factor for a member with a higher role. */
  memberRoleOutranks: "member_role_outranks",
  /** The member also belongs to another organization. */
  memberInOtherOrganizations: "member_in_other_organizations",
  /** The member has no two-factor authentication to reset. */
  memberNotEnrolled: "member_not_enrolled",
  /**
   * The administrator no longer holds the permission the change needs: their
   * role changed while the request was on its way.
   */
  actorNotPermitted: "two_factor_actor_not_permitted",
} as const;

export type TwoFactorSettingsRefusalCode =
  (typeof TWO_FACTOR_SETTINGS_REFUSAL_CODE)[keyof typeof TWO_FACTOR_SETTINGS_REFUSAL_CODE];
