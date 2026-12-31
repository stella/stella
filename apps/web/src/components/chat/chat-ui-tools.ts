import type { ChatClientState } from "@tanstack/ai-client";
/**
 * Re-exports chat message types from the backend (single
 * source of truth) and provides frontend-only helpers.
 */
import { panic } from "better-result";
import * as v from "valibot";

import { ACTION_ADMISSION_REFUSALS } from "@stll/api-contract/action-admission";
import {
  CREATE_DOCUMENT_TOOL_NAME,
  isBrowserResolvedChatToolCall,
  isChatPastedTextPart,
  isHarnessChatToolCall,
} from "@stll/api-contract/chat";
import { askUserInputSchema } from "@stll/api-contract/chat-ask-user";
import {
  asksForSecret,
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  type LocalRunQuestionPause,
  localRunQuestionSendWait,
} from "@stll/api-contract/chat-local-run-question";
import {
  chatLocalRunRequestsOf,
  openLocalRunRequestForMessage,
} from "@stll/api-contract/chat-local-run-request";
import type { LocalRunToolTitleKind } from "@stll/api-contract/chat-local-run-steps";
import {
  isMemberAnsweredPart,
  isTurnParkingPart,
} from "@stll/api-contract/chat-member-wait";
import { CHAT_LOCAL_RUN_STEER_TOOL } from "@stll/api-contract/chat-run-target";
import {
  CHAT_SEND_WAIT,
  CHAT_TURN_STEERING,
  type ChatSendWait,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  chatToolLabel,
  isKnownChatToolName,
  isUserInputChatToolName,
  UNKNOWN_CHAT_TOOL_LABEL,
} from "@stll/api-contract/chat-tool-activity";
import type {
  ChatToolLabel,
  RetiredChatToolName,
} from "@stll/api-contract/chat-tool-activity";
import {
  externalMcpConnectorSlugOf,
  isApprovalGatedBuiltInChatTool,
  isGrantableChatTool,
} from "@stll/api-contract/chat-tool-grants";
import { isOwnKey } from "@stll/api-contract/own-key";
import { FOLIO_AGENT_TOOL_NAMES } from "@stll/folio-agents";

import {
  withSubagentRunParts,
  withWaitingSubagentRunParts,
} from "@/components/chat/chat-subagent-parts.logic";
import type {
  ChatPartAtAnyDepth,
  SubagentChatPart,
  SubagentChildPart,
} from "@/components/chat/chat-subagent-parts.logic";
import type {
  ApprovalToolName,
  ApprovalToolPart,
  AskUserInput,
  AskUserOutput,
  BuiltInApprovalToolName,
  BuiltInChatToolCallPart,
  BuiltInChatToolName,
  ChatAnonRestoration,
  ChatAttachmentPart,
  ChatClientTools,
  ChatMessageMetadata,
  ChatPart,
  ChatToolCallPart,
  ChatUIMessage,
  ChatUIPart,
  ChatUIToolCallPart,
  HarnessChatToolCallPart,
  OpaquePersistedChatToolCallPart,
  PersistedChatMessage,
  RegisteredChatUIToolCallPart,
  RegisteredFolioAgentToolCallPart,
  SharedChatUITools,
  ToolApprovalGrant,
} from "@/components/chat/chat-ui-tools-types";
import { withLocalRunHarness } from "@/features/chat/chat-local-run-harness";
import { withLocalRunLimitResetsAt } from "@/features/chat/chat-local-run-limit";
import type { TranslationKey } from "@/i18n/types";
import type {
  ApprovalRequiredBuiltInChatToolName,
  BuiltInChatToolPolicyKindByName,
  ChatMessage,
  ChatUITools,
} from "@/lib/api-contract";
import { toAPIError } from "@/lib/errors/api";
import { withProviderDiagnostic } from "@/lib/errors/provider-diagnostic";
import type { SafeId } from "@/lib/safe-id";

const MCP_CONNECTOR_APPROVAL_GRANT_PREFIX = "mcp-connector:";

export type {
  ApprovalToolName,
  ApprovalToolPart,
  AskUserInput,
  AskUserOutput,
  ChatAnonRestoration,
  ChatAttachmentPart,
  ChatClientTools,
  ChatMessage,
  ChatMessageMetadata,
  ChatPart,
  ChatToolCallPart,
  ChatUIMessage,
  ChatUIPart,
  ChatUIToolCallPart,
  ChatUITools,
  HarnessChatToolCallPart,
  OpaquePersistedChatToolCallPart,
  PersistedChatMessage,
  RegisteredChatUIToolCallPart,
  RegisteredFolioAgentToolCallPart,
  SharedChatUITools,
  ToolApprovalGrant,
};
// Built-in tool names whose backend policy kind is `K`, derived from
// `BuiltInChatToolPolicyKindByName` (the backend's single source of truth
// for tool classification) instead of hand-listed, so a backend
// reclassification (e.g. a tool moving off `public_official`) breaks
// typecheck here rather than silently keeping stale frontend behavior.
type ToolNameWithPolicyKind<K extends string> = {
  [
    Name in keyof BuiltInChatToolPolicyKindByName
  ]: BuiltInChatToolPolicyKindByName[Name] extends K ? Name : never;
}[keyof BuiltInChatToolPolicyKindByName];
// Tools that send model-chosen arguments to a third party show them on the
// approval card, official public registries included.
type ExternalInputToolName = Extract<
  BuiltInApprovalToolName,
  ToolNameWithPolicyKind<"external" | "public_official">
>;
const TOOL_CALL_STATE_IS_RUNNING = {
  "awaiting-input": true,
  "approval-requested": false,
  "approval-responded": false,
  complete: false,
  error: false,
  "input-complete": true,
  "input-streaming": true,
} as const satisfies Record<ChatToolCallPart["state"], boolean>;
const isChatToolCallState = (
  value: string,
): value is ChatToolCallPart["state"] =>
  isOwnKey(TOOL_CALL_STATE_IS_RUNNING, value);
// folio-agents tools a DOCX surface auto-runs against its bridge with no
// approval click: the read tools, plus the queue-only registration of
// `suggest_changes` (the bridge parks operations for per-suggestion review
// and never writes). The server-executed apply registration shares the name
// but is approval-gated, so its calls never rest in the `input-complete`
// state the watcher acts on once the stream is idle. The comment MUTATION
// tools (`add_comment`, `reply_comment`, `resolve_comment`) are deliberately
// NOT here: they carry `needsApproval` and are resolved through the approval
// flow, not this auto-run watcher.
const FOLIO_AGENT_DOC_TOOL_NAMES = {
  [FOLIO_AGENT_TOOL_NAMES.findText]: true,
  [FOLIO_AGENT_TOOL_NAMES.getDocumentOutline]: true,
  [FOLIO_AGENT_TOOL_NAMES.listStories]: true,
  [FOLIO_AGENT_TOOL_NAMES.readChanges]: true,
  [FOLIO_AGENT_TOOL_NAMES.readComments]: true,
  [FOLIO_AGENT_TOOL_NAMES.readDocument]: true,
  [FOLIO_AGENT_TOOL_NAMES.readSection]: true,
  [FOLIO_AGENT_TOOL_NAMES.readStory]: true,
  [FOLIO_AGENT_TOOL_NAMES.showInDocument]: true,
  [FOLIO_AGENT_TOOL_NAMES.suggestChanges]: true,
} as const satisfies Record<string, true>;

/** The one DOCX mutation tool: queued for review in manual mode, applied and saved by the API in auto mode. */
export const SUGGEST_CHANGES_TOOL_NAME = FOLIO_AGENT_TOOL_NAMES.suggestChanges;
// Bound to the backend's tool names, so a rename there fails here instead of
// leaving the playbook queries silently stale after a chat save.
const SAVE_PLAYBOOK_TOOL_NAME = "save_playbook" satisfies BuiltInChatToolName;

