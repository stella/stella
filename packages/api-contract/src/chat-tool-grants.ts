import type { ApprovalRequiredBuiltInChatToolName } from "./chat-tool-policy";
import { MCP_CHAT_TOOL_GRANT_POLICIES } from "./mcp-chat-tool-policy.gen";

/**
 * Whether an approval-gated chat tool may be covered by a stored approval
 * grant. The API enforces this when it stores a grant and when it decides
 * which calls skip the approval prompt; the web app reads the same map to
 * decide which grant buttons to offer.
 */
export const CHAT_TOOL_GRANT_POLICY_KIND = {
  /** May be covered by an "allow in conversation" or "always allow" grant. */
  grantable: "grantable",
  /** Approved or denied per call; never covered by a stored grant. */
  approveOnce: "approve-once",
  /**
   * Never covered by a stored grant, like `approveOnce`. The client-executed
   * `use-browser` tool is answered instead by the shared browser gate
   * (`browser-step-gate.ts`), which the user's own browser applies before
   * running a command: the chat's permission level, and per-website
   * approvals (`browser-site-grants`), which the API stores but never
   * applies to its approval gate.
   */
  neverAuto: "never-auto",
} as const;

export type ChatToolGrantPolicy =
  (typeof CHAT_TOOL_GRANT_POLICY_KIND)[keyof typeof CHAT_TOOL_GRANT_POLICY_KIND];

type GeneratedMcpGrantToolName = keyof typeof MCP_CHAT_TOOL_GRANT_POLICIES;
type ManualGrantToolName = Exclude<
  ApprovalRequiredBuiltInChatToolName,
  GeneratedMcpGrantToolName
>;

/** Grant policy for approval-gated built-in tools that do not project from MCP. */
const MANUAL_CHAT_TOOL_GRANT_POLICY = {
  calendar_list_events: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  calendar_free_busy: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  add_comment: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  boe_find_related_laws: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  boe_get_law: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  boe_get_law_block: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  boe_get_law_structure: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  boe_search_legislation: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  borme_get_summary: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  business_registry_lookup: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  list_business_registry_filings: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  read_business_registry_filing: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  counterparty_check: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  "create-current-skill-resource": CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  create_matter_document: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  fetch_url: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  fill_template: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  lookup_court_proceeding: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  normattiva_get_act: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  normattiva_list_act_types: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  normattiva_search_legislation: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  reply_comment: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  resolve_comment: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  // A large package is saved over many calls; a grant spares a prompt per
  // batch. A new skill is saved disabled either way.
  save_skill_package: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  "search-all-past-chats": CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  use_connector_secret: CHAT_TOOL_GRANT_POLICY_KIND.approveOnce,
  // Only the server-executed apply variant ever requests approval; it writes
  // a new document version, so each call is approved on its own.
  suggest_changes: CHAT_TOOL_GRANT_POLICY_KIND.approveOnce,
  "update-current-skill-body": CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  "update-current-skill-resource": CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  "update-entity-fields": CHAT_TOOL_GRANT_POLICY_KIND.grantable,
  // Every browser command is answered by the shared browser gate described
  // on `neverAuto`, never by a stored tool grant.
  "use-browser": CHAT_TOOL_GRANT_POLICY_KIND.neverAuto,
  web_search: CHAT_TOOL_GRANT_POLICY_KIND.grantable,
} as const satisfies Record<ManualGrantToolName, ChatToolGrantPolicy>;

/**
 * Total grant policy over every approval-gated built-in tool: MCP-projected
 * writes come from the registry-generated map, the rest from the manual map.
 */
const CHAT_TOOL_GRANT_POLICY = {
  ...MANUAL_CHAT_TOOL_GRANT_POLICY,
  ...MCP_CHAT_TOOL_GRANT_POLICIES,
} as const satisfies Record<
  ApprovalRequiredBuiltInChatToolName,
  ChatToolGrantPolicy
>;

