import { MCP_CHAT_TOOL_POLICY_KINDS } from "./mcp-chat-tool-policy.gen";

export const CHAT_TOOL_POLICY_KIND = {
  external: "external",
  internal: "internal",
  mutation: "mutation",
  publicOfficial: "public_official",
  publicUnofficial: "public_unofficial",
  /** Reads the user's own data beyond the chat's current scope. */
  scopeExpansion: "scope_expansion",
} as const;

export type ChatToolPolicyKind =
  (typeof CHAT_TOOL_POLICY_KIND)[keyof typeof CHAT_TOOL_POLICY_KIND];

export const CHAT_TOOL_POLICY_REQUIRES_APPROVAL = {
  external: true,
  internal: false,
  mutation: true,
  public_official: true,
  public_unofficial: true,
  scope_expansion: true,
} as const satisfies Record<ChatToolPolicyKind, boolean>;

/** Approval-gated kinds derived from the same map the API consumes at runtime. */
export type NeedsApprovalPolicyKind = {
  [
    TKind in ChatToolPolicyKind
  ]: (typeof CHAT_TOOL_POLICY_REQUIRES_APPROVAL)[TKind] extends true
    ? TKind
    : never;
}[ChatToolPolicyKind];

export const BUILT_IN_CHAT_TOOL_POLICY_KINDS = {
  calendar_list_events: CHAT_TOOL_POLICY_KIND.scopeExpansion,
  calendar_free_busy: CHAT_TOOL_POLICY_KIND.scopeExpansion,
  "ask-user": CHAT_TOOL_POLICY_KIND.internal,
  request_secret: CHAT_TOOL_POLICY_KIND.internal,
  // Asks the user to connect a connector; the card runs the ordinary connect
  // flow and the server confirms the connection before answering.
  connect_connector: CHAT_TOOL_POLICY_KIND.internal,
  list_connectable_connectors: CHAT_TOOL_POLICY_KIND.internal,
  use_connector_secret: CHAT_TOOL_POLICY_KIND.external,
  // Chat-only presentation: its private attachment belongs to this chat turn.
  show_visual: CHAT_TOOL_POLICY_KIND.internal,
  // Chat-only presentation of a read this turn already ran; it reads nothing.
  show_app: CHAT_TOOL_POLICY_KIND.internal,
  boe_find_related_laws: CHAT_TOOL_POLICY_KIND.publicOfficial,
  boe_get_law: CHAT_TOOL_POLICY_KIND.publicOfficial,
  boe_get_law_block: CHAT_TOOL_POLICY_KIND.publicOfficial,
  boe_get_law_structure: CHAT_TOOL_POLICY_KIND.publicOfficial,
  boe_search_legislation: CHAT_TOOL_POLICY_KIND.external,
  borme_get_summary: CHAT_TOOL_POLICY_KIND.publicOfficial,
  business_registry_lookup: CHAT_TOOL_POLICY_KIND.publicOfficial,
  list_business_registry_filings: CHAT_TOOL_POLICY_KIND.publicOfficial,
  read_business_registry_filing: CHAT_TOOL_POLICY_KIND.publicOfficial,
  counterparty_check: CHAT_TOOL_POLICY_KIND.publicOfficial,
  // Server-executed read-only reviews resolve only resources already
  // authorized for the caller, so they do not need per-call approval.
  review_folder_consistency: CHAT_TOOL_POLICY_KIND.internal,
  "create-document": CHAT_TOOL_POLICY_KIND.internal,
  "create-current-skill-resource": CHAT_TOOL_POLICY_KIND.mutation,
  // Creates a new entity and writes its rendered DOCX through the API's S3 +
  // database path, so each call requires explicit mutation approval.
  create_matter_document: CHAT_TOOL_POLICY_KIND.mutation,
  describe_template: CHAT_TOOL_POLICY_KIND.internal,
  // Discovery and the hardened sandbox runner expose only authorization-bound
  // read projections; neither performs a mutation itself.
  discover_tools: CHAT_TOOL_POLICY_KIND.internal,
  execute_typescript: CHAT_TOOL_POLICY_KIND.internal,
  "expand-chat-history": CHAT_TOOL_POLICY_KIND.internal,
  // Availability is separately deployment/thread gated. Calls still receive
  // free text or URLs, so they use the external-service approval policy.
  fetch_url: CHAT_TOOL_POLICY_KIND.external,
  find_text: CHAT_TOOL_POLICY_KIND.internal,
  // Folio editor reads inspect the authorized live document without mutation.
  get_document_outline: CHAT_TOOL_POLICY_KIND.internal,
  list_stories: CHAT_TOOL_POLICY_KIND.internal,
  read_changes: CHAT_TOOL_POLICY_KIND.internal,
  read_comments: CHAT_TOOL_POLICY_KIND.internal,
  read_template: CHAT_TOOL_POLICY_KIND.internal,
  read_document: CHAT_TOOL_POLICY_KIND.internal,
  read_section: CHAT_TOOL_POLICY_KIND.internal,
  read_story: CHAT_TOOL_POLICY_KIND.internal,
  show_in_document: CHAT_TOOL_POLICY_KIND.internal,
  // The one DOCX mutation tool. In automatic apply mode the API executes it
  // headlessly and writes a new entity version, so each call requires
  // mutation approval. The manual registration is client-executed and
  // queue-only (the bridge parks operations for per-suggestion review and
  // never writes); the API relaxes that registration to `internal` because
  // the Accept click is the meaningful human gate there.
  suggest_changes: CHAT_TOOL_POLICY_KIND.mutation,
  // Folio comment operations write tracked comments, replies, or resolutions;
  // the client executes each only after per-call approval.
  add_comment: CHAT_TOOL_POLICY_KIND.mutation,
  reply_comment: CHAT_TOOL_POLICY_KIND.mutation,
  resolve_comment: CHAT_TOOL_POLICY_KIND.mutation,
  // Template fill writes through a hand-written chat tool rather than a
  // registry projection, but remains approval-gated like every other write.
  fill_template: CHAT_TOOL_POLICY_KIND.mutation,
  lookup_court_proceeding: CHAT_TOOL_POLICY_KIND.publicOfficial,
  normattiva_get_act: CHAT_TOOL_POLICY_KIND.publicOfficial,
  normattiva_list_act_types: CHAT_TOOL_POLICY_KIND.publicOfficial,
  normattiva_search_legislation: CHAT_TOOL_POLICY_KIND.external,
  list_templates: CHAT_TOOL_POLICY_KIND.internal,
  "load-skill": CHAT_TOOL_POLICY_KIND.internal,
  "read-skill-resource": CHAT_TOOL_POLICY_KIND.internal,
  remember: CHAT_TOOL_POLICY_KIND.mutation,
  // Writes a skill package into the user's library: one approved call per
  // batch of files.
  save_skill_package: CHAT_TOOL_POLICY_KIND.mutation,
  "search-chat-history": CHAT_TOOL_POLICY_KIND.internal,
  "search-memory": CHAT_TOOL_POLICY_KIND.internal,
  // The organization's own books, which every member may read.
  search_library: CHAT_TOOL_POLICY_KIND.internal,
  read_library_section: CHAT_TOOL_POLICY_KIND.internal,
  "search-past-chats": CHAT_TOOL_POLICY_KIND.internal,
  // Crosses from this chat's matters into every chat the user has, so the
  // user approves each widening.
  "search-all-past-chats": CHAT_TOOL_POLICY_KIND.scopeExpansion,
  suggest_template_fields: CHAT_TOOL_POLICY_KIND.internal,
  "update-current-skill-body": CHAT_TOOL_POLICY_KIND.mutation,
  "update-current-skill-resource": CHAT_TOOL_POLICY_KIND.mutation,
  "update-entity-fields": CHAT_TOOL_POLICY_KIND.mutation,
  // The build chat's own working record, beside which its author sits; saving
  // the skill itself is a separate, approved call.
  skill_build: CHAT_TOOL_POLICY_KIND.internal,
  // Checks a package in memory, or a skill the caller may edit; writes nothing.
  validate_skill_package: CHAT_TOOL_POLICY_KIND.internal,
  // Client-executed Chrome control. Each command reaches a signed-in website
  // with model-authored input, so it uses the external-service policy and
  // stays on per-call approval in the UI grant policy; only page reads may
  // run unasked, after the user opts in for the tab session.
  "use-browser": CHAT_TOOL_POLICY_KIND.external,
  // The member's own notes about how a website works, beside the browser
  // tool. The API refuses to keep anything else in them (personal data,
  // credentials, one search's address), the member reviews and removes them
  // in Settings, and they never approve a browser step, so reading and
  // keeping them current runs without asking.
  read_site_notes: CHAT_TOOL_POLICY_KIND.internal,
  save_site_notes: CHAT_TOOL_POLICY_KIND.internal,
  web_search: CHAT_TOOL_POLICY_KIND.external,
  // Delegation runs without asking: a subagent executes only tools that need
  // no approval, and every approval-gated call it makes becomes a
  // non-executing proposal that returns to the top-level loop for per-write
  // approval.
  spawn_subagents: CHAT_TOOL_POLICY_KIND.internal,
  ...MCP_CHAT_TOOL_POLICY_KINDS,
} as const satisfies Record<string, ChatToolPolicyKind>;

export type BuiltInChatToolPolicyKindByName =
  typeof BUILT_IN_CHAT_TOOL_POLICY_KINDS;

export type ApprovalRequiredBuiltInChatToolName = {
  [
    TName in keyof BuiltInChatToolPolicyKindByName
  ]: BuiltInChatToolPolicyKindByName[TName] extends NeedsApprovalPolicyKind
    ? TName
    : never;
}[keyof BuiltInChatToolPolicyKindByName];
