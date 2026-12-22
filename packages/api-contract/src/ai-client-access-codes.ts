/**
 * The error code a refused AI assistant receives: at consent, at the token
 * endpoint, and on every MCP request. Only this organization refuses; the
 * member's own sign-in and other organizations are unaffected.
 */
export const AI_CLIENT_ACCESS_NOT_ALLOWED_CODE = "ai_client_access_not_allowed";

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