const SKILL_BUILD_TOOL_NAME = "skill_build" satisfies BuiltInChatToolName;
const SAVE_SKILL_PACKAGE_TOOL_NAME =
  "save_skill_package" satisfies BuiltInChatToolName;

type SuggestChangesOutput =
  ChatUITools[typeof SUGGEST_CHANGES_TOOL_NAME]["output"];

/**
 * The server-executed apply variant's outcome. The client-executed queue
 * variant answers with folio's `{ ok, ... }` envelope instead; the two
 * registrations share the tool name, so the output type is their union.
 */
export type SuggestChangesApplyOutput = Exclude<
  SuggestChangesOutput,
  { ok: boolean }
>;

// No shared discriminator exists across the two envelopes (`ok` vs
// `success`), so membership is decided by which one is present. Accepts
// `unknown` because TanStack types a two-registration tool's streamed
// output as unknown; the approval card passes the typed union.
export const isSuggestChangesApplyOutput = (
  output: unknown,
): output is SuggestChangesApplyOutput =>
  typeof output === "object" &&
  output !== null &&
  "success" in output &&
  typeof output.success === "boolean";

/**
 * The web catalogue's key for each step title the shared activity rules
 * name (`@stll/api-contract/chat-tool-activity`). A title is
 * `chat.tool.<label>` unless the app already says it elsewhere.
 */
const SHARED_CHAT_TOOL_TITLE_KEYS = {
  list_connectable_connectors: "catalogue.filter.mcps",
  search_library: "knowledge.library.searchPlaceholder",
  show_visual: "chat.generatedView",
  "skill-edit": "common.edit",
} as const satisfies Record<
  Extract<
    ChatToolLabel,
    | "list_connectable_connectors"
    | "search_library"
    | "show_visual"
    | "skill-edit"
  >,
  TranslationKey
>;

type ChatToolTitleLabel = Exclude<
  ChatToolLabel,
  keyof typeof SHARED_CHAT_TOOL_TITLE_KEYS
>;

/** `chat.tool.<label>`, which the catalogue must hold for every other label. */
const toolTitleKey = (label: ChatToolTitleLabel) =>
  `chat.tool.${label}` as const satisfies TranslationKey;

/** The generic title ("Using tool") of a tool the chat keeps no title for. */
export const UNKNOWN_CHAT_TOOL_TITLE_KEY = toolTitleKey(
  UNKNOWN_CHAT_TOOL_LABEL,
);

const EXTERNAL_INPUT_CHAT_TOOL_NAMES = {
  boe_find_related_laws: true,
  boe_get_law: true,
  boe_get_law_block: true,
  boe_get_law_structure: true,
  boe_search_legislation: true,
  borme_get_summary: true,
  business_registry_lookup: true,
  list_business_registry_filings: true,
  read_business_registry_filing: true,
  counterparty_check: true,
  fetch_url: true,
  lookup_court_proceeding: true,
  normattiva_get_act: true,
  normattiva_list_act_types: true,
  normattiva_search_legislation: true,
  use_connector_secret: true,
  "use-browser": true,
  web_search: true,
} as const satisfies Record<ExternalInputToolName, true>;

export const isExternalMcpToolName = (
  toolName: string,
): toolName is `mcp__${string}` => toolName.startsWith("mcp__");

export const isExternalInputChatToolName = (
  toolName: ApprovalToolName,
): toolName is ExternalInputToolName =>
  isOwnKey(EXTERNAL_INPUT_CHAT_TOOL_NAMES, toolName);

export const getExternalMcpConnectorApprovalGrant = (
  connectorSlug: string,
): ToolApprovalGrant =>
  `${MCP_CONNECTOR_APPROVAL_GRANT_PREFIX}${connectorSlug}`;

export const getToolApprovalGrant = (
  toolName: ApprovalToolName,
): ToolApprovalGrant => {
  if (!isExternalMcpToolName(toolName)) {
    return toolName;
  }

  const connectorSlug = externalMcpConnectorSlugOf(toolName);
  if (!connectorSlug) {
    return toolName;
  }

  return getExternalMcpConnectorApprovalGrant(connectorSlug);
};

export const isToolApprovedByGrant = (
  grants: ReadonlySet<ToolApprovalGrant>,
  toolName: ApprovalToolName,
) => grants.has(toolName) || grants.has(getToolApprovalGrant(toolName));

// The grant policy is shared with the API, which enforces it when storing a
// grant and when deciding which calls skip the approval prompt.
export const isApprovalOnceChatToolName = (toolName: ApprovalToolName) =>
  !isGrantableChatTool(toolName);

/** Chat tools that require per-call approval instead of a persistent grant. */
export const isNonPersistentGrantChatToolName = (toolName: string): boolean =>
  !isGrantableChatTool(toolName);

/**
 * Chat tools whose approval card renders the shared registry-write summary
 * (readable key/value rows, refs shown as chat refs, long values truncated).
 * Covers the registry write projections plus `fill_template` (served by the
 * hand-written template tool). A TOTAL record over every approval-required
 * built-in tool, so a newly approval-gated tool must decide whether it
 * renders the write summary before it typechecks.
 */
const REGISTRY_WRITE_SUMMARY_TOOL_NAMES = {
  calendar_list_events: false,
  calendar_free_busy: false,
  add_comment: false,
  boe_find_related_laws: false,
  boe_get_law: false,
  boe_get_law_block: false,
  boe_get_law_structure: false,
  boe_search_legislation: false,
  borme_get_summary: false,
  business_registry_lookup: false,
  list_business_registry_filings: false,
  read_business_registry_filing: false,
  counterparty_check: false,
  "create-current-skill-resource": false,
  create_matter_document: false,
  create_reader_annotation: true,
  delete_clause: true,
  delete_contact: true,
  delete_document: true,
  delete_matter: true,
  delete_reader_annotation: true,
  delete_task: true,
  delete_time_entry: true,
  fetch_url: false,
  fill_template: true,
  lookup_court_proceeding: false,
  normattiva_get_act: false,
  normattiva_list_act_types: false,
  normattiva_search_legislation: false,
  link_matter_contact: true,
  add_matter_member: true,
  remove_matter_member: true,
  update_organization_settings: true,
  reformat_into_template: true,
  remember: true,
  reply_comment: false,
  resolve_comment: false,
  run_document_review: true,
  run_playbook: true,
  save_clause: true,
  save_playbook: true,
  save_skill_package: true,
  save_contact: true,
  save_document: true,
  save_matter: true,
  save_task: true,
  create_template: true,
  configure_template_fields: true,
  save_time_entry: true,
  "search-all-past-chats": false,
  set_field_value: true,
  set_practice_jurisdictions: true,
  suggest_changes: false,
  "update-current-skill-body": false,
  "update-current-skill-resource": false,
  "update-entity-fields": false,
  update_reader_annotation: true,
  use_connector_secret: false,
  "use-browser": false,
  web_search: false,
} as const satisfies Record<
  Extract<BuiltInApprovalToolName, ApprovalRequiredBuiltInChatToolName>,
  boolean
>;

/**
 * The same decision for the retired tools whose calls persisted threads still
 * carry: a card that rendered a write summary when the call was made keeps
 * rendering it. A TOTAL record over the shared retired tool names, so
 * retiring a tool decides this rather than silently dropping its summary.
 * Every name here must also reach a redacting branch in
 * `buildRegistryWriteSummaryRows`; the generic branch formats each input
 * property verbatim.
 */
