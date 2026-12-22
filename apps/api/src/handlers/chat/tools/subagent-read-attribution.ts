import { panic } from "better-result";

import type {
  ApprovalRequiredBuiltInChatToolName,
  BUILT_IN_CHAT_TOOL_POLICY_KINDS,
} from "@stll/api-contract/chat-tool-policy";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import type { MCP_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract/mcp-chat-tool-policy";

import type { RegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { copyChatToolPolicy } from "@/api/handlers/chat/tools/tool-policy";
import type { ChatTool } from "@/api/lib/chat/chat-tool-types";
import type { ChatReadTarget } from "@/api/lib/chat/ref-registry";

/**
 * How a subagent tool call's reads are attributed to its run. A continuation
 * replays what the run's tools showed its model, so it is checked against
 * those reads (`checkSubagentReads`); a read they cannot name makes the run
 * not continuable.
 */
export const SUBAGENT_READ_ATTRIBUTION = {
  /**
   * The documents and matters its input refs resolved to, plus those its
   * output names by ref, are everything it showed.
   */
  refs: "refs",
  /** Shows no tenant content: public law, discovery, presentation. */
  none: "none",
  /** Runs registry reads, each attributed by its own entry. */
  scriptReads: "script_reads",
  /** Shows tenant content no ref names. */
  unattributable: "unattributable",
} as const;

type SubagentReadAttribution =
  (typeof SUBAGENT_READ_ATTRIBUTION)[keyof typeof SUBAGENT_READ_ATTRIBUTION];

const { refs, none, scriptReads, unattributable } = SUBAGENT_READ_ATTRIBUTION;

/** Where a subagent run's tool calls record what they showed its model. */
export type SubagentReadSink = {
  observe: (target: ChatReadTarget) => void;
  markUnattributable: () => void;
};

/**
 * Every registry read, by how its reads are attributed. A `refs` read's
 * every tenant item carries a document or matter ref (or is its input
 * document); one whose output reaches tenant content no ref names, or names
 * contacts, templates, clauses or other items the reads check cannot verify,
 * is `unattributable`. Reads chat never projects cannot run in a subagent.
 */
export const SUBAGENT_REGISTRY_READ_ATTRIBUTION = {
  preview_case_law_results: unattributable,
  open_case_law_decision: unattributable,
  read_case_law_decision_blocks: unattributable,
  preview_cited_provision: unattributable,
  list_case_law_courts: unattributable,
  fetch: unattributable,
  search: unattributable,
  prepare_feedback: unattributable,
  read_site_notes: unattributable,
  list_matters: refs,
  list_contacts: unattributable,
  search_across_matters: refs,
  read_content_across_matters: refs,
  read_contact: unattributable,
  list_documents: refs,
  compare_documents_download: unattributable,
  read_document: refs,
  read_file_delivery_text: unattributable,
  list_properties: unattributable,
  list_tasks: refs,
  list_clauses: unattributable,
  read_document_review: refs,
  list_playbooks: unattributable,
  list_reader_annotations: unattributable,
  list_time_entries: refs,
  resolve_rate: unattributable,
  list_invoices: unattributable,
  get_usage: unattributable,
  case_law_coverage: none,
  search_case_law: none,
  resolve_case_law_decision: none,
  resolve_law_citation: none,
  verify_quote: none,
  read_case_law_decision: none,
  read_case_law_citations: none,
  search_boe_legislation: none,
  search_legislation: none,
  read_statute: none,
  read_statute_provisions: none,
  read_provision_history: none,
  search_guidance: none,
  read_guidance: none,
  lookup_business_registry: none,
  check_counterparty: unattributable,
  lookup_court_proceeding: unattributable,
  reformat_into_template_download: unattributable,
  list_templates: unattributable,
  preview_template_conditions: unattributable,
  list_audit_log: unattributable,
  list_capabilities: unattributable,
  describe_capability: unattributable,
  [MCP_CAPABILITY_EXECUTORS.read]: unattributable,
} as const satisfies Record<
  RegistryReadToolName,
  Exclude<SubagentReadAttribution, typeof scriptReads>
>;

/** The chat's own tools a subagent may run: none needs approval. */
type SubagentExecutedChatToolName = Exclude<
  keyof typeof BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  keyof typeof MCP_CHAT_TOOL_POLICY_KINDS | ApprovalRequiredBuiltInChatToolName
>;

/**
 * Every chat tool that executes inside a subagent, by how its reads are
 * attributed. Approval-gated tools only ever run there as proposals, which
 * execute nothing. A tool this map does not name (a connector's) is
 * `unattributable`.
 */
const SUBAGENT_TOOL_READ_ATTRIBUTION = {
  "ask-user": none,
  request_secret: none,
  connect_connector: none,
  list_connectable_connectors: none,
  show_visual: none,
  show_app: none,
  review_folder_consistency: unattributable,
  "create-document": none,
  describe_template: unattributable,
  discover_tools: none,
  execute_typescript: scriptReads,
  "expand-chat-history": unattributable,
  find_text: unattributable,
  get_document_outline: unattributable,
  list_stories: unattributable,
  read_changes: unattributable,
  read_comments: unattributable,
  read_document: unattributable,
  read_section: unattributable,
  read_story: unattributable,
  show_in_document: unattributable,
  list_templates: unattributable,
  read_template: unattributable,
  "load-skill": unattributable,
  "read-skill-resource": unattributable,
  "search-chat-history": unattributable,
  "search-memory": unattributable,
  search_library: unattributable,
  read_library_section: unattributable,
  "search-past-chats": unattributable,
  suggest_template_fields: unattributable,
  validate_skill_package: unattributable,
  read_site_notes: none,
  save_site_notes: none,
  skill_build: none,
  spawn_subagents: none,
} as const satisfies Record<
  SubagentExecutedChatToolName,
  Exclude<SubagentReadAttribution, typeof refs>
>;

const isAttributedChatToolName = (
  name: string,
): name is keyof typeof SUBAGENT_TOOL_READ_ATTRIBUTION =>
  Object.hasOwn(SUBAGENT_TOOL_READ_ATTRIBUTION, name);

const toolReadAttribution = (
  name: string,
): Exclude<SubagentReadAttribution, typeof refs> =>
  isAttributedChatToolName(name)
    ? SUBAGENT_TOOL_READ_ATTRIBUTION[name]
    : unattributable;

/**
 * The tool a subagent executes in place of `tool`: an unattributable one
 * marks its run not continuable when it is called, before it runs.
 */
export const attributeSubagentToolCalls = (
  tool: ChatTool,
  reads: SubagentReadSink,
): ChatTool => {
  const attribution = toolReadAttribution(tool.name);
  switch (attribution) {
    case none:
    case scriptReads:
      return tool;
    case unattributable: {
      const execute =
        tool.execute ?? panic(`Subagent tool ${tool.name} has no execute`);
      const attributed: ChatTool = {
        ...tool,
        execute: async (...call): Promise<unknown> => {
          reads.markUnattributable();
          return await execute(...call);
        },
      };
      copyChatToolPolicy(tool, attributed);
      return attributed;
    }
    default:
      attribution satisfies never;
      return panic(`Unhandled read attribution: ${String(attribution)}`);
  }
};

type RecordSubagentRegistryReadArgs = {
  toolName: RegistryReadToolName;
  /** What the answered read's input refs and output refs named. */
  targets: readonly ChatReadTarget[];
  reads: SubagentReadSink;
};

/** Record one answered registry read of a subagent's script. */
export const recordSubagentRegistryRead = ({
  toolName,
  targets,
  reads,
}: RecordSubagentRegistryReadArgs): void => {
  const attribution = SUBAGENT_REGISTRY_READ_ATTRIBUTION[toolName];
  switch (attribution) {
    case refs:
      for (const target of targets) {
        reads.observe(target);
      }
      break;
    case none:
      break;
    case unattributable:
      reads.markUnattributable();
      break;
    default:
      attribution satisfies never;
      panic(`Unhandled read attribution: ${String(attribution)}`);
  }
};