/** The built-in tools a stored grant may cover, each by its own name. */
export type GrantableBuiltInChatToolName = {
  [
    Name in keyof typeof CHAT_TOOL_GRANT_POLICY
  ]: (typeof CHAT_TOOL_GRANT_POLICY)[Name] extends typeof CHAT_TOOL_GRANT_POLICY_KIND.grantable
    ? Name
    : never;
}[keyof typeof CHAT_TOOL_GRANT_POLICY];

/** Name prefix of tools served by an installed external MCP connector. */
const EXTERNAL_MCP_TOOL_NAME_PREFIX = "mcp__";

/** Approval-gated built-in tools: exactly the names the grant policy covers. */
export const isApprovalGatedBuiltInChatTool = (
  toolName: string,
): toolName is ApprovalRequiredBuiltInChatToolName =>
  Object.hasOwn(CHAT_TOOL_GRANT_POLICY, toolName);

/**
 * Built-in tools follow their entry. External connector tools (the `mcp__`
 * namespace) are grantable, covered through their connector. Any other name
 * has no standing approval: it asks on every call.
 */
export const getChatToolGrantPolicy = (
  toolName: string,
): ChatToolGrantPolicy => {
  if (isApprovalGatedBuiltInChatTool(toolName)) {
    return CHAT_TOOL_GRANT_POLICY[toolName];
  }
  return toolName.startsWith(EXTERNAL_MCP_TOOL_NAME_PREFIX)
    ? CHAT_TOOL_GRANT_POLICY_KIND.grantable
    : CHAT_TOOL_GRANT_POLICY_KIND.approveOnce;
};

export const isGrantableChatTool = (toolName: string): boolean =>
  getChatToolGrantPolicy(toolName) === CHAT_TOOL_GRANT_POLICY_KIND.grantable;

/**
 * The installed connector an external tool (`mcp__<connector>__<tool>`)
 * belongs to, or `null` for any other name. A grant on such a tool covers
 * every tool of that connector.
 */
export const externalMcpConnectorSlugOf = (toolName: string): string | null => {
  if (!toolName.startsWith(EXTERNAL_MCP_TOOL_NAME_PREFIX)) {
    return null;
  }
  const parts = toolName.split("__");
  return parts.length >= 3 ? (parts.at(1) ?? null) : null;
};

/**
 * Whether a grant stored for `grantedToolName` also answers an approval of
 * `toolName`: the same tool, or another tool of the same external connector.
 */
export const isChatToolCoveredByGrantOn = (
  grantedToolName: string,
  toolName: string,
): boolean => {
  if (grantedToolName === toolName) {
    return true;
  }
  const connector = externalMcpConnectorSlugOf(toolName);
  return (
    connector !== null &&
    connector === externalMcpConnectorSlugOf(grantedToolName)
  );
};

/**
 * What a grant stored on a connected service's tool would cover of that
 * service: nothing, so the tool asks on every call; the tools the service
 * itself describes as reading; or all of them.
 */
export const CONNECTOR_GRANT_COVERAGES = [
  "nothing",
  "reading",
  "everything",
] as const;
export type ConnectorGrantCoverage = (typeof CONNECTOR_GRANT_COVERAGES)[number];

/**
 * How long a stored grant applies: the one conversation it was given in, or
 * every conversation of the user in the organization.
 */
export const CHAT_TOOL_GRANT_SCOPES = ["conversation", "always"] as const;
export type ChatToolGrantScope = (typeof CHAT_TOOL_GRANT_SCOPES)[number];

/**
 * What a stored grant covers. An external MCP grant covers every tool of one
 * installed connector; the API resolves the connector from the tool name, so
 * a client never names the subject itself.
 */
export type ChatToolGrantSubject =
  | { type: "tool"; toolName: string }
  | { type: "mcp-connector"; connectorId: string };

export type ChatToolGrant = {
  id: string;
  scope: ChatToolGrantScope;
  subject: ChatToolGrantSubject;
};
