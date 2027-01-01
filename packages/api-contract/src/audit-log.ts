export const AUDIT_ACTION = {
  MCP_WEB_HANDOFF_CONFIRMATION_SHOWN: "mcp_web_handoff.confirmation_shown",
  MCP_WEB_HANDOFF_ISSUED: "mcp_web_handoff.issued",
  MCP_WEB_HANDOFF_REDEEMED: "mcp_web_handoff.redeemed",
  MCP_WEB_HANDOFF_REFUSED: "mcp_web_handoff.refused",
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  DOWNLOAD: "download",
  EXECUTE: "execute",
  ACCESS: "access",
  CANCEL: "cancel",
  REVIEW: "review",
  SYNTHETIC_SESSION_MINTED: "synthetic.session_minted",
  LEGAL_HOLD_PLACED: "legal_hold.placed",
  LEGAL_HOLD_RELEASED: "legal_hold.released",
  /** The organization's two-factor requirement refused a member. */
  TWO_FACTOR_ACCESS_REFUSED: "two_factor.access_refused",
  /** An administrator removed a member's two-factor so they can set it up again. */
  TWO_FACTOR_RESET: "two_factor.reset",
  /** An administrator trusted a Claude organization's issuer for auto-connect. */
  AUTO_CONNECT_ISSUER_TRUSTED: "auto_connect.issuer_trusted",
  /** An administrator stopped trusting an auto-connect issuer. */
  AUTO_CONNECT_ISSUER_REMOVED: "auto_connect.issuer_removed",
  /** Claude connected a member through a trusted issuer: a token was issued. */
  AUTO_CONNECT_TOKEN_ISSUED: "auto_connect.token_issued",
  /** A trusted issuer's assertion created the account of a new member. */
  AUTO_CONNECT_ACCOUNT_CREATED: "auto_connect.account_created",
  /** A trusted issuer's assertion made someone a member of the organization. */
  AUTO_CONNECT_MEMBER_ACTIVATED: "auto_connect.member_activated",
  /**
   * An administrator changed who in the organization may connect AI
   * assistants; connections it ended are counted in the entry.
   */
  AI_CLIENT_POLICY_CHANGED: "ai_client.policy_changed",
  /**
   * An administrator allowed one member to connect AI assistants, or took
   * that away; connections it ended are counted in the entry.
   */
  AI_CLIENT_MEMBER_ACCESS_CHANGED: "ai_client.member_access_changed",
  AI_CLIENT_ACCESS_REFUSED: "ai_client.access_refused",
  /**
   * A chat turn on a member's computer was refused because its harness could
   * not keep to the organization's network policy.
   */
  LOCAL_RUN_NETWORK_POLICY_REFUSED: "local_run.network_policy_refused",
} as const;

export type AuditAction = (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION];

export const AUDIT_RESOURCE_TYPE = {
  LEGAL_HOLD: "legal_hold",
  MCP_WEB_HANDOFF: "mcp_web_handoff",
  SERVICE_OAUTH_CLIENT: "service_oauth_client",
  LEGAL_RESOLVE: "legal_resolve",
  AUDIT_LOG: "audit_log",
  AGENT_SKILL: "agent_skill",
  AGENT_SKILL_COMMENT: "agent_skill_comment",
  AGENT_SKILL_PROPOSAL: "agent_skill_proposal",
  AI_MEMORY: "ai_memory",
  ANNOUNCEMENT: "announcement",
  BILLING_CODE: "billing_code",
  CASE_LAW_MATTER_LINK: "case_law_matter_link",
  LEGISLATION_MATTER_LINK: "legislation_matter_link",
  CASE_LAW_DECISION_ANNOTATION: "case_law_decision_annotation",
  CASE_LAW_READER_ANSWER: "case_law_reader_answer",
  CASE_LAW_RESEARCH_COLUMN: "case_law_research_column",
  CHAT_FILE: "chat_file",
  CHAT_MESSAGE: "chat_message",
  CHAT_THREAD: "chat_thread",
  DATA_EXPORT: "data_export",
  CHAT_TOOL_EXECUTION: "chat_tool_execution",
  CHAT_TOOL_GRANT: "chat_tool_grant",
  /** What a member lets an agent on their computer do without asking. */
  CHAT_AGENT_PERMISSION: "chat_agent_permission",
  /** A standing approval for chat's browser actions on one website. */
  CHAT_BROWSER_SITE_GRANT: "chat_browser_site_grant",
  /** A research note the agent keeps about one website's mechanics. */
  CHAT_BROWSER_SITE_NOTE: "chat_browser_site_note",
  /** The member's OK for chat turns to work in a folder linked on a computer. */
  CHAT_LOCAL_FOLDER_APPROVAL: "chat_local_folder_approval",
  CLAUSE: "clause",
  CLAUSE_CATEGORY: "clause_category",
  CLAUSE_TEMPLATE_LINK: "clause_template_link",
  CLAUSE_VARIANT: "clause_variant",
  LIBRARY_WORK: "library_work",
  LIBRARY_EDITION: "library_edition",
  CONFLICT_CHECK: "conflict_check",
  CONTACT: "contact",
  CONTACT_DIRECTORY: "contact_directory",
  CORRESPONDENCE: "correspondence",
  DOCUMENT_ANNOTATION: "document_annotation",
  DOCUMENT_TYPE: "document_type",
  USAGE_ALLOCATION: "usage_allocation",
  USAGE_ENTITLEMENT: "usage_entitlement",
  USAGE_EVENT: "usage_event",
  USAGE_PROVIDER_EVENT: "usage_provider_event",
  DESKTOP_EDIT_SESSION: "desktop_edit_session",
  BILINGUAL_TRANSLATION_RUN: "bilingual_translation_run",
  DOCUMENT_TRANSLATION_RUN: "document_translation_run",
  DOCUMENT_REVIEW_RUN: "document_review_run",
  ENTITY: "entity",
  ENTITY_VERSION: "entity_version",
  EXPENSE: "expense",
  FEEDBACK_REPORT: "feedback_report",
  FIELD: "field",
  FILE_COMPARISON: "file_comparison",
  FLOW_DEFINITION: "flow_definition",
  FLOW_RUN: "flow_run",
  FOLIO_COLLAB_ROOM: "folio_collab_room",
  SIGNAL: "signal",
  INVOICE: "invoice",
  PERSONAL_API_KEY: "personal_api_key",
  MACHINE_API_KEY: "machine_api_key",
  LEGAL_LIST: "legal_list",
  LEGAL_LIST_GENERATION: "legal_list_generation",
  LEGAL_LIST_ITEM: "legal_list_item",
  LEGAL_LIST_VERIFICATION: "legal_list_verification",
  MCP_CONNECTION: "mcp_connection",
  MCP_GATEWAY_TOOL: "mcp_gateway_tool",
  ORGANIZATION_ACCESS_STATE: "organization_access_state",
  ORGANIZATION_SETTINGS: "organization_settings",
  OUTBOUND_ACTION: "outbound_action",
  PDF_SIGNING_SESSION: "pdf_signing_session",
  PLAYBOOK: "playbook",
  PROPERTY: "property",
  RATE_ENTRY: "rate_entry",
  REPORT_EXPORT: "report_export",
  RATE_TABLE: "rate_table",
  SAVED_SEARCH: "saved_search",
  SEARCH_HISTORY: "search_history",
  LIBRARY_USAGE: "library_usage",
  SELLER_PROFILE: "seller_profile",
  SETTLEMENT_ACCOUNT: "settlement_account",
  SAVED_TIME_NARRATIVE: "saved_time_narrative",
  VAT_RATE: "vat_rate",
  NUMBER_SERIES: "number_series",
  SKILL_BLIND_TEST: "skill_blind_test",
  STATUTE_ANNOTATION: "statute_annotation",
  STYLE_SET: "style_set",
  TEMPLATE: "template",
  TEMPLATE_LOOKUP_FORMAT: "template_lookup_format",
  TIME_ENTRY: "time_entry",
  TIME_DAILY_TARGET: "time_daily_target",
  TIME_TIMER: "time_timer",
  USER_FILE: "user_file",
  VIEW: "view",
  VIEW_TEMPLATE: "view_template",
  WORKSPACE: "workspace",
  WORKSPACE_CONTACT: "workspace_contact",
  WORKSPACE_MEMBER: "workspace_member",
  WORK_OBLIGATION: "work_obligation",
} as const;

