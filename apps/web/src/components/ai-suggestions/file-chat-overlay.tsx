import { Suspense, use, useCallback, useMemo, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useLocation, useRouter } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_SUGGESTION_SURFACE } from "@stll/api-contract/chat-docx-suggestions";
import type { ExternalChatEditorContext as ActiveExternal } from "@stll/api-contract/chat-external";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
} from "@stll/api-contract/chat-send-intent";
import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
/**
 * FileChatOverlay
 *
 * The floating chat that sits on top of a file viewer (DOCX, PDF).
 * Same backend, same composer, same persistence as the inspector
 * Chat tab — just a different shell:
 *   - bar is absolutely positioned at the bottom of the viewer
 *   - thread is a collapsible glass card that opens above the bar
 *
 * Suggestion-accept UI from the previous file-overlay flow is not
 * here yet; it will come back as a tool-call surface (the model
 * proposes edits via a `propose-suggestion` tool, the frontend
 * extracts and renders accept/reject cards). That work is Phase E.
 */
import {
  executeFolioToolCall,
  FOLIO_AGENT_TOOL_NAMES,
} from "@stll/folio-agents";
import type { FolioAgentBridge, FolioAgentToolName } from "@stll/folio-agents";
import type {
  FolioAgentToolInputByName,
  FolioToolCallResultFor,
} from "@stll/folio-agents/tool-contract";
import type {
  AISuggestionPreset,
  DocxEditorRef,
  FolioAIEditSnapshot,
} from "@stll/folio-react";
import { Temporal } from "@stll/time";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  ACTIVE_LEGAL_RUN_ON,
  type ActiveLegalDocument,
  activeLegalDocumentRef,
} from "@/components/ai-suggestions/active-legal-document";
import {
  captureApprovedDocument,
  makeApprovedChange,
} from "@/components/ai-suggestions/approved-document-change";
import {
  FileChatEmptyPlaceholder,
  useFileChatPlaceholder,
} from "@/components/ai-suggestions/file-chat-placeholder";
import { FileChatTitleSlot } from "@/components/ai-suggestions/file-chat-title-slot";
import {
  PENDING_REVIEW_CHOICE,
  resolveFileReviewSessionId,
} from "@/components/ai-suggestions/file-review-session";
import type { PendingReviewChoice } from "@/components/ai-suggestions/file-review-session";
import { FileReviewBarEntity } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { ChatThreadCard, PromptBar } from "@/components/ai-suggestions/host";
import {
  PENDING_REVIEW_PROMPT_STATUS,
  PendingReviewNewThreadPrompt,
} from "@/components/ai-suggestions/pending-review-new-thread-prompt";
import { rejectPendingReview } from "@/components/ai-suggestions/reject-pending-review";
import { settleReviewSessionWrites } from "@/components/ai-suggestions/review-session-writes";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import type { SuggestChangesInput } from "@/components/ai-suggestions/run-document-calls";
import { withBlockContentHashes } from "@/components/ai-suggestions/snapshot-blocks";
import {
  FILE_OVERLAY_TOOL_OPTIONS,
  makeSuggestChanges,
  SUGGEST_CHANGES_CALLER,
  type SuggestChangesCaller,
} from "@/components/ai-suggestions/suggest-changes-queue";
import { useRunDocumentCalls } from "@/components/ai-suggestions/use-run-document-calls";
import {
  CHAT_SEND_KEPT,
  CHAT_SEND_SENT,
  useChatEditor,
  useChatEditorManager,
} from "@/components/chat-editor-provider";
import type {
  ChatDraftAttachment,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import {
  composerStoredMarkdown,
  composerText,
} from "@/components/chat-editor-source";
import {
  ChatApprovalContext,
  WaitingForDocxDocument,
} from "@/components/chat/chat-approval-context";
import { ChatComposerDock } from "@/components/chat/chat-composer-dock";
import {
  composerEditModeMenuFor,
  docxEditModeOfNextTurn,
  DocxEditSafetyChip,
} from "@/components/chat/chat-edit-mode-menu";
import { ChatMatterPicker } from "@/components/chat/chat-matter-picker";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import {
  useChatKeyPrompt,
  useChatSendGate,
} from "@/components/chat/chat-send-gate";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import {
  isApprovalPart,
  selectIdleFolioAgentDocToolCallParts,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/components/chat/chat-ui-tools";
import type {
  ApprovalToolName,
  ApprovalToolPart,
  PersistedChatMessage,
  RegisteredFolioAgentToolCallPart,
  UnresolvedFolioAgentDocToolCallPart,
} from "@/components/chat/chat-ui-tools";
import { continuePausedTurnWhenReady } from "@/components/chat/continue-paused-turn.logic";
import {
  type CreateDocumentDraftPersistence,
  getCreateDocumentDraftPersistence,
} from "@/components/chat/create-document-draft-runtime";
import { DockedComposerPending } from "@/components/chat/docked-composer";
import { useChatComposerModels } from "@/components/chat/use-chat-composer-models";
import { useQuestionPlaceholder } from "@/components/chat/use-question-placeholder";
import {
  createDocxAgentBridge,
  openDocxForComments,
} from "@/components/docx/docx-agent-bridge";
import type { DocxEditModeResult } from "@/components/docx/docx-browser-editor.logic";
import { notifyEditModeBlocked } from "@/components/docx/docx-edit-mode-notice";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { FILE_CHAT_DRAFT_DELIVERY } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { getLiveEditor } from "@/components/live-editor";
import { isPageEscape } from "@/components/page-escape";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  type ChatSendDestination,
  THREAD_MESSAGE,
} from "@/features/chat/chat-question-reply";
import {
  currentChatRuntime,
  useChatThreadAnonymization,
} from "@/features/chat/chat-runtime-registry";
import { startChatThread } from "@/features/chat/chat-started-here";
import {
  ChatThreadGate,
  dockedChatThreadNotice,
} from "@/features/chat/components/chat-thread-gone";
import { useChatSession } from "@/features/chat/hooks/use-chat-session";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { useChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import { useQueuedChatSend } from "@/features/chat/hooks/use-queued-chat-send";
import { useSuggestedFollowupPrompts } from "@/features/chat/hooks/use-suggested-followup-prompts";
import { legalDocumentChatContext } from "@/features/chat/legal-document-chat-context";
import { buildChatRequestMessage } from "@/features/chat/lib/build-chat-request-message";
import { useChatRenameCommandStore } from "@/features/chat/lib/chat-rename-command-store";
import {
  notifyNewThreadHandoffError,
  startNewThreadCommandHandoff,
} from "@/features/chat/lib/start-new-thread-command-handoff";
import {
  chatThreadOptions,
  fileChatThreadOptions,
  materializeFileChatThread,
} from "@/features/chat/queries";
import {
  useMakeSkillFromChat,
  useSaveDraftedSkill,
} from "@/features/chat/use-make-skill-from-chat";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { getAnalytics } from "@/lib/analytics/provider";
import { ChatAnonymizationLayer } from "@/lib/anonymize/use-chat-anonymization-layer";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  getChatSendMode,
  useChatAnonymized,
} from "@/lib/chat-anonymized-store";
import {
  CHAT_EDIT_MODE_OPTION_ID,
  docxEditRepresentationForSelection,
  type DocxEditSafety,
  resolveActiveDocxEditModeState,
} from "@/lib/chat-edit-mode";
import {
  getChatEditModeSelection,
  useChatEditModeStore,
} from "@/lib/chat-edit-mode-store";
import {
  type ChatThreadId,
  type ChatThreadRef,
  chatThreadRoute,
  getChatThreadKey,
} from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { fileOverlaySkillDocument } from "@/lib/prompts/chat-skill-availability.logic";
import { holdQueryRead } from "@/lib/react-query";
import {
  matchReservedChatCommand,
  runReservedChatCommand,
} from "@/lib/reserved-chat-commands";

import { OpenPdfTextNotice } from "./open-pdf-text-notice";
import {
  SkillFileComposer,
  type SkillFileContext,
} from "./skill-file-composer";

type ActiveFile = {
  docxEditSnapshot?:
    | {
        blocks: ReturnType<typeof withBlockContentHashes>;
        canApplyEdits?: boolean | undefined;
      }
    | undefined;
  entityId: string;
  editable?: boolean | undefined;
  fileFieldId?: string | undefined;
  fileName: string;
  supportsDocxEdits?: boolean | undefined;
};

// No tools are auto-blocked when an active file is present. The
// prompt already steers the model away from create-document for
// edit requests on the active file (in favour of `suggest_changes`);
// blocking it outright robbed users of the legitimate "create a new
// document from this chat" flow.
// The folio-agents comment MUTATION tools: client-executed against the live
// editor bridge, but behind approval (unlike the auto-run read tools). After
// the user approves, the overlay executes them via `executeFolioToolCall`, the
// same shape as `suggest_changes`. Names mirror the server-side
// registration in `folio-agent-tools.ts`; kept as local literals like the
// other tool names this surface matches on.
const FOLIO_AGENT_COMMENT_MUTATION_TOOL_NAMES = [
  FOLIO_AGENT_TOOL_NAMES.addComment,
  FOLIO_AGENT_TOOL_NAMES.replyComment,
  FOLIO_AGENT_TOOL_NAMES.resolveComment,
] as const satisfies readonly FolioAgentToolName[];
type FolioAgentCommentMutationToolName =
  (typeof FOLIO_AGENT_COMMENT_MUTATION_TOOL_NAMES)[number];

const isFolioAgentCommentMutationToolName = (
  toolName: ApprovalToolName,
): toolName is FolioAgentCommentMutationToolName =>
  FOLIO_AGENT_COMMENT_MUTATION_TOOL_NAMES.some(
    (folioToolName) => folioToolName === toolName,
  );

type ExecutableFolioAgentToolCall<TName extends FolioAgentToolName> = {
  input: FolioAgentToolInputByName[TName];
  name: TName;
};

const executeTypedFolioToolCall = <TName extends FolioAgentToolName>(
  part: ExecutableFolioAgentToolCall<TName>,
  bridge: FolioAgentBridge,
) =>
  executeFolioToolCall(
    part.name,
    part.input,
    bridge,
    FILE_OVERLAY_TOOL_OPTIONS,
  );

// Stable empty context for a thread with no persisted matters and no
// workspace. A named constant, not a `?? []` literal: no selected matters is
// a real state, not a structural invariant to panic on.
const NO_CONTEXT_MATTER_IDS: string[] = [];

const defaultFileChatContextMatterIds = (
  persisted: string[],
  workspaceId: string | undefined,
): string[] => {
  if (persisted.length > 0) {
    return persisted;
  }
  return workspaceId === undefined ? NO_CONTEXT_MATTER_IDS : [workspaceId];
};

type FileChatOverlayProps = {
  activeSkillFile?: SkillFileContext | undefined;
  /** Workspace this viewer belongs to. Scopes the thread + mention sources. */
  workspaceId?: string | undefined;
  /** Explicit thread id for non-file previews and newly-created chat sessions. */
  chatThreadId?: ChatThreadId | undefined;
  /**
   * Surfaced to the model via the chat transport so prompts can
   * reference "the file you're looking at" and tools can resolve
   * its entity. Optional — when omitted the model still works
   * fine but loses the file-context hint.
   */
  activeFile?: ActiveFile | undefined;
  activeDraft?:
    | {
        fileName: string;
        originChatMessageId: string;
        originChatThreadId: ChatThreadId;
        toolCallId: string;
      }
    | undefined;
  /** The persistence lifecycle owns this draft chat while it is being saved. */
  draftPersistence: CreateDocumentDraftPersistence;
  activeExternal?: ActiveExternal | undefined;
  /**
   * The corpus document a legal reader is showing. Carried to the model the
   * way a file is, so a question typed over the reader is about the decision
   * on screen rather than about whatever the words happen to match.
   */
  activeLegal?: ActiveLegalDocument | undefined;
  /** Chips over the empty composer, each sent as it is on a click. */
  presets?: AISuggestionPreset[] | undefined;
  docxEditorRef?: RefObject<DocxEditorRef | null> | undefined;
  docxEditable?: boolean | undefined;
  /**
   * DOCX rewrite-safety. `unsafe` → "View only" chip + no AI edit tool;
   * `checking` (probe pending) → no AI edit tool yet, so a prompt sent in that
   * window can't auto-edit an eventually-unsafe document. Defaults to `safe`.
   */
  docxEditSafety?: DocxEditSafety | undefined;
  requestDocxEditMode?: (() => Promise<DocxEditModeResult>) | undefined;
  /**
   * Invoked when the user explicitly starts a new thread from the
   * overlay UI. Owners should swap the `chatThreadId` they pass in
   * for a fresh value, and treat the document's review session as
   * `pendingReview` says.
   */
  onNewThread: (
    threadId: ChatThreadId,
    pendingReview: PendingReviewChoice,
  ) => void;
  /** Called only after the server-persisted chat history proves this overlay
   * thread owns the active generated-document draft. */
  onActiveDraftChatBound?: ((threadId: ChatThreadId) => void) | undefined;
};

const hasPersistedActiveDraftChatBinding = ({
  activeDraft,
  messages,
}: {
  activeDraft: NonNullable<FileChatOverlayProps["activeDraft"]>;
  messages: readonly PersistedChatMessage[];
}): boolean =>
  messages.some((message) => {
    const context = message.metadata?.activeDraftContext;
    return (
      context?.type === "generated-document" &&
      context.originChatMessageId === activeDraft.originChatMessageId &&
      context.originChatThreadId === activeDraft.originChatThreadId &&
      context.toolCallId === activeDraft.toolCallId
    );
  });

export const FileChatOverlay = ({
  activeSkillFile,
  workspaceId,
  chatThreadId,
  activeFile,
  activeDraft,
  draftPersistence,
  activeExternal,
  activeLegal,
  docxEditable,
  docxEditSafety,
  docxEditorRef,
  onNewThread,
  onActiveDraftChatBound,
  presets,
  requestDocxEditMode,
}: FileChatOverlayProps) => {
  // File instructions use the scoped rewrite owner. A general chat thread
  // would also expose tools that write outside the reviewed change set.
  if (activeSkillFile) {
    return <SkillFileComposer file={activeSkillFile} />;
  }
  if (chatThreadId === undefined) {
    const fileFieldId = activeFile?.fileFieldId;
    if (
      workspaceId === undefined ||
      activeFile === undefined ||
      fileFieldId === undefined
    ) {
      return null;
    }

    return (
      <Suspense fallback={<DockedComposerPending surface="chat" />}>
        <ResolvedFileChatOverlay
          activeFile={{ ...activeFile, fileFieldId }}
          draftPersistence={draftPersistence}
          docxEditable={docxEditable}
          docxEditSafety={docxEditSafety}
          docxEditorRef={docxEditorRef}
          onNewThread={onNewThread}
          requestDocxEditMode={requestDocxEditMode}
          workspaceId={workspaceId}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<DockedComposerPending surface="chat" />}>
      <FileChatOverlayInner
        activeExternal={activeExternal}
        activeDraft={activeDraft}
        activeLegal={activeLegal}
        draftPersistence={draftPersistence}
        activeFile={activeFile}
        chatThreadId={chatThreadId}
        docxEditable={docxEditable}
        docxEditSafety={docxEditSafety}
        docxEditorRef={docxEditorRef}
        onActiveDraftChatBound={onActiveDraftChatBound}
        onNewThread={onNewThread}
        presets={presets}
        requestDocxEditMode={requestDocxEditMode}
        workspaceId={workspaceId}
      />
    </Suspense>
  );
};

type ResolvedFileChatOverlayProps = Omit<
  FileChatOverlayProps,
  | "activeExternal"
  | "activeFile"
  | "activeLegal"
  | "chatThreadId"
  | "workspaceId"
> & {
  activeFile: ActiveFile & { fileFieldId: string };
  workspaceId: string;
};

const ResolvedFileChatOverlay = ({
  activeFile,
  docxEditable,
  docxEditSafety,
  docxEditorRef,
  draftPersistence,
  onNewThread,
  requestDocxEditMode,
  workspaceId,
}: ResolvedFileChatOverlayProps) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const fileThreadKey = {
    entityId: activeFile.entityId,
    fieldId: activeFile.fileFieldId,
    userId,
    workspaceId,
  };
  // Must match FileChatOverlayInner's own `hasDocxEditSurface` below
  // (same `docxEditorRef` prop, and `activeFile` is always defined
  // here) so the cache entry this query seeds lands under the same
  // key that overlay's chatThreadOptions lookup will use.
  const hasDocxEditSurface = docxEditorRef !== undefined;
  const threadOptions = fileChatThreadOptions({
    activeOrganizationId,
    key: fileThreadKey,
    hasDocxEditSurface,
  });
  const { data: fileThreadBinding } = useSuspenseQuery(threadOptions);

  // First-send gate: persists the thread (row + file mapping) the read-only
  // lookup above deliberately did not create. Reads the cache instead of the
  // captured binding so a second submit after a failed send does not repeat
  // the POST once materialization has succeeded.
  const ensureFileThreadPersisted = useLatestCallback(
    async (): Promise<ChatThreadId> => {
      const current = queryClient.getQueryData(threadOptions.queryKey);
      const binding = current ?? fileThreadBinding;
      if (binding.threadExists) {
        return binding.threadId;
      }
      const materialized = await materializeFileChatThread({
        activeOrganizationId,
        client: queryClient,
        draftThreadId: binding.threadId,
        hasDocxEditSurface,
        key: fileThreadKey,
      });
      return materialized.threadId;
    },
  );

  return (
    <FileChatOverlayInner
      activeFile={activeFile}
      chatThreadId={fileThreadBinding.threadId}
      draftPersistence={draftPersistence}
      docxEditable={docxEditable}
      docxEditSafety={docxEditSafety}
      docxEditorRef={docxEditorRef}
      ensureFileThreadPersisted={ensureFileThreadPersisted}
      onNewThread={onNewThread}
      requestDocxEditMode={requestDocxEditMode}
      workspaceId={workspaceId}
    />
  );
};