const RETIRED_REGISTRY_WRITE_SUMMARY_TOOL_NAMES = {
  "apply-active-docx-edits": false,
  ares_lookup_company: false,
  ares_search_companies: false,
  compare_versions: false,
  "describe-stella-api": false,
  "describe-stella-function": false,
  edit_workspace_document: false,
  "execute-typescript": false,
  "read-contact": false,
  "read-content-across-matters": false,
  "run-stella-query": false,
  save_template: true,
  "search-across-matters": false,
  "search-memory": false,
  read_contact: false,
  read_content_across_matters: false,
} as const satisfies Record<RetiredChatToolName, boolean>;

const REGISTRY_WRITE_SUMMARY_DISPLAY_TOOL_NAMES = {
  ...REGISTRY_WRITE_SUMMARY_TOOL_NAMES,
  ...RETIRED_REGISTRY_WRITE_SUMMARY_TOOL_NAMES,
} as const;

const isRegistryWriteSummaryEligibleToolName = (
  toolName: string,
): toolName is keyof typeof REGISTRY_WRITE_SUMMARY_DISPLAY_TOOL_NAMES =>
  isOwnKey(REGISTRY_WRITE_SUMMARY_DISPLAY_TOOL_NAMES, toolName);

export const isRegistryWriteSummaryToolName = (toolName: string): boolean =>
  isRegistryWriteSummaryEligibleToolName(toolName) &&
  REGISTRY_WRITE_SUMMARY_DISPLAY_TOOL_NAMES[toolName];

/**
 * A message the member steered the running turn with, shown as theirs. Its
 * tool name is the API's, not a registered tool: it is never approved, so it
 * stays out of the shared tool names and the approval tool names.
 */
const STEERED_MESSAGE_TITLE_KEY =
  "chat.tool.user_message" as const satisfies TranslationKey;

export type ChatToolTitleKey =
  | (typeof SHARED_CHAT_TOOL_TITLE_KEYS)[keyof typeof SHARED_CHAT_TOOL_TITLE_KEYS]
  | ReturnType<typeof toolTitleKey>
  | typeof STEERED_MESSAGE_TITLE_KEY;

export const isApprovalToolName = (
  toolName: string,
): toolName is ApprovalToolName => {
  if (isExternalMcpToolName(toolName)) {
    return true;
  }

  return (
    isKnownChatToolName(toolName) &&
    toolName !== "ask-user" &&
    toolName !== "create-document" &&
    toolName !== "request_secret" &&
    toolName !== "connect_connector"
  );
};

export const isToolApprovalGrant = (
  value: string,
): value is ToolApprovalGrant =>
  isApprovalToolName(value) ||
  value.startsWith(MCP_CONNECTOR_APPROVAL_GRANT_PREFIX);

/** The title of a coding agent's own step, by what the step's row names. */
export const LOCAL_RUN_TITLE_KEYS = {
  sign_in: "chat.toolCall.signInToContinue",
  read: "chat.toolCall.readFile",
  search: "chat.toolCall.searchFiles",
  fetch: "chat.tool.fetch_url",
  plan: "chat.toolCall.updatePlan",
  proposed_plan: "chat.toolCall.proposedPlan",
  subagent: "chat.toolCall.subagent",
  image: "chat.toolCall.viewImage",
} as const satisfies Record<LocalRunToolTitleKind, TranslationKey>;

export const getChatToolTitleKey = (toolName: string): ChatToolTitleKey => {
  if (toolName === CHAT_LOCAL_RUN_STEER_TOOL) {
    return STEERED_MESSAGE_TITLE_KEY;
  }
  const label = chatToolLabel(toolName);
  return isOwnKey(SHARED_CHAT_TOOL_TITLE_KEYS, label)
    ? SHARED_CHAT_TOOL_TITLE_KEYS[label]
    : toolTitleKey(label);
};

/** The glyph a card leads with for a step of a tool. */
export type ChatToolIcon = "browser" | "edit" | "memory" | "web";

/**
 * Keyed by title, not tool name: tools that share a title (the web chat's
 * browser step and a coding agent's step in the member's Chrome) are one
 * thing to the reader, so they share the glyph too. Every other title leads
 * with the edit glyph.
 */
const CHAT_TOOL_ICON_BY_LABEL = {
  fetch_url: "web",
  harness_web_search: "web",
  remember: "memory",
  "search-memory": "memory",
  "use-browser": "browser",
  web_search: "web",
} as const satisfies Record<
  Extract<
    ChatToolLabel,
    | "fetch_url"
    | "harness_web_search"
    | "remember"
    | "search-memory"
    | "use-browser"
    | "web_search"
  >,
  ChatToolIcon
>;

export const getChatToolIcon = (toolName: string): ChatToolIcon => {
  const label = chatToolLabel(toolName);
  return isOwnKey(CHAT_TOOL_ICON_BY_LABEL, label)
    ? CHAT_TOOL_ICON_BY_LABEL[label]
    : "edit";
};

const getToolNameFromPart = (part: unknown): string | null => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    typeof part.type !== "string"
  ) {
    return null;
  }

  if (part.type !== "tool-call") {
    return null;
  }

  if (!("name" in part) || typeof part.name !== "string") {
    return null;
  }

  return part.name;
};

export const getApprovalToolName = (
  part: ApprovalToolPart,
): ApprovalToolName => {
  const toolName = getToolNameFromPart(part);
  if (toolName !== null && isApprovalToolName(toolName)) {
    return toolName;
  }

  return panic("Unsupported approval tool");
};

/** Check if a tool part has an approval field (approval flow). */
export const isApprovalPart = (part: unknown): part is ApprovalToolPart => {
  if (typeof part !== "object" || part === null) {
    return false;
  }

  const toolName = getToolNameFromPart(part);
  if (toolName === null || !isApprovalToolName(toolName)) {
    return false;
  }

  return (
    "approval" in part &&
    typeof part.approval === "object" &&
    part.approval !== null &&
    "id" in part.approval &&
    typeof part.approval.id === "string" &&
    "needsApproval" in part.approval &&
    typeof part.approval.needsApproval === "boolean"
  );
};

/**
 * Tools the server asks the user about before running them: external MCP
 * tools as a class, and the built-in tools with a grant policy (total over
 * the approval-gated policy kinds).
 */
const isApprovalGatedChatToolName = (
  toolName: string,
): toolName is ApprovalToolName =>
  isExternalMcpToolName(toolName) || isApprovalGatedBuiltInChatTool(toolName);

export type PendingApprovalToolPart = RegisteredChatUIToolCallPart & {
  name: ApprovalToolName;
  state: "input-complete" | "input-streaming";
};

/**
 * An approval-gated call whose input is still arriving. The server requests
 * approval only once the input is complete, so until then the part carries
 * no `approval` and `isApprovalPart` is false. The DOCX surfaces' document
 * tools stay out: in manual mode `suggest_changes` runs through the
 * suggestion queue without an approval card.
 */
export const isPendingApprovalPart = (
  part: unknown,
): part is PendingApprovalToolPart => {
  const toolName = getToolNameFromPart(part);
  if (
    toolName === null ||
    !isApprovalGatedChatToolName(toolName) ||
    Object.hasOwn(FOLIO_AGENT_DOC_TOOL_NAMES, toolName)
  ) {
    return false;
  }

  return (
    typeof part === "object" &&
    part !== null &&
    "state" in part &&
    (part.state === "input-streaming" || part.state === "input-complete")
  );
};

// Any part: a coding agent's step is an approval part too, outside the
// registered tool names.
export const isApprovalRespondedPart = (
  part: unknown,
): part is ApprovalToolPart & {
  approval: { approved: boolean; id: string; needsApproval: boolean };
  state: "approval-responded";
} =>
  isApprovalPart(part) &&
  part.state === "approval-responded" &&
  "approval" in part &&
  typeof part.approval === "object" &&
  "id" in part.approval &&
  typeof part.approval.id === "string" &&
  "approved" in part.approval &&
  typeof part.approval.approved === "boolean";

