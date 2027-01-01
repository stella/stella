import { useRef, useState } from "react";

import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  getRouteApi,
  Link,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_SEND_WAIT,
  type ChatMemberSendAction,
  type ChatThreadSendState,
  type ChatTurnSteering,
  isChatSendSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  type ChatThreadSeat,
  threadAuthorshipOf,
} from "@stll/api-contract/chat-thread-seat";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button, buttonVariants } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { NewChatIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import {
  Conversation,
  ConversationContent,
  ConversationScrollProvider,
} from "@/components/ai-elements/conversation";
import {
  CHAT_SEND_KEPT,
  CHAT_SEND_SENT,
  useChatEditor,
} from "@/components/chat-editor-provider";
import type {
  ChatInputDraft,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import {
  composerStoredMarkdown,
  composerText,
} from "@/components/chat-editor-source";
import { ChatInputSurface } from "@/components/chat-input-surface";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatComposerDock } from "@/components/chat/chat-composer-dock";
import { ChatLocalRunQuestionContext } from "@/components/chat/chat-local-run-question-context";
import { ChatMatterPicker } from "@/components/chat/chat-matter-picker";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import { CHAT_THREAD_CONVERSATION_CLASS } from "@/components/chat/chat-reading-column";
import { useChatSendGate } from "@/components/chat/chat-send-gate";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import { ChatTurnAnnouncer } from "@/components/chat/chat-turn-announcer";
import { getUserMessageHistory } from "@/components/chat/chat-ui-tools";
import { continuePausedTurnWhenReady } from "@/components/chat/continue-paused-turn.logic";
import { McpReconnectNotice } from "@/components/chat/mcp-reconnect-notice";
import { PromptSuggestions } from "@/components/chat/prompt-suggestions";
import { useChatComposerModels } from "@/components/chat/use-chat-composer-models";
import { useQuestionPlaceholder } from "@/components/chat/use-question-placeholder";
import { useUserMessageEditActions } from "@/components/chat/user-message-edit";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { MoveToSideButton } from "@/components/inspector/move-to-side-button";
import {
  settleInlinePdf,
  useFileFullViewNavigation,
} from "@/components/inspector/use-file-full-view-navigation";
import { RenderStormRegion } from "@/components/render-storm-canary";
import { UsageFallbackNotice } from "@/components/usage/usage-fallback-notice";
import { useHasHostedEntitlement } from "@/components/usage/use-has-hosted-entitlement";
import { useUsageLimit } from "@/components/usage/use-usage-limit";
import { env } from "@/env";
import { useChatThreadAnonymization } from "@/features/chat/chat-runtime-registry";
import { startChatThread } from "@/features/chat/chat-started-here";
import { expectedChatThread } from "@/features/chat/chat-thread-presence";
import { ThreadCommentsProvider } from "@/features/chat/comments/thread-comments";
import { ChatActiveSkillIntro } from "@/features/chat/components/chat-active-skill-intro";
import { ChatActiveSkillLabel } from "@/features/chat/components/chat-active-skill-label";
import { ChatThreadGate } from "@/features/chat/components/chat-thread-gone";
import { useChatSession } from "@/features/chat/hooks/use-chat-session";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { useChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import { useSuggestedFollowupPrompts } from "@/features/chat/hooks/use-suggested-followup-prompts";
import { useWorkspaceChatMentionRegistration } from "@/features/chat/hooks/use-workspace-chat-mention-registration";
import { buildChatRequestMessage } from "@/features/chat/lib/build-chat-request-message";
import { useChatRenameCommandStore } from "@/features/chat/lib/chat-rename-command-store";
import {
  notifyNewThreadHandoffError,
  startNewThreadCommandHandoff,
} from "@/features/chat/lib/start-new-thread-command-handoff";
import {
  chatThreadOptions,
  invalidateChatThreadAcrossScopes,
} from "@/features/chat/queries";
import {
  resolveThreadActiveSkill,
  useThreadActiveSkill,
} from "@/features/chat/thread-active-skill-store";
import { useMarkChatThreadReadWhileOpen } from "@/features/chat/thread-reader-state";
import {
  ChatSharedContextNotice,
  ChatThreadReaderFooter,
  ChatThreadReaderHeader,
} from "@/features/chat/thread-shares/chat-thread-reader";
import { ChatThreadShareButton } from "@/features/chat/thread-shares/chat-thread-share-button";
import { scopeLockedWayOut } from "@/features/chat/thread-shares/thread-cowork.logic";
import { useChatThreadSeat } from "@/features/chat/thread-shares/use-chat-thread-seat";
import { useContinueInOwnChat } from "@/features/chat/thread-shares/use-continue-in-own-chat";
import {
  useMakeSkillFromChat,
  useSaveDraftedSkill,
} from "@/features/chat/use-make-skill-from-chat";
import { GuideNudge } from "@/features/guides/guide-nudge";
import { useAnalytics } from "@/lib/analytics/provider";
import { ChatAnonymizationLayer } from "@/lib/anonymize/use-chat-anonymization-layer";
import { api } from "@/lib/api";
import { roleOptions } from "@/lib/auth-queries";
import { useCapabilityMutation } from "@/lib/capabilities/use-capability-mutation";
import {
  getChatSendMode,
  useChatAnonymized,
} from "@/lib/chat-anonymized-store";
import { useChatDraftStore, useDraftMatters } from "@/lib/chat-draft-store";
import {
  type ChatThreadRef,
  getChatThreadKey,
  resolveChatContextMatterIds,
  toChatThreadId,
} from "@/lib/chat-thread-ref";
import { useChatWebSearchPreferenceStore } from "@/lib/chat-web-search-store";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import {
  offeredSuggestedSkills,
  useSuggestedSkills,
} from "@/lib/prompts/use-suggested-skills";
import { queryView } from "@/lib/query-view.logic";
import { holdQueryRead } from "@/lib/react-query";
import { runReservedChatCommand } from "@/lib/reserved-chat-commands";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";
import { ChatBackgroundTasks } from "@/routes/_protected.chat/-components/chat-background-tasks";
import { ChatThreadFilesButton } from "@/routes/_protected.chat/-components/chat-file-stack";
import { ChatForkedFromBanner } from "@/routes/_protected.chat/-components/chat-forked-from-banner";
import { ChatThreadRecap } from "@/routes/_protected.chat/-components/chat-thread-recap";
import {
  CHAT_THREAD_MOVE_TO_SIDE_CLASS,
  CHAT_THREAD_NEW_CHAT_LABEL_CLASS,
  CHAT_THREAD_TRANSCRIPT_CLASS,
  ChatThreadGreeting,
  ChatThreadShell,
} from "@/routes/_protected.chat/-components/chat-thread.pending";
import { ChatTurnNavigator } from "@/routes/_protected.chat/-components/chat-turn-navigator";
import { OrganizationSetupNudge } from "@/routes/_protected.chat/-components/organization-setup-nudge";
import { UsageLimitModal } from "@/routes/_protected.chat/-components/usage-limit-modal";

type ChatThreadPageProps = {
  /** The comment a link opened the chat at. */
  soughtCommentId?: string | undefined;
  threadRef: ChatThreadRef;
  workspaceId?: string | undefined;
};

const protectedRouteApi = getRouteApi("/_protected");
const globalThreadRouteApi = getRouteApi("/_protected/chat/$threadId");
const workspaceThreadRouteApi = getRouteApi(
  "/_protected/chat/workspaces/$workspaceId/$threadId",
);

/** The page at `/chat/$threadId`: a chat outside any matter. */
export const GlobalChatThreadPage = () => {
  const threadId = globalThreadRouteApi.useParams({
    select: (params) => toChatThreadId(params.threadId),
  });
  const soughtCommentId = globalThreadRouteApi.useSearch({
    select: (search) => search.comment,
  });
  return (
    <ChatThreadPage
      soughtCommentId={soughtCommentId}
      threadRef={{ scope: "global", threadId }}
    />
  );
};

/** The page at `/chat/workspaces/$workspaceId/$threadId`: a matter's chat. */
export const WorkspaceChatThreadPage = () => {
  const { threadId, workspaceId } = workspaceThreadRouteApi.useParams({
    select: (params) => ({
      threadId: toChatThreadId(params.threadId),
      workspaceId: params.workspaceId,
    }),
  });
  const soughtCommentId = workspaceThreadRouteApi.useSearch({
    select: (search) => search.comment,
  });
  useWorkspaceChatMentionRegistration(workspaceId);

  return (
    <ChatThreadPage
      soughtCommentId={soughtCommentId}
      threadRef={{ scope: "workspace", threadId, workspaceId }}
      workspaceId={workspaceId}
    />
  );
};

const WebSearchSeedLifecycle = ({ seed }: { seed: () => void }) => {
  useMountEffect(() => {
    seed();
  });
  return null;
};

/** What the reader sees of the thread, for marking it read once per revision. */
const latestMessageId = (messages: readonly { id: string }[]): string | null =>
  messages.at(-1)?.id ?? null;

export const ChatThreadPage = (props: ChatThreadPageProps) => (
  <ChatThreadGate threadRef={props.threadRef}>
    <OpenChatThreadPage {...props} />
  </ChatThreadGate>
);

const OpenChatThreadPage = ({
  soughtCommentId,
  threadRef,
  workspaceId,
}: ChatThreadPageProps) => {
  const t = useTranslations();
  const saveDraftedSkill = useSaveDraftedSkill();
  const makeSkillFromChat = useMakeSkillFromChat(saveDraftedSkill);
  const userContext = useChatUserContext();
  const getUserContext = useLatestCallback(() => userContext);
  const activeOrganizationId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  // Entitlement state is manager-only on the server. Skip the query
  // for non-managers so the chat shell doesn't fire a request they
  // can't read; the limit modal's "Manage" CTA is admin-only anyway.
  const currentUserRoleQuery = useQuery({
    ...roleOptions,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const currentUserRoleView = queryView(currentUserRoleQuery);
  useQueryViewError(currentUserRoleView, "ChatThreadPage:query");
  const currentUserRole =
    currentUserRoleView.type === "items" &&
    currentUserRoleView.refetchError === undefined
      ? currentUserRoleView.items
      : undefined;
  const canManageOrganization =
    hasOrganizationManagementAccess(currentUserRole);

  const threadKey = getChatThreadKey(threadRef);
  // The picker's context matters for this thread, or null while the
  // persisted set applies. Navigating between two `/chat/$threadId` routes
  // inside the same mounted component starts it over before the next send.
  // The transport pulls the latest value via getContextMatterIds on every
  // send, and the server persists the new set on receipt — so we don't need
  // a dedicated PATCH round-trip just to widen scope.
  const [contextMatterIds, setContextMatterIds] = useKeyedState<
    readonly string[] | null
  >(threadKey, null);
  // The matters of a chat the server does not have yet. Another view of the
  // chat may change them while this page is open.
  const draftMatterIds = useDraftMatters(threadKey);
  const chooseContextMatters = (matterIds: readonly string[]) => {
    const chosen = resolveChatContextMatterIds(threadRef, matterIds);
    setContextMatterIds(chosen);
    useChatDraftStore.getState().changeDraftMatters(threadKey, chosen);
  };
  const anonymized = useChatAnonymized(threadRef);
  const [composerFocused, setComposerFocused] = useState(false);
  const getSendMode = useLatestCallback(() => getChatSendMode(threadRef));
  const cachedSkill = useThreadActiveSkill(threadRef, activeOrganizationId);

  // A thread can be opened (e.g. via "Move to main" from the inspector)
  // before its first message has reached the server, so the row may not
  // exist yet. The fetch handles missing threads gracefully; the row is
  // created on first send.
  const threadQueryOptions = chatThreadOptions({
    activeOrganizationId,
    key: threadRef,
    context: { allowMissingThread: true },
  });
  const { data } = useSuspenseQuery(threadQueryOptions);
  // Set when someone else shared this chat with the member: they follow it,
  // or co-work in it. The seat decides every control below (`useChatThreadSeat`).
  const {
    ownerOnly,
    writerOnly,
    viewOnly,
    participantOnly,
    readOnly,
    actsOnTurnOf,
    viewerOf,
    shared,
    seat,
    sendsAs,
    composerPlaceholder,
  } = useChatThreadSeat({ access: data.access, authorship: data.authorship });
  const continueInOwnChat = useContinueInOwnChat(threadRef);
  // Once the server has a message of this chat, its matters and place are the
  // chat's own.
  // Before that the chat may exist for its saved settings alone, with none.
  const serverHasMatters = data.threadExists && data.lastActivityAt !== null;
  useExternalSyncEffect(() => {
    if (serverHasMatters) {
      const { dropDraftMatters, dropDraftPlace } = useChatDraftStore.getState();
      dropDraftMatters(threadKey);
      dropDraftPlace(threadKey);
    }
  }, [serverHasMatters, threadKey]);
  const selectedContextMatterIds = resolveChatContextMatterIds(
    threadRef,
    (serverHasMatters ? null : draftMatterIds) ??
      contextMatterIds ??
      data.contextMatterIds,
  );
  const getContextMatterIds = useLatestCallback(() => selectedContextMatterIds);
  const activeSkill = resolveThreadActiveSkill(data, cachedSkill);
  const getActiveSkill = useLatestCallback(() => activeSkill);
  // The skill is known only after the read above, and the cache key never
  // depends on it, so this context addresses the same entry the page reads.
  // Read at send time, so a turn carries the target the menu shows then.
  // The model menu is the owner's setting: a co-worker's composer has none.
  const composerModels = composerModelsFor(
    seat,
    useChatComposerModels({
      activeOrganizationId,
      threadRef,
      stored: { type: "items", items: data },
      queryKey: threadQueryOptions.queryKey,
      holdRead: (client) => holdQueryRead(threadQueryOptions, client),
    }),
  );
  const { getRunTarget } = composerModels;
  const skillChat = {
    contextMatterIds: selectedContextMatterIds,
    document: null,
    runTarget: composerModels.runTarget,
    threadRef,
    webSearch: {
      available: data.webSearchAvailable,
      enabled: data.webSearchEnabled,
    },
  };
  const suggestions = useSuggestedSkills(skillChat);
  const sendGate = useChatSendGate(composerModels);
  const chatThreadContext = {
    allowMissingThread: true,
    getUserContext,
    getContextMatterIds,
    getSendMode,
    ...(activeSkill ? { getActiveSkill } : {}),
  };
  const chat = useChatThreadRuntime({
    activeOrganizationId,
    context: { ...chatThreadContext, getRunTarget },
    data,
    key: threadRef,
  });
  const threadAnonymization = useChatThreadAnonymization(chat, data);
  // Surface a 402 usage-limit response from the metered
  // chat handler as a usage-state modal instead of an inline
  // stack trace. `useQuery` (not Suspense) keeps the chat shell
  // rendering while the entitlement state loads.
  const usageLimit = useUsageLimit({
    hasHostedEntitlement: useHasHostedEntitlement({
      canManageOrganization,
      organizationId: activeOrganizationId,
    }),
  });

  const {
    activitySession,
    draftNotice,
    error,
    messages,
    refreshAnswers,
    loadOlder,
    olderPages,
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
    reconnecting,
    turnAbandoned,
    computerWait,
    turnSteering,
    turnSentAt,
    turnsStarted,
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
    handleAskUserEditAndRerun,
    startUserMessageEdit,
    holdQueueForMessageEdit,
    editUserMessage,
    hasSentMessages,
    hasSentOrQueuedMessages,
    isEmptyChat,
    handleAlwaysAllow,
    handleApproveForRun,
    handleCreateDocumentResolve,
    handleOpenCreateDocumentDraft,
    handleOpenCreatedDocument,
    handleOpenPlaybook,
    createDocumentMattersView,
    streamdownComponents,
    approvalPendingMessageId,
    localRunQuestion,
    answerLocalRunQuestion,
    messageAnswers,
    turnAwaitsMember,
  } = useChatSession({
    seat,
    exceptionScope: { type: "handler", handlerId: "chat-session.thread-page" },
    sendRefusalAction: scopeLockedWayOut({
      seat,
      label: t("chat.share.continueInOwnChat"),
      continueInOwnChat: continueInOwnChat.mutate,
    }),
    actsOnTurnOf,
    chat,
    timingSurface: "chat-thread",
    conversationId: threadRef.threadId,
    getContextMatterIds,
    holdsDraftMatters: true,
    getSendMode,
    initialOlderCursor: data.olderCursor,
    playbookPane: "auto-open",
    onError: (nextError) => {
      usageLimit.handle(nextError);
    },
    sendGate,
    threadExists: data.threadExists,
    threadRef,
    workspaceId,
  });
  const authorship = threadAuthorshipOf([
    ...olderPages,
    {
      authorship: data.authorship,
      messageIds: data.messages.map((message) => message.id),
    },
  ]);
  const userMessageEdit = useUserMessageEditActions({
    editUserMessage,
    holdQueueForMessageEdit,
    messages,
    startUserMessageEdit,
    threadRef,
  });

  useMarkChatThreadReadWhileOpen({
    isGenerating,
    revision: latestMessageId(messages),
    threadExists: data.threadExists,
    threadRef,
  });

  const sentMessageHistory = getUserMessageHistory(messages);

  // Suggested follow-up prompts, drawn under the answer they follow.
  const {
    handleAskUserEditingChange,
    lastMessageId,
    suggestedPrompts: suggestedFollowupPrompts,
  } = useSuggestedFollowupPrompts({
    activeOrganizationId,
    approvalPendingMessageId,
    error,
    isGenerating,
    messages: ownerOnly(messages),
    threadRef,
    turnAbandoned,
  });

  // Seed brand-new (empty) threads from the persisted web-search
  // preference so the user doesn't have to flip the toggle every time
  // they start a chat. We only fire on the first render where the
  // thread is empty and the prior preference is on; thereafter the
  // per-thread DB row is the source of truth.
  const enabledPreference = useChatWebSearchPreferenceStore(
    (state) => state.enabledPreference,
  );
  // Only mark a thread as seeded once the PATCH actually succeeded.
  // The previous version flipped the ref before mutate() resolved,
  // so any transient PATCH failure (network blip, 5xx) permanently
  // suppressed retries for the rest of the session. `inFlight`
  // suppresses duplicate fires while one PATCH is pending.
  const seededWebSearchForThreadId = useRef<string | null>(null);
  const seedingWebSearchForThreadId = useRef<string | null>(null);
  const seedWebSearch = useChatWebSearchSeed({
    threadRef,
    onSettled: (threadId, succeeded) => {
      if (seedingWebSearchForThreadId.current === threadId) {
        seedingWebSearchForThreadId.current = null;
      }
      if (succeeded) {
        seededWebSearchForThreadId.current = threadId;
      }
    },
  });
  const shouldSeedWebSearch =
    messages.length === 0 &&
    data.webSearchAvailable &&
    !data.webSearchEnabled &&
    enabledPreference;
  const triggerWebSearchSeed = () => {
    if (seededWebSearchForThreadId.current === threadRef.threadId) {
      return;
    }
    if (seedingWebSearchForThreadId.current === threadRef.threadId) {
      return;
    }
    if (shouldSeedWebSearch) {
      seedingWebSearchForThreadId.current = threadRef.threadId;
      seedWebSearch();
    }
  };
  const { placeholder } = useQuestionPlaceholder(
    threadRef,
    messageAnswers,
    composerPlaceholder,
  );
  const controller = useChatEditor({
    defaultPlaceholder: t("chat.threadPlaceholder"),
    placeholder,
    sentMessageHistory,
    threadRef,
  });

  const openInspectorChat = useInspectorTabsStore((s) => s.openChat);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const router = useRouter();
  const mobile = useIsMobile();
  const { openFullView } = useFileFullViewNavigation();
  const preview = useInspectorTabsStore(({ activeId, minimized, tabs }) => {
    if (mobile || minimized) {
      return undefined;
    }
    const tab = tabs.find((candidate) => candidate.id === activeId);
    return tab?.type === "pdf" &&
      tab.mimeType === PDF_MIME_TYPE &&
      (tab.facet ?? "preview") === "preview"
      ? tab
      : undefined;
  });

  const moveToSide = async () => {
    if (preview) {
      // A refused save or navigation must leave the preview in front.
      const settledPdf = await settleInlinePdf(preview);
      if (settledPdf === null) {
        return;
      }
      await openFullView(settledPdf.tab, { carryEditing: false });
      const opened = getCurrentWorkspaceDocument(router.state.matches);
      if (
        opened?.fieldId !== settledPdf.tab.id ||
        opened.workspaceId !== preview.workspaceId
      ) {
        return;
      }
      settledPdf.adopt();
    }
    detached(
      invalidateChatThreadAcrossScopes({
        queryClient,
        threadId: threadRef.threadId,
      }),
      "chat-thread-page.invalidate-chat-thread-across-scopes",
    );
    openInspectorChat({
      id: threadRef.threadId,
      ...(threadRef.scope === "workspace" && {
        workspaceId: threadRef.workspaceId,
      }),
      contextMatterIds: selectedContextMatterIds,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
    if (preview) {
      return;
    }
    if (threadRef.scope === "workspace") {
      await navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: threadRef.workspaceId },
      });
      return;
    }
    await navigate({ to: "/chat" });
  };

  const handleContinuePausedTurn = useLatestCallback(async () => {
    await continuePausedTurnWhenReady({
      awaitPendingSelection: composerModels.awaitPendingSelection,
      continueTurn: continuePausedTurn,
    });
  });
  const sendWithoutAnonymization = useLatestCallback(async () => {
    await resendLatestMessage({ sendMode: CHAT_SEND_MODE.rawOverride });
  });

  // The composer (+) menu's New chat: same destination as the header's
  // labelled New chat button. Abort any live stream first:
  // `chatThreadOptions` keeps the in-flight Chat alive in the query cache,
  // so navigating away would leave it streaming.
  const startNewThread = () => {
    leave();
    if (threadRef.scope === "workspace") {
      detached(
        navigate({
          to: "/chat/workspaces/$workspaceId/new",
          params: { workspaceId: threadRef.workspaceId },
        }),
        "chat-thread-page.navigate",
      );
      return;
    }
    detached(navigate({ to: "/chat/new" }), "chat-thread-page.navigate");
  };

  // Stable across stream chunks: the composer takes this as a prop, and a
  // closure over `messages` would re-render it once per chunk.
  const handleSubmit = useLatestCallback(
    async (
      action: ChatMemberSendAction,
      draft: ChatInputDraft,
    ): Promise<ChatSendOutcome> => {
      const newThreadMessages: string[] = [];
      const handledReserved = runReservedChatCommand(draft.html, {
        new: (args) => {
          if (args.length > 0) {
            newThreadMessages.push(args);
            return;
          }
          // Abort any live stream first: `chatThreadOptions` keeps the
          // in-flight Chat alive in the query cache, so navigating away
          // would leave it streaming against the abandoned thread.
          leave();
          controller.setContent(composerText(""));
          if (threadRef.scope === "workspace") {
            detached(
              navigate({
                to: "/chat/workspaces/$workspaceId/new",
                params: { workspaceId: threadRef.workspaceId },
                replace: true,
              }),
              "chat-thread-page.navigate",
            );
          } else {
            detached(
              navigate({
                to: "/chat/new",
                replace: true,
              }),
              "chat-thread-page.navigate",
            );
          }
        },
        "rename-chat": (args) => {
          controller.setContent(composerText(""));
          if (!hasSentOrQueuedMessages) {
            stellaToast.add({
              title: t("chat.renameUnavailableEmptyThread"),
              type: "info",
            });
            return;
          }
          // The breadcrumb owns this route's rename editor; hand the command
          // over through the store. `/rename-chat <title>` commits that title
          // directly; the bare form opens the editor with a suggestion.
          useChatRenameCommandStore.getState().requestRename({
            threadId: threadRef.threadId,
            title: args.length > 0 ? args : null,
          });
        },
        "make-skill": (args) => {
          controller.setContent(composerText(""));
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
      // their computer opens stella desktop when none is connected. `/new`
      // with a message starts a new thread's turn; any other message goes
      // where this thread's send routing puts it, and one steered into or
      // queued behind a running turn opens nothing.
      // What it answers is read here too, not once the message is ready.
      const destination = sendDestinationOf(action);
      if (newThreadMessages.length > 0) {
        composerModels.openDesktopForSend(CHAT_SEND_INTENT.start);
      } else if (!handledReserved) {
        composerModels.openDesktopForSend(destination.intent);
      }
      if (handledReserved) {
        const newThreadMessage = newThreadMessages.at(0);
        if (newThreadMessage === undefined) {
          return CHAT_SEND_SENT;
        }
        const newThreadTarget = await sendGate.ensureAvailable();
        if (newThreadTarget === null) {
          return CHAT_SEND_KEPT;
        }
        const newThreadRef: ChatThreadRef =
          threadRef.scope === "workspace"
            ? {
                scope: "workspace",
                threadId: startChatThread(),
                workspaceId: threadRef.workspaceId,
              }
            : { scope: "global", threadId: startChatThread() };
        const handoff = await startNewThreadCommandHandoff({
          activeOrganizationId,
          context: {
            ...chatThreadContext,
            getContextMatterIds: () => selectedContextMatterIds,
            getSendMode: () => getChatSendMode(newThreadRef),
          },
          files: draft.files,
          html: newThreadMessage,
          queryClient,
          runTarget: newThreadTarget,
          threadRef: newThreadRef,
        });
        if (handoff.isErr()) {
          notifyNewThreadHandoffError(handoff.error);
          return CHAT_SEND_KEPT;
        }
        leave();
        if (newThreadRef.scope === "workspace") {
          await navigate({
            params: {
              threadId: newThreadRef.threadId,
              workspaceId: newThreadRef.workspaceId,
            },
            replace: true,
            to: "/chat/workspaces/$workspaceId/$threadId",
          });
        } else {
          await navigate({
            params: { threadId: newThreadRef.threadId },
            replace: true,
            to: "/chat/$threadId",
          });
        }
        return CHAT_SEND_SENT;
      }
      // A model just picked in the (+) menu may still be mid-PATCH: the gate
      // waits for it to settle, so the send can never race onto the thread's
      // previous model. On failure the hook has already toasted; abort
      // instead of sending with a model that may not match what the server
      // has persisted.
      const runTarget = await sendGate.ensureAvailable();
      if (runTarget === null) {
        return CHAT_SEND_KEPT;
      }
      const message = await buildChatRequestMessage(draft);
      if (message.isErr()) {
        notifyUserError(message.error, t("chat.sendErrorMessageEmpty"));
        return CHAT_SEND_KEPT;
      }
      return await sendMessage(message.value, destination, {
        body: { runTarget },
      });
    },
  );
  const handleSend = useLatestCallback(
    async (draft: ChatInputDraft) =>
      await handleSubmit(CHAT_MEMBER_SEND_ACTION.send, draft),
  );
  const handleQueue = useLatestCallback(
    async (draft: ChatInputDraft) =>
      await handleSubmit(CHAT_MEMBER_SEND_ACTION.queue, draft),
  );

  return (
    <RenderStormRegion name="chat-thread-page">
      <ChatMattersContext value={{ createDocumentMattersView }}>
        {shouldSeedWebSearch && (
          <WebSearchSeedLifecycle
            key={`${threadRef.threadId}:${messages.length}:${data.webSearchAvailable}:${data.webSearchEnabled}:${enabledPreference}`}
            seed={triggerWebSearchSeed}
          />
        )}
        <ChatApprovalContext
          value={{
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
          }}
        >
          {/* The scroll provider wraps the whole shell and stays mounted
              across threads: the composer block reads its context. */}
          <ConversationScrollProvider>
            <ChatThreadShell
              start={threadGreeting({
                isEmptyChat,
                hasSkill: Boolean(activeSkill),
                isGenerating,
                hasError: Boolean(error),
                readOnly,
                title: t("chat.threadGreeting"),
              })}
              headerActions={
                <ChromeHeaderActions>
                  <ChatThreadFilesButton attachedFiles={data.attachedFiles} />
                  {ownerOnly(
                    <>
                      {/* The side pane hosts a chat with its composer, which
                          only the owner has. */}
                      <MoveToSideButton
                        className={CHAT_THREAD_MOVE_TO_SIDE_CLASS}
                        swaps={preview !== undefined}
                        onClick={() =>
                          detached(
                            moveToSide(),
                            "chat-thread-page.move-to-side",
                          )
                        }
                      />
                      <ChatThreadShareButton
                        access={data.access}
                        threadExists={data.threadExists}
                        threadRef={threadRef}
                      />
                    </>,
                  )}
                  {participantOnly((access) => (
                    <ChatThreadReaderHeader
                      access={access}
                      threadRef={threadRef}
                    />
                  ))}
                  <NewChatButton
                    hasSentOrQueuedMessages={hasSentOrQueuedMessages}
                    threadRef={threadRef}
                  />
                </ChromeHeaderActions>
              }
              banner={
                <ChatForkedFromBanner forkProvenance={data.forkProvenance} />
              }
              transcript={
                // Keyed per thread so the viewport remounts and lands pinned
                // to the bottom on every thread switch (a fork lands here from
                // a scrolled-up source thread).
                <div
                  className="@container relative flex min-h-0 flex-1 flex-col"
                  key={threadRef.threadId}
                >
                  {/* Before the conversation, which it floats beside, so Tab goes
                      from the last answer straight to the message box. */}
                  <ChatTurnNavigator
                    messages={messages}
                    hasOlder={olderCursor !== null}
                  />
                  <Conversation className={CHAT_THREAD_CONVERSATION_CLASS}>
                    <ConversationContent
                      className={CHAT_THREAD_TRANSCRIPT_CLASS}
                    >
                      {isEmptyChat && !isGenerating && !error ? (
                        <div className="flex w-full flex-col gap-6 pt-5">
                          {activeSkill ? (
                            <ChatActiveSkillIntro
                              onSelectPrompt={controller.selectPrompt}
                              skill={activeSkill}
                            />
                          ) : (
                            <PromptSuggestions
                              onSelect={controller.selectPrompt}
                              prompts={offeredSuggestedSkills(suggestions)}
                            />
                          )}
                          {/* They stand below the suggestions, which would
                            push them down when they arrive. */}
                          {(Boolean(activeSkill) ||
                            suggestions.type !== "pending") && (
                            <>
                              <OrganizationSetupNudge />
                              <GuideNudge />
                            </>
                          )}
                        </div>
                      ) : (
                        <>
                          {reconnecting && (
                            <p
                              role="status"
                              className="text-muted-foreground px-4 text-sm"
                            >
                              {t("common.reconnecting")}
                            </p>
                          )}
                          <ChatLocalRunQuestionContext
                            value={{
                              pause: localRunQuestion,
                              answer: answerLocalRunQuestion,
                              threadRef,
                            }}
                          >
                            <ThreadCommentsProvider
                              loaded={{
                                messageIds: messages.map(({ id }) => id),
                                hasOlder: olderCursor !== null,
                                isLoadingOlder,
                                loadOlder,
                                loadOlderFailed: loadOlderError,
                              }}
                              sought={soughtCommentId}
                              stored={data.threadExists}
                              threadId={threadRef.threadId}
                            >
                              <ChatThreadMessages
                                activeSkill={activeSkill}
                                activitySession={activitySession}
                                authorship={authorship}
                                onAnswerEdited={writerOnly(refreshAnswers)}
                                answerRewriteAvailability={
                                  data.usedAnonymization
                                    ? "anonymized"
                                    : "available"
                                }
                                threadAnonymization={threadAnonymization}
                                branchSource={ownerOnly({
                                  contextMatterIds: selectedContextMatterIds,
                                  threadRef,
                                })}
                                error={error}
                                followUps={ownerOnly({
                                  analyticsSurface: "chat-thread",
                                  messageId: lastMessageId,
                                  onSelect: (prompt) => {
                                    detached(
                                      controller.sendPrompt(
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
                                          if (runTarget === null) {
                                            return CHAT_SEND_KEPT;
                                          }
                                          const message =
                                            await buildChatRequestMessage(
                                              draft,
                                            );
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
                                      "chat-thread-page.submit",
                                    );
                                  },
                                  prompts: suggestedFollowupPrompts,
                                  threadId: threadRef.threadId,
                                })}
                                hasOlderMessages={olderCursor !== null}
                                isGenerating={isGenerating}
                                isLoadingOlder={isLoadingOlder}
                                loadOlderError={loadOlderError}
                                messages={messages}
                                onLoadOlder={loadOlder}
                                onAskUserEditAndRerun={writerOnly(
                                  handleAskUserEditAndRerun,
                                )}
                                onAskUserEditingChange={
                                  handleAskUserEditingChange
                                }
                                onAskUserSubmit={handleAskUserSubmit}
                                onCreateDocumentResolve={
                                  handleCreateDocumentResolve
                                }
                                onOpenCreateDocumentDraft={
                                  handleOpenCreateDocumentDraft
                                }
                                onOpenCreatedDocument={
                                  handleOpenCreatedDocument
                                }
                                onOpenPlaybook={handleOpenPlaybook}
                                onContinuePausedTurn={writerOnly(
                                  handleContinuePausedTurn,
                                )}
                                onResend={writerOnly(resendLatestMessage)}
                                onSendWithoutAnonymization={writerOnly(
                                  sendWithoutAnonymization,
                                )}
                                queue={writerOnly(queue)}
                                readOnly={readOnly}
                                viewer={viewerOf(authorship)}
                                stickyUserMessages
                                streamdownComponents={streamdownComponents}
                                computerWait={computerWait}
                                threadRef={threadRef}
                                turnSentAt={turnSentAt}
                                userMessageEdit={writerOnly(userMessageEdit)}
                                workspaceId={workspaceId}
                              />
                            </ThreadCommentsProvider>
                          </ChatLocalRunQuestionContext>
                          {ownerOnly(
                            <ChatBackgroundTasks
                              generationActive={isGenerating}
                              stored={data.threadExists}
                              threadId={threadRef.threadId}
                            />,
                          )}
                          {ownerOnly(
                            <ChatThreadRecap
                              activeOrganizationId={activeOrganizationId}
                              isGenerating={isGenerating}
                              lastActivityAt={data.lastActivityAt}
                              lastMessageId={messages.at(-1)?.id ?? null}
                              lastMessageRole={messages.at(-1)?.role ?? null}
                              messageCount={messages.length}
                              threadRef={threadRef}
                            />,
                          )}
                        </>
                      )}
                    </ConversationContent>
                    {messages.length > 0 && (
                      <div
                        aria-hidden="true"
                        className="from-background pointer-events-none absolute inset-x-0 bottom-0 hidden h-4 bg-linear-to-t to-transparent group-has-[[role=log]>[data-overflow-y-end]]/chat-surface:block"
                        data-chat-bottom-fade=""
                      />
                    )}
                  </Conversation>
                </div>
              }
              overlays={
                <>
                  {/* Outside the transcript's log, whose additions it would
                      otherwise be read among. */}
                  <ChatTurnAnnouncer
                    hasError={error !== undefined}
                    isGenerating={isGenerating}
                    key={`turn-announcer-${threadRef.threadId}`}
                    messages={messages}
                    turnsStarted={turnsStarted}
                  />

                  <ChatAnonymizationLayer
                    editor={controller.editor}
                    enabled={anonymized}
                    focused={composerFocused}
                    ownerKey={threadKey}
                    workspaceId={workspaceId ?? threadRef.threadId}
                  />
                </>
              }
              fileDrop={writerOnly({
                onDragOver: controller.handleDragOver,
                onDrop: controller.handleDrop,
              })}
              aboveComposer={writerOnly(
                <>
                  {env.VITE_FEATURE_USAGE && <UsageFallbackNotice />}
                  <McpReconnectNotice editor={controller.editor} />
                </>,
              )}
              composer={
                // A viewer of a shared chat gets no composer at all: nothing
                // to send, stop, queue or attach, only what they can do here.
                <>
                  {viewOnly((access) => (
                    <ChatThreadReaderFooter
                      owner={access.owner}
                      threadRef={threadRef}
                    />
                  ))}
                  {writerOnly(
                    <ChatInputSurface
                      sendGate={sendGate}
                      draftNotice={draftNotice}
                      anonymized={anonymized}
                      autoFocus
                      context={{ activeOrganizationId, threadRef }}
                      controller={controller}
                      guideAnchorsEnabled
                      isGenerating={isGenerating}
                      // Connectors act with their member's own connections and
                      // skills with the thread's stored one, so both menus,
                      // and the "/" menu with them, are the owner's.
                      mcpOrganizationId={ownerOnly(activeOrganizationId)}
                      models={composerModels.models}
                      reservedCommands={{
                        hasSentMessages,
                        hasSentOrQueuedMessages,
                      }}
                      skillChat={skillChat}
                      skillsOrganizationId={ownerOnly(activeOrganizationId)}
                      onNewThread={messages.length > 0 ? startNewThread : null}
                      dock={
                        <ChatComposerDock
                          className="max-md:grid-cols-[minmax(0,1fr)_auto_fit-content(45%)]"
                          data={composerDockDataFor(seat, data)}
                          guideAnchorsEnabled
                          models={composerModels.models}
                          leadingContext={
                            <>
                              {activeSkill && (
                                <ChatActiveSkillLabel skill={activeSkill} />
                              )}
                              <ChatMatterPicker
                                matterIds={selectedContextMatterIds}
                                onChange={chooseContextMatters}
                              />
                            </>
                          }
                          // The header's labelled New chat is this page's one
                          // way to start a chat; the bar under the composer
                          // does not repeat it.
                          onNewThread={null}
                          status="ready"
                          threadRef={threadRef}
                        />
                      }
                      onStop={() => {
                        stop();
                      }}
                      stopping={stopPending}
                      onFocusChange={setComposerFocused}
                      onSubmit={handleSend}
                      onQueue={handleQueue}
                      sendSteers={composerSendSteers({
                        isGenerating,
                        turnAwaitsMember,
                        steering: turnSteering,
                      })}
                    />,
                  )}
                  {writerOnly(
                    <ChatSharedContextNotice
                      sendsAs={sendsAs}
                      shared={shared}
                    />,
                  )}
                </>
              }
            />
          </ConversationScrollProvider>
        </ChatApprovalContext>
        <UsageLimitModal
          {...usageLimit.modalProps}
          hasHostedEntitlement={usageLimit.hasHostedEntitlement}
        />
      </ChatMattersContext>
    </RenderStormRegion>
  );
};

/**
 * The composer's model menu: the thread's model and where it runs are its
 * owner's settings, so a co-worker's composer has none. Sending still reads
 * the thread's run target through the rest of the composer's models.
 */
const composerModelsFor = <T extends { models: unknown }>(
  seat: ChatThreadSeat,
  composer: T,
): T | (Omit<T, "models"> & { models: null }) =>
  seat.type === "owner" ? composer : { ...composer, models: null };

/**
 * What the composer's status row reads of the thread. Web research is a
 * setting of the thread, so a co-worker's row leaves its switch out.
 */
const composerDockDataFor = <T extends { webSearchAvailable: boolean }>(
  seat: ChatThreadSeat,
  data: T,
): T => (seat.type === "owner" ? data : { ...data, webSearchAvailable: false });

/**
 * What the composer knows of the thread when it names its send: a
 * turn works or waits on the member, with whether it takes a message
 * mid-turn, or none does.
 */
const composerSendState = ({
  isGenerating,
  turnAwaitsMember,
  steering,
}: {
  isGenerating: boolean;
  turnAwaitsMember: boolean;
  steering: ChatTurnSteering;
}): ChatThreadSendState => {
  if (turnAwaitsMember) {
    // Its caller names a steer only while the turn works.
    return { type: "waiting_on_member", steering, wait: CHAT_SEND_WAIT.other };
  }
  return isGenerating ? { type: "working", steering } : { type: "idle" };
};

/**
 * Whether the composer names its send as taking the running turn now. A turn
 * waiting on the member holds a sent message in the queue until it runs
 * again, so only a working turn is named as taking it.
 */
const composerSendSteers = (
  state: Parameters<typeof composerSendState>[0],
): boolean =>
  !state.turnAwaitsMember && isChatSendSteering(composerSendState(state));

type ChatWebSearchSeedProps = {
  threadRef: ChatThreadRef;
  /**
   * Invoked after the PATCH settles regardless of outcome. Lets the
   * caller advance its bookkeeping refs (mark thread seeded only on
   * `succeeded === true`; clear the in-flight ref either way). The
   * threadId is echoed so callers can guard against stale settlements
   * after the user navigated to a different thread.
   */
  onSettled: (threadId: string, succeeded: boolean) => void;
};

const useChatWebSearchSeed = ({
  threadRef,
  onSettled,
}: ChatWebSearchSeedProps) => {
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const threadId = toSafeId<"chatThread">(threadRef.threadId);
  const { mutate } = useCapabilityMutation({
    capability: "chat.threads.update",
    target: resourceRef({ type: RESOURCE_TYPE.CHAT_THREAD, id: threadId }),
    mutationFn: async (_variables, request) => {
      const response = await api.chat.threads({ threadId }).patch(
        {
          webSearchEnabled: true,
          expectedThread: expectedChatThread(threadId),
        },
        {
          ...request,
          query:
            threadRef.scope === "workspace"
              ? { workspaceId: toSafeId<"workspace">(threadRef.workspaceId) }
              : {},
        },
      );
      // The API client returns `{ error }` on non-2xx responses; without this
      // throw onSuccess fires and the thread is marked seeded for
      // the session, leaving web search silently off.
      return unwrapApiResponse(response);
    },
    onSuccess: () => {
      detached(
        invalidateChatThreadAcrossScopes({ queryClient, threadId }),
        "chat-thread-page.invalidate-chat-thread-across-scopes",
      );
      onSettled(threadRef.threadId, true);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useChatWebSearchSeed:failure",
        scope: { type: "handler", handlerId: "useChatWebSearchSeed:failure" },
      });
      onSettled(threadRef.threadId, false);
    },
  });
  return mutate;
};

const NewChatButton = ({
  hasSentOrQueuedMessages,
  threadRef,
}: {
  hasSentOrQueuedMessages: boolean;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  // Empty draft? Stay put. Otherwise spawn a fresh thread via the
  // /chat/new (or workspace-scoped) redirect helper.
  if (!hasSentOrQueuedMessages) {
    return (
      <Button
        disabled
        disabledReason={t("chat.newChatRequiresMessage")}
        size="sm"
        variant="ghost"
      >
        <NewChatIcon />
        <span className={CHAT_THREAD_NEW_CHAT_LABEL_CLASS}>
          {t("chat.newChat")}
        </span>
      </Button>
    );
  }
  if (threadRef.scope === "workspace") {
    return (
      <Link
        className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
        params={{ workspaceId: threadRef.workspaceId }}
        to="/chat/workspaces/$workspaceId/new"
      >
        <NewChatIcon />
        <span className={CHAT_THREAD_NEW_CHAT_LABEL_CLASS}>
          {t("chat.newChat")}
        </span>
      </Link>
    );
  }
  return (
    <Link
      className={cn(buttonVariants({ variant: "ghost", size: "sm" }))}
      to="/chat/new"
    >
      <NewChatIcon />
      <span className={CHAT_THREAD_NEW_CHAT_LABEL_CLASS}>
        {t("chat.newChat")}
      </span>
    </Link>
  );
};

function threadGreeting({
  isEmptyChat,
  hasSkill,
  isGenerating,
  hasError,
  readOnly,
  title,
}: {
  isEmptyChat: boolean;
  hasSkill: boolean;
  isGenerating: boolean;
  hasError: boolean;
  readOnly: boolean;
  title: string;
}) {
  if (!isEmptyChat || hasSkill || isGenerating || hasError || readOnly) {
    return null;
  }
  return <ChatThreadGreeting title={title} />;
}