type FileChatOverlayInnerProps = Omit<FileChatOverlayProps, "chatThreadId"> & {
  chatThreadId: ChatThreadId;
  /** Present only for workspace-file overlays: persists the file's thread
   *  before the first message is sent (see `materializeFileChatThread`).
   *  Resolves with the persisted thread id, which is normally the mounted
   *  draft id itself. */
  ensureFileThreadPersisted?: (() => Promise<ChatThreadId>) | undefined;
};

const getFileChatThreadRef = (
  chatThreadId: ChatThreadId,
  workspaceId: string | undefined,
): ChatThreadRef =>
  workspaceId === undefined
    ? { scope: "global", threadId: chatThreadId }
    : {
        scope: "workspace",
        threadId: chatThreadId,
        workspaceId,
      };

const useFileChatReviewState = ({
  activeDraft,
  activeFile,
}: Pick<FileChatOverlayInnerProps, "activeDraft" | "activeFile">) => {
  let reviewEntityId: string | undefined;
  if (activeFile !== undefined) {
    reviewEntityId = resolveFileReviewSessionId({
      type: "file",
      entityId: activeFile.entityId,
    });
  } else if (activeDraft !== undefined) {
    reviewEntityId = resolveFileReviewSessionId({
      type: "draft",
      toolCallId: activeDraft.toolCallId,
    });
  } else {
    reviewEntityId = resolveFileReviewSessionId({ type: "none" });
  }
  const pendingReviewCount = useReviewStore((state) =>
    reviewEntityId === undefined
      ? 0
      : countPendingReviewSuggestions(state.sessions[reviewEntityId]),
  );
  return {
    pendingReviewCount,
    reviewEntityId,
  };
};

const countPendingReviewSuggestions = (
  session: readonly ReviewSuggestion[] | undefined,
): number =>
  session?.filter(
    (item) => item.status === "pending" || item.status === "applying",
  ).length ?? 0;

const NEW_THREAD_INTENT = {
  rotate: "rotate",
  handoff: "handoff",
} as const;

/**
 * What the user asked for when they started a new thread. A `/new <message>`
 * handoff keeps its draft in the composer while the choice is open, so the
 * intent carries no copy of it.
 */
type NewThreadIntent =
  | { type: typeof NEW_THREAD_INTENT.rotate }
  | { type: typeof NEW_THREAD_INTENT.handoff };

const NEW_THREAD_CHOICE_STATUS = {
  idle: "idle",
  ...PENDING_REVIEW_PROMPT_STATUS,
  committing: "committing",
} as const;

/**
 * A new thread requested over pending suggestions waits here for the
 * reviewer's choice, then resumes the held intent. `committing` covers a
 * rotation already under way, when the dock offers no new thread.
 */
type NewThreadChoiceState =
  | { status: typeof NEW_THREAD_CHOICE_STATUS.idle }
  | {
      status:
        | typeof NEW_THREAD_CHOICE_STATUS.choosing
        | typeof NEW_THREAD_CHOICE_STATUS.dismissing;
      intent: NewThreadIntent;
    }
  | { status: typeof NEW_THREAD_CHOICE_STATUS.committing };

const readNewThreadCommandMessage = (html: string): string | null => {
  const command = matchReservedChatCommand(html);
  return command?.command.id === "new" && command.args.length > 0
    ? command.args
    : null;
};

/** The dock offers a new thread only while none is already under way. */
const offersNewThread = (choice: NewThreadChoiceState): boolean =>
  choice.status === NEW_THREAD_CHOICE_STATUS.idle ||
  choice.status === NEW_THREAD_CHOICE_STATUS.choosing;

