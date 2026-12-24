import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { docxEditPromptMode } from "@/api/handlers/chat/bind-active-file";
import type { BoundActiveFile } from "@/api/handlers/chat/bind-active-file";
import { RUN_DOCUMENT_REVIEW_TOOL } from "@/api/handlers/chat/chat-prompt";
import type { ChatToolAvailability } from "@/api/handlers/chat/chat-prompt";
import { DEFAULT_CHAT_EDIT_APPLY_MODE } from "@/api/handlers/chat/chat-schema";
import {
  areSubagentToolsRegistered,
  areTemplateAuthoringToolsRegistered,
  areWebResearchToolsRegistered,
  resolveRegisteredDocxEditMode,
} from "@/api/handlers/chat/tools/chat-tools";
import { libraryToolsOffered } from "@/api/handlers/chat/tools/library-tool-availability";
import type { ChatSkillToolContext } from "@/api/handlers/chat/tools/skill-tool-availability";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import {
  type ChatToolScope,
  scopeAllowsTool,
} from "@/api/handlers/chat/tools/tool-scope";
import { FETCH_URL_TOOL_NAME } from "@/api/handlers/chat/tools/web-search-tools";

type SubagentToolsAvailableForTurnOptions = {
  /** The turn's active skill, resolved from the same request the streaming
   *  tool set is built from, so the prompt flag and the tool agree. */
  activeSkillContext: ActiveChatSkillContext | null;
  toolScope: ChatToolScope | undefined;
};

/**
 * Whether the delegation tool is offered on this turn: only at the top level,
 * only when the turn's scope (if any) allows `spawn_subagents`, and only when
 * the active skill (if any) does not exclude it.
 */
export const areSubagentToolsAvailableForTurn = ({
  activeSkillContext,
  toolScope,
}: SubagentToolsAvailableForTurnOptions): boolean =>
  areSubagentToolsRegistered({
    delegationDepth: 0,
    excludedChatTools: activeSkillContext?.excludedChatTools,
  }) &&
  (toolScope === undefined ||
    scopeAllowsTool(toolScope, SPAWN_SUBAGENTS_TOOL_NAME));

type CloudToolAvailabilityOptions = {
  activeSkillContext: ActiveChatSkillContext | null;
  /** The inputs the turn's tool set is built from. */
  context: ChatSkillToolContext & { activeFile: BoundActiveFile | undefined };
  /** The names that set offers (`chatToolNamesForSkills`). */
  offeredToolNames: () => ReadonlySet<string>;
};

/**
 * The tools a turn on stella's models has beside the ones every such turn
 * has, read from the inputs its tool set is built from. Only the cloud branch
 * of the turn's `ChatPromptTarget` carries it: a run on the member's computer
 * has none of these tools.
 */
export const cloudToolAvailability = ({
  activeSkillContext,
  context,
  offeredToolNames,
}: CloudToolAvailabilityOptions): ChatToolAvailability => {
  const { activeFile, hasActiveDocxFileClient, memberRole, toolScope } =
    context;
  return {
    docxEditMode: docxEditPromptMode(
      activeFile,
      resolveRegisteredDocxEditMode({
        activeFile,
        editApplyMode: context.editApplyMode ?? DEFAULT_CHAT_EDIT_APPLY_MODE,
        hasActiveDocxEditClient: context.hasActiveDocxEditClient,
        memberRole,
        recordAuditEventAvailable: true,
        requestWorkspaceId: context.requestWorkspaceId,
        toolWorkspaceIds: context.toolWorkspaceIds,
        workspaceStatusById: context.workspaceStatusById,
      }),
    ),
    templateAuthoring: areTemplateAuthoringToolsRegistered(memberRole),
    // Only an open editable DOCX has prompt text that names the tool.
    documentReview:
      activeFile?.supportsDocxEdits === true &&
      offeredToolNames().has(RUN_DOCUMENT_REVIEW_TOOL),
    webResearch: areWebResearchToolsRegistered({
      webSearchEnabled: context.webSearchEnabled,
      webSearchProviders: context.webSearchProviders,
      disabledNativeToolSlugs: context.disabledNativeToolSlugs,
    }),
    webFetch: offeredToolNames().has(FETCH_URL_TOOL_NAME),
    folioAgentDocTools: hasActiveDocxFileClient,
    subagents: areSubagentToolsAvailableForTurn({
      activeSkillContext,
      toolScope,
    }),
    library: libraryToolsOffered({
      libraryReadable: context.libraryReadable ?? false,
      memberRole,
      toolScope,
    }),
  };
};