export const hasApprovalResponseAwaitingModelStep = ({
  messages,
}: {
  messages: PersistedChatMessage[];
}) => {
  const message = messages.at(-1);
  if (!message || message.role !== "assistant") {
    return false;
  }

  return withSubagentRunParts(message.parts).some(isApprovalRespondedPart);
};

export const isRunningToolPart = (part: unknown): boolean => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    !("state" in part) ||
    typeof part.type !== "string" ||
    typeof part.state !== "string"
  ) {
    return false;
  }

  if (part.type !== "tool-call" || !("name" in part)) {
    return false;
  }

  if (
    !isChatToolCallState(part.state) ||
    !TOOL_CALL_STATE_IS_RUNNING[part.state]
  ) {
    return false;
  }

  if (typeof part.name !== "string" || isUserInputChatToolName(part.name)) {
    return false;
  }

  return true;
};

export const hasRunningToolCallInLatestAssistantMessage = ({
  messages,
}: {
  messages: readonly PersistedChatMessage[];
}) => {
  const message = messages.at(-1);
  if (!message || message.role !== "assistant") {
    return false;
  }

  // Server execution belongs to an active response stream. A ready runtime
  // with complete server input is waiting behind a gate, not still running.
  // A sub-agent run's client call runs on this page like a top-level one.
  return withSubagentRunParts(message.parts).some(
    (part) =>
      isRunningToolPart(part) &&
      !(
        part.type === "tool-call" &&
        part.state === "input-complete" &&
        !isBrowserResolvedChatToolCall(part)
      ),
  );
};

type PersistedChatPart = PersistedChatMessage["parts"][number];

export const isApprovalRequestPart = (part: ChatPartAtAnyDepth): boolean =>
  part.type === "tool-call" && part.state === "approval-requested";

/** Whether `messages` still ask the member to answer approval `approvalId`:
 *  a card, a suspended sub-agent run's included, that no answer resolved. */
export const awaitsApprovalAnswer = (
  messages: readonly PersistedChatMessage[],
  approvalId: string,
): boolean =>
  messages.some(
    (message) =>
      message.role === "assistant" &&
      withWaitingSubagentRunParts(message.parts).some(
        (part) =>
          isApprovalPart(part) &&
          part.state === "approval-requested" &&
          part.approval.id === approvalId,
      ),
  );

/** Whether `messages` still wait on the member at the card of call
 *  `toolCallId`, one of a suspended sub-agent run included. */
export const awaitsCardAnswer = (
  messages: readonly PersistedChatMessage[],
  toolCallId: string,
): boolean =>
  findAwaitedAssistantMessage(
    messages,
    (part) =>
      part.type === "tool-call" &&
      part.id === toolCallId &&
      isMemberAnsweredPart(part),
  ) !== null;

/** Whether `parts`, a suspended sub-agent run's included, hold a card only
 *  the member can answer (`isMemberAnsweredPart`). */
export const hasUserAnswerablePart = (
  parts: readonly ChatPartAtAnyDepth[],
): boolean => withWaitingSubagentRunParts(parts).some(isMemberAnsweredPart);

/**
 * The latest assistant message, if it holds a part `isAwaitedPart` accepts,
 * directly or inside a suspended sub-agent run, and no later user message supersedes
 * its turn: the runtime appends that
 * message before the new stream starts, and the server cancels the awaited
 * interaction when it accepts it, so the cards stop being answerable at the
 * same moment their answers stop being accepted.
 */
const findAwaitedAssistantMessage = (
  messages: readonly PersistedChatMessage[],
  isAwaitedPart: (part: ChatPartAtAnyDepth) => boolean,
): PersistedChatMessage | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages.at(index);
    if (message === undefined || message.role === "user") {
      return null;
    }
    if (message.role !== "assistant") {
      continue;
    }
    return withWaitingSubagentRunParts(message.parts).some(isAwaitedPart)
      ? message
      : null;
  }
  return null;
};

/** The assistant message whose approval cards the conversation still waits
 *  on, or null. */
export const getCurrentApprovalPendingMessageId = (
  messages: readonly PersistedChatMessage[],
): string | null =>
  findAwaitedAssistantMessage(messages, isApprovalRequestPart)?.id ?? null;

/** The assistant message the conversation still waits on the user to answer,
 *  through an approval card or a user-input card, or null. */
export const getAwaitedAssistantMessageId = (
  messages: readonly PersistedChatMessage[],
): string | null =>
  findAwaitedAssistantMessage(messages, isMemberAnsweredPart)?.id ?? null;

/** Whether the conversation's turn is parked until the member answers a card
 *  of its answer. The question of a run on their computer parks no turn. */
export const isTurnParkedForMember = (
  messages: readonly PersistedChatMessage[],
): boolean => findAwaitedAssistantMessage(messages, isTurnParkingPart) !== null;

/**
 * Everything a conversation has open for the member to answer, one key per
 * item: each part of the awaited assistant message only they can answer (an
 * approval, a question or another user-input card) and the question a run on
 * their computer paused the turn on. Empty when the turn waits on nothing.
 *
 * Which parts wait on the member is `isMemberAnsweredPart`, the definition
 * the API stores a waiting turn by and the phone reads too. The send queue
 * holds on these keys and the runtime registry keeps a runtime for them. The
 * same keys read from a runtime and from the stored thread name the same
 * items.
 */
export const openMemberWaitKeys = ({
  localRunQuestion,
  messages,
}: {
  localRunQuestion: LocalRunQuestionPause | null;
  messages: readonly PersistedChatMessage[];
}): readonly string[] => {
  const awaited = findAwaitedAssistantMessage(messages, isMemberAnsweredPart);
  return [
    ...(awaited === null
      ? []
      : withWaitingSubagentRunParts(awaited.parts).flatMap((part) =>
          part.type === "tool-call" && isMemberAnsweredPart(part)
            ? [`part:${part.id}`]
            : [],
        )),
    ...(localRunQuestion === null
      ? []
      : [`interrupt:${localRunQuestion.interruptId}`]),
  ];
};

/** Named, as its card finds it: a live call may not say who runs it yet. */
const isLocalRunQuestionCall = (part: { type: string; name?: string }) =>
  part.type === "tool-call" && part.name === CHAT_LOCAL_RUN_QUESTION_TOOL;

const isAskUserInput = (input: unknown): input is AskUserInput =>
  v.is(askUserInputSchema, input);

/** The one question a typed message can answer, as the page holds it. */
export type OpenChatQuestion =
  | {
      type: "ask-user";
      toolCallId: string;
      questions: AskUserInput["questions"];
    }
  | { type: "local-run"; pause: LocalRunQuestionPause };

/** What a message typed now finds the turn waiting for (`ChatSendWait`). */
export type OpenSendWait =
  | { wait: typeof CHAT_SEND_WAIT.question; question: OpenChatQuestion }
  | { wait: typeof CHAT_SEND_WAIT.questionSet; pause: LocalRunQuestionPause }
  | {
      wait: Exclude<
        ChatSendWait,
        typeof CHAT_SEND_WAIT.question | typeof CHAT_SEND_WAIT.questionSet
      >;
    };

/** The question a message sent plainly now answers, if one is open: a set
 *  of a local run only while the turn then takes the words mid-turn. */
export const questionAnsweredBySend = (
  waiting: OpenSendWait | null,
  steering: ChatTurnSteering,
): OpenChatQuestion | null => {
  if (waiting?.wait === CHAT_SEND_WAIT.question) {
    return waiting.question;
  }
  return waiting?.wait === CHAT_SEND_WAIT.questionSet &&
    steering === CHAT_TURN_STEERING.steerable
    ? { type: "local-run", pause: waiting.pause }
    : null;
};