/** The pending-review prompt a choice shows, or null when none is open. */
const pendingReviewPromptStatus = (choice: NewThreadChoiceState) => {
  switch (choice.status) {
    case NEW_THREAD_CHOICE_STATUS.choosing:
    case NEW_THREAD_CHOICE_STATUS.dismissing:
      return choice.status;
    case NEW_THREAD_CHOICE_STATUS.idle:
    case NEW_THREAD_CHOICE_STATUS.committing:
      return null;
    default:
      choice satisfies never;
      return panic("Unhandled new thread choice status");
  }
};

const useFileChatDocxLifecycle = ({
  activeDraft,
  activeFile,
  docxEditorRef,
  editorReady,
  hasDocxEditSurface,
  setEditorReady,
}: Pick<
  FileChatOverlayInnerProps,
  "activeDraft" | "activeFile" | "docxEditorRef"
> & {
  editorReady: boolean;
  hasDocxEditSurface: boolean;
  setEditorReady: Dispatch<SetStateAction<boolean>>;
}) => {
  const lastSentDocxEditSnapshotRef = useRef<FolioAIEditSnapshot | null>(null);
  const activeDocumentKey = activeFile
    ? `${activeFile.entityId}:${activeFile.fileFieldId ?? ""}`
    : activeDraft?.toolCallId;
  const [readyForDocumentKey, setReadyForDocumentKey] =
    useState(activeDocumentKey);
  if (activeDocumentKey !== readyForDocumentKey) {
    setReadyForDocumentKey(activeDocumentKey);
    setEditorReady(false);
  }
  useExternalSyncEffect(() => {
    lastSentDocxEditSnapshotRef.current = null;
    return undefined;
  }, [activeDocumentKey]);
  useExternalSyncEffect(() => {
    if (editorReady || !hasDocxEditSurface) {
      return undefined;
    }
    const ensure = () =>
      docxEditorRef?.current?.ensureEditorView({ focus: false });
    ensure();
    const probe = () => {
      if (docxEditorRef?.current?.createAIEditSnapshot()) {
        setEditorReady(true);
        return true;
      }
      return false;
    };
    if (probe()) {
      return undefined;
    }
    const id = window.setInterval(() => {
      ensure();
      if (probe()) {
        window.clearInterval(id);
      }
    }, 80);
    const fallbackTimer = window.setTimeout(() => {
      window.clearInterval(id);
      setEditorReady(true);
    }, 3000);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(fallbackTimer);
    };
  }, [editorReady, hasDocxEditSurface, docxEditorRef, setEditorReady]);
  return { lastSentDocxEditSnapshotRef };
};

type DocumentSendBlockOptions = {
  draftPersistence: CreateDocumentDraftPersistence;
  editorReady: boolean;
  hasDocxEditSurface: boolean;
};

/** Why the open document holds a send back; nothing once it does not. */
const documentSendBlock = ({
  draftPersistence,
  editorReady,
  hasDocxEditSurface,
}: DocumentSendBlockOptions) => {
  if (draftPersistence.status === "saving") {
    return "draft-saving";
  }
  return hasDocxEditSurface && !editorReady ? "editor-loading" : undefined;
};

type OverlayComposerOptions = Omit<
  Parameters<typeof useChatComposerModels>[0],
  "runOn"
> & {
  activeLegal: ActiveLegalDocument | undefined;
  hasDocxEditSurface: boolean;
  /** The open Word document is saved in a matter, not a draft. */
  isSavedDocument: boolean;
};

const useOverlayComposerModels = ({
  activeLegal,
  hasDocxEditSurface,
  isSavedDocument,
  ...options
}: OverlayComposerOptions) => {
  // A run on the computer can suggest changes to a saved Word document. A
  // draft's edits, and every other file, need stella models, also when a
  // legal document is open alongside.
  const isLegalChoice =
    activeLegal !== undefined &&
    !hasDocxEditSurface &&
    ACTIVE_LEGAL_RUN_ON[activeLegal.type] === "choice";
  const choice = isSavedDocument ? "choice_from_cloud" : "choice";
  const runOn = isSavedDocument || isLegalChoice ? choice : "cloud_only";
  const composer = useChatComposerModels({
    ...options,
    runOn,
  });
  const composerModels = composer.models;
  const readerTargetPending =
    runOn !== "cloud_only" && composerModels.state.type === "loading";
  return { composer, composerModels, readerTargetPending };
};

/** The open file as a matter keeps it; a draft is not one yet. */
const savedFileOf = ({
  activeDraft,
  activeFile,
  workspaceId,
}: Pick<
  FileChatOverlayInnerProps,
  "activeDraft" | "activeFile" | "workspaceId"
>) =>
  activeDraft === undefined && workspaceId !== undefined
    ? activeFile
    : undefined;

/** The document and the chat that a change is approved in. */
const documentChatKey = (
  activeFile: ActiveFile | undefined,
  threadRef: ChatThreadRef,
): string =>
  JSON.stringify([
    activeFile?.entityId ?? null,
    activeFile?.fileFieldId ?? null,
    getChatThreadKey(threadRef),
  ]);

const FileChatOverlayInner = (props: FileChatOverlayInnerProps) => (
  <ChatThreadGate
    frame={dockedChatThreadNotice}
    onNewChat={() => {
      // What the gone chat suggested in the file stays for the member's review.
      props.onNewThread(startChatThread(), PENDING_REVIEW_CHOICE.keep);
    }}
    threadRef={getFileChatThreadRef(props.chatThreadId, props.workspaceId)}
  >
    <OpenFileChatOverlay {...props} />
  </ChatThreadGate>
);

