import * as v from "valibot";

/**
 * Who in an organization may connect an AI assistant to the organization's
 * data: Claude, ChatGPT, Claude Code, Codex, the stella CLI, any other app
 * that connects over MCP or OAuth, and API keys used against the MCP server.
 * stella's own apps are not AI assistants here: the web, desktop, phone and
 * Outlook apps keep working for every member.
 *
 * - `all_members`: every member may connect one (the default, and every
 *   organization without a stored policy);
 * - `allowed_members`: owners, admins and the members an owner or admin
 *   allowed. Everyone else is refused when they try to connect one, and an
 *   assistant they connected before stops working.
 */
export const ORGANIZATION_AI_CLIENT_ACCESS_MODES = [
  "all_members",
  "allowed_members",
] as const;
export type OrganizationAiClientAccessMode =
  (typeof ORGANIZATION_AI_CLIENT_ACCESS_MODES)[number];

/** An organization without a stored policy lets every member connect one. */
export const DEFAULT_ORGANIZATION_AI_CLIENT_ACCESS_MODE =
  "all_members" satisfies OrganizationAiClientAccessMode;

/**
 * The error code a refused AI assistant receives: at consent, at the token
 * endpoint, and on every MCP request. Only this organization refuses; the
 * member's own sign-in and other organizations are unaffected.
 */
export const AI_CLIENT_ACCESS_NOT_ALLOWED_CODE = "ai_client_access_not_allowed";

/** What a refused member is told to do next, wherever the refusal reaches them. */
export const AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE =
  "Your organization lets only selected members connect AI assistants to its data. Ask an owner or admin of the organization to allow you under Settings, Organization, Members in stella, then connect again.";

/**
 * How the organization's policy applies to one member:
 *
 * - `not_restricted`: the organization lets every member connect one;
 * - `role_allowed`: owners and admins are always allowed, so no one can
 *   lock the organization's administrators out;
 * - `member_allowed`: an owner or admin allowed this member;
 * - `not_allowed`: the member may not connect one.
 */
export const AI_CLIENT_ACCESS_STATUS = {
  notRestricted: "not_restricted",
  roleAllowed: "role_allowed",
  memberAllowed: "member_allowed",
  notAllowed: "not_allowed",
} as const;
export type AiClientAccessStatus =
  (typeof AI_CLIENT_ACCESS_STATUS)[keyof typeof AI_CLIENT_ACCESS_STATUS];

/** Refusals of the settings writes, for clients and agents to branch on. */
export const AI_CLIENT_SETTINGS_REFUSAL_CODE = {
  /** The member is not in this organization. */
  memberNotFound: "ai_client_access_member_not_found",
  /**
   * The administrator no longer holds the permission the change needs: their
   * role changed while the request was on its way.
   */
  actorNotPermitted: "ai_client_access_actor_not_permitted",
} as const;
export type AiClientSettingsRefusalCode =
  (typeof AI_CLIENT_SETTINGS_REFUSAL_CODE)[keyof typeof AI_CLIENT_SETTINGS_REFUSAL_CODE];

export const updateOrganizationAiClientPolicyBodySchema =
  /* @__PURE__ */ v.strictObject({
    mode: v.picklist(ORGANIZATION_AI_CLIENT_ACCESS_MODES),
  });
export type UpdateOrganizationAiClientPolicyBody = v.InferOutput<
  typeof updateOrganizationAiClientPolicyBodySchema
>;

export const memberAiClientAccessParamsSchema = /* @__PURE__ */ v.strictObject({
  // Member ids are 32 to 36 characters; the bound keeps the worst-case
  // encoded path within the edge's limit.
  memberId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});

export const updateMemberAiClientAccessBodySchema =
  /* @__PURE__ */ v.strictObject({ allowed: v.boolean() });
export type UpdateMemberAiClientAccessBody = v.InferOutput<
  typeof updateMemberAiClientAccessBodySchema
>;