export type AuditResourceType =
  (typeof AUDIT_RESOURCE_TYPE)[keyof typeof AUDIT_RESOURCE_TYPE];

export type AuditResourceKind = AuditResourceType;

/**
 * Kinds with a canonical user-facing name. Only these can read as "not
 * available": every other kind has no name to lose, so its label alone
 * identifies it.
 */
export const AUDIT_NAMED_RESOURCE_KINDS = [
  AUDIT_RESOURCE_TYPE.CONTACT,
  AUDIT_RESOURCE_TYPE.ENTITY,
  AUDIT_RESOURCE_TYPE.INVOICE,
  AUDIT_RESOURCE_TYPE.TEMPLATE,
  AUDIT_RESOURCE_TYPE.USER_FILE,
  AUDIT_RESOURCE_TYPE.WORKSPACE,
] as const;

export type AuditNamedResourceKind =
  (typeof AUDIT_NAMED_RESOURCE_KINDS)[number];

export const isAuditNamedResourceKind = (
  kind: string,
): kind is AuditNamedResourceKind =>
  AUDIT_NAMED_RESOURCE_KINDS.some((named) => named === kind);

export type AuditResource =
  | {
      kind: Exclude<AuditResourceKind, "workspace">;
      id: string;
      name: string | null;
      available: boolean;
    }
  | {
      kind: "workspace";
      id: string;
      name: string | null;
      color: string | null;
      available: boolean;
    }
  | {
      kind: "unknown";
      rawKind: string;
      id: string;
      name: null;
      available: false;
    };

/** What happened to a list item, as its audit records name it. */
export const LEGAL_LIST_ITEM_OPERATION = {
  commentAdded: "comment_added",
  factDetailsSet: "fact_details_set",
  itemUpdated: "list_item_updated",
  occurredOnSet: "occurred_on_set",
  reviewRecorded: "review_recorded",
  sampleFactCreated: "sample_case_fact_created",
  sourceAdded: "source_added",
  sourceVerificationChanged: "source_verification_changed",
} as const;

export type LegalListItemOperation =
  (typeof LEGAL_LIST_ITEM_OPERATION)[keyof typeof LEGAL_LIST_ITEM_OPERATION];

export const AUDIT_CHANGES_STATUS = {
  visible: "visible",
  featureUnavailable: "feature_unavailable",
  unrecognizedResource: "unrecognized_resource",
} as const;

/**
 * Who performed the audited change. People covers members and the agents
 * acting for them; automations are the background services that write under a
 * `system:` actor.
 */
export const AUDIT_PERFORMER_FILTER = {
  people: "people",
  automations: "automations",
} as const;

export type AuditPerformerFilter =
  (typeof AUDIT_PERFORMER_FILTER)[keyof typeof AUDIT_PERFORMER_FILTER];