const OpenFileChatOverlay = ({
  workspaceId,
  chatThreadId,
  activeFile,
  activeDraft,
  draftPersistence,
  activeExternal,
  activeLegal,
  docxEditable,
  docxEditSafety,
  docxEditorRef,
  ensureFileThreadPersisted,
  onActiveDraftChatBound,
  onNewThread,
  presets,
  requestDocxEditMode,
}: FileChatOverlayInnerProps) => {
  const t = useTranslations();
  const saveDraftedSkill = useSaveDraftedSkill();
  const makeSkillFromChat = useMakeSkillFromChat(saveDraftedSkill);
  const queryClient = useQueryClient();
  const capturePromptSubmitError = useCallback(
    (error: unknown): void => {
      getAnalytics().captureError(error, {
        fingerprintKey: "FileChatOverlayInner:failure",
        scope: { type: "handler", handlerId: "FileChatOverlayInner:failure" },
      });
      notifyUserError(error, t("common.somethingWentWrong"));
    },
    [t],
  );
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const userContext = useChatUserContext();
  const getUserContext = useLatestCallback(() => userContext);
  const threadRef = useMemo(
    () => getFileChatThreadRef(chatThreadId, workspaceId),
    [chatThreadId, workspaceId],
  );
  const { insertPastedTextIntoThread } = useChatEditorManager();
  // Per-send anonymization now reads the shared per-thread store keyed by
  // `threadRef`, same as every other chat surface: the dock's shield
  // shows `useChatAnonymized(threadRef)`, the transport reads
  // `getChatSendMode(threadRef)`, and `ChatAnonymizationLayer` drives the
  // in-editor highlight cue — one source, so display and send agree.
  const anonymized = useChatAnonymized(threadRef);
  const documentOwner = useAsyncOwner(documentChatKey(activeFile, threadRef));
  const [composerFocused, setComposerFocused] = useState(false);
  const getSendMode = useLatestCallback(() => getChatSendMode(threadRef));
  // Context matters this file chat draws on. Same plumbing as the main
  // chat and inspector: the picker's choice is held per thread (it starts
  // over when the thread changes), and until the user picks, the selection
  // is the server's persisted set (or, for a fresh thread, the file's own
  // matter; see `contextMatterIds` below). The transport pulls the latest
  // value via `getContextMatterIds` on every send, so the displayed
  // selection and the sent context are provably one source.
  const [pickedContextMatterIds, setContextMatterIds] = useKeyedState<
    string[] | null
  >(chatThreadId, null);
  // The selection as of the last commit, for the transport (the selection
  // itself needs the thread's data, read below).
  const latestContextMatterIdsRef = useRef<string[]>(NO_CONTEXT_MATTER_IDS);
  const getContextMatterIds = useLatestCallback(
    () => latestContextMatterIdsRef.current,
  );
  const savedFile = savedFileOf({ activeDraft, activeFile, workspaceId });
  const hasDocxEditSurface =
    (activeFile !== undefined || activeDraft !== undefined) &&
    docxEditorRef !== undefined;
  // The review pill and the thread card both dock in the composer column
  // (DockedChatStack), so they stack without either measuring the other.
  const barEntityId = use(FileReviewBarEntity);
  const { pendingReviewCount, reviewEntityId } = useFileChatReviewState({
    activeDraft,
    activeFile,
  });
  const editModeOptionId = useChatEditModeStore((state) => state.optionId);
  const setEditModeOptionId = useChatEditModeStore(
    (state) => state.setOptionId,
  );
  const activeDocxEditModeState = resolveActiveDocxEditModeState({
    activeFileEditable: activeDraft === undefined ? activeFile?.editable : true,
    docxEditable,
    hasDocxEditSurface,
    safety: docxEditSafety ?? "safe",
    selection: getChatEditModeSelection(),
  });
  const getLatestActiveDocxEditSelection = useLatestCallback(() => {
    const state = resolveActiveDocxEditModeState({
      activeFileEditable:
        activeDraft === undefined ? activeFile?.editable : true,
      docxEditable,
      hasDocxEditSurface,
      safety: docxEditSafety ?? "safe",
      selection: getChatEditModeSelection(),
    });
    return state.type === "unavailable" ? null : state.selection;
  });
  // Folio's PM view exists almost immediately after DocxBrowserEditor
  // mounts but there is a sub-100ms window where the ref is set but
  // `createAIEditSnapshot()` still returns null. Sending a message in
  // that window means the model sees no editable blocks and replies
  // with "editor is loading" instead of doing real work. Poll until
  // the first non-null snapshot lands, then stop — once ready stays
  // ready for the lifetime of the editor.
  // Initialize from the ref so a transition-induced remount of an
  // already-ready editor starts ready (without this, useTransition's
  // Suspense swap unmounts + remounts this subtree with fresh state,
  // and the poller racing with a second rerender can leave the gate
  // stuck closed even though the underlying view is live).
  // Reset readiness when the active file changes (the new doc has its
  // own mount cycle). Done during render rather than in an effect: the
  // editor now creates its hidden view synchronously inside
  // `ensureEditorView`, so the probe below flips `editorReady` true in
  // the same commit. A separate reset effect runs after that probe and
  // would clobber it back to false (the `false -> true -> false` batch
  // nets to the committed value, so React bails and the probe never
  // re-runs), leaving the bar stuck on "loading" with no fallback armed.
  // Key readiness to the specific document, not just the entity: one entity can
  // hold several file fields, so an entity-only key would keep `editorReady`
  // true when switching to another file/version on the same entity and skip the
  // snapshot poll for the newly mounted editor.
  // oxlint-disable-next-line react/refs -- mount-time seed of readiness from the imperative Folio editor instance so a transition-induced remount of an already-ready editor starts ready; the ref read runs once in the useState initializer
  const [editorReady, setEditorReady] = useState(() =>
    Boolean(docxEditorRef?.current?.createAIEditSnapshot()),
  );
  const { lastSentDocxEditSnapshotRef } = useFileChatDocxLifecycle({
    activeDraft,
    activeFile,
    docxEditorRef,
    editorReady,
    hasDocxEditSurface,
    setEditorReady,
  });

  // Subscribe to the inspector chip's pulse channel so the bar
  // glows when the user clicks the AI-suggestions facet.
  const attentionPulseSeq = useReviewStore((state) =>
    activeFile ? state.chatInputPulse[activeFile.entityId] : undefined,
  );
  const getActiveFile = useLatestCallback(() => {
    if (!activeFile) {
      lastSentDocxEditSnapshotRef.current = null;
      return undefined;
    }

    const snapshot = docxEditorRef?.current?.createAIEditSnapshot() ?? null;
    lastSentDocxEditSnapshotRef.current = snapshot;

    if (getLatestActiveDocxEditSelection() === null) {
      return { ...activeFile, supportsDocxEdits: false };
    }

    if (!snapshot) {
      return { ...activeFile, supportsDocxEdits: true };
    }

    return {
      ...activeFile,
      docxEditSnapshot: {
        blocks: withBlockContentHashes(snapshot),
        canApplyEdits: Boolean(docxEditable),
      },
      supportsDocxEdits: true,
    };
  });
  const getActiveDraft = useLatestCallback(() => {
    if (!activeDraft) {
      return panic("Active draft context requested without an active draft");
    }
    const snapshot =
      docxEditorRef?.current?.createAIEditSnapshot() ??
      lastSentDocxEditSnapshotRef.current;
    if (snapshot === null) {
      return panic("Active draft context requested before its snapshot exists");
    }
    lastSentDocxEditSnapshotRef.current = snapshot;
    return {
      ...activeDraft,
      docxEditSnapshot: {
        blocks: withBlockContentHashes(snapshot),
        canApplyEdits: Boolean(docxEditable),
      },
    };
  });
  const getActiveExternal = useLatestCallback(() => activeExternal);
  const activeLegalKey =
    activeLegal === undefined
      ? undefined
      : activeLegalDocumentRef(activeLegal).key;
  const getActiveLegalKey = useLatestCallback(() => activeLegalKey);
  const getActiveLibrarySectionId = useLatestCallback(() =>
    activeLegal?.type === "library-edition" ? activeLegal.sectionId : undefined,
  );
  const getEditApplyMode =
    activeDocxEditModeState.type === "unavailable"
      ? undefined
      : () => getLatestActiveDocxEditSelection()?.editApplyMode ?? "manual";
  const getDocxEditRepresentation =
    activeDocxEditModeState.type === "unavailable"
      ? undefined
      : () => {
          const selection = getLatestActiveDocxEditSelection();
          return selection
            ? docxEditRepresentationForSelection(selection)
            : undefined;
        };
  const chatThreadContext = {
    allowMissingThread: true,
    getContextMatterIds,
    getSendMode,
    getUserContext,
    ...(activeExternal ? { getActiveExternal: () => getActiveExternal() } : {}),
    ...(activeLegalKey === undefined
      ? {}
      : legalDocumentChatContext({
          documentKey: activeLegalKey,
          readDocumentKey: getActiveLegalKey,
          readLibrarySectionId: getActiveLibrarySectionId,
        })),
    ...(activeDraft ? { getActiveDraft: () => getActiveDraft() } : {}),
    ...(activeFile ? { getActiveFile: () => getActiveFile() } : {}),
    ...(hasDocxEditSurface
      ? {
          getDocxSuggestionSurface: () => DOCX_SUGGESTION_SURFACE.fileOverlay,
        }
      : {}),
    ...(getEditApplyMode === undefined
      ? {}
      : { getEditApplyMode, getDocxEditRepresentation }),
  };
  const threadQueryOptions = chatThreadOptions({
    activeOrganizationId,
    key: threadRef,
    context: chatThreadContext,
  });
  const { data } = useSuspenseQuery(threadQueryOptions);
  const hasPersistedDraftChatBinding =
    activeDraft !== undefined &&
    hasPersistedActiveDraftChatBinding({
      activeDraft,
      messages: data.messages,
    });
  useExternalSyncEffect(() => {
    if (!hasPersistedDraftChatBinding) {
      return undefined;
    }
    onActiveDraftChatBound?.(chatThreadId);
    return undefined;
  }, [chatThreadId, hasPersistedDraftChatBinding, onActiveDraftChatBound]);
  const { composer, composerModels, readerTargetPending } =
    useOverlayComposerModels({
      activeOrganizationId,
      threadRef,
      stored: { type: "items", items: data },
      queryKey: threadQueryOptions.queryKey,
      holdRead: (client) => holdQueryRead(threadQueryOptions, client),
      activeLegal,
      hasDocxEditSurface,
      isSavedDocument: hasDocxEditSurface && savedFile !== undefined,
    });
  const sendGate = useChatSendGate(composer);
  const chat = useChatThreadRuntime({
    activeOrganizationId,
    context: { ...chatThreadContext, getRunTarget: composer.getRunTarget },
    data,
    key: threadRef,
  });
  const threadAnonymization = useChatThreadAnonymization(chat, data);
  // Until the user picks, the selection is the server's persisted set; for
  // a brand-new file thread (empty set) it is the file's own matter, so "the
  // matter this file lives in" is the default context. A global file preview
  // (no workspace) starts empty and lets the user add context matters
  // explicitly.
  const defaultContextMatterIds = useMemo(
    () => defaultFileChatContextMatterIds(data.contextMatterIds, workspaceId),
    [data.contextMatterIds, workspaceId],
  );
  const contextMatterIds = pickedContextMatterIds ?? defaultContextMatterIds;
  useLayoutSyncEffect(() => {
    latestContextMatterIdsRef.current = contextMatterIds;
  }, [contextMatterIds]);

  const {
    activitySession,
    clientStatus,
    draftNotice,
    error,
    hasSentMessages,
    hasSentOrQueuedMessages,
    messages,
    refreshAnswers,
    olderCursor,
    isLoadingOlder,
    loadOlder,
    loadOlderError,
    approvalIdsAwaitedAtOpen,
    questionAnswers,
    browserGate,
    workAwaitedAtOpen,
    continuePausedTurn,
    resendLatestMessage,
    sendDestinationOf,
    sendMessage,
    queue,
    stop,
    stopPending,
    leave,
    isGenerating,
    turnAbandoned,
    alwaysApprovedTools,
    conversationApprovedTools,
    confirmStoredApprovalGrant,
    handleApprove,
    handleAllowInConversation,
    handleDeny,
    handleRequestSecret,
    continueRequestSecret,
    handleConnectConnector,
    continueConnectConnector,
    resolveSecretTarget,
    secretAvailabilityKey,
    handleAskUserSubmit,
    messageAnswers,
    handleAskUserEditAndRerun,
    handleAlwaysAllow,
    handleApproveForRun,
    handleCreateDocumentResolve,
    handleOpenCreateDocumentDraft,
    handleOpenCreatedDocument,
    handleOpenPlaybook,
    createDocumentMattersView,
    addToolResult,
    streamdownComponents,
    approvalPendingMessageId,
  } = useChatSession({
    exceptionScope: { type: "handler", handlerId: "chat-session.file-overlay" },
    chat,
    timingSurface: "document-chat",
    conversationId: threadRef.threadId,
    getContextMatterIds,
    getDocxEditRepresentation,
    getEditApplyMode,
    getSendMode,
    initialOlderCursor: data.olderCursor,
    playbookPane: "on-request",
    sendGate,
    threadExists: data.threadExists,
    threadRef,
    workspaceId,
  });
  const router = useRouter();
  const mobile = useIsMobile();
  const mainRoute = chatThreadRoute(threadRef);
  const mainPath = router.buildLocation(mainRoute).pathname;
  const inMain = useLocation({
    select: ({ pathname }) => activeFile !== undefined && pathname === mainPath,
  });
  const hasThreadContent = hasSentOrQueuedMessages || error !== undefined;
  // Open on the first answer, but leave the document clear when the same
  // conversation is already visible beside it. Manual toggles last until
  // the conversation changes presentation.
  const autoOpen = hasThreadContent && !inMain;
  const [panelOpen, setPanelOpen] = useKeyedState(autoOpen, autoOpen);
  const moveToMain = async (fieldId: string) => {
    await router.navigate(mainRoute);
    if (router.state.location.pathname !== mainPath) {
      return;
    }
    // Full view reserves Preview for the main pane until navigation commits.
    const inspector = useInspectorTabsStore.getState();
    const tab = inspector.tabs.find((item) => item.id === fieldId);
    if (tab?.type !== "pdf" || tab.entityId !== activeFile?.entityId) {
      return;
    }
    inspector.openFile({ ...tab, metadataLane: "closed", facet: "preview" });
    if (mobile) {
      inspector.setMinimized(true);
    }
  };
  const isDraftChatFrozen = (): boolean =>
    activeDraft !== undefined &&
    getCreateDocumentDraftPersistence(activeDraft.toolCallId).status ===
      "saving";
  const handleContinuePausedTurn = useLatestCallback(async () => {
    await continuePausedTurnWhenReady({
      draftSaving: isDraftChatFrozen(),
      awaitPendingSelection: composer.awaitPendingSelection,
      continueTurn: continuePausedTurn,
    });
  });
  const handlePromptSubmit = useLatestCallback(
    async ({
      destination,
      prompt,
      files,
      source = "composer",
    }: {
      source?: "composer" | "action";
      destination: ChatSendDestination;
      prompt: string;
      files: ChatDraftAttachment[];
    }): Promise<ChatSendOutcome> => {
      if (isDraftChatFrozen() || readerTargetPending) {
        return CHAT_SEND_KEPT;
      }
      // A model just chosen from the (+) Models submenu never races the
      // send: the gate waits for its PATCH to settle (already toasted on
      // failure), so the request can't run against the previous model.
      const runTarget = await sendGate.ensureAvailable();
      if (runTarget === null) {
        return CHAT_SEND_KEPT;
      }

      // A workspace-file overlay mounts on a lookup that deliberately
      // creates nothing; the thread (row + file mapping) is persisted here,
      // on the first real message. The persisted id normally IS the
      // mounted draft id; a different id means another session
      // materialized this file's thread first, the caches have been
      // rebound to it, and the kept outcome returns the typed draft to
      // the composer for a retry against the rebound thread.
      if (ensureFileThreadPersisted !== undefined) {
        const persistedThreadId = await ensureFileThreadPersisted();
        if (persistedThreadId !== threadRef.threadId) {
          stellaToast.add({
            title: t("chat.fileThreadRebound"),
            type: "info",
          });
          return {
            kind: "kept",
            restoreThreadKey: getChatThreadKey(
              threadRef.scope === "workspace"
                ? {
                    scope: "workspace",
                    threadId: persistedThreadId,
                    workspaceId: threadRef.workspaceId,
                  }
                : { scope: "global", threadId: persistedThreadId },
            ),
          };
        }
      }

      // Always pop the thread open on send, even if the user
      // minimised it earlier — they're sending a new prompt
      // and want to see the response stream in.
      setPanelOpen(true);
      const message = await buildChatRequestMessage({ files, html: prompt });
      if (message.isErr()) {
        notifyUserError(message.error, t("chat.sendErrorMessageEmpty"));
        return CHAT_SEND_KEPT;
      }
      return await sendMessage(
        message.value,
        destination,
        {
          body: { runTarget },
        },
        source,
      );
    },
  );
  const sendDisabledReason = documentSendBlock({
    draftPersistence,
    editorReady,
    hasDocxEditSurface,
  });
  useQueuedChatSend({
    isPageReady: !readerTargetPending && sendDisabledReason === undefined,
    onSubmitError: capturePromptSubmitError,
    sendGate,
    submit: async (draft) =>
      await handlePromptSubmit({ ...draft, source: "action" }),
    threadRef,
  });

  useChatKeyPrompt(sendGate);

  const {
    placeholder: filePlaceholder,
    placeholderAction: filePlaceholderAction,
    sourceLabel: filePlaceholderSourceLabel,
  } = useFileChatPlaceholder({
    activeDraft,
    activeExternal,
    activeFile,
    activeLegal,
    docxEditSafety,
  });

  const { handleAskUserEditingChange, lastMessageId, suggestedPrompts } =
    useSuggestedFollowupPrompts({
      activeOrganizationId,
      approvalPendingMessageId,
      error,
      isGenerating,
      messages,
      threadRef,
      turnAbandoned,
    });

  const { placeholder, questionPlaceholder } = useQuestionPlaceholder(
    threadRef,
    messageAnswers,
    filePlaceholder,
  );
  const editorController = useChatEditor({
    placeholder,
    threadRef,
  });
  // Focus the composer when the user explicitly starts a new thread,
  // so they can type the first message without an extra click. The
  // initial mount is skipped (entering the document should not steal
  // focus from whatever the user was doing).
  const previousChatThreadIdRef = useRef(chatThreadId);
  const shouldFocusComposerAfterNewThreadRef = useRef(false);
  const focusController = editorController.focus;
  const editorInstance = editorController.editor;
  useExternalSyncEffect(() => {
    if (previousChatThreadIdRef.current === chatThreadId) {
      return undefined;
    }
    if (!shouldFocusComposerAfterNewThreadRef.current) {
      previousChatThreadIdRef.current = chatThreadId;
      return undefined;
    }
    if (!editorInstance || editorInstance.isDestroyed) {
      // The TipTap editor for the new thread isn't mounted yet; wait
      // for the next render to retry (this effect re-runs when
      // `editorInstance` becomes non-null).
      return undefined;
    }
    previousChatThreadIdRef.current = chatThreadId;
    shouldFocusComposerAfterNewThreadRef.current = false;
    // rAF lets TipTap's DOM finish settling so `focus()` lands; without
    // this, focus is silently dropped on the just-remounted instance.
    // Re-check the editor inside the callback — between scheduling and
    // firing, the user might have closed the overlay or swapped threads
    // again, destroying the instance we captured.
    const id = requestAnimationFrame(() => {
      if (editorInstance.isDestroyed) {
        return;
      }
      focusController();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [chatThreadId, editorInstance, focusController]);
  const canSubmitWithCurrentDocxSnapshot = useLatestCallback(() => {
    if (!hasDocxEditSurface) {
      return true;
    }

    const snapshot = docxEditorRef.current?.createAIEditSnapshot() ?? null;
    if (snapshot) {
      lastSentDocxEditSnapshotRef.current = snapshot;
      return true;
    }

    lastSentDocxEditSnapshotRef.current = null;
    setEditorReady(false);
    return false;
  });

  // The document tools act on the live editor. Null before it mounts.
  const createEditorBridge = useLatestCallback((editor: DocxEditorRef) =>
    createDocxAgentBridge({ author: userContext.wordEditAuthorName, editor }),
  );
  const createFolioAgentBridge = useLatestCallback(() => {
    const editor = docxEditorRef?.current;
    return editor ? createEditorBridge(editor) : null;
  });

  const runSuggestChanges = useLatestCallback(
    (
      input: SuggestChangesInput,
      caller: SuggestChangesCaller,
      threadId: ChatThreadId,
    ) =>
      makeSuggestChanges({
        barEntityId,
        caller,
        editorBridge: createFolioAgentBridge(),
        input,
        lastSent: lastSentDocxEditSnapshotRef.current,
        nowMs: () => Temporal.Now.instant().epochMilliseconds,
        reviewEntityId,
        store:
          docxEditorRef === undefined ||
          activeFile === undefined ||
          workspaceId === undefined
            ? null
            : {
                queryClient,
                workspaceId,
                entityId: activeFile.entityId,
                chatThreadId: threadId,
              },
      }),
  );
  useRunDocumentCalls({
    activeFile: savedFile,
    chatThreadId: threadRef.threadId,
    editState:
      docxEditSafety === "checking" ? "checking" : activeDocxEditModeState.type,
    editorReady,
    hasEditor: () => Boolean(docxEditorRef?.current),
    runSuggestChanges: (input, threadId) =>
      runSuggestChanges(input, SUGGEST_CHANGES_CALLER.run, threadId),
    workspaceId,
  });

  // Latest approval-requested/responded tool-call part matching the given
  // approval id and tool name (newest message first). Used to recover the
  // streamed input of a client-executed approval tool once the user approves.
  const isFolioAgentApprovalPart = <
    TName extends FolioAgentCommentMutationToolName,
  >(
    part: unknown,
    toolName: TName,
  ): part is ApprovalToolPart & RegisteredFolioAgentToolCallPart<TName> =>
    isApprovalPart(part) && part.name === toolName && part.input !== undefined;

  const findFolioAgentApprovalPart = <
    TName extends FolioAgentCommentMutationToolName,
  >(
    approvalId: string,
    toolName: TName,
  ): (ApprovalToolPart & RegisteredFolioAgentToolCallPart<TName>) | null => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages.at(index);
      if (!message || message.role !== "assistant") {
        continue;
      }
      for (const part of message.parts) {
        if (
          isFolioAgentApprovalPart(part, toolName) &&
          part.approval.id === approvalId
        ) {
          return part;
        }
      }
    }
    return null;
  };

  const runFolioAgentCommentMutationTool = async (
    part: ApprovalToolPart &
      RegisteredFolioAgentToolCallPart<FolioAgentCommentMutationToolName>,
    target:
      | { type: "refused"; error: string }
      | { type: "editor"; editor: DocxEditorRef | null },
  ) => {
    try {
      const output = (() => {
        if (target.type === "refused") {
          return { ok: false, error: target.error };
        }
        const bridge = target.editor && createEditorBridge(target.editor);
        return bridge
          ? executeTypedFolioToolCall(part, bridge)
          : { ok: false, error: "No document is open." };
      })();
      await addToolResult({ output, tool: part.name, toolCallId: part.id });
    } catch (toolCallError) {
      getAnalytics().captureError(toolCallError, {
        fingerprintKey:
          "FileChatOverlayInner.runFolioAgentCommentMutationTool:toolCallError",
        scope: {
          type: "handler",
          handlerId: `folio-comment-tool.${part.name}`,
        },
      });
      try {
        await addToolResult({
          output: {
            ok: false,
            error:
              toolCallError instanceof Error
                ? toolCallError.message
                : String(toolCallError),
          },
          tool: part.name,
          toolCallId: part.id,
        });
      } catch (toolResultError) {
        getAnalytics().captureError(toolResultError, {
          fingerprintKey:
            "FileChatOverlayInner.runFolioAgentCommentMutationTool:reportError",
          scope: {
            type: "handler",
            handlerId:
              "FileChatOverlayInner.runFolioAgentCommentMutationTool:reportError",
          },
        });
      }
    }
  };

  const approveAndRunFolioAgentCommentMutation = async ({
    approvalId,
    approve,
    toolName,
  }: {
    approvalId: string;
    approve: () => Promise<ChatAnswerDelivery>;
    toolName: ApprovalToolName;
  }) => {
    if (!isFolioAgentCommentMutationToolName(toolName)) {
      await approve();
      return;
    }

    const part = findFolioAgentApprovalPart(approvalId, toolName);
    if (!part) {
      await approve();
      return;
    }

    // The document and the chat the person approved in. They may have moved on
    // by the time the document is open; the approval then waits for them.
    const readApproved = captureApprovedDocument({
      editorRef: docxEditorRef,
      isPlaceCurrent: documentOwner.isCurrent,
    });
    await makeApprovedChange({
      approvalKey: `${getChatThreadKey(threadRef)}:${approvalId}`,
      queryClient,
      open: async () => {
        // The document opens before the approval is spent: when it cannot yet,
        // the card asks again. Meanwhile the card takes no other answer.
        const opening = openDocxForComments(requestDocxEditMode);
        await currentChatRuntime(chat).holdToolApproval(
          approvalId,
          async () => {
            await opening;
          },
        );
        const opened = await opening;
        const approved = readApproved();
        if (approved.type === "left") {
          return { type: "left" };
        }
        if (opened.type === "later") {
          notifyEditModeBlocked(opened.reason, t);
          return { type: "kept" };
        }
        if (approved.type === "reloaded") {
          notifyEditModeBlocked("opening", t);
          return { type: "kept" };
        }
        return { type: "opened", document: opened };
      },
      approve,
      change: async (opened) => {
        if (opened.type === "refused") {
          await runFolioAgentCommentMutationTool(part, opened);
          return;
        }
        const approved = readApproved();
        await runFolioAgentCommentMutationTool(
          part,
          approved.type === "shown"
            ? { type: "editor", editor: approved.editor }
            : {
                type: "refused",
                error:
                  "The document was closed or loaded again before the change was made. Nothing was changed.",
              },
        );
      },
    });
  };

  const handleApproveWithDocxUnlock = useLatestCallback(
    async (approvalId: string, toolName: ApprovalToolName) => {
      // folio-agents comment mutations are client-executed behind approval: once
      // the user approves, run the operation against the live editor bridge and
      // answer the tool call with its result. The auto-run tools (reads and
      // `suggest_changes`) never reach here.
      if (isFolioAgentCommentMutationToolName(toolName)) {
        await approveAndRunFolioAgentCommentMutation({
          approvalId,
          approve: async () => await handleApprove(approvalId, toolName),
          toolName,
        });
        return;
      }

      await handleApprove(approvalId, toolName);
    },
  );

  const handleAllowInConversationWithFolioAgentCommentExecution =
    useLatestCallback(
      async (approvalId: string, toolName: ApprovalToolName) => {
        await approveAndRunFolioAgentCommentMutation({
          approvalId,
          approve: async () =>
            await handleAllowInConversation(approvalId, toolName),
          toolName,
        });
      },
    );

  const handleAlwaysAllowWithFolioAgentCommentExecution = useLatestCallback(
    async (approvalId: string, toolName: ApprovalToolName) => {
      await approveAndRunFolioAgentCommentMutation({
        approvalId,
        approve: async () => await handleAlwaysAllow(approvalId, toolName),
        toolName,
      });
    },
  );

  // Auto-run watcher for the client-executed, no-approval folio-agents tools:
  // the reads and the queue-only `suggest_changes`. Nothing else in the
  // runtime resolves these — there is no approval click to gate re-entrancy
  // the way `handleApproveWithDocxUnlock` is, so this effect tracks which
  // `toolCallId`s it has already dispatched itself. The comment MUTATION
  // tools are approval-gated and never flow through here (they are excluded
  // from `selectUnresolvedFolioAgentDocToolCallParts`).
  const executedFolioAgentDocToolCallIdsRef = useRef<Set<string> | null>(null);
  executedFolioAgentDocToolCallIdsRef.current ??= new Set<string>();
  // `suggest_changes` output is computed on the FIRST attempt per tool-call
  // id. A retry (after an `addToolResult` failure re-arms the part) must
  // re-send that exact output rather than recompute: queueing again would
  // spawn duplicate review cards / server rows for one logical call.
  const suggestChangesOutputCacheRef = useRef<Map<
    string,
    FolioToolCallResultFor<typeof SUGGEST_CHANGES_TOOL_NAME>
  > | null>(null);
  suggestChangesOutputCacheRef.current ??= new Map();
  const runFolioAgentDocToolCall = useLatestCallback(
    async (part: UnresolvedFolioAgentDocToolCallPart) => {
      try {
        if (part.name === SUGGEST_CHANGES_TOOL_NAME) {
          const outputCache = suggestChangesOutputCacheRef.current;
          let output = outputCache?.get(part.id);
          if (output === undefined) {
            ({ output } = runSuggestChanges(
              part.input,
              SUGGEST_CHANGES_CALLER.cloud,
              chatThreadId,
            ));
            outputCache?.set(part.id, output);
          }
          await addToolResult({
            tool: SUGGEST_CHANGES_TOOL_NAME,
            toolCallId: part.id,
            output,
          });
          return;
        }
        // Read the ref fresh on every call rather than capturing it in a
        // memo: `docxEditorRef.current` can change identity (remount,
        // editor swap) between when this effect schedules the call and
        // when it actually runs.
        const bridge = createFolioAgentBridge();
        if (!bridge) {
          await addToolResult({
            tool: part.name,
            toolCallId: part.id,
            output: { ok: false, error: "No document is open." },
          });
          return;
        }

        const result = await Promise.resolve(
          executeTypedFolioToolCall(part, bridge),
        );
        await addToolResult({
          tool: part.name,
          toolCallId: part.id,
          output: result,
        });
      } catch (toolCallError) {
        // Allow a retry: a later render of the same unresolved part should
        // be dispatched again instead of hanging forever.
        executedFolioAgentDocToolCallIdsRef.current?.delete(part.id);
        getAnalytics().captureError(toolCallError, {
          fingerprintKey: "FileChatOverlayInner:toolCallError",
          scope: {
            type: "handler",
            handlerId: `folio-document-tool.${part.name}`,
          },
        });
        try {
          await addToolResult({
            tool: part.name,
            toolCallId: part.id,
            output: {
              ok: false,
              error:
                toolCallError instanceof Error
                  ? toolCallError.message
                  : String(toolCallError),
            },
          });
        } catch (toolResultError) {
          getAnalytics().captureError(toolResultError, {
            fingerprintKey: "FileChatOverlayInner:reportError",
            scope: {
              type: "handler",
              handlerId: `folio-document-tool.${part.name}`,
            },
          });
        }
      }
    },
  );
  // Only once the HTTP response stream is idle: a client-executed call is
  // unresolved for good after the server finished the response, whereas the
  // server-executed `suggest_changes` apply variant sits in `input-complete`
  // briefly before its approval request arrives. Do not gate on the wider
  // `isGenerating` state here: the unresolved client tool itself keeps that
  // true until this watcher answers it.
  useExternalSyncEffect(() => {
    const message = messages.at(-1);
    if (!message || message.role !== "assistant") {
      return;
    }

    const executedIds = executedFolioAgentDocToolCallIdsRef.current;
    if (!executedIds) {
      return;
    }

    const partsToRun = selectIdleFolioAgentDocToolCallParts({
      awaitedAtOpen: workAwaitedAtOpen,
      clientStatus,
      executedIds,
      messageParts: message.parts,
    });
    for (const part of partsToRun) {
      executedIds.add(part.id);
      detached(
        runFolioAgentDocToolCall(part),
        "file-chat-overlay.run-folio-agent-doc-tool-call",
      );
    }
  }, [
    chat,
    clientStatus,
    messages,
    runFolioAgentDocToolCall,
    workAwaitedAtOpen,
  ]);

  const threadScrollRef = useRef<HTMLDivElement>(null);
  // A draft handed over from another surface (a review finding's "Ask in
  // chat", a passage selected in the document): it lands in this file's
  // composer, opens the thread, and is acknowledged so a later mount does not
  // replay it. It replaces whatever was unsent there, as every handoff into a
  // document's chat does.
  const pendingFileChatDraft = useInspectorCommandStore(
    (state) => state.pendingFileChatDraft,
  );
  const activeFileFieldId = activeFile?.fileFieldId;
  const fileChatDraft =
    pendingFileChatDraft !== null &&
    activeFileFieldId !== undefined &&
    pendingFileChatDraft.fileFieldId === activeFileFieldId
      ? pendingFileChatDraft
      : null;
  // A prose draft delivered as a draft opens the thread when it arrives (the
  // send delivery opens it through the send). Adjusted during render on the
  // handoff's arrival, like the first-message auto-open below; seeded null so
  // a draft already waiting at mount opens the thread too.
  const [openedForFileChatDraft, setOpenedForFileChatDraft] =
    useState<typeof fileChatDraft>(null);
  if (fileChatDraft !== openedForFileChatDraft) {
    setOpenedForFileChatDraft(fileChatDraft);
    if (
      fileChatDraft?.handoff.type === "prose" &&
      fileChatDraft.handoff.delivery === FILE_CHAT_DRAFT_DELIVERY.draft
    ) {
      setPanelOpen(true);
    }
  }
  // Escape collapses the open thread card (typically pressed while the
  // composer is focused). Window-level listener gated on `panelOpen`,
  // same idiom as the AI-suggestions surface's panel; the card reopens
  // automatically on the next send.
  useExternalSyncEffect(() => {
    if (!panelOpen) {
      return undefined;
    }
    const handler = (event: KeyboardEvent) => {
      if (isPageEscape(event)) {
        setPanelOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [panelOpen, setPanelOpen]);
  // The handoff's editor writes wait for the composer's editor and then
  // acknowledge the draft.
  useExternalSyncEffect(() => {
    if (fileChatDraft === null) {
      return undefined;
    }
    // The composer of a chunk that just loaded has no editor yet, and writing
    // into none drops the draft; the controller changes once it exists.
    if (getLiveEditor(editorController.editor) === null) {
      return undefined;
    }
    const { handoff } = fileChatDraft;
    switch (handoff.type) {
      case "passage": {
        // A selected passage joins what the reader already typed, as a chip,
        // and the caret waits after it for the question.
        insertPastedTextIntoThread(threadRef, handoff.quote);
        editorController.focus();
        break;
      }
      case "prose": {
        editorController.setContent(handoff.markdown);
        switch (handoff.delivery) {
          case FILE_CHAT_DRAFT_DELIVERY.draft: {
            editorController.focus();
            break;
          }
          case FILE_CHAT_DRAFT_DELIVERY.send: {
            detached(
              editorController.submit(
                async ({ files, html }) =>
                  await handlePromptSubmit({
                    destination: THREAD_MESSAGE,
                    files,
                    prompt: html,
                  }),
              ),
              "file-chat-overlay.handoff-send",
            );
            break;
          }
          default: {
            handoff.delivery satisfies never;
            panic("Unhandled file chat draft delivery");
          }
        }
        break;
      }
      default: {
        handoff satisfies never;
        panic("Unhandled file chat handoff");
      }
    }
    useInspectorCommandStore
      .getState()
      .clearFileChatDraft(fileChatDraft.sequence);
    return undefined;
  }, [
    editorController,
    fileChatDraft,
    handlePromptSubmit,
    insertPastedTextIntoThread,
    threadRef,
  ]);
  const [newThreadChoice, setNewThreadChoice] = useState<NewThreadChoiceState>({
    status: NEW_THREAD_CHOICE_STATUS.idle,
  });
  const newThreadPromptStatus = pendingReviewPromptStatus(newThreadChoice);
  // Latches one new-thread commit at a time across its awaits. The choice
  // state only drives the dock and trails a render behind the latch.
  const newThreadCommitRef = useRef(false);
  // Read from the store, not the render: callers read it again after settling
  // the session's writes, which can reconcile or roll rows back to pending.
  const readPendingReviewCount = () =>
    reviewEntityId === undefined
      ? 0
      : countPendingReviewSuggestions(
          useReviewStore.getState().sessions[reviewEntityId],
        );
  const settleReviewWrites = async () => {
    if (reviewEntityId !== undefined) {
      await settleReviewSessionWrites(reviewEntityId);
    }
  };
  // The user committed to leaving this thread. Stop the old chat first, so a
  // late `suggest_changes` call cannot queue rows after the session is read.
  const beginNewThreadCommit = (): boolean => {
    if (newThreadCommitRef.current) {
      return false;
    }
    newThreadCommitRef.current = true;
    leave();
    return true;
  };
  const endNewThreadCommit = (next: NewThreadChoiceState) => {
    newThreadCommitRef.current = false;
    setNewThreadChoice(next);
  };
  // Every rotation ends here. A choice that resets the session first lets its
  // in-flight writes reconcile into it, so no outcome is lost.
  const commitNewThread = async (
    threadId: ChatThreadId,
    pendingReview: PendingReviewChoice,
  ) => {
    if (pendingReview !== PENDING_REVIEW_CHOICE.keep) {
      await settleReviewWrites();
    }
    onNewThread(threadId, pendingReview);
  };
  // The rotation remount only swaps the surface; `beginNewThreadCommit`
  // already stopped the old Chat instance, which would otherwise keep
  // streaming inside the query cache.
  const rotateThread = async (pendingReview: PendingReviewChoice) => {
    if (isDraftChatFrozen()) {
      return;
    }
    shouldFocusComposerAfterNewThreadRef.current = true;
    setPanelOpen(false);
    await commitNewThread(startChatThread(), pendingReview);
  };
  // `/new <message>`: start the message on a fresh thread before its surface
  // mounts. Runs inside the composer's submit, which restores the draft when
  // this keeps it or throws.
  const sendNewThreadCommand = async ({
    message,
    files,
    pendingReview,
  }: {
    message: string;
    files: ChatDraftAttachment[];
    pendingReview: PendingReviewChoice;
  }): Promise<ChatSendOutcome> => {
    if (isDraftChatFrozen() || readerTargetPending) {
      return CHAT_SEND_KEPT;
    }
    const runTarget = await sendGate.ensureAvailable();
    if (runTarget === null) {
      return CHAT_SEND_KEPT;
    }
    const newThreadRef: ChatThreadRef =
      workspaceId === undefined
        ? { scope: "global", threadId: startChatThread() }
        : {
            scope: "workspace",
            threadId: startChatThread(),
            workspaceId,
          };
    const handoff = await startNewThreadCommandHandoff({
      activeOrganizationId,
      context: {
        ...chatThreadContext,
        getSendMode: () => getChatSendMode(newThreadRef),
      },
      files,
      html: message,
      queryClient,
      runTarget,
      threadRef: newThreadRef,
    });
    if (handoff.isErr()) {
      notifyNewThreadHandoffError(handoff.error);
      return CHAT_SEND_KEPT;
    }
    await commitNewThread(newThreadRef.threadId, pendingReview);
    return CHAT_SEND_SENT;
  };
  const readComposerHtml = (): string => {
    const editor = getLiveEditor(editorController.editor);
    return editor === null ? "" : editor.getHTML();
  };
  const requestNewThreadRotation = useLatestCallback(async () => {
    if (isDraftChatFrozen() || newThreadCommitRef.current) {
      return;
    }
    if (readPendingReviewCount() > 0) {
      setNewThreadChoice({
        status: NEW_THREAD_CHOICE_STATUS.choosing,
        intent: { type: NEW_THREAD_INTENT.rotate },
      });
      return;
    }
    if (!beginNewThreadCommit()) {
      return;
    }
    setNewThreadChoice({ status: NEW_THREAD_CHOICE_STATUS.committing });
    await settleReviewWrites();
    if (readPendingReviewCount() > 0) {
      // Settling put rows back to pending (the server refused an accept or a
      // replay), so they need the choice after all.
      endNewThreadCommit({
        status: NEW_THREAD_CHOICE_STATUS.choosing,
        intent: { type: NEW_THREAD_INTENT.rotate },
      });
      return;
    }
    await rotateThread(PENDING_REVIEW_CHOICE.none);
    endNewThreadCommit({ status: NEW_THREAD_CHOICE_STATUS.idle });
  });
  const resumeNewThread = useLatestCallback(
    async (intent: NewThreadIntent, pendingReview: PendingReviewChoice) => {
      switch (intent.type) {
        case NEW_THREAD_INTENT.rotate:
          await rotateThread(pendingReview);
          return;
        case NEW_THREAD_INTENT.handoff: {
          // The draft is no longer a `/new <message>`: rotate without
          // sending, and leave the draft to the user.
          if (readNewThreadCommandMessage(readComposerHtml()) === null) {
            await rotateThread(pendingReview);
            return;
          }
          const sent = await Result.tryPromise({
            try: async () => {
              await editorController.submit(async ({ html, files }) => {
                const message = readNewThreadCommandMessage(html);
                // The draft stopped being a `/new <message>` meanwhile:
                // nothing was sent, so it goes back to the user.
                return message === null
                  ? CHAT_SEND_KEPT
                  : await sendNewThreadCommand({
                      message,
                      files,
                      pendingReview,
                    });
              });
            },
            catch: (cause) => cause,
          });
          if (Result.isError(sent)) {
            capturePromptSubmitError(sent.error);
          }
          return;
        }
        default:
          intent satisfies never;
          panic("Unhandled new thread intent");
      }
    },
  );
  const keepPendingReview = () => {
    if (
      newThreadChoice.status !== NEW_THREAD_CHOICE_STATUS.choosing ||
      !beginNewThreadCommit()
    ) {
      return;
    }
    const { intent } = newThreadChoice;
    setNewThreadChoice({ status: NEW_THREAD_CHOICE_STATUS.committing });
    detached(
      resumeNewThread(intent, PENDING_REVIEW_CHOICE.keep).finally(() => {
        endNewThreadCommit({ status: NEW_THREAD_CHOICE_STATUS.idle });
      }),
      "file-chat-overlay.keep-pending-review",
    );
  };
  const rejectPendingReviewRows = async (): Promise<boolean> =>
    reviewEntityId === undefined ||
    (await rejectPendingReview({
      queryClient,
      reviewEntityId,
      file:
        activeFile === undefined || workspaceId === undefined
          ? null
          : { workspaceId, entityId: activeFile.entityId },
      settleWrites: settleReviewWrites,
      readEditor: () => docxEditorRef?.current ?? null,
      t,
    }));
  const dismissPendingReview = useLatestCallback(async () => {
    if (
      newThreadChoice.status !== NEW_THREAD_CHOICE_STATUS.choosing ||
      !beginNewThreadCommit()
    ) {
      return;
    }
    const { intent } = newThreadChoice;
    setNewThreadChoice({ status: NEW_THREAD_CHOICE_STATUS.dismissing, intent });
    if (!(await rejectPendingReviewRows())) {
      endNewThreadCommit({ status: NEW_THREAD_CHOICE_STATUS.choosing, intent });
      return;
    }
    await resumeNewThread(intent, PENDING_REVIEW_CHOICE.dismiss);
    endNewThreadCommit({ status: NEW_THREAD_CHOICE_STATUS.idle });
  });
  const cancelNewThreadChoice = () => {
    if (newThreadChoice.status !== NEW_THREAD_CHOICE_STATUS.choosing) {
      return;
    }
    setNewThreadChoice({ status: NEW_THREAD_CHOICE_STATUS.idle });
  };
  // `/new <message>` is decided before the composer clears the draft: while
  // suggestions are pending the choice opens and the draft stays in place, and
  // while another new thread is starting the submit does not go through.
  const canSubmitComposerDraft = useLatestCallback((): boolean => {
    if (isDraftChatFrozen() || readerTargetPending) {
      return false;
    }
    if (readNewThreadCommandMessage(readComposerHtml()) !== null) {
      if (newThreadCommitRef.current) {
        return false;
      }
      if (readPendingReviewCount() > 0) {
        setNewThreadChoice({
          status: NEW_THREAD_CHOICE_STATUS.choosing,
          intent: { type: NEW_THREAD_INTENT.handoff },
        });
        return false;
      }
    }
    return canSubmitWithCurrentDocxSnapshot();
  });
  const handleComposerSubmit = useLatestCallback(
    async ({
      prompt,
      files,
    }: {
      prompt: string;
      files: ChatDraftAttachment[];
    }): Promise<ChatSendOutcome> => {
      if (isDraftChatFrozen() || readerTargetPending) {
        return CHAT_SEND_KEPT;
      }
      const newThreadMessages: string[] = [];
      const handledReserved = runReservedChatCommand(prompt, {
        new: (args) => {
          if (args.length > 0) {
            newThreadMessages.push(args);
            return;
          }
          detached(
            requestNewThreadRotation(),
            "file-chat-overlay.request-new-thread",
          );
          editorController.setContent(composerText(""));
        },
        "rename-chat": (args) => {
          editorController.setContent(composerText(""));
          if (!hasSentOrQueuedMessages) {
            stellaToast.add({
              title: t("chat.renameUnavailableEmptyThread"),
              type: "info",
            });
            return;
          }
          setPanelOpen(true);
          useChatRenameCommandStore.getState().requestRename({
            threadId: threadRef.threadId,
            title: args.length > 0 ? args : null,
          });
        },
        "make-skill": (args) => {
          editorController.setContent(composerText(""));
          if (!hasSentMessages) {
            stellaToast.add({
              title: t("chat.makeSkill.emptyThread"),
              type: "info",
            });
            return;
          }
          makeSkillFromChat({ intent: args, threadRef });
        },
      });
      if (!handledReserved) {
        const destination = sendDestinationOf(CHAT_MEMBER_SEND_ACTION.send);
        composer.openDesktopForSend(destination.intent);
        return await handlePromptSubmit({ destination, prompt, files });
      }

      const newThreadMessage = newThreadMessages.at(0);
      if (newThreadMessage === undefined) {
        return CHAT_SEND_SENT;
      }
      // The submit guard opens the choice instead while suggestions are
      // pending, and holds `/new` while another new thread is starting.
      if (!beginNewThreadCommit()) {
        return CHAT_SEND_KEPT;
      }
      composer.openDesktopForSend(CHAT_SEND_INTENT.start);
      setNewThreadChoice({ status: NEW_THREAD_CHOICE_STATUS.committing });
      await settleReviewWrites();
      // Rows that settling put back to pending stay in review: the message is
      // already on its way, so there is no draft left to hold for a choice.
      const pendingReview =
        readPendingReviewCount() > 0
          ? PENDING_REVIEW_CHOICE.keep
          : PENDING_REVIEW_CHOICE.none;
      return await sendNewThreadCommand({
        message: newThreadMessage,
        files,
        pendingReview,
      }).finally(() => {
        endNewThreadCommit({ status: NEW_THREAD_CHOICE_STATUS.idle });
      });
    },
  );
  // A new message (the user's send, or a fresh assistant turn) re-pins the
  // transcript to the bottom and jumps there, regardless of where the user had
  // scrolled.
  const stickToBottomRef = useRef(true);
  useLayoutSyncEffect(() => {
    const el = threadScrollRef.current;
    if (!el) {
      return;
    }
    stickToBottomRef.current = true;
    el.scrollTop = el.scrollHeight;
  }, [lastMessageId, panelOpen]);
  // While pinned to the bottom, follow every content growth — streaming tokens
  // during "preparation" steps, the reasoning block expanding, and the async
  // follow-up chips arriving after the answer — so the view tracks the content
  // smoothly instead of doing nothing mid-stream and then jumping at the end
  // (which left the late-loading chips stranded below the fold). Scrolling up
  // unpins; returning near the bottom re-pins, so history reading isn't yanked.
  useLayoutSyncEffect(() => {
    const el = threadScrollRef.current;
    if (!el || !panelOpen) {
      return undefined;
    }
    const NEAR_BOTTOM_PX = 160;
    let frame = 0;
    const onScroll = () => {
      stickToBottomRef.current =
        el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
    };
    const stick = () => {
      if (!stickToBottomRef.current || frame !== 0) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        el.scrollTop = el.scrollHeight;
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = new MutationObserver(stick);
    observer.observe(el, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
      if (frame !== 0) {
        cancelAnimationFrame(frame);
      }
    };
  }, [panelOpen]);

  // One action for both new-chat entry points (the (+) menu row and the
  // dock button), so they can never disagree on when a new thread is offered.
  const newThreadAction =
    hasSentOrQueuedMessages &&
    draftPersistence.status !== "saving" &&
    offersNewThread(newThreadChoice)
      ? () => {
          detached(
            requestNewThreadRotation(),
            "file-chat-overlay.request-new-thread",
          );
        }
      : null;
  // Bailed out of the React Compiler (scripts/react-compiler-bailouts.json),
  // so the provider values are memoized by hand: a new object per render
  // would re-render every consumer whenever this component renders.
  const chatMatters = useMemo(
    () => ({ createDocumentMattersView }),
    [createDocumentMattersView],
  );
  const waitingForDraft = use(WaitingForDocxDocument);
  const chatApproval = useMemo(
    () => ({
      activeOrganizationId,
      threadRef,
      approvalIdsAwaitedAtOpen,
      questionAnswers,
      browserGate,
      alwaysApprovedTools,
      conversationApprovedTools,
      confirmStoredApprovalGrant,
      handleAllowInConversation:
        handleAllowInConversationWithFolioAgentCommentExecution,
      handleAlwaysAllow: handleAlwaysAllowWithFolioAgentCommentExecution,
      handleApprove: handleApproveWithDocxUnlock,
      handleDeny,
      handleApproveForRun,
      handleRequestSecret,
      continueRequestSecret,
      handleConnectConnector,
      continueConnectConnector,
      resolveSecretTarget,
      secretAvailabilityKey,
      handleRetryAfterAuthorNameSet: resendLatestMessage,
      // Blocking would deny the pending question automatically.
      waitsForDocument: waitingForDraft
        ? isFolioAgentCommentMutationToolName
        : undefined,
    }),
    [
      waitingForDraft,
      activeOrganizationId,
      threadRef,
      approvalIdsAwaitedAtOpen,
      questionAnswers,
      browserGate,
      alwaysApprovedTools,
      conversationApprovedTools,
      confirmStoredApprovalGrant,
      handleAllowInConversationWithFolioAgentCommentExecution,
      handleAlwaysAllowWithFolioAgentCommentExecution,
      handleApproveWithDocxUnlock,
      handleDeny,
      handleApproveForRun,
      handleRequestSecret,
      continueRequestSecret,
      handleConnectConnector,
      continueConnectConnector,
      resolveSecretTarget,
      secretAvailabilityKey,
      resendLatestMessage,
    ],
  );
  const runsOnComputer = composer.runTarget?.kind === "local";
  const nextTurnEditMode = docxEditModeOfNextTurn({
    runsOnComputer,
    state: activeDocxEditModeState,
  });

  return (
    <ChatMattersContext value={chatMatters}>
      <ChatApprovalContext value={chatApproval}>
        {panelOpen && hasThreadContent && (
          <ChatThreadCard
            onCollapse={() => setPanelOpen(false)}
            persistedThread={data.threadExists && !inMain ? threadRef : null}
            onMoveToMain={(event) => {
              if (
                activeFileFieldId === undefined ||
                event.defaultPrevented ||
                !isPlainPrimaryClick(event)
              ) {
                return;
              }
              event.preventDefault();
              detached(moveToMain(activeFileFieldId), "file-chat.move-to-main");
            }}
            scrollRef={threadScrollRef}
            titleSlot={
              <FileChatTitleSlot
                activeOrganizationId={activeOrganizationId}
                hasSentMessages={hasSentMessages}
                persistedThread={data}
                threadRef={threadRef}
                usedAnonymization={data.usedAnonymization}
              />
            }
          >
            <ChatThreadMessages
              activitySession={activitySession}
              onAnswerEdited={refreshAnswers}
              answerRewriteAvailability={
                data.usedAnonymization ? "anonymized" : "available"
              }
              threadAnonymization={threadAnonymization}
              activeFileName={activeFile?.fileName}
              textDensity="compact"
              error={error}
              followUps={{
                analyticsSurface: "document-chat",
                messageId: lastMessageId,
                onSelect: (prompt) => {
                  // Mirror the PromptBar send guard: when an editable DOCX's
                  // edit snapshot isn't ready, block the follow-up send too
                  // so the model never sees one without current edit context.
                  if (
                    isDraftChatFrozen() ||
                    readerTargetPending ||
                    !canSubmitWithCurrentDocxSnapshot()
                  ) {
                    return;
                  }
                  const destination = sendDestinationOf(
                    CHAT_MEMBER_SEND_ACTION.send,
                  );
                  composer.openDesktopForSend(destination.intent);
                  editorController.setContent(composerStoredMarkdown(prompt));
                  detached(
                    editorController.submit(async (draft) => {
                      const runTarget = await sendGate.ensureAvailable();
                      if (runTarget === null) {
                        return CHAT_SEND_KEPT;
                      }
                      const message = await buildChatRequestMessage(draft);
                      if (message.isErr()) {
                        notifyUserError(
                          message.error,
                          t("chat.sendErrorMessageEmpty"),
                        );
                        return CHAT_SEND_KEPT;
                      }
                      return await sendMessage(message.value, destination, {
                        body: { runTarget },
                      });
                    }),
                    "file-chat-overlay.submit",
                  );
                },
                prompts: suggestedPrompts,
                threadId: threadRef.threadId,
              }}
              hasOlderMessages={olderCursor !== null}
              isGenerating={isGenerating}
              isLoadingOlder={isLoadingOlder}
              loadOlderError={loadOlderError}
              messages={messages}
              onAskUserEditAndRerun={handleAskUserEditAndRerun}
              onAskUserEditingChange={handleAskUserEditingChange}
              onAskUserSubmit={handleAskUserSubmit}
              onCreateDocumentResolve={handleCreateDocumentResolve}
              onLoadOlder={loadOlder}
              onOpenCreateDocumentDraft={handleOpenCreateDocumentDraft}
              onOpenCreatedDocument={handleOpenCreatedDocument}
              onOpenPlaybook={handleOpenPlaybook}
              onContinuePausedTurn={handleContinuePausedTurn}
              onResend={resendLatestMessage}
              queue={queue}
              scrollContainerRef={threadScrollRef}
              streamdownComponents={streamdownComponents}
              workspaceId={workspaceId}
            />
          </ChatThreadCard>
        )}

        <ChatAnonymizationLayer
          editor={editorController.editor}
          enabled={anonymized}
          focused={composerFocused}
          ownerKey={getChatThreadKey(threadRef)}
          workspaceId={workspaceId ?? threadRef.threadId}
        />
        <PromptBar
          fileNotice={
            <OpenPdfTextNotice
              anonymized={anonymized}
              file={savedFile}
              workspaceId={workspaceId}
            />
          }
          draftNotice={draftNotice}
          anonymized={anonymized}
          attachmentsEnabled
          attentionPulseSeq={attentionPulseSeq}
          canSubmitNow={canSubmitComposerDraft}
          context={{ activeOrganizationId, threadRef }}
          editMode={composerEditModeMenuFor({
            onChange: setEditModeOptionId,
            optionId: editModeOptionId,
            runsOnComputer,
            state: activeDocxEditModeState,
          })}
          editorController={editorController}
          mcpOrganizationId={activeOrganizationId}
          models={composerModels}
          onNewThread={newThreadAction}
          reservedCommands={{ hasSentMessages, hasSentOrQueuedMessages }}
          skillChat={{
            contextMatterIds,
            ...fileOverlaySkillDocument({
              activeFile,
              editMode: nextTurnEditMode,
              hasActiveDraft: activeDraft !== undefined,
            }),
            ...(nextTurnEditMode.type === "selectable"
              ? {
                  onReviewEdits: () => {
                    setEditModeOptionId(CHAT_EDIT_MODE_OPTION_ID.manual);
                  },
                }
              : {}),
            runTarget: composer.runTarget,
            threadRef,
            webSearch: {
              available: data.webSearchAvailable,
              enabled: data.webSearchEnabled,
            },
          }}
          skillsOrganizationId={activeOrganizationId}
          emptyPlaceholder={
            <FileChatEmptyPlaceholder
              placeholderAction={filePlaceholderAction}
              questionPlaceholder={questionPlaceholder}
              sourceLabel={filePlaceholderSourceLabel}
            />
          }
          layout="floating"
          onFocusChange={setComposerFocused}
          onSubmitError={capturePromptSubmitError}
          minimizedThreadAction={
            !panelOpen && hasThreadContent
              ? {
                  label: t("chat.aiThread"),
                  onOpen: () => setPanelOpen(true),
                }
              : undefined
          }
          onStop={() => {
            stop();
          }}
          stopping={stopPending}
          onSubmit={handleComposerSubmit}
          sendGate={sendGate}
          pendingCount={0}
          presets={presets}
          queueWhileGenerating
          threadHasMessages={hasSentOrQueuedMessages}
          sendDisabled={readerTargetPending}
          sendDisabledReason={sendDisabledReason}
          status={isGenerating ? "generating" : "idle"}
          dock={
            <ChatComposerDock
              data={data}
              models={composerModels}
              onNewThread={newThreadAction}
              newThreadPrompt={
                newThreadPromptStatus !== null
                  ? {
                      content: (
                        <PendingReviewNewThreadPrompt
                          onDismiss={() => {
                            detached(
                              dismissPendingReview(),
                              "file-chat-overlay.dismiss-pending-review",
                            );
                          }}
                          onKeep={keepPendingReview}
                          pendingCount={pendingReviewCount}
                          status={newThreadPromptStatus}
                        />
                      ),
                      onCancel: cancelNewThreadChoice,
                    }
                  : undefined
              }
              leadingContext={
                // The matter control is a real picker on every surface, so
                // the user can widen or narrow the file chat's context just
                // like the main chat and inspector. It shows the file's own
                // matter by default.
                <ChatMatterPicker
                  matterIds={contextMatterIds}
                  onChange={setContextMatterIds}
                />
              }
              endExtras={
                <DocxEditSafetyChip safety={docxEditSafety ?? "safe"} />
              }
              status="ready"
              threadRef={threadRef}
            />
          }
        />
      </ChatApprovalContext>
    </ChatMattersContext>
  );
};
