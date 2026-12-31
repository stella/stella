import { Suspense, useRef, useState } from "react";
import type { ComponentProps } from "react";

import {
  usePrefetchQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
/**
 * Inspector chat tab — full-fat chat surface backed by the same
 * `/chat` endpoint, persistence layer, and `useChat` runtime as the
 * legacy right-panel chat. We layer that runtime under our own
 * shell (ribbon + matter picker + glass-pill bar) so the surface
 * looks like it belongs to the inspector while every "real chat"
 * concern (streaming, mentions, tool approvals, drafts, history)
 * is handled by the existing primitives.
 *
 * Responsibilities here:
 *   - resolve a `Chat` instance from `chatThreadOptions`
 *   - drive `useChatSession` to expose messages + send/stop + tool
 *     approval handlers
 *   - render `ChatThreadMessages` for the transcript
 *   - render the shared `PromptBar` for the composer
 */
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
} from "@stll/api-contract/chat-send-intent";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import type { ContextMenuSurfaceOpenEvent } from "@stll/ui/entity-actions";
import { Maximize2Icon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import {
  Conversation,
  ConversationContent,
  ConversationScrollProvider,
} from "@/components/ai-elements/conversation";
import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { PromptBar } from "@/components/ai-suggestions/host";
import { useMainLegalDocument } from "@/components/ai-suggestions/use-main-legal-document";
import {
  CHAT_SEND_KEPT,
  CHAT_SEND_SENT,
  useChatEditor,
} from "@/components/chat-editor-provider";
import type {
  ChatDraftAttachment,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import {
  composerStoredMarkdown,
  composerText,
} from "@/components/chat-editor-source";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatComposerDock } from "@/components/chat/chat-composer-dock";
import { ChatMatterPicker } from "@/components/chat/chat-matter-picker";
import { ChatMatterPickerPending } from "@/components/chat/chat-matter-picker.pending";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import { useChatSendGate } from "@/components/chat/chat-send-gate";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import { continuePausedTurnWhenReady } from "@/components/chat/continue-paused-turn.logic";
import {
  DockedComposer,
  PromptBarPending,
  PromptBarPlaceholderContent,
} from "@/components/chat/docked-composer";
import { PromptSuggestions } from "@/components/chat/prompt-suggestions";
import { useChatComposerModels } from "@/components/chat/use-chat-composer-models";
import { useQuestionPlaceholder } from "@/components/chat/use-question-placeholder";
import { usePrefetchRunOnRunners } from "@/components/chat/use-run-on-runners";
import { useUserMessageEditActions } from "@/components/chat/user-message-edit";
import {
  boundLegalDocumentLabel,
  chatContextLabel,
  chatTabHeaderLabel,
} from "@/components/inspector/chat-context-label.logic";
import { ChatDraftSkillNote } from "@/components/inspector/chat-draft-skill-note";
import { useDecisionChatPrompts } from "@/components/inspector/decision-chat-prompts";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import {
  type HeaderAction,
  InspectorTabHeader,
} from "@/components/inspector/inspector-tab-header";
import type { ChatTab } from "@/components/inspector/inspector-tabs-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useMaximizeTabAction } from "@/components/inspector/maximize-tab";
import { dockNewChatArgs } from "@/components/inspector/new-chat-scope";
import { useDockedComposerFocus } from "@/components/inspector/use-docked-composer-focus";
import { useRouteWorkspaceId } from "@/components/inspector/use-route-workspace-id";
import { StellaMark } from "@/components/stella-mark";
import Tooltip from "@/components/tooltip";
import { useOfferBuildQuestion } from "@/features/chat/build-interview";
import type { ChatSendDestination } from "@/features/chat/chat-question-reply";
import { useChatThreadAnonymization } from "@/features/chat/chat-runtime-registry";
import { startChatThread } from "@/features/chat/chat-started-here";
import { chatToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import { ThreadCommentsProvider } from "@/features/chat/comments/thread-comments";
import { ChatActiveSkillIntro } from "@/features/chat/components/chat-active-skill-intro";
import { ChatThreadGate } from "@/features/chat/components/chat-thread-gone";
import { ChatTitleSuggestButton } from "@/features/chat/components/chat-title-rename";
import { useChatSession } from "@/features/chat/hooks/use-chat-session";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { useChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import { useQueuedChatSend } from "@/features/chat/hooks/use-queued-chat-send";
import { useRenameChatThread } from "@/features/chat/hooks/use-rename-chat-thread";
import { useSuggestChatThreadTitle } from "@/features/chat/hooks/use-suggest-chat-thread-title";
import { useSuggestedFollowupPrompts } from "@/features/chat/hooks/use-suggested-followup-prompts";
import { legalDocumentChatContext } from "@/features/chat/legal-document-chat-context";
import { buildChatRequestMessage } from "@/features/chat/lib/build-chat-request-message";
import {
  notifyNewThreadHandoffError,
  startNewThreadCommandHandoff,
} from "@/features/chat/lib/start-new-thread-command-handoff";
import {
  chatThreadOptions,
  chatThreadTitleOptions,
} from "@/features/chat/queries";
import { SKILL_BUILDER_SKILL_NAME } from "@/features/chat/thread-active-skill-store";
import {
  useMakeSkillFromChat,
  useSaveDraftedSkill,
} from "@/features/chat/use-make-skill-from-chat";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { getAnalytics } from "@/lib/analytics/provider";
import { ChatAnonymizationLayer } from "@/lib/anonymize/use-chat-anonymization-layer";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  getChatSendMode,
  useChatAnonymized,
} from "@/lib/chat-anonymized-store";
import { type ChatThreadRef, getChatThreadKey } from "@/lib/chat-thread-ref";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useSkillLabel } from "@/lib/knowledge/built-in-skills";
import { publishPendingPdf } from "@/lib/pdf/page-editor/publish-pending-pdf";
import { REQUIREMENT } from "@/lib/platform/requirements.logic";
import type { PromptSuggestion } from "@/lib/prompts/types";
import {
  offeredSuggestedSkills,
  useSuggestedSkillPages,
  useSuggestedSkillsForChat,
} from "@/lib/prompts/use-suggested-skills";
import { queryView } from "@/lib/query-view.logic";
import { holdQueryRead } from "@/lib/react-query";
import { runReservedChatCommand } from "@/lib/reserved-chat-commands";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import { getAddressedWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

type ChatTabPanelProps = {
  tab: ChatTab;
  onClose: () => void;
  onLabelContextMenu: (details: ContextMenuSurfaceOpenEvent) => void;
};

const chatTabThreadRef = (tab: ChatTab): ChatThreadRef =>
  tab.workspaceId === undefined
    ? { scope: "global", threadId: tab.id }
    : {
        scope: "workspace",
        threadId: tab.id,
        workspaceId: tab.workspaceId,
      };

export const ChatTabPanel = (props: ChatTabPanelProps) => {
  const skillPages = useSuggestedSkillPages();
  return (
    // A boundary of its own, so the thread read of a new tab does not reach
    // the route's pending view.
    <ChatThreadGate
      frame={(notice) => (
        <ChatTabPanelChrome
          onClose={props.onClose}
          onLabelContextMenu={props.onLabelContextMenu}
          onStartRename={noop}
          rename={inactiveRename(props.tab.label)}
          tab={props.tab}
        >
          {notice}
        </ChatTabPanelChrome>
      )}
      threadRef={chatTabThreadRef(props.tab)}
    >
      <Suspense fallback={<ChatTabPanelShell tab={props.tab} />}>
        <LoadedChatTabPanel {...props} skillPages={skillPages} />
      </Suspense>
    </ChatThreadGate>
  );
};

const LoadedChatTabPanel = ({
  skillPages,
  tab,
  onClose,
  onLabelContextMenu,
}: ChatTabPanelProps & {
  skillPages: ReturnType<typeof useSuggestedSkillPages>;
}) => {
  // The inspector pane mounts under a workspace route, but the
  // *thread* itself can be either workspace-scoped (chat lives
  // under a matter) or global (chat lives at /chat/$threadId).
  // Use the tab's own workspaceId — undefined means global.
  const tabWorkspaceId = tab.workspaceId;
  const router = useRouter();
  const prepareDocument = async () => {
    const document = getAddressedWorkspaceDocument(router);
    if (!document?.fieldId || document.workspaceId !== tabWorkspaceId) {
      return true;
    }
    return (
      (await publishPendingPdf(queryClient, { fieldId: document.fieldId })) !==
      null
    );
  };
  const userContext = useChatUserContext();
  // useLatestCallback so the chat transport's `getUserContext` is a
  // stable reference across renders (matches legacy chat's pattern
  // — keeps Chat<>'s prepareSendMessagesRequest from re-binding).
  const getUserContext = useLatestCallback(() => userContext);
  // Same pattern for the legal-document context — it's per-tab metadata
  // that changes only when openChat() is re-invoked, so capturing
  // the current value via useLatestCallback keeps the transport's
  // request shape stable across renders.
  const tabLegalKey = tab.activeLegalKey;
  const getTabLegalKey = useLatestCallback(() => tabLegalKey);
  // Which corpus the tab is bound to decides which getter it carries, so a
  // tab about a consolidation sends it the way the statute reader does.
  const legalChatContext =
    tabLegalKey === undefined
      ? {}
      : legalDocumentChatContext({
          documentKey: tabLegalKey,
          readDocumentKey: getTabLegalKey,
        });
  const tabActiveSkill = tab.activeSkill;
  const getActiveSkill = useLatestCallback(() => tabActiveSkill);
  const t = useTranslations();
  const capturePromptSubmitError = (error: unknown): void => {
    getAnalytics().captureError(error, {
      fingerprintKey: "ChatTabPanel:failure",
      scope: { type: "handler", handlerId: "ChatTabPanel:failure" },
    });
    notifyUserError(error, t("common.somethingWentWrong"));
  };

  // Read live tab state on every send. The Chat instance is created
  // once and cached per `threadRef`, so a plain closure over `tab`
  // would freeze the IDs from the render that built the instance —
  // picker updates would land in the store but never reach the
  // server. `useLatestCallback` always reads the latest closure values.
  const getContextMatterIds = useLatestCallback(() => tab.contextMatterIds);
  const threadRef = chatTabThreadRef(tab);
  // Display and send read one shared per-thread send-mode source: the
  // dock's shield renders `useChatAnonymized(threadRef)` while the
  // transport's `getSendMode` reads `getChatSendMode(threadRef)` — the
  // same store — so the shield can never show a state the next request
  // won't honour.
  const anonymized = useChatAnonymized(threadRef);
  const [composerFocused, setComposerFocused] = useState(false);
  const getSendMode = useLatestCallback(() => getChatSendMode(threadRef));
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const composerPlaceholder = useChatComposerPlaceholder(
    tab,
    activeOrganizationId,
  );

  const {
    markChatStarted,
    openChat,
    resetChatTabId,
    setChatContext,
    updateLabel,
  } = useInspectorTabsStore(
    useShallow((s) => ({
      markChatStarted: s.markChatStarted,
      openChat: s.openChat,
      resetChatTabId: s.resetChatTabId,
      setChatContext: s.setChatContext,
      updateLabel: s.updateLabel,
    })),
  );
  const queryClient = useQueryClient();

  const { onMaximize: moveToMain, swaps } = useMaximizeTabAction(tab);

  // Tab id is generated client-side at openChat() time; the thread
  // doesn't exist server-side until the first message lands. Allow
  // the missing-thread response so the GET doesn't 404 on a fresh
  // tab; the thread will be created idempotently on the first send.
  const chatThreadContext = {
    allowMissingThread: true,
    getUserContext,
    ...legalChatContext,
    ...(tabActiveSkill ? { getActiveSkill } : {}),
    getContextMatterIds,
    getSendMode,
  };
  const threadQueryOptions = chatThreadOptions({
    activeOrganizationId,
    key: threadRef,
    context: chatThreadContext,
  });
  // The composer and the session read these once the messages are in; asked
  // for here, they load beside the messages instead of a round later.
  usePrefetchRunOnRunners(activeOrganizationId);
  usePrefetchQuery(
    chatToolGrantsOptions({
      activeOrganizationId,
      threadId: threadRef.threadId,
      userId,
    }),
  );
  const { data } = useSuspenseQuery(threadQueryOptions);
  // The same model menu and Run on choice the chat page offers. The target
  // is read at send time; the cache key never depends on it, so the runtime
  // addresses the entry read above.
  const composerModels = useChatComposerModels({
    activeOrganizationId,
    threadRef,
    stored: { type: "items", items: data },
    queryKey: threadQueryOptions.queryKey,
    holdRead: (client) => holdQueryRead(threadQueryOptions, client),
  });
  const { getRunTarget } = composerModels;
  const skillChat = {
    contextMatterIds: tab.contextMatterIds,
    document: null,
    runTarget: composerModels.runTarget,
    threadRef,
    webSearch: {
      available: data.webSearchAvailable,
      enabled: data.webSearchEnabled,
    },
  };
  const suggestedSkills = offeredSuggestedSkills(
    useSuggestedSkillsForChat(skillChat, skillPages),
  );
  const sendGate = useChatSendGate(composerModels);
  const surface = {
    activeOrganizationId,
    context: { ...chatThreadContext, getRunTarget },
    key: threadRef,
  };
  const chat = useChatThreadRuntime({ ...surface, data });
  const threadAnonymization = useChatThreadAnonymization(chat, data);

  const {
    activitySession,
    draftNotice,
    error,
    hasSentMessages,
    hasSentOrQueuedMessages,
    isEmptyChat,
    messages,
    refreshAnswers,
    loadOlder,
    olderCursor,
    isLoadingOlder,
    loadOlderError,
    approvalIdsAwaitedAtOpen,
    questionAnswers,
    browserGate,
    continuePausedTurn,
    resendLatestMessage,
    sendMessage,
    sendDestinationOf,
    queue,
    stop,
    stopPending,
    leave,
    isGenerating,
    turnAbandoned,
    computerWait,
    turnSentAt,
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
    startUserMessageEdit,
    holdQueueForMessageEdit,
    editUserMessage,
    handleAlwaysAllow,
    handleApproveForRun,
    handleCreateDocumentResolve,
    handleOpenCreateDocumentDraft,
    handleOpenCreatedDocument,
    handleOpenPlaybook,
    createDocumentMattersView,
    streamdownComponents,
    approvalPendingMessageId,
  } = useChatSession({
    exceptionScope: { type: "handler", handlerId: "chat-session.inspector" },
    chat,
    timingSurface: "inspector-chat",
    conversationId: threadRef.threadId,
    getContextMatterIds,
    getSendMode,
    initialOlderCursor: data.olderCursor,
    playbookPane: "on-request",
    sendGate,
    threadExists: data.threadExists,
    threadRef,
    workspaceId: tabWorkspaceId,
  });
  const buildPicks = useOfferBuildQuestion({
    threadId: threadRef.threadId,
    organizationId: activeOrganizationId,
    userId,
    surface,
    question:
      tabActiveSkill?.skillName === SKILL_BUILDER_SKILL_NAME &&
      !anonymized &&
      !data.usedAnonymization
        ? messageAnswers
        : null,
    submit: handleAskUserSubmit,
  });
  const userMessageEdit = useUserMessageEditActions({
    editUserMessage,
    holdQueueForMessageEdit,
    messages,
    startUserMessageEdit,
    threadRef,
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
      try {
        // A model or Run on choice may still be landing; the gate waits so
        // the send never runs on the previous one. A failure was already
        // toasted.
        const runTarget = await sendGate.ensureAvailable();
        if (runTarget === null || !(await prepareDocument())) {
          return CHAT_SEND_KEPT;
        }

        // PromptBar emits the raw editor HTML; the backend parses
        // `<entity-mention>` tags out of TanStack text content.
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
      } catch (submitError) {
        // Reported here, so the composer only takes the draft back.
        capturePromptSubmitError(submitError);
        return CHAT_SEND_KEPT;
      }
    },
  );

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
  // TipTap composer for this thread — `@`-mention chips, drafts,
  // attachments come from the same provider as the right-panel
  // chat. Thread ref is shared with `chatThreadOptions` above so
  // drafts persist across tab close/open.
  const { placeholder } = useQuestionPlaceholder(
    threadRef,
    messageAnswers,
    composerPlaceholder,
  );
  const editorController = useChatEditor({
    placeholder,
    threadRef,
  });
  useDockedComposerFocus({
    controller: editorController,
    conversation: hasSentOrQueuedMessages || isGenerating ? "started" : "empty",
    tabId: tab.id,
  });
  const handleContinuePausedTurn = useLatestCallback(async () => {
    await continuePausedTurnWhenReady({
      awaitPendingSelection: composerModels.awaitPendingSelection,
      continueTurn: continuePausedTurn,
    });
  });
  const sendWithoutAnonymization = useLatestCallback(async () => {
    await resendLatestMessage({ sendMode: CHAT_SEND_MODE.rawOverride });
  });

  // A chat about a decision opens on the questions a judgment answers. The
  // suggested skills are the reader's own drafting and review skills, which are
  // about a document they are writing, not one a court handed down.
  const decisionPrompts = useDecisionChatPrompts(tabLegalKey);
  const emptyStatePrompts =
    tabActiveSkill !== undefined ? [] : (decisionPrompts ?? suggestedSkills);

  // Inline rename — same UX as file tabs, plus a write-through to the
  // persisted conversation title once the thread has messages. Without the
  // write-through, renaming a docked chat would change only the local tab
  // label while the real conversation title stayed stale on every other
  // surface. Pre-first-message renames stay label-only, as before.
  const renameThread = useRenameChatThread(threadRef);
  const saveDraftedSkill = useSaveDraftedSkill();
  const makeSkillFromChat = useMakeSkillFromChat(saveDraftedSkill);
  // The tab store keeps a document's chat across reloads only once its
  // conversation exists on the server.
  useExternalSyncEffect(() => {
    if (hasSentOrQueuedMessages && tab.started !== true) {
      markChatStarted(tab.id);
    }
  }, [hasSentOrQueuedMessages, markChatStarted, tab.id, tab.started]);
  // The optimistic label write needs its own rollback: the mutation's
  // onError restores the query caches but cannot reach this local tabs
  // store, and a failed PATCH must not leave the tab showing a title the
  // server rejected.
  const renameThreadWithLabel = (value: string) => {
    const previousLabel = tab.label;
    updateLabel(tab.id, value);
    renameThread.mutate(value, {
      onError: () => {
        updateLabel(tab.id, previousLabel);
      },
    });
  };
  const labelRename = useInlineRename({
    initial: tab.label,
    onCommit: (value) => {
      if (hasSentOrQueuedMessages) {
        renameThreadWithLabel(value);
        return;
      }
      updateLabel(tab.id, value);
    },
  });

  // Once the thread exists on the server its title is the tab's name. A tab
  // opened for an existing thread (moved over from the main chat, reopened from
  // history or the rail) starts on the default label, and a title generated or
  // renamed on another surface would otherwise never reach it. The by-id read
  // is bounded and runs only for a persisted thread.
  const titleView = queryView(
    useQuery(
      chatThreadTitleOptions({
        activeOrganizationId,
        key: {
          threadId: threadRef.threadId,
          workspaceId:
            threadRef.scope === "workspace" ? threadRef.workspaceId : undefined,
        },
        persistedThread: data,
      }),
    ),
  );
  useQueryViewError(titleView, "ChatTabPanel:thread-title");
  const persistedTitle =
    titleView.type === "items" && !isPlaceholderThreadTitle(titleView.items)
      ? titleView.items
      : null;
  const editingLabel = labelRename.state.mode === "edit";
  useExternalSyncEffect(() => {
    if (persistedTitle === null || editingLabel) {
      return;
    }
    if (persistedTitle !== tab.label) {
      updateLabel(tab.id, persistedTitle);
    }
  }, [editingLabel, persistedTitle, tab.id, tab.label, updateLabel]);

  // Mirrors of the label edit session, maintained at the handlers below, so
  // the async title suggestion can tell whether the user typed, cancelled,
  // or committed while the request was in flight (same stale-draft guard as
  // `ChatTitleRename`).
  const labelDraftRef = useRef<string | null>(null);
  const labelSessionRef = useRef(0);
  const startLabelEditing = () => {
    labelSessionRef.current += 1;
    labelDraftRef.current = tab.label;
    labelRename.startEditing();
  };
  const { suggest: suggestTitle, isPending: isSuggestingTitle } =
    useSuggestChatThreadTitle(threadRef);
  const suggestTitleIntoLabel = async () => {
    const session = labelSessionRef.current;
    const baseline = labelDraftRef.current;
    const suggestion = await suggestTitle();
    if (suggestion === null) {
      return;
    }
    if (
      labelSessionRef.current !== session ||
      labelDraftRef.current !== baseline
    ) {
      return;
    }
    labelDraftRef.current = suggestion;
    labelRename.setDraft(suggestion);
  };
  const startLabelEditingWithSuggestion = () => {
    startLabelEditing();
    // Same disabled-wand states re-checked for the `/rename-chat` path: an
    // anonymized thread refuses suggestions (server-enforced 403), so open
    // the plain editor instead of firing a doomed request.
    if (data.usedAnonymization || !hasSentMessages) {
      return;
    }
    detached(
      suggestTitleIntoLabel(),
      "chat-tab-panel.suggest-title-into-label",
    );
  };

  // New-chat lives in the composer's status row (the dock), not the
  // pane header: opens a fresh tab scoped to the route's matter.
  const routeWorkspaceId = useRouteWorkspaceId();
  const startNewThread = () => {
    openChat({
      ...dockNewChatArgs({ id: startChatThread(), routeWorkspaceId, tab }),
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  };

  // The shared tab context menu (right-click on rail icon or
  // ribbon label) dispatches `requestRename(tabId)` to the store.
  // PDF tabs read that flag in InspectorPanel; chat tabs own their
  // rename state locally so they consume the flag here.
  const consumeRenameRequest = useLatestCallback(() => {
    const store = useInspectorCommandStore.getState();
    if (store.pendingRenameTabId === tab.id) {
      startLabelEditing();
      store.clearRenameRequest();
    }
  });
  useMountEffect(() => {
    consumeRenameRequest();
    return useInspectorCommandStore.subscribe(consumeRenameRequest);
  });

  useQueuedChatSend({
    isPageReady: composerModels.models.state.type !== "loading",
    onSubmitError: capturePromptSubmitError,
    sendGate,
    submit: async (draft) =>
      await handlePromptSubmit({ ...draft, source: "action" }),
    threadRef,
  });

  const handleComposerSubmit = useLatestCallback(
    async ({
      prompt,
      files,
    }: {
      prompt: string;
      files: ChatDraftAttachment[];
    }): Promise<ChatSendOutcome> => {
      const newThreadMessages: string[] = [];
      const handledReserved = runReservedChatCommand(prompt, {
        new: (args) => {
          if (args.length > 0) {
            newThreadMessages.push(args);
            return;
          }
          leave();
          const freshThreadId = startChatThread();
          resetChatTabId(tab.id, freshThreadId);
          useInspectorCommandStore
            .getState()
            .requestComposerFocus(freshThreadId);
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
          if (args.length > 0) {
            renameThreadWithLabel(args);
            return;
          }
          startLabelEditingWithSuggestion();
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
      // Inside the member's send gesture, before any await: a turn for
      // their computer opens stella desktop when none is connected. A queued
      // question sent on mount is no gesture, so it never opens it.
      if (!handledReserved) {
        const destination = sendDestinationOf(CHAT_MEMBER_SEND_ACTION.send);
        composerModels.openDesktopForSend(destination.intent);
        return await handlePromptSubmit({ destination, prompt, files });
      }

      const newThreadMessage = newThreadMessages.at(0);
      if (newThreadMessage === undefined) {
        return CHAT_SEND_SENT;
      }
      // `/new` with a message starts a new thread's turn.
      composerModels.openDesktopForSend(CHAT_SEND_INTENT.start);
      const runTarget = await sendGate.ensureAvailable();
      if (runTarget === null || !(await prepareDocument())) {
        return CHAT_SEND_KEPT;
      }
      const newThreadId = startChatThread();
      const newThreadRef: ChatThreadRef =
        tabWorkspaceId === undefined
          ? { scope: "global", threadId: newThreadId }
          : {
              scope: "workspace",
              threadId: newThreadId,
              workspaceId: tabWorkspaceId,
            };
      const handoff = await startNewThreadCommandHandoff({
        activeOrganizationId,
        context: {
          ...chatThreadContext,
          getSendMode: () => getChatSendMode(newThreadRef),
        },
        files,
        html: newThreadMessage,
        queryClient,
        // The new thread starts where this chat's turns run, as the chat
        // page's `/new` does.
        runTarget,
        threadRef: newThreadRef,
      });
      if (handoff.isErr()) {
        notifyNewThreadHandoffError(handoff.error);
        return CHAT_SEND_KEPT;
      }
      leave();
      resetChatTabId(tab.id, newThreadId);
      return CHAT_SEND_SENT;
    },
  );

  const chatMatters = { createDocumentMattersView };
  const chatApproval = {
    buildPicks,
    activeOrganizationId,
    threadRef,
    approvalIdsAwaitedAtOpen,
    questionAnswers,
    browserGate,
    alwaysApprovedTools,
    conversationApprovedTools,
    confirmStoredApprovalGrant,
    handleAllowInConversation,
    handleAlwaysAllow,
    handleApprove,
    handleDeny,
    handleApproveForRun,
    handleRequestSecret,
    continueRequestSecret,
    handleConnectConnector,
    continueConnectConnector,
    resolveSecretTarget,
    secretAvailabilityKey,
  };
  return (
    <ChatMattersContext value={chatMatters}>
      <ChatApprovalContext value={chatApproval}>
        <ChatTabPanelChrome
          onClose={onClose}
          onLabelContextMenu={onLabelContextMenu}
          onMoveToMain={moveToMain}
          swaps={swaps}
          onStartRename={startLabelEditing}
          rename={{
            active: labelRename.state.mode === "edit",
            value:
              labelRename.state.mode === "edit" ? labelRename.state.draft : "",
            onChange: (value) => {
              labelDraftRef.current = value;
              labelRename.setDraft(value);
            },
            onCommit: () => {
              labelSessionRef.current += 1;
              labelDraftRef.current = null;
              detached(labelRename.commit(), "chat-tab-panel.commit");
            },
            onCancel: () => {
              labelSessionRef.current += 1;
              labelDraftRef.current = null;
              labelRename.cancel();
            },
            action: (
              <ChatTitleSuggestButton
                hasSentMessages={hasSentMessages}
                isPending={isSuggestingTitle}
                onTrigger={() => {
                  detached(
                    suggestTitleIntoLabel(),
                    "chat-tab-panel.suggest-title-into-label",
                  );
                }}
                usedAnonymization={data.usedAnonymization}
              />
            ),
          }}
          tab={tab}
        >
          <ChatDraftSkillNote skill={tabActiveSkill} />
          <Conversation className="min-h-0 flex-1">
            <ConversationContent
              className="gap-3"
              {...DOCKED_COMPOSER_CLEARANCE}
            >
              {isEmptyChat && !isGenerating && !error ? (
                <ChatEmptyState
                  activeSkill={tabActiveSkill}
                  onSelectPrompt={editorController.selectPrompt}
                  prompts={emptyStatePrompts}
                />
              ) : (
                <ThreadCommentsProvider
                  loaded={{
                    messageIds: messages.map(({ id }) => id),
                    hasOlder: olderCursor !== null,
                    isLoadingOlder,
                    loadOlder,
                    loadOlderFailed: loadOlderError,
                  }}
                  stored={data.threadExists}
                  threadId={threadRef.threadId}
                >
                  <ChatThreadMessages
                    textDensity="compact"
                    activeSkill={tabActiveSkill}
                    activitySession={activitySession}
                    followUps={{
                      analyticsSurface: "inspector-chat",
                      messageId: lastMessageId,
                      onSelect: (prompt) => {
                        detached(
                          editorController.sendPrompt(
                            composerStoredMarkdown(prompt),
                            async (draft) => {
                              const destination = sendDestinationOf(
                                CHAT_MEMBER_SEND_ACTION.send,
                              );
                              composerModels.openDesktopForSend(
                                destination.intent,
                              );
                              const runTarget =
                                await sendGate.ensureAvailable();
                              if (
                                runTarget === null ||
                                !(await prepareDocument())
                              ) {
                                return CHAT_SEND_KEPT;
                              }
                              const message =
                                await buildChatRequestMessage(draft);
                              if (message.isErr()) {
                                notifyUserError(
                                  message.error,
                                  t("chat.sendErrorMessageEmpty"),
                                );
                                return CHAT_SEND_KEPT;
                              }
                              return await sendMessage(
                                message.value,
                                destination,
                                {
                                  body: { runTarget },
                                },
                              );
                            },
                          ),
                          "chat-tab-panel.submit",
                        );
                      },
                      prompts: suggestedPrompts,
                      threadId: threadRef.threadId,
                    }}
                    onAnswerEdited={refreshAnswers}
                    answerRewriteAvailability={
                      data.usedAnonymization ? "anonymized" : "available"
                    }
                    threadAnonymization={threadAnonymization}
                    branchSource={{
                      contextMatterIds: tab.contextMatterIds,
                      threadRef,
                    }}
                    error={error}
                    hasOlderMessages={olderCursor !== null}
                    isGenerating={isGenerating}
                    isLoadingOlder={isLoadingOlder}
                    loadOlderError={loadOlderError}
                    messages={messages}
                    onAskUserEditAndRerun={handleAskUserEditAndRerun}
                    onAskUserEditingChange={handleAskUserEditingChange}
                    onLoadOlder={loadOlder}
                    onAskUserSubmit={handleAskUserSubmit}
                    onCreateDocumentResolve={handleCreateDocumentResolve}
                    onOpenCreateDocumentDraft={handleOpenCreateDocumentDraft}
                    onOpenCreatedDocument={handleOpenCreatedDocument}
                    onOpenPlaybook={handleOpenPlaybook}
                    onContinuePausedTurn={handleContinuePausedTurn}
                    onResend={resendLatestMessage}
                    onSendWithoutAnonymization={sendWithoutAnonymization}
                    queue={queue}
                    streamdownComponents={streamdownComponents}
                    userMessageEdit={userMessageEdit}
                    computerWait={computerWait}
                    turnSentAt={turnSentAt}
                    workspaceId={tabWorkspaceId}
                  />
                </ThreadCommentsProvider>
              )}
            </ConversationContent>
          </Conversation>

          <ChatAnonymizationLayer
            editor={editorController.editor}
            enabled={anonymized}
            focused={composerFocused}
            ownerKey={getChatThreadKey(threadRef)}
            workspaceId={tabWorkspaceId ?? threadRef.threadId}
          />
          {/* PromptBar owns its own docked positioning (via
              DockedComposer): it floats over the transcript, centred and
              pinned to the pane's bottom, identically to the file-overlay
              chat. Suggested follow-ups sit under the answer they follow,
              in the transcript, not over it. */}
          <PromptBar
            sendGate={sendGate}
            draftNotice={draftNotice}
            anonymized={anonymized}
            attachmentsEnabled
            context={{ activeOrganizationId, threadRef }}
            editorController={editorController}
            emptyPlaceholder={
              <PromptBarPlaceholderContent>
                {placeholder}
              </PromptBarPlaceholderContent>
            }
            layout="standalone"
            onFocusChange={setComposerFocused}
            onSubmitError={capturePromptSubmitError}
            onStop={() => {
              stop();
            }}
            stopping={stopPending}
            onNewThread={hasSentOrQueuedMessages ? startNewThread : null}
            onSubmit={handleComposerSubmit}
            pendingCount={0}
            queueWhileGenerating
            reservedCommands={{ hasSentMessages, hasSentOrQueuedMessages }}
            models={composerModels.models}
            skillChat={skillChat}
            skillsOrganizationId={activeOrganizationId}
            status={isGenerating ? "generating" : "idle"}
            dock={
              <ChatComposerDock
                data={data}
                models={composerModels.models}
                leadingContext={
                  <ChatMatterPicker
                    matterIds={tab.contextMatterIds}
                    onChange={(next) => setChatContext(tab.id, next)}
                  />
                }
                onNewThread={hasSentOrQueuedMessages ? startNewThread : null}
                status="ready"
                threadRef={threadRef}
              />
            }
          />
        </ChatTabPanelChrome>
      </ChatApprovalContext>
    </ChatMattersContext>
  );
};

/** The bound document's name, while the reader is looking at that document. */
const useBoundLegalDocumentLabel = (tab: ChatTab): string | undefined => {
  const mainDocument = useMainLegalDocument();
  return boundLegalDocumentLabel({
    activeLegalKey: tab.activeLegalKey,
    mainDocument,
  });
};

/** The composer's placeholder: what the chat is about, when something names it. */
const useChatComposerPlaceholder = (
  tab: ChatTab,
  activeOrganizationId: string,
) => {
  const t = useTranslations();
  const skillLabel = useSkillLabel();
  const { id: userId } = useAuthenticatedUser();
  const dataQuery = useQuery(
    workspacesNavigationOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useChatComposerPlaceholder:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const boundDocumentLabel = useBoundLegalDocumentLabel(tab);
  const workspaces = data?.workspaces ?? [];
  const matterNames = tab.contextMatterIds
    .map((id) => workspaces.find((workspace) => workspace.id === id)?.name)
    .filter((name): name is string => name !== undefined);

  const context = chatContextLabel({
    activeSkillName:
      tab.activeSkill === undefined ? undefined : skillLabel(tab.activeSkill),
    boundDocumentLabel,
    matterNames,
    tabLabel: tab.label,
  });
  if (tab.activeSkill?.skillName === SKILL_BUILDER_SKILL_NAME) {
    return t("chat.describeWork");
  }
  return context === undefined
    ? t("chat.placeholder")
    : t("chat.contextPlaceholder", { context });
};

type ChatEmptyStateProps = {
  activeSkill: ChatTab["activeSkill"];
  prompts: readonly PromptSuggestion[] | undefined;
  onSelectPrompt: (prompt: PromptSuggestion) => void;
};

const ChatEmptyState = ({
  activeSkill,
  prompts,
  onSelectPrompt,
}: ChatEmptyStateProps) => (
  <div className="m-auto flex flex-col items-center gap-4 px-6 py-12 text-center">
    {activeSkill === undefined ? (
      <>
        <StellaMark className="text-foreground size-10" />
        {prompts !== undefined && prompts.length > 0 ? (
          <PromptSuggestions onSelect={onSelectPrompt} prompts={prompts} />
        ) : null}
      </>
    ) : (
      <ChatActiveSkillIntro
        onSelectPrompt={onSelectPrompt}
        skill={activeSkill}
      />
    )}
  </div>
);

const noop = () => {
  /* placeholder handler — replaced when the panel hydrates */
};

type ChatTabPanelChromeProps = {
  tab: ChatTab;
  onClose: () => void;
  onLabelContextMenu: (details: ContextMenuSurfaceOpenEvent) => void;
  onStartRename: () => void;
  rename: {
    active: boolean;
    value: string;
    onChange: (value: string) => void;
    onCommit: () => void;
    onCancel: () => void;
    action?: React.ReactNode;
  };
  swaps?: boolean;
  onMoveToMain?: (() => void) | undefined;
  children: React.ReactNode;
};

/**
 * Single source of truth for the chat tab's visual chrome — the
 * outer container, header (with action buttons + matter picker),
 * dot-grid backdrop, and the inner column that hosts the
 * conversation + prompt bar. The hydrated panel and the loading
 * shell render through this same component so they can't drift
 * out of sync; the only thing that varies is the children
 * (real `Conversation` + `PromptBar` vs. an `ChatEmptyState` +
 * placeholder bar shape).
 */
const ChatTabPanelChrome = ({
  tab,
  onClose,
  onLabelContextMenu,
  onStartRename,
  rename,
  onMoveToMain,
  swaps = false,
  children,
}: ChatTabPanelChromeProps) => {
  const t = useTranslations();
  const skillLabel = useSkillLabel();
  const boundDocumentLabel = useBoundLegalDocumentLabel(tab);
  // New-chat is not a header action: it lives in the composer's status
  // row (`ChatComposerDock`), uniform with every other chat surface.
  const moveLabel = swaps
    ? t("inspector.swapViews")
    : t("inspector.moveToMain");
  const actions: HeaderAction[] =
    onMoveToMain === undefined
      ? []
      : [
          {
            id: "move-to-main",
            requires: [REQUIREMENT.sidePanel],
            render: () => (
              <Tooltip
                content={moveLabel}
                render={
                  <Button
                    aria-label={moveLabel}
                    onClick={onMoveToMain}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <Maximize2Icon className="size-3.5" />
                  </Button>
                }
              />
            ),
          },
        ];

  return (
    <div
      className="relative flex min-w-0 flex-1 flex-col"
      // Which conversation the pane shows, for tests that need to tell a
      // restored thread from a freshly minted one.
      data-chat-thread-id={tab.id}
      data-slot="inspector-chat-panel"
    >
      <InspectorTabHeader
        actions={actions}
        label={chatTabHeaderLabel({
          activeSkillName:
            tab.activeSkill === undefined
              ? undefined
              : skillLabel(tab.activeSkill),
          boundDocumentLabel,
          newChatLabel: t("chat.newChat"),
          tabLabel: tab.label,
        })}
        onClose={onClose}
        onLabelContextMenu={onLabelContextMenu}
        onStartRename={onStartRename}
        rename={rename}
      />

      {/* Subtle dot-grid backdrop, same as before — gives the
          translucent bar something to layer on. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-25"
        style={{
          backgroundImage:
            "radial-gradient(circle, var(--color-border) 1px, transparent 1px)",
          backgroundSize: "18px 18px",
        }}
      />

      <div className="relative flex min-h-0 flex-1 flex-col">
        <ConversationScrollProvider>{children}</ConversationScrollProvider>
      </div>
    </div>
  );
};

/**
 * Visual mirror of `PromptBar` from `@/components/ai-suggestions/host`
 * — same outer shell, placeholder text on the left, disabled send
 * button on the right. Rendered while the chat tab is hydrating
 * so the user sees the bar in place; the live `PromptBar` slots
 * in once data arrives.
 */
const PromptBarPlaceholder = ({ tab }: { tab: ChatTab }) => {
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const composerPlaceholder = useChatComposerPlaceholder(
    tab,
    activeOrganizationId,
  );
  return <PromptBarPending>{composerPlaceholder}</PromptBarPending>;
};

/** The header's label where the tab cannot be renamed. */
const inactiveRename = (
  label: string,
): ComponentProps<typeof ChatTabPanelChrome>["rename"] => ({
  active: false,
  value: label,
  onChange: noop,
  onCommit: noop,
  onCancel: noop,
});

/**
 * Visually-faithful placeholder rendered while the chat thread
 * fetch resolves. Identical chrome to the hydrated panel — the
 * only differences are no-op handlers and a placeholder prompt
 * bar in place of the live one — so the user sees the expected
 * interface immediately and the data hydrates a frame later, no
 * spinner flash, no layout shift.
 */
const ChatTabPanelShell = ({ tab }: { tab: ChatTab }) => {
  const decisionPrompts = useDecisionChatPrompts(tab.activeLegalKey);
  const threadRef = chatTabThreadRef(tab);
  return (
    <ChatTabPanelChrome
      onClose={noop}
      onLabelContextMenu={noop}
      onMoveToMain={noop}
      onStartRename={noop}
      rename={inactiveRename(tab.label)}
      tab={tab}
    >
      <Conversation className="min-h-0 flex-1">
        <ConversationContent className="gap-3" {...DOCKED_COMPOSER_CLEARANCE}>
          <ChatEmptyState
            activeSkill={tab.activeSkill}
            onSelectPrompt={noop}
            prompts={decisionPrompts}
          />
        </ConversationContent>
      </Conversation>

      {/* Same docked geometry (via DockedComposer) the hydrated
          composer uses, so the bar keeps its place when the live panel slots
          in. */}
      <DockedComposer
        bar={<PromptBarPlaceholder tab={tab} />}
        dock={
          <ChatComposerDock
            leadingContext={<ChatMatterPickerPending />}
            // The live panel's menu replaces this once the thread is read.
            models={null}
            status="pending"
            threadRef={threadRef}
          />
        }
      />
    </ChatTabPanelChrome>
  );
};
