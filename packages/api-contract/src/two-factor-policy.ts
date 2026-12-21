import * as v from "valibot";

import { MCP_HANDOFF_STEP_UP_REQUIRED } from "./mcp-web-handoff";

/**
 * The error code a request answers with when its organization requires
 * two-factor authentication and the member has not set it up. Only that
 * organization refuses: the account stays signed in, its other
 * organizations keep working, and the client sends the person to set up
 * two-factor authentication.
 */
export const TWO_FACTOR_SETUP_REQUIRED_CODE = "two_factor_setup_required";

/** Whether an organization's members must use two-factor authentication. */
export const ORGANIZATION_TWO_FACTOR_REQUIREMENTS = [
  "optional",
  "required",
] as const;
export type OrganizationTwoFactorRequirement =
  (typeof ORGANIZATION_TWO_FACTOR_REQUIREMENTS)[number];

/** An organization without a stored policy does not require two-factor. */
export const DEFAULT_ORGANIZATION_TWO_FACTOR_REQUIREMENT =
  "optional" satisfies OrganizationTwoFactorRequirement;

/**
 * How the organization's requirement applies to one caller:
 *
 * - `not_required`: the organization does not require two-factor;
 * - `enrolled`: the account has a verified authenticator app;
 * - `sso_covered`: the organization's own identity provider signed the
 *   caller in, so the provider's sign-in stands in for this app's second
 *   factor;
 * - `auto_connect`: the caller's token came from Claude auto-connect through
 *   an issuer the organization still trusts, whose members its
 *   administrators let in without this requirement;
 * - `setup_required`: the organization requires two-factor and none of
 *   these holds; the member reaches nothing in the organization until it is
 *   set up.
 */
export const TWO_FACTOR_ACCESS_STATUS = {
  notRequired: "not_required",
  enrolled: "enrolled",
  ssoCovered: "sso_covered",
  autoConnect: "auto_connect",
  setupRequired: "setup_required",
} as const;
export type TwoFactorAccessStatus =
  (typeof TWO_FACTOR_ACCESS_STATUS)[keyof typeof TWO_FACTOR_ACCESS_STATUS];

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

export const updateOrganizationTwoFactorPolicyBodySchema =
  /* @__PURE__ */ v.strictObject({
    requirement: v.picklist(ORGANIZATION_TWO_FACTOR_REQUIREMENTS),
  });
export type UpdateOrganizationTwoFactorPolicyBody = v.InferOutput<
  typeof updateOrganizationTwoFactorPolicyBodySchema
>;

export const resetMemberTwoFactorParamsSchema = /* @__PURE__ */ v.strictObject({
  // Member ids are 32 to 36 characters; the bound keeps the worst-case
  // encoded path within the edge's limit.
  memberId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});