/**
 * What the conversation waits on the member for, as the send routing reads
 * it, or `null` when it waits on nothing: exactly when `openMemberWaitKeys`
 * is empty. Two open cards leave no telling which one words answer, and
 * another person's question is not the member's to answer (`actsOnTurnOf`).
 */
export const openSendWaitOf = ({
  actsOnTurnOf,
  localRunQuestion,
  messages,
}: {
  /** Whether the turn a message belongs to is the member's own. */
  actsOnTurnOf: (messageId: string) => boolean;
  localRunQuestion: LocalRunQuestionPause | null;
  messages: readonly PersistedChatMessage[];
}): OpenSendWait | null => {
  if (openMemberWaitKeys({ localRunQuestion, messages }).length === 0) {
    return null;
  }
  const awaited = findAwaitedAssistantMessage(messages, isMemberAnsweredPart);
  const waiting =
    awaited === null
      ? []
      : withWaitingSubagentRunParts(awaited.parts).filter((part) =>
          isMemberAnsweredPart(part),
        );
  const isOwnTurn = awaited === null || actsOnTurnOf(awaited.id);
  const asked = openLocalRunRequestForMessage(
    chatLocalRunRequestsOf(messages.at(-1)?.metadata),
  )?.ask;
  if (
    isOwnTurn &&
    ((localRunQuestion !== null && asksForSecret(localRunQuestion.questions)) ||
      (asked?.kind === "question" && asksForSecret(asked.questions)))
  ) {
    return { wait: CHAT_SEND_WAIT.secretQuestion };
  }
  if (waiting.some((part) => isApprovalRequestPart(part))) {
    return { wait: CHAT_SEND_WAIT.approval };
  }
  if (!isOwnTurn) {
    return { wait: CHAT_SEND_WAIT.other };
  }
  // The question's own call waits beside the interrupt that carries it.
  const cards = waiting.filter((part) => !isLocalRunQuestionCall(part));
  if (localRunQuestion !== null) {
    const wait = localRunQuestionSendWait(localRunQuestion.questions);
    if (cards.length > 0) {
      return { wait: CHAT_SEND_WAIT.other };
    }
    if (wait === CHAT_SEND_WAIT.question) {
      return { wait, question: { type: "local-run", pause: localRunQuestion } };
    }
    return wait === CHAT_SEND_WAIT.questionSet
      ? { wait, pause: localRunQuestion }
      : { wait };
  }
  const [card] = cards;
  return cards.length === 1 &&
    card?.type === "tool-call" &&
    card.name === "ask-user" &&
    card.state === "input-complete" &&
    isAskUserInput(card.input)
    ? {
        wait: CHAT_SEND_WAIT.question,
        question: {
          type: "ask-user",
          toolCallId: card.id,
          questions: card.input.questions,
        },
      }
    : { wait: CHAT_SEND_WAIT.other };
};

/**
 * The approvals a turn on the member's computer waits on, by approval id:
 * the unanswered cards of the awaited assistant message for calls its
 * harness made. A cloud turn's card is never among them.
 */
export const openHarnessApprovalRequestIds = (
  messages: readonly PersistedChatMessage[],
): readonly string[] => {
  const awaited = findAwaitedAssistantMessage(messages, isApprovalRequestPart);
  if (awaited === null) {
    return [];
  }
  return awaited.parts.flatMap((part) =>
    isApprovalPart(part) &&
    part.state === "approval-requested" &&
    isHarnessChatToolCall(part)
      ? [part.approval.id]
      : [],
  );
};

/**
 * The tool work a thread already waits on when a page opens it: approval
 * cards, and client-run document tools no result answers yet. The page
 * resumes none of it on its own (no grant or page policy answers such a
 * card, the file overlay runs no such call): a reopened thread continues
 * tool work only once the user acts. Work that arrives while the page is
 * open is not in it.
 */
export type ChatWorkAwaitedAtOpen = {
  approvalIds: ReadonlySet<string>;
  clientToolCallIds: ReadonlySet<string>;
};

export const getChatWorkAwaitedAtOpen = (
  messages: readonly PersistedChatMessage[],
): ChatWorkAwaitedAtOpen => {
  const parts = messages.flatMap((message) =>
    message.role === "assistant" ? message.parts : [],
  );
  return {
    approvalIds: new Set(
      parts.flatMap((part) =>
        isApprovalPart(part) && part.state === "approval-requested"
          ? [part.approval.id]
          : [],
      ),
    ),
    clientToolCallIds: new Set(
      parts.flatMap((part) =>
        isUnresolvedFolioAgentDocToolCallPart(part) ? [part.id] : [],
      ),
    ),
  };
};

/**
 * An unresolved auto-run folio-agents tool-call part (a read tool or
 * `suggest_changes`), narrowed by {@link isUnresolvedFolioAgentDocToolCallPart}.
 */
export type UnresolvedFolioAgentDocToolCallPart =
  RegisteredFolioAgentToolCallPart<keyof typeof FOLIO_AGENT_DOC_TOOL_NAMES> & {
    state: "input-complete";
  };

/**
 * An auto-run folio-agents tool-call part (a read tool or `suggest_changes`)
 * whose input has fully streamed in but that has not yet been answered with
 * a result.
 *
 * These tools (from `@stll/folio-agents`) are client-executed and carry no
 * `needsApproval` gate, so nothing else resolves them — the DOCX surfaces'
 * auto-run watchers (`file-chat-overlay.tsx`, `template-studio-chat.tsx`)
 * use this predicate to find calls they still need to execute against
 * their bridge and answer via `addToolResult`.
 */
export const isUnresolvedFolioAgentDocToolCallPart = (
  part: unknown,
): part is UnresolvedFolioAgentDocToolCallPart => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    !("state" in part) ||
    !("input" in part) ||
    typeof part.type !== "string" ||
    typeof part.state !== "string" ||
    part.input === undefined
  ) {
    return false;
  }

  if (
    part.type !== "tool-call" ||
    part.state !== "input-complete" ||
    !isBrowserResolvedChatToolCall(part)
  ) {
    return false;
  }

  return (
    "name" in part &&
    typeof part.name === "string" &&
    isOwnKey(FOLIO_AGENT_DOC_TOOL_NAMES, part.name)
  );
};

/**
 * Core decision loop for the file overlay's folio-agents doc-tool auto-run
 * watcher: which parts in the latest assistant message still need a
 * client-executed result.
 *
 * Pure and colocated with {@link isUnresolvedFolioAgentDocToolCallPart} so
 * the effect in `file-chat-overlay.tsx` stays a thin dispatch loop — it
 * only needs to call this, mark the returned ids as executed, and fire the
 * tool call for each. `executedIds` excludes parts the watcher has already
 * dispatched itself in a prior render (tracked in a ref there; there is no
 * approval click to gate re-entrancy the way the DOCX-edit approval flow
 * has).
 */
export const selectUnresolvedFolioAgentDocToolCallParts = (
  messageParts: readonly ChatPart[],
  executedIds: ReadonlySet<string>,
): UnresolvedFolioAgentDocToolCallPart[] =>
  messageParts.filter(
    (part): part is UnresolvedFolioAgentDocToolCallPart =>
      isUnresolvedFolioAgentDocToolCallPart(part) && !executedIds.has(part.id),
  );

// Terminal state a dead running tool-call part is rewritten to at
// hydration. "error" is the SDK's own terminal state for a failed tool
// call: it clears `isRunningToolPart` and renders the card as interrupted
// rather than a perpetual spinner. It never round-trips to the server —
// only `messages.at(-1)` is sent on a send, and a sanitized assistant part
// is never that message.
const INTERRUPTED_TOOL_CALL_STATE = "error" as const;

