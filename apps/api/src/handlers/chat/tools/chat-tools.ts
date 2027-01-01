import { panic, Result } from "better-result";

import {
  BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  type ChatSourceScope,
  type MCP_CHAT_TOOL_POLICY_KINDS,
} from "@stll/api-contract";
import { DOCX_SUGGESTION_SURFACE } from "@stll/api-contract/chat-docx-suggestions";
import type { DocxSuggestionSurface } from "@stll/api-contract/chat-docx-suggestions";
import {
  CHAT_THREAD_CONTEXT_MODE,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";
import type { UiLocale } from "@stll/locales";
import { readSkillRequiredTools } from "@stll/skills";
import type { SkillMetadata } from "@stll/skills/frontmatter";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import type { UsageEventLane } from "@/api/db/schema";
import { onLiveMembership } from "@/api/db/scoped";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import {
  browserExtensionPolicy,
  type TurnBrowserExtension,
} from "@/api/handlers/chat/browser-extension-capability";
import {
  CHAT_EDIT_APPLY_MODE,
  type ChatEditApplyMode,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
  DEFAULT_DOCX_EDIT_REPRESENTATION,
  type DocxEditRepresentation,
} from "@/api/handlers/chat/chat-schema";
import type { MentionedEntity } from "@/api/handlers/chat/mentioned-entities";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  type AuthorizedToolWorkspaceIds,
  intersectAccessibleWorkspaceIds,
} from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { createAutoApplySuggestChangesTools } from "@/api/handlers/chat/tools/auto-apply-suggest-changes-tools";
import { createBoeTools } from "@/api/handlers/chat/tools/boe-tools";
import { createBrowserControlTool } from "@/api/handlers/chat/tools/browser-control-tool";
import { createBrowserSiteNotesTools } from "@/api/handlers/chat/tools/browser-site-notes-tools";
import {
  createBusinessRegistryFilingTools,
  createBusinessRegistryTools,
} from "@/api/handlers/chat/tools/business-registry-tools";
import { createChatHistoryTools } from "@/api/handlers/chat/tools/chat-history-tools";
import { auditChatToolExecutions } from "@/api/handlers/chat/tools/chat-tool-execution-audit";
import {
  connectorToolMap,
  joinChatTools,
  mergeChatTools,
} from "@/api/handlers/chat/tools/chat-tool-merge";
import { createConnectorTools } from "@/api/handlers/chat/tools/connector-tools";
import { createCounterpartyCheckTools } from "@/api/handlers/chat/tools/counterparty-check-tools";
import { createCourtProceedingTools } from "@/api/handlers/chat/tools/court-proceeding-tools";
import {
  CREATE_DOCUMENT_TOOL_NAME,
  createCreateDocumentTool,
} from "@/api/handlers/chat/tools/create-document-tool";
import { createCreateWorkspaceDocumentTools } from "@/api/handlers/chat/tools/create-workspace-document-tools";
import type { ExcludableChatToolName } from "@/api/handlers/chat/tools/excluded-chat-tools";
import {
  buildChatCodeModeTools,
  type ChatCodeModeToolMap,
  type ChatScriptCallTools,
  type ChatScriptReadRunner,
  createChatScriptReadRunner,
} from "@/api/handlers/chat/tools/execute/chat-code-mode";
import type { ProjectedDirectReadToolName } from "@/api/handlers/chat/tools/execute/chat-read-script-policy";
import type { LoadedExternalMcpTools } from "@/api/handlers/chat/tools/external-mcp-tools";
import { createFolderConsistencyReviewTools } from "@/api/handlers/chat/tools/folder-consistency-review-tool";
import {
  createFolioAgentDocTools,
  createSuggestChangesTools,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { createNormattivaTools } from "@/api/handlers/chat/tools/normattiva-tools";
import { createOrgTools } from "@/api/handlers/chat/tools/org-tools";
import {
  createPastChatTools,
  PAST_CHAT_SCOPE_TYPE,
  SEARCH_ALL_PAST_CHATS_TOOL_NAME,
  SEARCH_PAST_CHATS_TOOL_NAME,
} from "@/api/handlers/chat/tools/past-chat-tools";
import type { PastChatScope } from "@/api/handlers/chat/tools/past-chat-tools";
import { RAW_MODE_ONLY_CHAT_TOOL_NAMES } from "@/api/handlers/chat/tools/raw-mode-only-tools";
import type { ChatRegistryContextDeps } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import {
  buildChatDirectReadTools,
  type ChatDirectReadToolMap,
} from "@/api/handlers/chat/tools/registry-read-tools";
import {
  buildChatWriteTools,
  type ChatRegistryWriteToolMap,
} from "@/api/handlers/chat/tools/registry-write-tools";
import { createSecretTools } from "@/api/handlers/chat/tools/secret-tools";
import {
  createShowAppTool,
  createTurnAppLedger,
  readForApp,
  SHOW_APP_DEPLOYMENT_FEATURE,
  storedTurnApps,
} from "@/api/handlers/chat/tools/show-app-tool";
import type { TurnAppLedger } from "@/api/handlers/chat/tools/show-app-tool";
import { createShowVisualTools } from "@/api/handlers/chat/tools/show-visual-tools";
import { createSkillBuildTool } from "@/api/handlers/chat/tools/skill-build-tool";
import { createSkillPackageTools } from "@/api/handlers/chat/tools/skill-package-tools";
import {
  businessRegistryCallScope,
  restrictChatToolsToSourceScope,
  scopedRegistries,
  sourceScopeDroppedTools,
  sourceScopeUnavailableReason,
} from "@/api/handlers/chat/tools/source-scope";
import type { ScopedExternalConnector } from "@/api/handlers/chat/tools/source-scope";
import {
  createSpawnSubagentsTool,
  SPAWN_SUBAGENTS_TOOL_NAME,
  SUBAGENT_DELEGATION_DEPTH_CAP,
} from "@/api/handlers/chat/tools/spawn-subagents-tool";
import type { SubagentTurnModel } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import { storedWebSearches } from "@/api/handlers/chat/tools/stored-web-searches";
import type { StoredAnswer } from "@/api/handlers/chat/tools/stored-web-searches";
import {
  holdToolsToSubagentDocuments,
  type SubagentDocumentScope,
} from "@/api/handlers/chat/tools/subagent-document-scope";
import type { SubagentReadSink } from "@/api/handlers/chat/tools/subagent-read-attribution";
import { projectToolMapForSubagent } from "@/api/handlers/chat/tools/subagent-tools";
import {
  createTemplateAuthoringTools,
  createTemplateTools,
  FILL_TEMPLATE_TOOL_NAME,
} from "@/api/handlers/chat/tools/template-tools";
import { CHAT_TOOL_POLICY_KIND } from "@/api/handlers/chat/tools/tool-policy";
import {
  createWebSearchTools,
  FETCH_URL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "@/api/handlers/chat/tools/web-search-tools";
import { createWorkspaceTools } from "@/api/handlers/chat/tools/workspace-tools";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import {
  createSkillTools,
  toActiveEditableSkillContext,
} from "@/api/lib/agent-skills/skill-tools";
import { CHAT_SKILL_SOURCE } from "@/api/lib/agent-skills/skills";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { HAND_WRITTEN_CHAT_TOOLS } from "@/api/lib/ai-execution/local-run-backlog";
import type { CLOUD_ONLY_CHAT_TOOL } from "@/api/lib/ai-execution/local-run-backlog";
import { arrayOrEmpty } from "@/api/lib/array";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { availableRegistryHandlersForOrg } from "@/api/lib/business-registries/credentials";
import type {
  BusinessRegistrySlug,
  RegistryHandler,
} from "@/api/lib/business-registries/dispatch";
import {
  DEFAULT_MANAGED_AI_RESIDENCY,
  type ManagedAIResidency,
} from "@/api/lib/chat/ai-data-policy";
import { CHAT_TOOL_SET_PURPOSE } from "@/api/lib/chat/chat-tool-types";
import type {
  ChatToolMap,
  ChatToolSetPurpose,
  ChatUIToolsFor,
} from "@/api/lib/chat/chat-tool-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  personalContextAllowed,
  type PersonalContextInput,
} from "@/api/lib/chat/thread-context-mode";
import type { ChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { authorizeDocumentWriteAccess } from "@/api/lib/entities/authorize-document-write";
import type {
  DocumentWriteAccess,
  NewDocumentVersionOperation,
} from "@/api/lib/entities/authorize-document-write";
import { shownVersionOf } from "@/api/lib/entity-versions/shown-version";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  CHAT_ONLY_FEATURE_TOOL_DEFINITIONS,
  FEATURE_REGISTRY,
  type FeatureRegistry,
  REMEMBER_TOOL_NAME,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { FIELD_VALUE_WRITE_PERMISSIONS } from "@/api/lib/fields/write-field";
import { resolveEffectiveMatterIds } from "@/api/lib/memory/memory-read-scope";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";
import {
  linkSavedSkillToBuild,
  SKILL_BUILDER_SKILL_NAME,
} from "@/api/lib/skill-builds/store";
import type { LibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import type { ResolvedWebSearchProviders } from "@/api/lib/web-search/select-provider";
import type { McpChatTurn } from "@/api/mcp/chat-facts";
import { isMcpDescriptorFeatureEnabled } from "@/api/mcp/feature-access";
import {
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import { getChatRegistryToolDefinition } from "@/api/mcp/static-tool-definitions";
import { isMcpToolFeatureEnabled } from "@/api/mcp/tool-feature";
import { isAccountAuthorizedForMcpTool } from "@/api/mcp/write-tool-authority";

import type { createCalendarTools } from "./calendar-tools";

const WEB_SEARCH_NATIVE_TOOL_SLUG = "web-search";

/**
 * Combine deploy/BYOK provider availability with the org's native-tool
 * override. `webSearchProviderAvailable` is resolved per request from
 * the org's stored key (or the platform fallback); callers compute it
 * via `loadWebSearchProvidersForOrg`.
 */
const isWebSearchAvailable = ({
  webSearchProviderAvailable,
  disabledNativeToolSlugs,
}: {
  webSearchProviderAvailable: boolean;
  disabledNativeToolSlugs?: readonly string[] | undefined;
}): boolean => {
  const webSearchOrgDisabled =
    disabledNativeToolSlugs?.includes(WEB_SEARCH_NATIVE_TOOL_SLUG) ?? false;
  return webSearchProviderAvailable && !webSearchOrgDisabled;
};

/** Registry name search may use web candidates only when web research is available on this turn. */
const registryWebSearchProvider = (
  webResearchAvailable: boolean,
  webSearchProviders: ResolvedWebSearchProviders,
) => (webResearchAvailable ? webSearchProviders.webSearchProvider : null);

type WebResearchToolsRegisteredProps = {
  webSearchEnabled: boolean;
  webSearchProviders: ResolvedWebSearchProviders;
  disabledNativeToolSlugs?: readonly string[] | undefined;
};

/**
 * Single source of truth for "are `web_search` / `fetch_url`
 * registered on this turn". `getChatTools` uses it to decide
 * registration; prompt construction uses it (via the same inputs) to
 * decide whether to instruct the model to use those tools. Deriving
 * both from one predicate is what prevents the prompt from naming a
 * tool the model was never handed.
 */
const areWebResearchToolsRegistered = ({
  webSearchEnabled,
  webSearchProviders,
  disabledNativeToolSlugs,
}: WebResearchToolsRegisteredProps): boolean =>
  webSearchEnabled &&
  isWebSearchAvailable({
    webSearchProviderAvailable: webSearchProviders.webSearchProvider !== null,
    disabledNativeToolSlugs,
  });

/**
 * Single source of truth for "is `suggest_template_fields` registered
 * on this turn". The tool widens a fill-only role into template
 * authoring, so it maps to `template: ["create"]` rather than the
 * broader `["use"]`. `getChatTools` uses this to decide registration;
 * prompt construction uses it to decide whether the active-template
 * section may steer the model to the tool.
 */
export const areTemplateAuthoringToolsRegistered = (
  memberRole: AuthorizedMemberRole,
): boolean => hasMemberPermission(memberRole, { template: ["create"] });

type SubagentToolsRegisteredProps = {
  delegationDepth?: number | undefined;
  /**
   * The active skill's `excludedChatTools`, when a skill is active. Naming
   * `spawn_subagents` withholds the tool for the turn: a skill whose flow
   * has the user pick each document before it is read cannot let a
   * subagent, which cannot ask them, read on its behalf.
   */
  excludedChatTools?: readonly ExcludableChatToolName[] | undefined;
};

/**
 * Single source of truth for "is `spawn_subagents` registered on this
 * turn". `getChatTools` uses the same `delegationDepth` comparison and
 * skill exclusion to decide registration; prompt construction uses this
 * predicate to decide whether the delegation section may steer the model
 * to the tool. The skill exclusion is one more reason for `false`, never
 * a reason for `true`: the depth cap holds regardless.
 */
export const areSubagentToolsRegistered = ({
  delegationDepth,
  excludedChatTools,
}: SubagentToolsRegisteredProps): boolean =>
  (delegationDepth ?? 0) < SUBAGENT_DELEGATION_DEPTH_CAP &&
  excludedChatTools?.includes(SPAWN_SUBAGENTS_TOOL_NAME) !== true;

type ResolveRegisteredDocxEditModeOptions = {
  activeFile: GetChatToolsProps["activeFile"];
  editApplyMode: ChatEditApplyMode;
  hasActiveDocxEditClient: boolean;
  memberRole: AuthorizedMemberRole;
  recordAuditEventAvailable: boolean;
  requestWorkspaceId: SafeId<"workspace"> | null;
  toolWorkspaceIds: AuthorizedToolWorkspaceIds;
  workspaceStatusById: ReadonlyMap<string, AccessibleWorkspace["status"]>;
};

type ChatRequestWorkspaceOptions = Pick<
  ResolveRegisteredDocxEditModeOptions,
  "requestWorkspaceId" | "toolWorkspaceIds" | "workspaceStatusById"
>;

/** The request's pinned matter as the member sees it, or `null`. */
const chatRequestWorkspace = ({
  requestWorkspaceId,
  toolWorkspaceIds,
  workspaceStatusById,
}: ChatRequestWorkspaceOptions): AccessibleWorkspace | null => {
  if (
    requestWorkspaceId === null ||
    !toolWorkspaceIds.includes(requestWorkspaceId)
  ) {
    return null;
  }
  const status = workspaceStatusById.get(requestWorkspaceId);
  return status === undefined ? null : { id: requestWorkspaceId, status };
};

type ResolveAutoApplyDocxEditAccessOptions = Omit<
  ResolveRegisteredDocxEditModeOptions,
  "editApplyMode" | "hasActiveDocxEditClient"
>;

/**
 * Write access for the automatic `suggest_changes` variant: an editable
 * active DOCX file with a file field, an audit recorder, and the shared
 * document-write gate for a new version of that file.
 */
const resolveAutoApplyDocxEditAccess = ({
  activeFile,
  memberRole,
  recordAuditEventAvailable,
  requestWorkspaceId,
  toolWorkspaceIds,
  workspaceStatusById,
}: ResolveAutoApplyDocxEditAccessOptions): DocumentWriteAccess<NewDocumentVersionOperation> | null => {
  if (
    activeFile?.supportsDocxEdits !== true ||
    activeFile.fileFieldId === undefined ||
    requestWorkspaceId === null ||
    !recordAuditEventAvailable
  ) {
    return null;
  }
  const access = authorizeDocumentWriteAccess({
    authority: memberRole,
    workspace: chatRequestWorkspace({
      requestWorkspaceId,
      toolWorkspaceIds,
      workspaceStatusById,
    }),
    operation: {
      type: "new_version",
      workspaceId: requestWorkspaceId,
      entityId: activeFile.entityId,
    },
  });
  return Result.isOk(access) ? access.value : null;
};

/**
 * Single source of truth for which mutually exclusive DOCX edit tool is
 * registered on a turn. Prompt construction calls the same predicate, so it
 * cannot direct the model to a tool that authorization or active-file state
 * removed from the tool map.
 */
export const resolveRegisteredDocxEditMode = ({
  editApplyMode,
  hasActiveDocxEditClient,
  ...accessOptions
}: ResolveRegisteredDocxEditModeOptions): ChatEditApplyMode | null => {
  // An open draft or template is no matter file: automatic mode has no version
  // to write there, so its edits are queued in the open editor.
  if (
    editApplyMode === CHAT_EDIT_APPLY_MODE.manual ||
    accessOptions.activeFile === undefined
  ) {
    return hasActiveDocxEditClient ? CHAT_EDIT_APPLY_MODE.manual : null;
  }
  return resolveAutoApplyDocxEditAccess(accessOptions) === null
    ? null
    : CHAT_EDIT_APPLY_MODE.auto;
};

type WorkspaceTools = ReturnType<typeof createWorkspaceTools>;
type OrgTools = ReturnType<typeof createOrgTools>;
type ChatExecutionTools = ChatCodeModeToolMap;
type SkillTools = ReturnType<typeof createSkillTools>;
type SkillPackageTools = ReturnType<typeof createSkillPackageTools>;
type SkillBuildTools = ReturnType<typeof createSkillBuildTool>;
type BusinessRegistryTools = ReturnType<typeof createBusinessRegistryTools>;
type BusinessRegistryFilingTools = ReturnType<
  typeof createBusinessRegistryFilingTools
>;
type CounterpartyCheckTools = ReturnType<typeof createCounterpartyCheckTools>;
type BoeTools = ReturnType<typeof createBoeTools>;
type BrowserControlTools = ReturnType<typeof createBrowserControlTool>;
type BrowserSiteNotesTools = ReturnType<typeof createBrowserSiteNotesTools>;
type CourtProceedingTools = ReturnType<typeof createCourtProceedingTools>;
type NormattivaTools = ReturnType<typeof createNormattivaTools>;
/**
 * `suggest_changes` is one tool name with two registrations: the manual,
 * client-executed queue variant and the automatic, server-executed apply
 * variant. A union (not an intersection) so `ChatUITools` sees both shapes.
 */
type SuggestChangesTools =
  | ReturnType<typeof createSuggestChangesTools>
  | ReturnType<typeof createAutoApplySuggestChangesTools>;
type FolioAgentDocTools = ReturnType<typeof createFolioAgentDocTools>;
type CreateDocumentTools = ReturnType<typeof createCreateDocumentTools>;
type CreateWorkspaceDocumentTools = ReturnType<
  typeof createCreateWorkspaceDocumentTools
>;
type WebSearchTools = ReturnType<typeof createWebSearchTools>;
type ChatHistoryTools = ReturnType<typeof createChatHistoryTools>;
type PastChatTools = ReturnType<typeof createPastChatTools>;
type CurrentSkillEditToolName =
  | "create-current-skill-resource"
  | "update-current-skill-body"
  | "update-current-skill-resource";
type CurrentSkillEditTools = Partial<
  Record<CurrentSkillEditToolName, NonNullable<ChatToolMap[string]>>
>;
type TemplateTools = ReturnType<typeof createTemplateTools>;

/**
 * `fill_template` declares `standard` account access on its MCP definition,
 * as its REST route does: the configured demo account is refused it. Chat
 * reads the same declaration, so that account keeps only the read tools.
 */
const withAccountAuthorizedTemplateFill = (
  tools: TemplateTools,
  userEmail: string,
) => {
  const { [FILL_TEMPLATE_TOOL_NAME]: fillTemplate, ...readTools } = tools;
  const definition =
    getChatRegistryToolDefinition(FILL_TEMPLATE_TOOL_NAME) ??
    panic(`${FILL_TEMPLATE_TOOL_NAME} is missing from the static registry`);
  return {
    ...readTools,
    ...(isAccountAuthorizedForMcpTool(userEmail, definition)
      ? { [FILL_TEMPLATE_TOOL_NAME]: fillTemplate }
      : {}),
  };
};
type TemplateAuthoringTools = ReturnType<typeof createTemplateAuthoringTools>;
type FolderConsistencyReviewTools = ReturnType<
  typeof createFolderConsistencyReviewTools
>;
type RegistryDirectTools = ChatDirectReadToolMap & ChatRegistryWriteToolMap;
type SubagentTools = ReturnType<typeof createSpawnSubagentsTool>;
type ShowVisualTools = ReturnType<typeof createShowVisualTools>;
type ShowAppTools = ReturnType<typeof createShowAppTool>;
type SecretTools = ReturnType<typeof createSecretTools>;
type ConnectorTools = ReturnType<typeof createConnectorTools>;

type BuiltInChatTools = ReturnType<typeof createCalendarTools> &
  OrgTools &
  SecretTools &
  ConnectorTools &
  ChatExecutionTools &
  SkillTools &
  SkillPackageTools &
  SkillBuildTools &
  CurrentSkillEditTools &
  BusinessRegistryTools &
  BusinessRegistryFilingTools &
  CounterpartyCheckTools &
  BoeTools &
  BrowserControlTools &
  BrowserSiteNotesTools &
  CourtProceedingTools &
  NormattivaTools &
  WorkspaceTools &
  SuggestChangesTools &
  FolioAgentDocTools &
  CreateDocumentTools &
  CreateWorkspaceDocumentTools &
  WebSearchTools &
  ChatHistoryTools &
  PastChatTools &
  TemplateTools &
  TemplateAuthoringTools &
  FolderConsistencyReviewTools &
  RegistryDirectTools &
  SubagentTools &
  ShowVisualTools &
  ShowAppTools;

export type ChatTools = BuiltInChatTools;

export type ChatBuiltinApprovalToolName = Exclude<
  keyof ChatUIToolsFor<BuiltInChatTools>,
  "ask-user" | "create-document" | "request_secret" | "connect_connector"
>;

type BuiltInChatToolPolicyName =
  keyof BuiltInChatTools | CurrentSkillEditToolName;

/**
 * A turn's `show_app` and the ledger its code-mode reads feed. Every app
 * chat shows presents a public-law read, so without the corpus, or without
 * an origin that stores the turn's answer, a turn offers neither.
 */
const turnAppTools = (
  {
    appTools,
    storedAnswer,
  }: Pick<GetChatToolsProps, "appTools" | "storedAnswer">,
  runRead: ChatScriptReadRunner,
): {
  codeMode: { recordAppRead?: TurnAppLedger["record"] };
  tools: Partial<ShowAppTools>;
} => {
  if (
    appTools === undefined ||
    !isMcpToolFeatureEnabled(SHOW_APP_DEPLOYMENT_FEATURE)
  ) {
    return { codeMode: {}, tools: {} };
  }
  const ledger = createTurnAppLedger({
    stored: storedTurnApps(arrayOrEmpty(storedAnswer?.parts)),
    readAgain: async (read) => await readForApp(read, runRead),
  });
  return {
    codeMode: { recordAppRead: ledger.record },
    tools: createShowAppTool({ ledger, origin: appTools.origin }),
  };
};

type ShowVisualToolsOptions = Parameters<typeof createShowVisualTools>[0];

export type GetChatToolsProps = {
  organizationAIInstructions?: string | undefined;
  /**
   * Only the owning chat turn can issue and store displayed visual resources.
   * The tool set names the handle their store writes through.
   */
  visualTools?:
    | (Omit<ShowVisualToolsOptions, "store"> & {
        createStore: (safeDb: SafeDb) => ShowVisualToolsOptions["store"];
      })
    | undefined;
  /**
   * The owning turn's origin, which mints the parts `show_app` shows. Only a
   * turn that stores its own answer offers the tool.
   */
  appTools?:
    Pick<Parameters<typeof createShowAppTool>[0], "origin"> | undefined;
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  testDependencies?: ChatRegistryContextDeps["testDependencies"] | undefined;
  /**
   * What the turn may draw on that is one person's own
   * (`personalContextAllowed`); the sender's thread decides it. Omitted
   * for tool sets built outside a thread's turn, which are private.
   */
  contextMode?: ChatThreadContextMode | undefined;
  /** Deployment gate; injectable so both disabled and enabled toolsets test. */
  memoryEnabled?: boolean | undefined;
  /**
   * The sender's "Use memory in answers" (`readMemoryInAnswers`): off takes
   * the remember tools away. A turn passes it; omitted means on, the
   * account's default.
   */
  memoryInAnswers?: boolean | undefined;
  calendarTools?: ReturnType<typeof createCalendarTools> | undefined;
  /**
   * The organization has a library book somebody can read
   * (`loadTurnOrganization`). Omitted means none, so no library tools.
   */
  libraryReadable?: boolean | undefined;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  pinServerValidatedWorkspaceId: (workspaceId: SafeId<"workspace">) => boolean;
  organizationId: SafeId<"organization">;
  /**
   * The turn's admission. A run's tool set carries it; a set built only to
   * validate or name tools never executes and has none.
   */
  modelAdmission?: ModelDispatchAdmission | undefined;
  /**
   * Caller's workspace member role. Gates role-restricted tools so a
   * chat-capable role without the matching grant cannot reach them.
   * Template tools require `template: ["use"]` (the same grant the
   * REST fill route enforces), so a role with `template: []` (e.g.
   * external) sees no template tools.
   */
  memberRole: AuthorizedMemberRole;
  // Required (not optional): the template tools eagerly resolve an AI model for
  // usage metering, which needs the org's BYOK config on deployments without a
  // platform provider. A missing value silently falls back and fails there, so
  // every caller must thread it through explicitly.
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  /**
   * The request's scope workspace (or `null` for global chat), for
   * subagent usage metering. Distinct from `toolWorkspaceIds`, which
   * is the (possibly pinned) set of workspaces tools may read/write.
   */
  requestWorkspaceId: SafeId<"workspace"> | null;
  threadId: SafeId<"chatThread">;
  /**
   * The matter this chat is bound to, when any. `null` for global
   * chats. Distinct from `toolWorkspaceIds` (the read-authorized
   * matter set): this is the single matter that scopes workspace
   * memory writes via the `remember` tool.
   */
  workspaceId: SafeId<"workspace"> | null;
  excludedChatHistoryMessageIds?: readonly SafeId<"chatMessage">[] | undefined;
  /** Which earlier chats `search-past-chats` reads; see `resolvePastChatScope`. */
  pastChatScope: PastChatScope;
  userId: SafeId<"user">;
  userEmail: string;
  /** The language the author reads stella in. */
  interfaceLanguage?: UiLocale | undefined;
  // Use `resolveToolWorkspaceIds` to construct this — that helper is
  // the only path that intersects pinned IDs with the currently
  // accessible set, preventing stale stored pins from widening tool
  // authorization.
  toolWorkspaceIds: AuthorizedToolWorkspaceIds;
  activeFile?:
    | {
        entityId: SafeId<"entity">;
        currentVersionId?: SafeId<"entityVersion"> | undefined;
        fileFieldId?: SafeId<"field"> | undefined;
        shownVersion?: ShownVersion | undefined;
        supportsDocxEdits?: boolean | undefined;
      }
    | undefined;
  /** Told once a tool of the turn, or of a subagent, read the version of
   *  `activeFile` that is on screen. */
  onShownVersionRead?: ChatRegistryContextDeps["onShownVersionRead"];
  refRegistry: ChatRefRegistry;
  /**
   * The turn's server-defect memo, shared by every toolset built for this
   * turn (validation, streaming, and subagents via the props re-spread) so a
   * call refused as defective in one toolset stays refused in the others.
   */
  toolDefectMemo: ChatToolDefectMemo;
  /**
   * Who a download link a tool issues is bound to: the member's browser
   * session (`callerDownloadSource(session)`), or a background caller.
   */
  downloadSource: SignedDownloadSource;
  /** Rebuilds live authority for each delayed registry read or write. */
  resolveCurrentExecutionContext?: Parameters<
    typeof buildChatWriteTools
  >[0]["resolveCurrentExecutionContext"];
  /**
   * The turn's anonymization boundary. Threaded into
   * `createSpawnSubagentsTool` so each subagent's own model calls cross
   * the same anonymize/deanonymize boundary as the parent turn; the
   * recursive `buildSubagentToolset` call re-spreads `props`, so nested
   * levels inherit it automatically.
   */
  thirdPartyBoundary: ChatThirdPartyBoundary;
  /**
   * `true` when the request comes from a surface that has a
   * `suggest_changes` client executor mounted (the file overlay's
   * review-queue bridge or the Template Studio's in-document
   * suggestion bridge). Other surfaces (standalone chat, global chat)
   * MUST NOT see this tool: the server has no `execute` for it, the
   * client never calls TanStack ChatClient.addToolResult, and the call
   * would hang.
   */
  hasActiveDocxEditClient: boolean;
  /**
   * `true` only for the file overlay: `activeFile.supportsDocxEdits`,
   * with no Template Studio fallback. Narrower than
   * `hasActiveDocxEditClient` on purpose — only `file-chat-overlay.tsx`
   * mounts the live-editor bridge that resolves the folio-agents read
   * and comment tools via `addToolResult`. Template Studio has no
   * editor ref, so registering those tools there would hang the turn
   * waiting for a client result that never arrives. Gates
   * `createFolioAgentDocTools()` registration below and picks the
   * `suggest_changes` surface options; `suggest_changes` itself stays
   * on the combined `hasActiveDocxEditClient` flag since Template
   * Studio does handle that one.
   */
  hasActiveDocxFileClient: boolean;
  /**
   * Present only when the requesting web surface has a live, permissioned
   * extension executor; absent means the tool is not registered.
   */
  browserExtension?: TurnBrowserExtension | undefined;
  /**
   * Which client executor resolves `suggest_changes` this turn, and so
   * which per-surface schema the model sees. Not derivable from the two
   * flags above: an unsaved generated draft is hosted by the file overlay
   * (full operation set) without being an entity-backed active file.
   */
  docxSuggestionSurface: DocxSuggestionSurface;
  /**
   * Per-thread opt-in for the web_search + fetch_url tools. Combined
   * with FEATURE_WEB_SEARCH (deploy gate), the org's
   * disabledNativeToolSlugs ("web-search" disabled), and the presence
   * of a configured WEB_SEARCH_PROVIDER — all four must hold for the
   * tools to be registered on a turn.
   */
  webSearchEnabled: boolean;
  /**
   * Web-search + url-fetch providers resolved for this org (BYOK key
   * first, platform env key as fallback). Resolve via
   * `loadWebSearchProvidersForOrg`. A null `webSearchProvider` means
   * the feature is unavailable for the org and the tools are skipped.
   */
  webSearchProviders: ResolvedWebSearchProviders;
  externalTools?: LoadedExternalMcpTools["tools"] | undefined;
  /**
   * Native tool slugs (e.g. "ares") the org has disabled in chat.
   * Validation tool sets ignore this — past tool messages must still
   * pass schema validation — so callers should only narrow on the
   * live execution path.
   */
  disabledNativeToolSlugs?: readonly string[] | undefined;
  /**
   * The source chips (public corpora, business registries, MCP connectors)
   * on the turn's latest user message. A turn with any chip reads only the
   * sources they name: script reads are held to them, registry lookups are
   * held to the named registries, and direct tools over other sources are
   * dropped (`source-scope.ts`); subagents inherit them through the props
   * re-spread. Only the run set passes them: the validation set must keep
   * every tool an earlier turn could have used.
   */
  sourceScopes?: readonly ChatSourceScope[] | undefined;
  /**
   * What the turn's latest user message links, as the caller can read it.
   * A script read of another item that only shares a linked item's name is
   * refused; subagents inherit them through the props re-spread. Run set
   * only, like `sourceScopes`.
   */
  mentionedEntities?: readonly MentionedEntity[] | undefined;
  /**
   * The web addresses the user wrote in the turn's latest message, which
   * `fetch_url` may read without a search first. Run set only, like
   * `sourceScopes`; subagents inherit them through the props re-spread.
   */
  latestUserMessageUrls?: readonly string[] | undefined;
  /**
   * What earlier requests of this turn stored of its answer, from the
   * server's own copy. Absent where the set answers no stored turn.
   */
  storedAnswer?: StoredAnswer | undefined;
  /**
   * What a subagent's set may read (`spawn_subagents` sets it per run):
   * listed documents hold every script read to them and drop direct reads.
   */
  subagentDocumentScope?: SubagentDocumentScope | undefined;
  /** A subagent run's record of what its script reads showed its model. */
  subagentReads?: SubagentReadSink | undefined;
  /**
   * The loaded external connectors behind `externalTools`, so a scoped turn
   * keeps a named connector's tools by that connector's own tool list.
   */
  externalConnectors?: readonly ScopedExternalConnector[] | undefined;
  registryDispatch: Record<BusinessRegistrySlug, RegistryHandler>;
  skillMetadata?: ModelOfferedSkills<SkillMetadata> | undefined;
  /**
   * Which skill-gated tools (the skill package tools) the set registers:
   * `turn`, the default, those the turn's skills declare in
   * `stella-required-tools`; `every`, all the caller may have, for the
   * tool-name set skill availability is decided over.
   */
  skillGatedTools?: SkillGatedTools | undefined;
  /**
   * Where the turn may use a bound skill. Absent (validation and tool-name
   * sets, which never run a skill read) means unbound skills only.
   */
  skillBindingScope?: SkillBindingScope | undefined;
  activeSkillContext?: ActiveChatSkillContext | null | undefined;
  recordAuditEvent?: AuditRecorder | undefined;
  /** Records reads that run without an approval, such as `load-skill`. */
  recordReadAuditEvent?: AuditRecorder | undefined;
  /** The operation a skill loaded in this turn counts as a use for; absent
   *  where loads are not counted. */
  skillUseOperationKey?: LibraryUseOperationKey | undefined;
  onSkillLoaded?: Parameters<typeof createSkillTools>[0]["onSkillLoaded"];
  /**
   * Execution-time matter provenance for durable memories created during this
   * turn. The resolver must include the initial prompt/thread scope and refs
   * registered by tools or subagents before the memory write.
   */
  resolveMemorySourceWorkspaceIds?:
    (() => readonly SafeId<"workspace">[]) | undefined;
  /**
   * Status of every accessible (non-deleting) workspace, keyed by id. Threaded
   * into the projected write tools' MCP context so their `ensureActiveWorkspace`
   * gate keeps archived matters read-only, matching MCP/REST writes.
   * `activeWorkspaceIds` includes archived workspaces, so a missing status must
   * NOT default to "active" on the write path; callers supply real statuses
   * from `accessibleWorkspaces`.
   */
  workspaceStatusById: ReadonlyMap<string, AccessibleWorkspace["status"]>;
  /**
   * Current delegation depth; 0 at top level. Subagent toolsets are
   * built by re-invoking `getChatTools` with `depth + 1` (see
   * `createSpawnSubagentsTool`'s `buildSubagentToolset`), which is how
   * `spawn_subagents` stops being registered past
   * `SUBAGENT_DELEGATION_DEPTH_CAP`.
   */
  delegationDepth?: number | undefined;
  /**
   * The parent turn's model; a `deep` subagent runs on it. Absent: the
   * chat role's default.
   */
  subagentTurnModel?: SubagentTurnModel | undefined;
  /**
   * Narrows the finished tool set before it is returned (a subagent's
   * projection). Applied here rather than by the caller so what a code-mode
   * script is told it can call directly is the set the loop really holds.
   */
  projectToolSet?: ((tools: ChatToolMap) => ChatToolMap) | undefined;
  /**
   * Which DOCX-edit review mode this turn uses; defaults to
   * `DEFAULT_CHAT_EDIT_APPLY_MODE` ("auto": AI edits auto-apply as
   * tracked changes by default). Picks which `suggest_changes` variant is
   * registered: the manual, client-executed queue variant or the automatic,
   * server-executed apply variant -- exactly one per turn, never both.
   * Neither registers when the apply variant's own preconditions (an
   * entity-backed active DOCX file, `entity:update`, active matter) fail to
   * hold in "auto" mode -- e.g. Template Studio, which has no entity-backed
   * `activeFile`, must explicitly pass "manual" to keep its DOCX-edit tool.
   */
  editApplyMode?: ChatEditApplyMode | undefined;
  /**
   * Redline representation the automatic `suggest_changes` variant applies
   * operations with; defaults to `DEFAULT_DOCX_EDIT_REPRESENTATION`.
   * Ignored in `manual` mode.
   */
  docxEditRepresentation?: DocxEditRepresentation | undefined;
  /**
   * Defaults to `run`. The `validation` set widens every group a run can gate
   * out between two requests on one thread:
   *
   * - DOCX edits: a pending call was issued under the mode selected on the
   *   previous request, so its call/result must remain schema-valid even if the
   *   user changed the composer mode before approving it. Both variants share
   *   the `suggest_changes` name, so widening registers the queue variant
   *   whenever a client surface exists (its schemas admit a persisted call of
   *   either variant) and falls back to the apply variant when only its
   *   preconditions hold. A run still receives exactly one DOCX edit tool.
   * - `remember`: historical calls must remain schema-valid after the
   *   deployment feature is disabled, even though a run must no longer
   *   advertise or execute the tool.
   * - Skill catalog tools: see `createSkillTools`.
   */
  purpose?: ChatToolSetPurpose | undefined;
  /** Fresh abort budget for server-side tools that make their own AI request. */
  createAIAbortSignal?: (() => AbortSignal) | undefined;
  /** Preserve the request's provider prompt-cache setting in nested review. */
  promptCachingEnabled?: boolean | undefined;
  usageLane?: UsageEventLane | undefined;
};

const createCreateDocumentTools = () => ({
  [CREATE_DOCUMENT_TOOL_NAME]: createCreateDocumentTool(),
});

type CreateWorkspaceDocumentChatToolsProps = Pick<
  GetChatToolsProps,
  | "memberRole"
  | "delegationDepth"
  | "organizationId"
  | "recordAuditEvent"
  | "refRegistry"
  | "requestWorkspaceId"
  | "scopedDb"
  | "toolWorkspaceIds"
  | "userId"
  | "workspaceStatusById"
>;

/**
 * Registers `create_matter_document` only when the shared document-write gate
 * admits a create in the request's pinned matter; the tool repeats the
 * per-write step on every call.
 */
const createAuthorizedWorkspaceDocumentTools = ({
  memberRole,
  organizationId,
  recordAuditEvent,
  refRegistry,
  requestWorkspaceId,
  scopedDb,
  toolWorkspaceIds,
  userId,
  workspaceStatusById,
}: CreateWorkspaceDocumentChatToolsProps): Partial<CreateWorkspaceDocumentTools> => {
  if (requestWorkspaceId === null || recordAuditEvent === undefined) {
    return {};
  }
  const access = authorizeDocumentWriteAccess({
    authority: memberRole,
    workspace: chatRequestWorkspace({
      requestWorkspaceId,
      toolWorkspaceIds,
      workspaceStatusById,
    }),
    operation: { type: "create", workspaceId: requestWorkspaceId },
  });
  if (Result.isError(access)) {
    return {};
  }

  return createCreateWorkspaceDocumentTools({
    scopedDb,
    organizationId,
    userId,
    access: access.value,
    recordAuditEvent,
    refRegistry,
  });
};

type CreateAuthorizedWorkspaceToolsProps = Pick<
  GetChatToolsProps,
  | "memberRole"
  | "recordAuditEvent"
  | "refRegistry"
  | "scopedDb"
  | "toolWorkspaceIds"
  | "userId"
  | "workspaceStatusById"
> & { forValidation: boolean };

/**
 * Workspace tools write field values, so they are offered only to a member
 * whose authority covers that write (the field owner re-checks it on every
 * call). Validation keeps them so a persisted call still parses. When the
 * chat is not pinned to any specific matter, `toolWorkspaceIds` is the user's
 * full accessible set; the matter is resolved per-call by the chat client
 * (sticky thread-local matter or matter-pick UI). A chat turn runs on the
 * member's own session, so its authority is the unattenuated role.
 */
const createAuthorizedWorkspaceTools = ({
  forValidation,
  memberRole,
  recordAuditEvent,
  refRegistry,
  scopedDb,
  toolWorkspaceIds,
  userId,
  workspaceStatusById,
}: CreateAuthorizedWorkspaceToolsProps): WorkspaceTools => {
  if (
    !forValidation &&
    !hasMemberPermission(memberRole, FIELD_VALUE_WRITE_PERMISSIONS)
  ) {
    return {};
  }
  return createWorkspaceTools({
    allowedWorkspaceIds: toolWorkspaceIds,
    fieldWriter: {
      authority: memberRole,
      recordAuditEvent,
      userId,
      workspaceStatusById,
    },
    refRegistry,
    scopedDb,
  });
};

const matterWithStatus = (
  id: SafeId<"workspace"> | null,
  statusById: GetChatToolsProps["workspaceStatusById"],
) => {
  const status = id === null ? undefined : statusById.get(id);
  return id === null || status === undefined ? null : { id, status };
};

/** The turn's own chat, as a registry tool that reads it is told. */
const chatTurnOf = ({
  contextMode = CHAT_THREAD_CONTEXT_MODE.private,
  pastChatScope,
  refRegistry,
  resolveMemorySourceWorkspaceIds,
  safeDb,
  workspaceId,
  workspaceStatusById,
}: Pick<
  GetChatToolsProps,
  | "contextMode"
  | "pastChatScope"
  | "refRegistry"
  | "resolveMemorySourceWorkspaceIds"
  | "safeDb"
  | "workspaceId"
  | "workspaceStatusById"
>): McpChatTurn => ({
  type: "chat",
  contextMode,
  memoryOrigin:
    resolveMemorySourceWorkspaceIds === undefined
      ? null
      : {
          matter: matterWithStatus(workspaceId, workspaceStatusById),
          reads: "known",
          safeDb,
          sourceMatterIds: resolveMemorySourceWorkspaceIds,
          sourceMessageId: null,
          toDurableText: refRegistry.toDurableRefText,
        },
  matterIds: resolveEffectiveMatterIds({
    contextMatterIds:
      pastChatScope.type === PAST_CHAT_SCOPE_TYPE.matters
        ? pastChatScope.workspaceIds
        : [],
    workspaceId,
  }),
  readMatters: refRegistry.readMatters,
});

type TurnReadOfferOptions = {
  forValidation: boolean;
  libraryReadable: boolean | undefined;
  memoryEnabled: boolean;
};

/**
 * The registry reads a turn offers. The library's come once the organization
 * holds a readable book. A shared thread keeps them: a thread is shared only
 * inside its organization, and every member who may read a matter may open
 * every library book.
 */
const registryReadNamesForTurn = ({
  forValidation,
  libraryReadable = false,
  memoryEnabled,
}: TurnReadOfferOptions): readonly ProjectedDirectReadToolName[] => [
  ...(memoryEnabled || forValidation
    ? ([SEARCH_MEMORY_TOOL_NAME] as const)
    : []),
  ...(libraryReadable || forValidation
    ? ([SEARCH_LIBRARY_TOOL_NAME, READ_LIBRARY_SECTION_TOOL_NAME] as const)
    : []),
];

const registryReadToolsForTurn = ({
  forValidation,
  libraryReadable,
  memoryEnabled,
  ...props
}: Omit<
  Parameters<typeof buildChatDirectReadTools>[0],
  "featureGate" | "toolNames"
> &
  TurnReadOfferOptions) =>
  buildChatDirectReadTools({
    ...props,
    featureGate: forValidation ? "call-time" : "applied",
    toolNames: registryReadNamesForTurn({
      forValidation,
      libraryReadable,
      memoryEnabled,
    }),
    // A chat's own matter stays readable beside the matters pinned to it.
    toolWorkspaceIds: intersectAccessibleWorkspaceIds({
      pinnedIds: [
        ...new Set([...props.toolWorkspaceIds, ...props.chatTurn.matterIds]),
      ],
      accessibleWorkspaceIds: [...props.workspaceStatusById.keys()].map(
        brandPersistedWorkspaceId,
      ),
    }),
  });

/* Contract-owned so browser approval UX and server enforcement cannot drift. */
BUILT_IN_CHAT_TOOL_POLICY_KINDS satisfies Record<
  BuiltInChatToolPolicyName,
  (typeof CHAT_TOOL_POLICY_KIND)[keyof typeof CHAT_TOOL_POLICY_KIND]
>;
true satisfies Exclude<
  keyof typeof BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  BuiltInChatToolPolicyName
> extends never
  ? true
  : never;

/** Built-in tools no registry projection serves, whichever side runs them. */
type HandWrittenChatToolName = Exclude<
  BuiltInChatToolPolicyName,
  keyof typeof MCP_CHAT_TOOL_POLICY_KINDS
>;

/**
 * What a local run has in place of a chat tool: a feature of its harness
 * (`packages/agent-engine`), or the MCP server's tool of the same name.
 */
type HarnessChatFeature =
  | "browser"
  | "member_question"
  | "output_files"
  | "subagents"
  | "suggest_changes"
  | "web_access";

HAND_WRITTEN_CHAT_TOOLS satisfies Record<
  HandWrittenChatToolName,
  HarnessChatFeature | typeof CLOUD_ONLY_CHAT_TOOL
>;
true satisfies Exclude<
  keyof typeof HAND_WRITTEN_CHAT_TOOLS,
  HandWrittenChatToolName
> extends never
  ? true
  : never;

export const SKILL_GATED_TOOLS = {
  every: "every",
  turn: "turn",
} as const;
type SkillGatedTools =
  (typeof SKILL_GATED_TOOLS)[keyof typeof SKILL_GATED_TOOLS];

/**
 * Every tool the turn's skills require: the active skill's, and each skill
 * the model is offered this turn (an `auto` skill, or one the user invoked),
 * which may be loaded mid-turn and so needs its tools from the start.
 */
const skillDeclaredToolNames = ({
  activeSkillContext,
  skills,
}: {
  activeSkillContext: ActiveChatSkillContext | null | undefined;
  skills: ModelOfferedSkills<SkillMetadata> | undefined;
}): ReadonlySet<string> => {
  const names = new Set(activeSkillContext?.requiredTools);
  // Absent when the caller loaded no catalog.
  if (skills !== undefined) {
    for (const skill of skills) {
      for (const name of readSkillRequiredTools(skill.metadata)) {
        names.add(name);
      }
    }
  }
  return names;
};

/**
 * The active skill's chat declarations as a turn's tool set honours them. The
 * streaming set applies both; the validation set ignores both, since neither
 * a read's laziness nor a withheld tool changes how a persisted call parses.
 */
const honouredSkillDeclarations = ({
  activeSkillContext,
  forValidation,
}: {
  activeSkillContext: ActiveChatSkillContext | null | undefined;
  forValidation: boolean;
}): Pick<
  ActiveChatSkillContext,
  "documentedChatReads" | "excludedChatTools"
> =>
  forValidation || !activeSkillContext
    ? { documentedChatReads: [], excludedChatTools: [] }
    : {
        documentedChatReads: activeSkillContext.documentedChatReads,
        excludedChatTools: activeSkillContext.excludedChatTools,
      };

type CreateSecretToolsForTurnProps = Pick<
  GetChatToolsProps,
  | "delegationDepth"
  | "memberRole"
  | "organizationId"
  | "purpose"
  | "recordAuditEvent"
  | "safeDb"
  | "threadId"
  | "thirdPartyBoundary"
  | "userId"
>;

const createSecretToolsForTurn = ({
  delegationDepth,
  memberRole,
  organizationId,
  purpose,
  recordAuditEvent,
  safeDb,
  threadId,
  thirdPartyBoundary,
  userId,
}: CreateSecretToolsForTurnProps): Partial<SecretTools> => {
  if ((delegationDepth ?? 0) > 0) {
    return {};
  }
  if (purpose === CHAT_TOOL_SET_PURPOSE.validation) {
    return createSecretTools({
      safeDb,
      organizationId,
      userId,
      threadId,
      purpose: "validation",
    });
  }
  if (thirdPartyBoundary.type !== "raw") {
    return {};
  }
  if (!hasMemberPermission(memberRole, { integration: ["create"] })) {
    return {};
  }
  if (recordAuditEvent === undefined) {
    return {};
  }
  return createSecretTools({
    safeDb,
    organizationId,
    userId,
    threadId,
    purpose: "run",
    recordAuditEvent,
  });
};

/**
 * What a turn offers of the tools that act with one person's own context
 * (`personalContextAllowed`): all of them in a private thread, none of them
 * in a shared one. Validation registers every tool a stored call may name.
 */
const personalToolsForTurn = (
  props: GetChatToolsProps,
  forValidation: boolean,
) => {
  const allowed = (input: PersonalContextInput): boolean =>
    forValidation ||
    personalContextAllowed(
      props.contextMode ?? CHAT_THREAD_CONTEXT_MODE.private,
      input,
    );
  const { purpose = CHAT_TOOL_SET_PURPOSE.run } = props;
  return {
    browserExtension: allowed("browser") ? props.browserExtension : undefined,
    calendarTools: allowed("calendar") ? props.calendarTools : undefined,
    connectorTools: allowed("externalConnectors")
      ? createConnectorToolsForTurn({
          safeDb: props.safeDb,
          organizationId: props.organizationId,
          userId: props.userId,
          delegationDepth: props.delegationDepth,
          memberRole: props.memberRole,
          purpose,
        })
      : {},
    memoryEnabled: allowed("memoryWrites") && resolveMemoryEnabled(props),
    pastChats: allowed("pastChats"),
    skillBuild: allowed("skillBuild"),
    // The chat's own history stays readable; other chats only where past
    // chats are.
    historyScope: allowed("pastChats")
      ? props.pastChatScope
      : { type: PAST_CHAT_SCOPE_TYPE.none },
    secretTools: allowed("secrets")
      ? createSecretToolsForTurn({
          delegationDepth: props.delegationDepth,
          memberRole: props.memberRole,
          organizationId: props.organizationId,
          purpose,
          recordAuditEvent: props.recordAuditEvent,
          safeDb: props.safeDb,
          threadId: props.threadId,
          thirdPartyBoundary: props.thirdPartyBoundary,
          userId: props.userId,
        })
      : {},
  };
};

const resolveMemoryEnabled = (props: GetChatToolsProps) => {
  if (props.memoryInAnswers === false) {
    return false;
  }
  if (props.memoryEnabled !== undefined) {
    return props.memoryEnabled;
  }
  return isMcpDescriptorFeatureEnabled({
    context: {
      featureAccessSnapshot: props.featureAccessSnapshot,
      organizationId: props.organizationId,
      userId: props.userId,
    },
    kind: "tools",
    id: REMEMBER_TOOL_NAME,
    featureId: AI_MEMORY_FEATURE_ID,
  });
};

const nativeSourceTools = ({
  disabledNativeToolSlugs,
  organizationId,
  sourceScopes,
  thirdPartyBoundary,
}: Pick<GetChatToolsProps, "disabledNativeToolSlugs" | "organizationId"> & {
  sourceScopes: readonly ChatSourceScope[];
  thirdPartyBoundary: ChatThirdPartyBoundary;
}) => ({
  boeTools: disabledNativeToolSlugs?.includes("boe") ? {} : createBoeTools(),
  courtProceedingTools:
    thirdPartyBoundary.type === "raw" &&
    !disabledNativeToolSlugs?.includes("infosoud")
      ? createCourtProceedingTools(
          actionRequestObserver(
            organizationId,
            ACTION_COST_CALL_KIND.registryRequest,
          ),
          { sourceScope: sourceScopes.length === 0 ? "unscoped" : "case-law" },
        )
      : {},
  normattivaTools: disabledNativeToolSlugs?.includes("normattiva")
    ? {}
    : createNormattivaTools(),
});

/**
 * The Czech Collection of Deeds rides on the Czech company register: an
 * organization without it pays no tokens. Filings name people and carry whole
 * documents, so anonymized or source-scoped turns never see them.
 */
export const businessRegistryFilingToolsForTurn = ({
  sourceScopes,
  thirdPartyBoundary,
  ...options
}: Parameters<typeof createBusinessRegistryFilingTools>[0] & {
  sourceScopes: readonly ChatSourceScope[];
  thirdPartyBoundary: ChatThirdPartyBoundary;
}) =>
  thirdPartyBoundary.type === "raw" && sourceScopes.length === 0
    ? createBusinessRegistryFilingTools(options)
    : {};

type CreateConnectorToolsForTurnProps = Pick<
  GetChatToolsProps,
  | "delegationDepth"
  | "memberRole"
  | "purpose"
  | "safeDb"
  | "organizationId"
  | "userId"
>;

/**
 * Connecting sends nothing from the conversation to the connector, so the
 * tool is offered in anonymized mode too. Only the top-level turn has a card
 * to answer it, and only members who may connect integrations are asked.
 */
const createConnectorToolsForTurn = ({
  delegationDepth,
  memberRole,
  purpose,
  safeDb,
  organizationId,
  userId,
}: CreateConnectorToolsForTurnProps): Partial<ConnectorTools> => {
  if ((delegationDepth ?? 0) > 0) {
    return {};
  }
  if (purpose === CHAT_TOOL_SET_PURPOSE.validation) {
    return createConnectorTools({ safeDb, organizationId, userId });
  }
  if (!hasMemberPermission(memberRole, { integration: ["create"] })) {
    return {};
  }
  return createConnectorTools({ safeDb, organizationId, userId });
};

/**
 * Chat's browser tool, when the member's browser offers it, and the website
 * notes that travel with it: read before browsing a website, kept current
 * after. A stored notes call validates in any later turn.
 */
const browserToolsForTurn = ({
  browserExtension,
  forValidation,
  organizationId,
  recordAuditEvent,
  safeDb,
  userId,
}: Pick<
  GetChatToolsProps,
  | "browserExtension"
  | "organizationId"
  | "recordAuditEvent"
  | "safeDb"
  | "userId"
> & { forValidation: boolean }) => {
  const offered =
    browserExtension !== undefined &&
    browserExtensionPolicy(browserExtension).toolOffered;
  return {
    browserControlTools: offered ? createBrowserControlTool() : {},
    browserSiteNotesTools:
      (offered || forValidation) && recordAuditEvent !== undefined
        ? createBrowserSiteNotesTools({
            owner: { organizationId, userId },
            recordAuditEvent,
            safeDb,
          })
        : {},
  };
};

/**
 * The build record of a chat that runs stella's own skill builder: offered in
 * the author's top-level turn only, since the record is private to them.
 * `buildThread` is null in every other turn.
 */
const skillBuildForTurn = (
  props: GetChatToolsProps,
  { allowed, forValidation }: { allowed: boolean; forValidation: boolean },
) => {
  const { activeSkillContext, delegationDepth, recordAuditEvent } = props;
  const building =
    allowed &&
    hasMemberPermission(props.memberRole, { agentSkill: ["create"] }) &&
    (delegationDepth ?? 0) === 0 &&
    activeSkillContext?.source === CHAT_SKILL_SOURCE.builtIn &&
    activeSkillContext.toolName === SKILL_BUILDER_SKILL_NAME;
  if (recordAuditEvent === undefined || !(building || forValidation)) {
    return { buildThread: null, tools: {} };
  }
  const buildThread = {
    interfaceLanguage: props.interfaceLanguage ?? null,
    owner: { organizationId: props.organizationId, userId: props.userId },
    recordAuditEvent,
    safeDb: props.safeDb,
    threadId: props.threadId,
  };
  return {
    buildThread,
    tools: createSkillBuildTool({
      ...buildThread,
      memberRole: props.memberRole,
    }),
  };
};

type BuildChatToolsProps = GetChatToolsProps & {
  /**
   * The turn's own handle, as its caller passed it. `safeDb` and `scopedDb`
   * here read the member's matters live; this one only records what the turn
   * already did.
   */
  turnSafeDb: SafeDb;
};

const buildChatTools = (props: BuildChatToolsProps): ChatToolMap => {
  const {
    featureAccessSnapshot,
    testDependencies,
    safeDb,
    scopedDb,
    pinServerValidatedWorkspaceId,
    organizationId,
    modelAdmission,
    memberRole,
    orgAIConfig,
    managedAIResidency,
    requestWorkspaceId,
    threadId,
    excludedChatHistoryMessageIds,
    pastChatScope,
    userId,
    userEmail,
    toolWorkspaceIds,
    activeFile,
    refRegistry,
    toolDefectMemo,
    downloadSource,
    resolveCurrentExecutionContext,
    thirdPartyBoundary,
    hasActiveDocxEditClient,
    hasActiveDocxFileClient,
    docxSuggestionSurface,
    webSearchEnabled,
    webSearchProviders,
    externalTools,
    disabledNativeToolSlugs,
    sourceScopes = [],
    mentionedEntities = [],
    latestUserMessageUrls,
    storedAnswer,
    externalConnectors = [],
    registryDispatch,
    skillMetadata,
    skillBindingScope = NO_SKILL_BINDING_SCOPE,
    activeSkillContext,
    recordAuditEvent,
    recordReadAuditEvent,
    skillUseOperationKey,
    onSkillLoaded,
    workspaceStatusById,
    editApplyMode = DEFAULT_CHAT_EDIT_APPLY_MODE,
    docxEditRepresentation = DEFAULT_DOCX_EDIT_REPRESENTATION,
    purpose = CHAT_TOOL_SET_PURPOSE.run,
    skillGatedTools = SKILL_GATED_TOOLS.turn,
    createAIAbortSignal = () => AbortSignal.timeout(120_000),
    promptCachingEnabled = false,
    usageLane,
  } = props;
  const forValidation = purpose === CHAT_TOOL_SET_PURPOSE.validation;
  const personal = personalToolsForTurn(props, forValidation);
  const { memoryEnabled } = personal;
  const skillDeclarations = honouredSkillDeclarations({
    activeSkillContext,
    forValidation,
  });
  const orgTools = createOrgTools({
    accessibleWorkspaceIds: toolWorkspaceIds,
    organizationId,
    scopedDb,
  });
  const { connectorTools, secretTools } = personal;
  // The nested review request sends the selected documents to the configured
  // model. Until that request accepts the chat anonymization boundary, do not
  // advertise a tool whose raw file reads would contradict anonymized mode.
  const folderConsistencyReviewTools =
    thirdPartyBoundary.type === "raw"
      ? createFolderConsistencyReviewTools({
          createAbortSignal: createAIAbortSignal,
          organizationId,
          modelAdmission,
          orgAIConfig,
          managedAIResidency,
          promptCachingEnabled,
          refRegistry,
          safeDb,
          shownVersion: shownVersionOf(activeFile),
          toolWorkspaceIds,
          userId,
          usageLane,
        })
      : {};
  const webResearchAvailable = areWebResearchToolsRegistered({
    webSearchEnabled,
    webSearchProviders,
    disabledNativeToolSlugs,
  });
  // Chat's code-execution surface, projected from the MCP registry through the
  // hardened sandbox: the single `execute_typescript` runner plus its
  // `discover_tools` companion. Replaces the hand-written run-stella-query /
  // describe-stella-api pair; the read functions it exposes as `external_*`
  // bindings are ref-mediated, so no tenant UUID reaches the model. The
  // active skill's documented reads are eager on the streaming set only; the
  // validation set ignores them, as it ignores the exclusion below, since
  // laziness does not change a tool's schema.
  // A script run reads the turn's finished tool set (assigned at the end), so
  // a script that calls a direct tool is told to call it directly.
  let scriptCallTools: ChatScriptCallTools = {
    directTools: [],
    unavailableReasons: new Map(),
  };
  const scriptReadProps = {
    sourceScopes,
    mentionedEntities,
    subagentDocumentScope: props.subagentDocumentScope,
    subagentReads: props.subagentReads,
    featureAccessSnapshot,
    testDependencies,
    memberRole,
    organizationId,
    recordAuditEvent,
    refRegistry,
    ...(resolveCurrentExecutionContext === undefined
      ? {}
      : { resolveCurrentExecutionContext }),
    safeDb,
    scopedDb,
    shownVersion: shownVersionOf(activeFile),
    onShownVersionRead: props.onShownVersionRead,
    toolDefectMemo,
    toolWorkspaceIds,
    userId,
    userEmail,
    workspaceStatusById,
  };
  const turnApps = turnAppTools(
    props,
    createChatScriptReadRunner(scriptReadProps),
  );
  const executionTools = buildChatCodeModeTools({
    ...scriptReadProps,
    ...turnApps.codeMode,
    documentedReads: skillDeclarations.documentedChatReads,
    scriptCallTools: () => scriptCallTools,
  });
  const editSnapshot = toActiveEditableSkillContext(activeSkillContext);
  const skillTools = createSkillTools({
    editSnapshot,
    activeSkillContext,
    bindingScope: skillBindingScope,
    organizationId,
    purpose,
    recordAuditEvent,
    recordReadAuditEvent,
    safeDb,
    skills: skillMetadata,
    skillUseOperationKey,
    onSkillLoaded,
    userId,
  });
  const skillBuild = skillBuildForTurn(props, {
    allowed: personal.skillBuild,
    forValidation,
  });
  const skillPackageTools = createSkillPackageTools({
    onSaved: async (skillId, copyVersion) => {
      if (skillBuild.buildThread !== null) {
        await linkSavedSkillToBuild({
          ...skillBuild.buildThread,
          skillId,
          copyVersion,
        });
      }
    },
    editSnapshot,
    memberRole,
    offer:
      forValidation || skillGatedTools === SKILL_GATED_TOOLS.every
        ? { type: "every" }
        : {
            type: "declared",
            names: skillDeclaredToolNames({
              activeSkillContext,
              skills: skillMetadata,
            }),
          },
    organizationId,
    recordAuditEvent,
    safeDb,
    scopedDb,
    userId,
  });
  // Unified business-registry tool: register once with a dynamic
  // `jurisdiction` enum derived from the per-adapter native-tool
  // enablement. Adapters are filtered by organization/deployment credential
  // availability, then by org-level native-tool enablement. Empty list means the tool isn't
  // registered at all (no dead picker for the model).
  const businessRegistryHandlers = availableRegistryHandlersForOrg({
    disabledNativeToolSlugs,
    dispatch: registryDispatch,
  });
  // Registry chips hold every lookup to the registries they name.
  const registryScope = scopedRegistries({
    scopes: sourceScopes,
    enabled: businessRegistryHandlers,
  });
  const businessRegistryTools = createBusinessRegistryTools({
    organizationId,
    enabledHandlers: businessRegistryHandlers,
    webSearchProvider: registryWebSearchProvider(
      webResearchAvailable,
      webSearchProviders,
    ),
    scopeCall: businessRegistryCallScope(registryScope),
  });
  const businessRegistryFilingTools = businessRegistryFilingToolsForTurn({
    enabledHandlers: businessRegistryHandlers,
    organizationId,
    userId,
    scopedDb,
    refRegistry,
    downloadSource,
    sourceScopes,
    thirdPartyBoundary,
  });
  // Findings name natural persons with birth dates and identifiers, which the
  // anonymization boundary cannot redact, so anonymized chat never sees them.
  const counterpartyCheckTools =
    thirdPartyBoundary.type === "raw"
      ? createCounterpartyCheckTools({ scopedDb, organizationId })
      : {};
  const { boeTools, courtProceedingTools, normattivaTools } = nativeSourceTools(
    {
      disabledNativeToolSlugs,
      organizationId,
      sourceScopes,
      thirdPartyBoundary,
    },
  );
  const { browserControlTools, browserSiteNotesTools } = browserToolsForTurn({
    browserExtension: personal.browserExtension,
    forValidation,
    organizationId,
    recordAuditEvent,
    safeDb,
    userId,
  });
  const { webSearchProvider, urlFetcher } = webSearchProviders;
  // The `webSearchProvider !== null` re-check narrows the type for
  // createWebSearchTools; it is implied by `webResearchAvailable`.
  const webSearchTools =
    webResearchAvailable && webSearchProvider !== null
      ? createWebSearchTools({
          webSearchProvider,
          urlFetcher,
          latestUserMessageUrls,
          storedSearches: storedWebSearches(storedAnswer),
          observeWebSearch: actionRequestObserver(
            organizationId,
            ACTION_COST_CALL_KIND.webSearchRequest,
          ).onRequest,
        })
      : {};
  // `editApplyMode === "auto"` also requires the client-executed manual
  // tool to stay OFF: the two review modes are mutually exclusive tool
  // surfaces (see `editApplyMode`'s doc comment), never both registered
  // for the same turn.
  const registeredDocxEditMode = resolveRegisteredDocxEditMode({
    activeFile,
    editApplyMode,
    hasActiveDocxEditClient,
    memberRole,
    recordAuditEventAvailable: recordAuditEvent !== undefined,
    requestWorkspaceId,
    toolWorkspaceIds,
    workspaceStatusById,
  });
  const autoApplyDocxEditAccess = resolveAutoApplyDocxEditAccess({
    activeFile,
    memberRole,
    recordAuditEventAvailable: recordAuditEvent !== undefined,
    requestWorkspaceId,
    toolWorkspaceIds,
    workspaceStatusById,
  });
  const automaticDocxEditAvailableForValidation =
    forValidation && autoApplyDocxEditAccess !== null;
  // Exactly one `suggest_changes` registration per turn.
  //
  // Manual: the client-executed queue variant. The file overlay queues into
  // the review panel with the full operation set; Template Studio renders
  // in-document text replacements only, so it gets the narrower schema.
  // Same tool, per-surface options. Validation widening also lands here:
  // its raw JSON Schema input and absent output schema admit a persisted
  // call of either variant, whereas the apply variant's output schema would
  // reject a persisted queue result.
  //
  // Auto: the server-executed apply variant. It writes a new entity
  // version directly instead of queuing suggestions into the browser review
  // panel. Registered ONLY when the session opted into headless apply
  // (`editApplyMode === "auto"`) and `resolveAutoApplyDocxEditAccess` holds:
  // an editable active DOCX file, an audit recorder, and the shared
  // document-write gate (`authorizeDocumentWriteAccess`) for a new version of
  // that file. The tool repeats the per-write step (`authorizeDocumentWrite`)
  // on every call; the remaining narrowings below only refine the types.
  const manualSuggestChangesRegistered =
    registeredDocxEditMode === CHAT_EDIT_APPLY_MODE.manual ||
    (forValidation && hasActiveDocxEditClient);
  const autoApplySuggestChangesTarget =
    !manualSuggestChangesRegistered &&
    (registeredDocxEditMode === CHAT_EDIT_APPLY_MODE.auto ||
      automaticDocxEditAvailableForValidation) &&
    autoApplyDocxEditAccess !== null &&
    activeFile?.currentVersionId !== undefined &&
    activeFile.fileFieldId !== undefined &&
    recordAuditEvent !== undefined
      ? {
          access: autoApplyDocxEditAccess,
          expectedCurrentVersionId: activeFile.currentVersionId,
          fileFieldId: activeFile.fileFieldId,
          recordAuditEvent,
        }
      : null;
  const resolveSuggestChangesTools = () => {
    if (manualSuggestChangesRegistered) {
      return createSuggestChangesTools(docxSuggestionSurface);
    }
    if (autoApplySuggestChangesTarget === null) {
      return {};
    }
    return createAutoApplySuggestChangesTools({
      ...autoApplySuggestChangesTarget,
      safeDb,
      organizationId,
      userId,
      docxEditRepresentation,
    });
  };
  const suggestChangesTools = resolveSuggestChangesTools();
  // The contract classifies `suggest_changes` as a mutation for the apply
  // variant. The queue variant never writes (the per-suggestion Accept is
  // the human gate), so it runs without a chat-level approval.
  const policyKinds = {
    ...BUILT_IN_CHAT_TOOL_POLICY_KINDS,
    [SUGGEST_CHANGES_TOOL_NAME]: manualSuggestChangesRegistered
      ? CHAT_TOOL_POLICY_KIND.internal
      : BUILT_IN_CHAT_TOOL_POLICY_KINDS[SUGGEST_CHANGES_TOOL_NAME],
  };
  // Narrower than `suggest_changes` above: only the file overlay mounts
  // the live-editor bridge that resolves these via `addToolResult` (see
  // `hasActiveDocxFileClient` doc comment). Template Studio has no editor
  // ref, so the tools must stay unregistered there rather than hang
  // waiting for a client result.
  const folioAgentDocTools = hasActiveDocxFileClient
    ? createFolioAgentDocTools()
    : {};
  const historyTools = createChatHistoryTools({
    excludedMessageIds: excludedChatHistoryMessageIds,
    organizationId,
    pastChatScope: personal.historyScope,
    refRegistry,
    safeDb,
    threadId,
    userId,
  });
  const {
    [SEARCH_PAST_CHATS_TOOL_NAME]: searchPastChatsTool,
    [SEARCH_ALL_PAST_CHATS_TOOL_NAME]: searchAllPastChatsTool,
  } = createPastChatTools({
    organizationId,
    refRegistry,
    safeDb,
    scope: pastChatScope,
    threadId,
    userId,
  });
  // The approval-gated widening only exists when the default search is
  // narrower than all chats. Validation registers it regardless, since a
  // persisted call may come from a turn with a different scope.
  const pastChatTools = personal.pastChats
    ? {
        [SEARCH_PAST_CHATS_TOOL_NAME]: searchPastChatsTool,
        ...(pastChatScope.type === PAST_CHAT_SCOPE_TYPE.matters || forValidation
          ? { [SEARCH_ALL_PAST_CHATS_TOOL_NAME]: searchAllPastChatsTool }
          : {}),
      }
    : {};

  const workspaceTools = createAuthorizedWorkspaceTools({
    forValidation,
    memberRole,
    recordAuditEvent,
    refRegistry,
    scopedDb,
    toolWorkspaceIds,
    userId,
    workspaceStatusById,
  });

  // Template library tools: list, describe, and fill templates. Their
  // execute fns rely on org RLS alone, so gate registration on the same
  // `template: ["use"]` grant the REST fill route enforces; a
  // chat-capable role without it sees no template tools.
  const canUseTemplates = hasMemberPermission(memberRole, {
    template: ["use"],
  });
  const templateTools = canUseTemplates
    ? withAccountAuthorizedTemplateFill(
        createTemplateTools({
          workspaceId: requestWorkspaceId,
          scopedDb,
          safeDb,
          organizationId,
          modelAdmission,
          userId,
          orgAIConfig,
          managedAIResidency,
          recordAuditEvent,
          thirdPartyBoundary,
        }),
        userEmail,
      )
    : {};

  // `suggest_template_fields` proposes turning literals into {{field}}
  // placeholders, i.e. it assists template authoring, not filling. Gate it
  // behind `template: ["create"]` so a fill-only role (e.g. intern, which has
  // `use` but not `create`) cannot reach authoring assistance.
  const templateAuthoringTools = areTemplateAuthoringToolsRegistered(memberRole)
    ? createTemplateAuthoringTools({
        workspaceId: requestWorkspaceId,
        safeDb,
        organizationId,
        modelAdmission,
        userId,
        orgAIConfig,
        managedAIResidency,
        thirdPartyBoundary,
      })
    : {};

  // create-document is client-executed (no server `execute`) — the
  // chat client picks the destination matter and posts the result
  // via TanStack ChatClient.addToolResult. It is always registered so the
  // model can see and call it from any chat surface.
  const createDocumentTools = createCreateDocumentTools();

  // create_matter_document is server-executed (immediate, no client
  // matter-pick round trip like `create-document`), so its destination
  // workspace must come from server-validated context rather than model
  // input or a client-side picker. `requestWorkspaceId` is that context: the
  // request's single pinned/active matter. Chat surfaces with no active
  // matter (e.g. global chat) never see this tool. It also requires
  // `recordAuditEvent`, since `createEntityFromBuffer` always writes an audit
  // event. Permission and matter status come from the shared
  // `authorizeDocumentWriteAccess` gate that REST and MCP document writes use.
  // KNOWN LIMITATION: creates at the matter root every time; there is no
  // folder/parent targeting yet.
  const createWorkspaceDocumentTools = createAuthorizedWorkspaceDocumentTools({
    memberRole,
    organizationId,
    recordAuditEvent,
    refRegistry,
    requestWorkspaceId,
    scopedDb,
    toolWorkspaceIds,
    userId,
    workspaceStatusById,
  });

  // Registry write projections: per-call mutation tools (save/delete/etc.),
  // each behind approval. Registered whatever the caller's matter count: an
  // organization with no matter yet still manages its library, templates,
  // contacts and settings, and creates its first matter here. A write that
  // acts inside a matter answers with a recoverable needs-a-matter result
  // (`matterRequiredResult`) instead of disappearing. Each tool's declared
  // write permissions gate its registration; handlers keep their
  // input-specific role checks. Real per-workspace statuses are threaded through so the
  // handlers' `ensureActiveWorkspace` gate keeps archived matters read-only.
  const registryToolProps = {
    featureAccessSnapshot,
    testDependencies,
    memberRole,
    organizationId,
    pinServerValidatedWorkspaceId,
    recordAuditEvent,
    refRegistry,
    ...(resolveCurrentExecutionContext === undefined
      ? {}
      : { resolveCurrentExecutionContext }),
    safeDb,
    scopedDb,
    shownVersion: shownVersionOf(activeFile),
    onShownVersionRead: props.onShownVersionRead,
    toolDefectMemo,
    toolWorkspaceIds,
    userId,
    userEmail,
    workspaceStatusById,
  };
  const chatTurn = chatTurnOf(props);
  // A memory write audits like the REST memories handlers and records where it
  // came from: a caller without either is not offered it.
  const remembers =
    (memoryEnabled || forValidation) &&
    recordAuditEvent !== undefined &&
    chatTurn.memoryOrigin !== null;
  const registryWriteTools = buildChatWriteTools({
    ...registryToolProps,
    chatTurn,
    featureGate: forValidation ? "call-time" : "applied",
    withheldToolNames: remembers ? [] : [REMEMBER_TOOL_NAME],
  });
  const registryReadTools = registryReadToolsForTurn({
    ...registryToolProps,
    chatTurn,
    forValidation,
    libraryReadable: props.libraryReadable,
    memoryEnabled,
  });

  // Delegation is capped at one level: a subagent's own toolset (built by
  // re-invoking `getChatTools` at `delegationDepth + 1`) never registers
  // `spawn_subagents`, so a subagent cannot spawn further subagents. The
  // recursive call also forces `hasActiveDocxEditClient: false`, since a
  // nested loop has no client to satisfy that tool's `addToolResult` contract.
  // The active skill's exclusion narrows the streaming set only: the
  // validation set stays broad so a thread that used `spawn_subagents`
  // before the skill was activated still hydrates.
  const delegationDepth = props.delegationDepth ?? 0;
  const subagentTools = areSubagentToolsRegistered({
    delegationDepth,
    excludedChatTools: skillDeclarations.excludedChatTools,
  })
    ? createSpawnSubagentsTool({
        buildSubagentToolset: ({ proposalSink, documentScope, reads }) =>
          getChatTools({
            ...props,
            browserExtension: undefined,
            visualTools: undefined,
            appTools: undefined,
            // The stored answer is the main turn's, not the subagent's.
            storedAnswer: undefined,
            hasActiveDocxEditClient: false,
            delegationDepth: delegationDepth + 1,
            subagentDocumentScope: documentScope,
            subagentReads: reads,
            projectToolSet: (tools) =>
              holdToolsToSubagentDocuments(
                projectToolMapForSubagent(tools, { proposalSink, reads }),
                documentScope,
              ),
          }),
        organizationId,
        organizationAIInstructions: props.organizationAIInstructions,
        modelAdmission,
        orgAIConfig,
        managedAIResidency,
        safeDb,
        turnSafeDb: props.turnSafeDb,
        thirdPartyBoundary,
        userId,
        workspaceId: requestWorkspaceId,
        threadId,
        delegationDepth,
        refRegistry,
        toolWorkspaceIds,
        turnModel: props.subagentTurnModel,
      })
    : {};

  const visualTools =
    props.visualTools === undefined
      ? {}
      : createShowVisualTools({
          origin: props.visualTools.origin,
          preview: props.visualTools.preview,
          store: props.visualTools.createStore(safeDb),
        });
  const registered = joinChatTools({
    policyKinds,
    builtIn: mergeChatTools(
      visualTools,
      turnApps.tools,
      orgTools,
      personal.calendarTools ?? {},
      secretTools,
      connectorTools,
      executionTools,
      skillTools,
      skillPackageTools,
      skillBuild.tools,
      businessRegistryTools,
      businessRegistryFilingTools,
      counterpartyCheckTools,
      boeTools,
      browserControlTools,
      browserSiteNotesTools,
      courtProceedingTools,
      normattivaTools,
      workspaceTools,
      templateTools,
      templateAuthoringTools,
      historyTools,
      pastChatTools,
      createDocumentTools,
      createWorkspaceDocumentTools,
      suggestChangesTools,
      folioAgentDocTools,
      folderConsistencyReviewTools,
      webSearchTools,
      registryReadTools,
      registryWriteTools,
    ),
    external: externalTools,
    subagent: mergeChatTools(subagentTools),
  });
  const projected = props.projectToolSet?.(registered) ?? registered;
  const featureRegistry: FeatureRegistry = FEATURE_REGISTRY;
  const toolFeatureId = (name: string) =>
    CHAT_ONLY_FEATURE_TOOL_DEFINITIONS.find(
      (definition) => definition.name === name,
    )?.featureId ?? getChatRegistryToolDefinition(name)?.featureId;
  const sourceScope = {
    scopes: sourceScopes,
    externalToolNames: Object.keys(connectorToolMap(externalTools)),
    connectors: externalConnectors,
    registries: registryScope,
  };
  const tools = Object.fromEntries(
    Object.entries(
      restrictChatToolsToSourceScope(projected, sourceScope),
    ).filter(
      ([name]) =>
        // Validation keeps the projected reads: a stored one replays with its
        // feature off, and running one is refused at the call.
        (forValidation && Object.hasOwn(registryReadTools, name)) ||
        isMcpDescriptorFeatureEnabled({
          context: {
            featureAccessSnapshot,
            testDependencies,
            organizationId,
            userId,
          },
          kind: "tools",
          id: name,
          featureId: toolFeatureId(name),
        }),
    ),
  );
  scriptCallTools = {
    directTools: Object.keys(tools),
    unavailableReasons: new Map([
      ...(thirdPartyBoundary.type === "raw"
        ? []
        : RAW_MODE_ONLY_CHAT_TOOL_NAMES.map(
            (name) => [name, "anonymized mode is on"] as const,
          )),
      ...(webResearchAvailable
        ? []
        : [WEB_SEARCH_TOOL_NAME, FETCH_URL_TOOL_NAME].map(
            (name) => [name, "web research is off for this chat"] as const,
          )),
      // Only a generally available feature may be named when withheld;
      // invitation and self-serve tools stay invisible to unenrolled callers.
      ...Object.keys(projected)
        .filter((name) => {
          const featureId = toolFeatureId(name);
          return (
            !Object.hasOwn(tools, name) &&
            featureId !== undefined &&
            Object.hasOwn(featureRegistry, featureId) &&
            featureRegistry[featureId]?.enrolment === "general-availability"
          );
        })
        .map(
          (name) =>
            [name, "unavailable for this caller or deployment"] as const,
        ),
      ...Object.keys(registered)
        .filter((name) => !Object.hasOwn(projected, name))
        .map((name) => [name, "subagents cannot call it"] as const),
      ...sourceScopeDroppedTools(sourceScope).map(
        (name) => [name, sourceScopeUnavailableReason(sourceScopes)] as const,
      ),
    ]),
  };
  return tools;
};

/**
 * A turn outlasts the request that opened its handles, so its tools read the
 * member's matters live on every call. The record of an execution stays on the
 * handle the caller passed.
 */
export const getChatTools = (props: GetChatToolsProps): ChatToolMap => {
  const tools = buildChatTools({
    ...props,
    safeDb: onLiveMembership(props.safeDb),
    scopedDb: onLiveMembership(props.scopedDb),
    turnSafeDb: props.safeDb,
  });
  // A run's approval-gated tools record each execution; validation sets never
  // execute.
  if (
    props.purpose === CHAT_TOOL_SET_PURPOSE.validation ||
    props.recordAuditEvent === undefined
  ) {
    return tools;
  }
  return auditChatToolExecutions({
    audit: {
      recordAuditEvent: props.recordAuditEvent,
      safeDb: props.safeDb,
      threadId: props.threadId,
    },
    tools,
  });
};

/** The download source of a tool set built only for its schemas or names. */
export const NEVER_EXECUTED_DOWNLOAD_SOURCE: SignedDownloadSource = {
  kind: "background",
  reason: "tool set built without execution",
};

/** What a run's tools ask stella's models through. */
export type ChatToolModels = Pick<
  GetChatToolsProps,
  "managedAIResidency" | "orgAIConfig" | "promptCachingEnabled" | "usageLane"
>;

/** The models of a tool set built only for its schemas or names: it asks none. */
export const NEVER_EXECUTED_TOOL_MODELS: ChatToolModels = {
  managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
  orgAIConfig: null,
};

type GetChatValidationToolsProps = Omit<
  GetChatToolsProps,
  | keyof ChatToolModels
  | "featureAccessSnapshot"
  | "docxSuggestionSurface"
  | "downloadSource"
  | "hasActiveDocxEditClient"
  | "hasActiveDocxFileClient"
  | "purpose"
  | "skillMetadata"
  | "thirdPartyBoundary"
> & {
  featureAccessSnapshot: GetChatToolsProps["featureAccessSnapshot"];
};

/**
 * The tool set an incoming message's tool calls are validated against. It
 * never executes, so every surface- and catalog-dependent group is registered
 * at its widest: for any request, this set must contain every tool a run on
 * the same thread could have exposed under the current caller access. The
 * snapshot property is explicit so request wiring cannot omit its decision.
 */
export const getChatValidationTools = (
  props: GetChatValidationToolsProps,
): ChatToolMap =>
  getChatTools({
    ...props,
    ...NEVER_EXECUTED_TOOL_MODELS,
    purpose: CHAT_TOOL_SET_PURPOSE.validation,
    // `spawn_subagents` never executes here, so a raw (non-anonymizing)
    // boundary is correct; it also keeps the raw-only folder review tool.
    thirdPartyBoundary: { type: "raw" },
    hasActiveDocxEditClient: true,
    hasActiveDocxFileClient: true,
    // Persisted calls may come from either surface; the file overlay's
    // operation set is the superset.
    docxSuggestionSurface: DOCX_SUGGESTION_SURFACE.fileOverlay,
    downloadSource: NEVER_EXECUTED_DOWNLOAD_SOURCE,
  });
