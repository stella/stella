/**
 * Dependency-free refusal codes re-exported by their domain schema modules.
 *
 * Startup error decoders import these constants directly so they do not pull
 * Valibot schemas and domain helpers into the initial client bundle.
 */

/** Why the API refused to store a website approval. */
export const BROWSER_SITE_GRANT_REFUSAL_CODE = {
  /** The user already allows `BROWSER_SITE_GRANTS_MAX` websites. */
  limitReached: "browser_site_grant_limit_reached",
  /** The address is not a plain HTTPS one, so it names no grantable site. */
  notHttps: "browser_site_grant_not_https",
} as const;

/** Why the API refused to store a standing permission for an agent. */
export const CHAT_AGENT_PERMISSION_REFUSAL_CODE = {
  /** The member already keeps `CHAT_AGENT_PERMISSIONS_MAX` of them. */
  limitReached: "chat_agent_permission_limit_reached",
  /** The organization lets no run go beyond Ask, so it would do nothing. */
  approvalsLimited: "chat_agent_permission_approvals_limited",
  /** The organization limits the network, so it would do nothing. */
  networkLimited: "chat_agent_permission_network_limited",
} as const;

export const CHAT_LOCAL_RUN_REFUSAL = {
  /** Running chat turns on a computer is not enabled for this member. */
  unavailable: "local_run_unavailable",
  /** The organization does not let a run go that far without asking. */
  approvalsAboveLimit: "local_run_approvals_above_limit",
  /**
   * The organization keeps AI off members' computers (`desktopAIActions` is
   * `off`). A run already going when it was turned off finishes.
   */
  organizationOff: "local_run_organization_off",
  /** The member's computer already runs as much AI work as it takes. */
  computerBusy: "local_run_computer_busy",
  /** A turn cannot both run in the agent sandbox and on a computer. */
  conflictingRunMode: "local_run_conflicting_run_mode",
  /**
   * The folder a member asked to allow is not one their computer lists. Only
   * the folder approval endpoint answers it.
   */
  folderUnavailable: "local_run_folder_unavailable",
} as const;
export type ChatLocalRunRefusal =
  (typeof CHAT_LOCAL_RUN_REFUSAL)[keyof typeof CHAT_LOCAL_RUN_REFUSAL];

/** Why a member may start no AI work, whatever would run it. */
export const MEMBER_AI_REFUSAL_CODE = {
  /** The organization gives AI only to members with a seat. */
  seatRequired: "ai_member_assignment_required",
  /** The organization's stored AI settings cannot be read. */
  settingsUnreadable: "ai_config_stored_unreadable",
} as const;

/** What a member lost while work they started was still going. */
export const MEMBER_ACCESS_LOST_CODE = {
  /** A matter the work reads or writes. */
  matter: "matter_access_lost",
  /** The permission their role gave them there. */
  role: "member_role_insufficient",
} as const;

/** The request's own time ended before its work was stored; nothing was. */
export const REQUEST_OUT_OF_TIME_CODE = "request_out_of_time";

/** The refusal names what still fits (`creditLimitSchema`). */
export const CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE = "credit_note_exceeds_original";

export const TIME_ENTRY_RATE_REQUIRED_CODE = "time_entry_rate_required";
/** The same refusal for a member who cannot add the missing rate. Only the
 * desktop batch answers it: that client does not know the member's role. */
export const TIME_ENTRY_RATE_ADMIN_REQUIRED_CODE =
  "time_entry_rate_admin_required";