const toTerminalIfRunningToolPart = (part: ChatPart): ChatPart => {
  if (part.type !== "tool-call" || !isRunningToolPart(part)) {
    return part;
  }
  // The draft compiler can deterministically resume this client-executed tool
  // after hydration. Preserve it so the session effect can return its result
  // instead of turning a recoverable draft into an interrupted tool call.
  if (
    part.name === CREATE_DOCUMENT_TOOL_NAME &&
    part.state === "input-complete" &&
    isJsonObject(part.input) &&
    typeof part.input["source"] === "string" &&
    part.input["source"].trim() !== ""
  ) {
    return part;
  }
  return { ...part, state: INTERRUPTED_TOOL_CALL_STATE };
};

/** A call that runs off this page in a turn that has not ended: the server
 *  runs it once the user answers, or the turn's log goes on to its result.
 *  Hydration leaves it as stored. */
const isHeldServerCall = (
  part: ChatPartAtAnyDepth,
  turnOpen: boolean,
): boolean =>
  turnOpen &&
  part.type === "tool-call" &&
  part.state === "input-complete" &&
  !isBrowserResolvedChatToolCall(part);

const toTerminalIfRunningChildPart = (
  part: SubagentChildPart,
  turnOpen: boolean,
): SubagentChildPart => {
  if (part.type === "subagent") {
    return toTerminalIfRunningSubagentRun(part, turnOpen);
  }
  if (
    part.type !== "tool-call" ||
    isHeldServerCall(part, turnOpen) ||
    !isRunningToolPart(part)
  ) {
    return part;
  }
  return { ...part, state: INTERRUPTED_TOOL_CALL_STATE };
};

/** A sub-agent run with its dead running calls settled the same way, at every
 *  depth. An unchanged run is returned by reference. */
const toTerminalIfRunningSubagentRun = (
  part: SubagentChatPart,
  turnOpen: boolean,
): SubagentChatPart => {
  const messages = part.subagent.messages.map((message) => {
    const parts = message.parts.map((child) =>
      toTerminalIfRunningChildPart(child, turnOpen),
    );
    return parts.every((child, index) => child === message.parts[index])
      ? message
      : { ...message, parts };
  });
  return messages.every(
    (message, index) => message === part.subagent.messages[index],
  )
    ? part
    : { ...part, subagent: { ...part.subagent, messages } };
};

/**
 * Rewrite running tool-call parts that can no longer complete into a
 * terminal errored state, clearing `isRunningToolPart` — and therefore
 * `hasRunningToolCallInLatestAssistantMessage` / `isGenerating` — so the
 * composer leaves its stop/spinner state instead of wedging there forever.
 *
 * Applied at hydration from persistence, where a running tool-call part
 * belongs to a turn whose stream died before finishing (API restart / deploy
 * / crash mid tool call). The thread's active turn is the exception: a task
 * that hands it over stores the answer so far, and the page reads on from
 * the turn's log, so its calls stay as stored for the log to finish. A
 * stopped turn is not rewritten here: the server settles it and the page
 * reloads it.
 *
 * `ask-user` and approval-flow parts are user-owned and excluded by
 * `isRunningToolPart`. A complete `create-document` input is resumable by the
 * client and remains live until the draft result is returned. A sub-agent
 * run's calls settle by the same rule, since they keep the turn in flight
 * the same way. Messages and parts left unchanged are returned by reference
 * so downstream memoization stays stable.
 */
export const sanitizeRunningToolCalls = ({
  activeTurnId,
  messages,
}: {
  /** The thread's turn not yet settled, whose answer is the newest message;
   *  null when every turn has settled. */
  activeTurnId: SafeId<"chatTurn"> | null;
  messages: readonly PersistedChatMessage[];
}): PersistedChatMessage[] =>
  messages.map((message, index) => {
    if (message.role !== "assistant") {
      return message;
    }
    const turnOpen =
      (activeTurnId !== null && index === messages.length - 1) ||
      message.metadata?.turnOutcome?.type === "awaiting-user";
    const parts = message.parts.map((part) => {
      if (part.type === "subagent") {
        return toTerminalIfRunningSubagentRun(part, turnOpen);
      }
      return isHeldServerCall(part, turnOpen)
        ? part
        : toTerminalIfRunningToolPart(part);
    });
    const partsChanged = parts.some(
      (part, partIndex) => part !== message.parts[partIndex],
    );
    return partsChanged ? { ...message, parts } : message;
  });

type ChatTurnInFlightOptions = {
  status: ChatClientState;
  messages: PersistedChatMessage[];
  /**
   * Set when the user explicitly stopped the turn. TanStack AI's
   * `stop()` only aborts a live request; it never rewrites message
   * parts, so a tool part caught mid-input stays in a running state
   * and would otherwise keep the turn "in flight" forever.
   */
  turnAbandoned?: boolean;
};

/**
 * Whether a chat turn is still in flight: an active request, or a
 * tool call on the latest assistant message that is still collecting
 * input or awaiting its output (the windows between response streams
 * in multi-step tool turns).
 *
 * An errored turn is never in flight. When the stream dies mid tool
 * call (network drop, server restart) TanStack AI flips its status to
 * `"error"` but leaves the partial tool part in a running state; the
 * SDK never auto-continues after an error, so treating that tail as
 * in-flight would wedge the session as "generating" until reload.
 */
export const isChatTurnInFlight = ({
  status,
  messages,
  turnAbandoned = false,
}: ChatTurnInFlightOptions): boolean => {
  if (turnAbandoned) {
    return false;
  }

  switch (status) {
    case "submitted":
    case "streaming":
      return true;
    case "error":
      return false;
    case "ready":
      return hasRunningToolCallInLatestAssistantMessage({ messages });
    default:
      status satisfies never;
      return panic("Unhandled chat client state");
  }
};

export const isChatClientRequestActive = (status: ChatClientState): boolean => {
  switch (status) {
    case "submitted":
    case "streaming":
      return true;
    case "error":
    case "ready":
      return false;
    default:
      status satisfies never;
      return panic("Unhandled chat client state");
  }
};

type SelectIdleFolioAgentDocToolCallPartsOptions = {
  /** What the thread waited on when the page opened it: never run here. */
  awaitedAtOpen: ChatWorkAwaitedAtOpen;
  clientStatus: ChatClientState;
  executedIds: ReadonlySet<string>;
  messageParts: readonly ChatPart[];
};

/**
 * Select client-owned document tools once the HTTP response stream is idle.
 *
 * An unresolved client tool deliberately keeps the wider chat turn in flight,
 * so gating this selector on `isGenerating` would make the tool wait on its own
 * result forever. The network request state is the narrower boundary: it lets
 * the browser answer `find_text` and other document reads while preserving the
 * file overlay's protection against the transient server-owned
 * `suggest_changes` input state.
 */
export const selectIdleFolioAgentDocToolCallParts = ({
  awaitedAtOpen,
  clientStatus,
  executedIds,
  messageParts,
}: SelectIdleFolioAgentDocToolCallPartsOptions): UnresolvedFolioAgentDocToolCallPart[] =>
  isChatClientRequestActive(clientStatus)
    ? []
    : selectUnresolvedFolioAgentDocToolCallParts(
        messageParts,
        executedIds,
      ).filter(({ id }) => !awaitedAtOpen.clientToolCallIds.has(id));

type ServerChatTurnOutcome = NonNullable<
  NonNullable<ChatMessage["metadata"]>["turnOutcome"]
>;

export type ResolvedChatAssistantTurnOutcome =
  ServerChatTurnOutcome | { type: "incomplete" } | { type: "legacy-completed" };

type ChatAssistantTurnMessage = Pick<ChatMessage, "metadata" | "role"> & {
  parts: readonly ChatPart[];
};

