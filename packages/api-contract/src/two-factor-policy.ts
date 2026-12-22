import * as v from "valibot";

export {
  TWO_FACTOR_SETUP_REQUIRED_CODE,
  TWO_FACTOR_SETTINGS_REFUSAL_CODE,
  type TwoFactorSettingsRefusalCode,
} from "./two-factor-policy-codes";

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
