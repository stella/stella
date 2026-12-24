import type {
  ChatProjectableToolName,
  READ_TOOL_REF_FIELD_MAP,
  RegistryReadToolName,
} from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { ThirdPartyOutboundReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";

type ChatProjectableReadToolName = ChatProjectableToolName<
  typeof READ_TOOL_REF_FIELD_MAP
>;

const CHAT_READ_SCRIPT_POLICIES = ["script", "direct-only"] as const;

type ChatReadScriptPolicy = (typeof CHAT_READ_SCRIPT_POLICIES)[number];

/**
 * A script runs without outbound approval and holds no third-party outbound
 * permit, so a read whose handler needs one is `direct-only`: the policy map
 * fails to compile when it marks one `script`.
 */
type ChatReadScriptPolicyMap = Record<
  Exclude<ChatProjectableReadToolName, ThirdPartyOutboundReadToolName>,
  ChatReadScriptPolicy
> &
  Record<
    Extract<ChatProjectableReadToolName, ThirdPartyOutboundReadToolName>,
    "direct-only"
  >;

/**
 * How each chat-projectable read is offered. `script` reads are script
 * functions inside `execute_typescript`; `direct-only` reads are offered only
 * as their direct tool. The map is total, so every projectable read declares
 * one.
 */
export const CHAT_READ_SCRIPT_POLICY = {
  list_matters: "script",
  list_contacts: "script",
  search_across_matters: "script",
  read_content_across_matters: "script",
  read_contact: "script",
  list_documents: "script",
  read_document: "script",
  list_properties: "script",
  list_tasks: "script",
  list_clauses: "script",
  read_document_review: "script",
  list_playbooks: "script",
  list_reader_annotations: "script",
  list_time_entries: "script",
  list_invoices: "script",
  list_templates: "script",
  read_file_delivery_text: "script",
  reformat_into_template_download: "script",
  get_usage: "script",
  search_case_law: "script",
  resolve_case_law_decision: "script",
  verify_quote: "script",
  case_law_coverage: "script",
  read_case_law_decision: "script",
  read_case_law_citations: "script",
  search_legislation: "script",
  resolve_law_citation: "script",
  read_statute: "script",
  read_statute_provisions: "script",
  read_provision_history: "script",
  search_guidance: "script",
  read_guidance: "script",
  search_boe_legislation: "direct-only",
  lookup_business_registry: "direct-only",
  // Its results are the memories the answer shows as chips, which read a
  // call of its own.
  search_memory: "direct-only",
  // Book text is quoted with its page, one section at a time, from calls the
  // answer's steps show by name.
  search_library: "direct-only",
  read_library_section: "direct-only",
} as const satisfies ChatReadScriptPolicyMap;

type DirectOnlyChatReadToolName = {
  [
    TName in keyof typeof CHAT_READ_SCRIPT_POLICY
  ]: (typeof CHAT_READ_SCRIPT_POLICY)[TName] extends "direct-only"
    ? TName
    : never;
}[keyof typeof CHAT_READ_SCRIPT_POLICY];

/** The reads a chat script can call. */
export type ChatScriptReadToolName = Exclude<
  keyof typeof CHAT_READ_SCRIPT_POLICY,
  DirectOnlyChatReadToolName
>;

/**
 * The direct tool that offers each `direct-only` read in chat. A skill that
 * requires the read is available wherever that tool is offered. A read named
 * after itself is projected from the registry (`buildChatDirectReadTools`);
 * another name is a hand-written tool.
 */
export const DIRECT_ONLY_CHAT_READ_TOOLS = {
  search_boe_legislation: "boe_search_legislation",
  lookup_business_registry: "business_registry_lookup",
  search_memory: "search_memory",
  search_library: "search_library",
  read_library_section: "read_library_section",
} as const satisfies Record<DirectOnlyChatReadToolName, string>;

/** The `direct-only` reads whose direct tool is the registry's projection. */
export type ProjectedDirectReadToolName = {
  [
    TName in DirectOnlyChatReadToolName
  ]: (typeof DIRECT_ONLY_CHAT_READ_TOOLS)[TName] extends TName ? TName : never;
}[DirectOnlyChatReadToolName];

/** The names of `ProjectedDirectReadToolName`, for the generated chat policy. */
export const projectedDirectReadToolNames = (): readonly string[] =>
  Object.entries(DIRECT_ONLY_CHAT_READ_TOOLS).flatMap(([name, directTool]) =>
    directTool === name ? [name] : [],
  );

const CHAT_READ_SCRIPT_POLICY_BY_NAME: Readonly<
  Record<string, ChatReadScriptPolicy | undefined>
> = CHAT_READ_SCRIPT_POLICY;

/** Whether a read is offered as a script function in chat scripts. */
export const isChatScriptRead = (toolName: RegistryReadToolName): boolean =>
  CHAT_READ_SCRIPT_POLICY_BY_NAME[toolName] === "script";