/**
 * Resolve the server-owned terminal state for follow-up and error UI policy.
 * Legacy assistant messages predate `turnOutcome`; only a non-empty legacy
 * message may stand in for a completed turn.
 */
export const resolveChatAssistantTurnOutcome = (
  message: ChatAssistantTurnMessage | null,
): ResolvedChatAssistantTurnOutcome => {
  if (message?.role !== "assistant") {
    return { type: "incomplete" };
  }

  const outcome = message.metadata?.turnOutcome;
  if (outcome === undefined) {
    return message.parts.length > 0
      ? { type: "legacy-completed" }
      : { type: "incomplete" };
  }

  switch (outcome.type) {
    case "awaiting-user":
    case "cancelled":
    case "completed":
    case "failed":
    case "interrupted":
    case "paused":
      return outcome;
    default:
      outcome satisfies never;
      return panic(`Unhandled outcome: ${String(outcome)}`);
  }
};

/**
 * The pause a stored answer ended on: its turn reached its budget, and the
 * user's next message (Continue sends one) runs the next step. Null for any
 * other answer.
 */
export const getPausedChatTurn = (
  message: ChatAssistantTurnMessage | null,
): Extract<ServerChatTurnOutcome, { type: "paused" }> | null => {
  const outcome = resolveChatAssistantTurnOutcome(message);
  return outcome.type === "paused" ? outcome : null;
};

export const getChatAssistantTurnError = (
  message: ChatAssistantTurnMessage | null,
): Error | undefined => {
  const outcome = resolveChatAssistantTurnOutcome(message);
  switch (outcome.type) {
    case "failed":
      return outcome.refusal === undefined
        ? withLocalRunHarness(
            withLocalRunLimitResetsAt(
              withProviderDiagnostic(
                new Error(outcome.error),
                outcome.providerDiagnostic,
              ),
              outcome.limitResetsAt,
            ),
            outcome.harness,
          )
        : toAPIError({
            status: ACTION_ADMISSION_REFUSALS[outcome.refusal.code].status,
            value: outcome.refusal,
          });
    case "awaiting-user":
    case "cancelled":
    case "completed":
    case "incomplete":
    case "interrupted":
    case "legacy-completed":
    case "paused":
      return undefined;
    default:
      outcome satisfies never;
      return panic(`Unhandled outcome: ${String(outcome)}`);
  }
};

export const isOpaquePersistedChatToolCallPart = (
  value: unknown,
): value is OpaquePersistedChatToolCallPart => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("type" in value) ||
    value.type !== "tool-call" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !("arguments" in value) ||
    typeof value.arguments !== "string" ||
    !("state" in value) ||
    typeof value.state !== "string" ||
    !isChatToolCallState(value.state)
  ) {
    return false;
  }
  return !isKnownChatToolName(value.name) && !isExternalMcpToolName(value.name);
};

type ToolCallPartShape = {
  type: "tool-call";
  id: string;
  name: string;
  arguments: string;
  state: ChatToolCallPart["state"];
  input?: unknown;
};

const isToolCallPartShape = (value: unknown): value is ToolCallPartShape =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  value.type === "tool-call" &&
  "id" in value &&
  typeof value.id === "string" &&
  "name" in value &&
  typeof value.name === "string" &&
  "arguments" in value &&
  typeof value.arguments === "string" &&
  "state" in value &&
  typeof value.state === "string" &&
  isChatToolCallState(value.state);

const isCanonicalBuiltInToolCall = (
  value: Pick<ToolCallPartShape, "input" | "name" | "state">,
): value is BuiltInChatToolCallPart => {
  if (!isKnownChatToolName(value.name)) {
    return false;
  }
  // A call can end before its input is complete: still streaming it, or
  // stopped while it streamed, which settles it as an error with no input.
  if (
    value.state === "awaiting-input" ||
    value.state === "input-streaming" ||
    value.state === INTERRUPTED_TOOL_CALL_STATE
  ) {
    return (
      !("input" in value) ||
      value.input === undefined ||
      isJsonObject(value.input)
    );
  }
  return "input" in value && isJsonObject(value.input);
};

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCanonicalChatUIPart = (part: PersistedChatPart): boolean =>
  part.type !== "tool-call" ||
  isExternalMcpToolName(part.name) ||
  isOpaquePersistedChatToolCallPart(part) ||
  isCanonicalBuiltInToolCall(part);

/**
 * A sub-agent run's part as the thread renders it, or `null` for one that
 * fails the check a message's own part passes. The run's messages carry no
 * registered tool types, so a call's name and input are checked here before
 * it reaches a card typed by its tool.
 */
export const toSubagentChildUIPart = (
  part: SubagentChildPart,
): ChatUIPart | null => {
  if (part.type !== "tool-call") {
    return part;
  }
  if (isOpaquePersistedChatToolCallPart(part)) {
    return part;
  }
  return isRegisteredChatUIToolCallPart(part) ? part : null;
};

const isRegisteredChatUIToolCallPart = (
  value: unknown,
): value is RegisteredChatUIToolCallPart =>
  isToolCallPartShape(value) &&
  (isExternalMcpToolName(value.name) || isCanonicalBuiltInToolCall(value));

/** Whether every part of `message` is canonical, checked afresh. */
export const isCanonicalChatUIMessage = (
  message: PersistedChatMessage,
): message is ChatUIMessage => message.parts.every(isCanonicalChatUIPart);

/** Messages and parts already checked. The client replaces an object rather
 *  than changing it, so a streamed chunk checks only the parts it replaced,
 *  and a message rebuilt around the same parts reads none of them. */
const canonicalChatUIMessages = new WeakSet<PersistedChatMessage>();
const canonicalChatUIParts = new WeakSet<PersistedChatPart>();

const isKnownCanonicalChatUIPart = (part: PersistedChatPart): boolean => {
  if (canonicalChatUIParts.has(part)) {
    return true;
  }
  if (!isCanonicalChatUIPart(part)) {
    return false;
  }
  canonicalChatUIParts.add(part);
  return true;
};

const isKnownCanonicalChatUIMessage = (
  message: PersistedChatMessage,
): message is ChatUIMessage => {
  if (canonicalChatUIMessages.has(message)) {
    return true;
  }
  if (!message.parts.every(isKnownCanonicalChatUIPart)) {
    return false;
  }
  canonicalChatUIMessages.add(message);
  return true;
};

/**
 * Project known tool names and protocol-shaped payloads into the UI.
 * This checks object shape, not the current tool schema. Persisted payloads
 * can predate that schema; specialized cards must validate before reading
 * schema-dependent fields. Only protocol-partial or interrupted calls may
 * omit input.
 */
export const projectCanonicalChatUIMessages = (
  messages: readonly PersistedChatMessage[],
): ChatUIMessage[] => {
  const projected: ChatUIMessage[] = [];
  for (const message of messages) {
    if (!isKnownCanonicalChatUIMessage(message)) {
      return panic("Chat runtime produced a non-canonical tool call");
    }
    projected.push(message);
  }
  return projected;
};

export type DocumentDeletionToolCallEffects = {
  hasVersionDeletion: boolean;
  hasWholeDocumentDeletion: boolean;
};

export type DocumentDeletionMessage = {
  id: string;
  role: string;
  parts: readonly unknown[];
};

/** Consume successful document delete calls not yet handled by this session. */
export const consumeDocumentDeletionToolCalls = ({
  handledToolCallIds,
  messages,
}: {
  handledToolCallIds: Set<string>;
  messages: readonly DocumentDeletionMessage[];
}): DocumentDeletionToolCallEffects => {
  let hasVersionDeletion = false;
  let hasWholeDocumentDeletion = false;

  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        !isJsonObject(part) ||
        part["type"] !== "tool-call" ||
        part["name"] !== "delete_document" ||
        part["state"] !== "complete" ||
        typeof part["id"] !== "string" ||
        !isJsonObject(part["input"]) ||
        !isJsonObject(part["output"]) ||
        part["output"]["deleted"] !== true ||
        handledToolCallIds.has(part["id"])
      ) {
        continue;
      }

      handledToolCallIds.add(part["id"]);
      if ("version_id" in part["input"]) {
        hasVersionDeletion = true;
      } else {
        hasWholeDocumentDeletion = true;
      }
    }
  }

  return { hasVersionDeletion, hasWholeDocumentDeletion };
};

export type PlaybookSaveMessage = DocumentDeletionMessage;

/**
 * The newest save a session has not handled yet. `history` marks a save that
 * was loaded with older messages, not made while the session watched.
 */
export type PlaybookSaveTarget = {
  playbookId: string;
  source: "history" | "live";
};

/**
 * Consume the successful `save_playbook` calls this session has not handled,
 * returning whether caches changed and the latest playbook to follow. A
 * newly completed older call still changed caches even when a later call
 * was already handled and must remain the pane's target.
 * A refused save returns an error envelope with no `playbookId`, and wrote
 * nothing, so it is not a reason to refetch.
 */
export const consumePlaybookSaveToolCalls = ({
  handledToolCallIds,
  historicalToolCallIds,
  messages,
}: {
  handledToolCallIds: Set<string>;
  historicalToolCallIds?: ReadonlySet<string>;
  messages: readonly PlaybookSaveMessage[];
}): { target: PlaybookSaveTarget | null } | null => {
  let target: PlaybookSaveTarget | null = null;
  let hasNewSaves = false;

  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        !isJsonObject(part) ||
        part["type"] !== "tool-call" ||
        part["name"] !== SAVE_PLAYBOOK_TOOL_NAME ||
        part["state"] !== "complete" ||
        typeof part["id"] !== "string" ||
        !isJsonObject(part["output"]) ||
        typeof part["output"]["playbookId"] !== "string"
      ) {
        continue;
      }
      if (handledToolCallIds.has(part["id"])) {
        target = null;
        continue;
      }

      handledToolCallIds.add(part["id"]);
      hasNewSaves = true;
      target = {
        playbookId: part["output"]["playbookId"],
        source: historicalToolCallIds?.has(part["id"]) ? "history" : "live",
      };
    }
  }

  return hasNewSaves ? { target } : null;
};

/**
 * The skill the newest unhandled `save_skill_package` call wrote; null when no
 * call this session has not handled wrote one. A refused save, or one whose
 * name another skill holds, answers with another status and wrote nothing.
 */
export const consumeSkillSaveToolCalls = ({
  handledToolCallIds,
  messages,
}: {
  handledToolCallIds: Set<string>;
  messages: readonly DocumentDeletionMessage[];
}): string | null => {
  let savedSkillId: string | null = null;
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        !isJsonObject(part) ||
        part["type"] !== "tool-call" ||
        part["name"] !== SAVE_SKILL_PACKAGE_TOOL_NAME ||
        part["state"] !== "complete" ||
        typeof part["id"] !== "string" ||
        handledToolCallIds.has(part["id"]) ||
        !isJsonObject(part["output"]) ||
        part["output"]["status"] !== "saved" ||
        typeof part["output"]["skillId"] !== "string"
      ) {
        continue;
      }
      handledToolCallIds.add(part["id"]);
      savedSkillId = part["output"]["skillId"];
    }
  }
  return savedSkillId;
};

/**
 * Whether a call this session has not handled changed the chat's skill build.
 * A read or a refused write leaves the page's copy as it is.
 */
export const consumeSkillBuildToolCalls = ({
  handledToolCallIds,
  messages,
}: {
  handledToolCallIds: Set<string>;
  messages: readonly DocumentDeletionMessage[];
}): boolean => {
  let changed = false;
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        !isJsonObject(part) ||
        part["type"] !== "tool-call" ||
        part["name"] !== SKILL_BUILD_TOOL_NAME ||
        part["state"] !== "complete" ||
        typeof part["id"] !== "string" ||
        handledToolCallIds.has(part["id"]) ||
        !isJsonObject(part["output"]) ||
        part["output"]["status"] !== "updated"
      ) {
        continue;
      }
      handledToolCallIds.add(part["id"]);
      changed = true;
    }
  }
  return changed;
};

/** The playbook a tool call saved, if it is a completed `save_playbook`
 *  that succeeded. */
export const savedPlaybookId = ({
  name,
  state,
  output,
}: {
  name: string;
  state: string;
  output?: unknown;
}): string | null =>
  name === SAVE_PLAYBOOK_TOOL_NAME &&
  state === "complete" &&
  isJsonObject(output) &&
  typeof output["playbookId"] === "string"
    ? output["playbookId"]
    : null;

type ReaderAnnotationWriteToolName = Extract<
  BuiltInChatToolName,
  `${string}_reader_annotation`
>;

// Keyed by the backend's tool names, so a new reader-annotation write tool
// fails typecheck here until it states what its success looks like. A refused
// write returns an error envelope instead, and wrote nothing.
const READER_ANNOTATION_WRITE_SUCCEEDED = {
  create_reader_annotation: (output) =>
    typeof output["annotationId"] === "string",
  update_reader_annotation: (output) => output["updated"] === true,
  delete_reader_annotation: (output) => output["deleted"] === true,
} as const satisfies Record<
  ReaderAnnotationWriteToolName,
  (output: Record<string, unknown>) => boolean
>;

const isReaderAnnotationWriteToolName = (
  toolName: unknown,
): toolName is ReaderAnnotationWriteToolName =>
  typeof toolName === "string" &&
  Object.hasOwn(READER_ANNOTATION_WRITE_SUCCEEDED, toolName);

export type ReaderAnnotationWriteMessage = DocumentDeletionMessage;

/**
 * Consume the successful reader-annotation writes (create, update, delete)
 * this session has not handled.
 */
export const consumeReaderAnnotationWriteToolCalls = ({
  handledToolCallIds,
  messages,
}: {
  handledToolCallIds: Set<string>;
  messages: readonly ReaderAnnotationWriteMessage[];
}): boolean => {
  let hasWrite = false;

  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const part of message.parts) {
      if (
        !isJsonObject(part) ||
        part["type"] !== "tool-call" ||
        !isReaderAnnotationWriteToolName(part["name"]) ||
        part["state"] !== "complete" ||
        typeof part["id"] !== "string" ||
        !isJsonObject(part["output"]) ||
        !READER_ANNOTATION_WRITE_SUCCEEDED[part["name"]](part["output"]) ||
        handledToolCallIds.has(part["id"])
      ) {
        continue;
      }

      handledToolCallIds.add(part["id"]);
      hasWrite = true;
    }
  }

  return hasWrite;
};

/**
 * The user's sent messages, newest first, as their text parts hold them: the
 * composer's markup for one just sent, stored Markdown once the server has
 * it. `userMessageComposerContent` reads either back into the composer.
 * Pasted-text parts are attachments of the message, not its text, so they
 * stay out: joined in, they would mix plain text into the composer markup.
 */
export const getUserMessageHistory = (
  messages: readonly PersistedChatMessage[],
) => {
  const history: string[] = [];

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages.at(index);
    if (!message || message.role !== "user") {
      continue;
    }

    const textParts: string[] = [];
    for (const part of message.parts) {
      if (
        part.type === "text" &&
        !isChatPastedTextPart(part) &&
        part.content.trim()
      ) {
        textParts.push(part.content);
      }
    }

    const content = textParts.join("\n\n").trim();
    if (content) {
      history.push(content);
    }
  }

  return history;
};
