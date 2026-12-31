import { createElement, useCallback, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_MESSAGE_EDIT_ERROR_CODE } from "@stll/api-contract";
import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import type {
  ConnectConnectorDecision,
  ConnectConnectorOutput,
} from "@stll/api-contract/chat-connector";
import { buildCreateDocumentDownloadFileName } from "@stll/api-contract/chat-create-document";
import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_LOCAL_RUN_STEER_SOURCE } from "@stll/api-contract/chat-run-target";
import { requiresPerCallChatApproval } from "@stll/api-contract/chat-secret";
import type { RequestSecretOutput } from "@stll/api-contract/chat-secret";
import {
  CHAT_SEND_INTENT,
  CHAT_TURN_STEERING,
  type ChatMemberSendAction,
} from "@stll/api-contract/chat-send-intent";
import {
  canSendInThread,
  type ChatThreadSeat,
  type ThreadPageAuthorship,
} from "@stll/api-contract/chat-thread-seat";
import type { ChatToolGrantScope } from "@stll/api-contract/chat-tool-grants";
import { sleep } from "@stll/concurrency/sleep";
import type { HandlerExceptionScope } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/browser";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";

import { createDocumentDraftReviewId } from "@/components/ai-suggestions/file-review-session";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import {
  CHAT_SEND_KEPT,
  CHAT_SEND_SENT,
  type ChatSendOutcome,
  useOptionalChatEditorManager,
} from "@/components/chat-editor-provider";
import { AnonymizedSpan } from "@/components/chat/anonymized-span";
import type {
  RequestSecretDecision,
  SecretTargetResolution,
} from "@/components/chat/chat-approval-context";
import type {
  ChatSendGate,
  ChatSendPlace,
} from "@/components/chat/chat-send-gate";
import type { ChatTableChartProps } from "@/components/chat/chat-table-chart";
import type {
  ApprovalToolName,
  AskUserOutput,
  ChatUITools,
  PlaybookSaveTarget,
} from "@/components/chat/chat-ui-tools";
import {
  consumePlaybookSaveToolCalls,
  consumeSkillBuildToolCalls,
  consumeSkillSaveToolCalls,
  getAwaitedAssistantMessageId,
  getChatAssistantTurnError,
  getChatWorkAwaitedAtOpen,
  getCurrentApprovalPendingMessageId,
  isChatClientRequestActive,
  isNonPersistentGrantChatToolName,
  isSuggestChangesApplyOutput,
  openHarnessApprovalRequestIds,
  openSendWaitOf,
  projectCanonicalChatUIMessages,
  questionAnsweredBySend,
  sanitizeRunningToolCalls,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/components/chat/chat-ui-tools";
import {
  ANSWER_AGAIN_UNSENT_KEYS,
  answerAgainRefusalKey,
  isChatTurnGenerating,
} from "@/components/chat/chat-user-actions";
import {
  beginCreateDocumentDraftPersistence,
  completeCreateDocumentDraft,
  endCreateDocumentDraftPersistence,
  getBoundCreateDocumentDraftChatThreadId,
  getCreateDocumentDraftPersistence,
  prepareCreateDocumentDraft as prepareCreateDocumentDraftBuffer,
  settleCreateDocumentDraftWithRetry,
} from "@/components/chat/create-document-draft-runtime";
import {
  buildCreateDocumentDraftPayload,
  CREATE_DOCUMENT_DRAFT_VIEW,
  type CreateDocumentDraft,
  createDocumentDraftTabId,
  findReadyCreateDocumentDraftMessageId,
  isCreateDocumentDraftPayload,
  isCreateDocumentDraftSettlementActive,
  isSameCreateDocumentDraftPayload,
  replaceReadyCreateDocumentDraftOutput,
  selectCreateDocumentDrafts,
  selectSettleableCreateDocumentDrafts,
  selectTerminalCreateDocumentDraftIds,
  setCreateDocumentDraftPayloadStatus,
  terminalizeUnsettledCreateDocumentDraft,
} from "@/components/chat/create-document-draft.logic";
import { openEntityInInspector } from "@/components/chat/entity-open";
import { pendingLocalRunApprovalIds } from "@/components/chat/local-run-request.logic";
import type { CreateDocumentDestination } from "@/components/chat/needs-matter-card";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import type {
  UserMessageEdit,
  UserMessageEditOutcome,
} from "@/components/chat/user-message-edit.logic";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import type { DraftLetterhead } from "@/components/letterhead/draft-letterhead";
import { draftNoticeKey } from "@/features/chat/draft-notice";
import { queryView } from "@/lib/query-view.logic";
import "@/components/chat/create-document-draft-inspector";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { plainTextOfChatHtml } from "@/components/chat/chat-draft-text";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { entityReferenceHref } from "@/components/references/reference.logic";
import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  type ChatSendDestination,
  chatSendDestination,
  type ChatThreadSendRead,
  questionReplyNotice,
  type QuestionReplyRefusal,
  routeMessage,
  THREAD_MESSAGE,
} from "@/features/chat/chat-question-reply";
import {
  type ChatQueue,
  type ChatQueueItem,
  chatQueueOptions,
  type ChatQueueView,
  enqueueAndCacheChatMessage,
  enqueueChatMessage,
  moveQueuedChatMessage,
  pauseChatQueue,
  type QueueRemoval,
  readQueuedChatMessage,
  removeQueuedChatMessage,
  resumeChatQueue,
  sendQueuedChatMessageNow,
  updateCachedChatQueue,
} from "@/features/chat/chat-queue";
import {
  CHAT_STEER_REFUSAL_MESSAGES,
  type ChatSteerRefusal,
  composerDraftOfParts,
  isQueueInsteadRefusal,
  messagePartsOf,
  queuedSendNow,
  queuedSteerOf,
  queueMoveTarget,
  rawMessageText,
  snapshotChatRequestOptions,
  steerableMessageText,
  withQueuedMessageMoved,
  withQueuedMessageRemoved,
} from "@/features/chat/chat-queue.logic";
import {
  type ChatRuntime,
  type ChatSendMessageOptions,
  type ChatSteerOutcome,
  type ChatUserMessageInput,
  hasChatErrorCode,
  queuedChatSendOf,
  sendThreadChatMessageUntilAccepted,
} from "@/features/chat/chat-runtime";
import {
  currentChatRuntime,
  type HeldChatRuntime,
  settleRouteHandoff,
  showLocalChatMessages,
  showOlderChatMessages,
  showReadChatMessages,
  showSavedChatMessages,
  showStoredChatThread,
  useHeldChatSnapshot,
} from "@/features/chat/chat-runtime-registry";
import { notifyChatNotSent } from "@/features/chat/chat-send-notice";
import type { ChatSendRefusalAction } from "@/features/chat/chat-send-notice";
import { markChatStartedHere } from "@/features/chat/chat-started-here";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  chatToolGrantsOptions,
  confirmStoredChatToolGrant,
  projectChatToolGrants,
  storeChatToolGrant,
} from "@/features/chat/chat-tool-grants";
import { LazyChatTableChart } from "@/features/chat/components/lazy-chat-table-chart";
import {
  answerAskUserAgain,
  replaceUserMessage,
} from "@/features/chat/hooks/edit-user-message";
import {
  invalidateCreatedDocumentQueries,
  promoteCreateDocumentDraftInspectorTab,
  resetFailedCreateDocumentDraftInspectorTab,
  resolveBoundCreateDocumentDraftChatThreadId,
  setCreateDocumentDraftInspectorTabStatus,
} from "@/features/chat/hooks/use-chat-session-created-document.logic";
import { reconcileDocumentDeletionToolCalls } from "@/features/chat/hooks/use-chat-session-document-deletion.logic";
import {
  followReconciledPlaybookSave,
  playbookPaneReaction,
  playbookPaneState,
  reconcilePlaybookSaveToolCalls,
} from "@/features/chat/hooks/use-chat-session-playbook-save.logic";
import type { PlaybookPaneMode } from "@/features/chat/hooks/use-chat-session-playbook-save.logic";
import { reconcileReaderAnnotationWriteToolCalls } from "@/features/chat/hooks/use-chat-session-reader-annotation-write.logic";
import {
  invalidateReplacedDocuments,
  openDocumentEntityId,
} from "@/features/chat/hooks/use-chat-session-replaced-document.logic";
import {
  fetchChatMessage,
  fetchOlderMessages,
  invalidateChatThreadAcrossScopes,
  nextChatThreadTick,
} from "@/features/chat/queries";
import { useThreadSavedSkillStore } from "@/features/chat/thread-saved-skill-store";
import { getChatTurnPhase } from "@/features/chat/turn-notifications.logic";
import { useChatTurnNotifications } from "@/features/chat/use-chat-turn-notifications";
import { getAnalytics } from "@/lib/analytics/provider";
import type { ChatTimingSurface } from "@/lib/analytics/types";
import { api, chatConnectorReceipt } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import type {
  ChatEditApplyMode,
  DocxEditRepresentation,
} from "@/lib/chat-edit-mode";
import { chatThreadRoute, getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import {
  APIError,
  internalToolErrorMessage,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fileOptions } from "@/lib/files/queries";
import { prepareDownload } from "@/lib/files/word-download";
import {
  isPlaybookDraftViewPayload,
  PLAYBOOK_DRAFT_VIEW,
  playbookDraftTabId,
} from "@/lib/knowledge/playbook-draft-view";
import { knowledgeKeys, playbookDetailOptions } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type { PropertyId } from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import { createUuid } from "@/lib/uuid";
import {
  workspacesKeys,
  workspacesNavigationOptions,
} from "@/lib/workspaces/queries";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import {
  type CurrentWorkspaceDocument,
  getCurrentWorkspaceDocument,
} from "@/lib/workspaces/use-workspace-view-params";

type CreateDocumentInput = ChatUITools["create-document"]["input"];
type CreateDocumentOutput = ChatUITools["create-document"]["output"];
type CreateDocumentSuccess = Extract<CreateDocumentOutput, { success: true }>;
type CreateDocumentMatterSuccess = Extract<
  CreateDocumentSuccess,
  { entityId: string }
>;

type UseChatSessionOptions = {
  exceptionScope: HandlerExceptionScope;
  /**
   * A refused send's way out, beside its notice: a shared chat's co-worker
   * offered "Continue in my own chat" when the send would bring in a matter
   * someone in the chat cannot open.
   */
  sendRefusalAction?: ChatSendRefusalAction | undefined;
  seat?: ChatThreadSeat;
  /**
   * In a shared chat, whether the turn a message belongs to is the member's
   * own to answer; every turn of any other chat is. Keep it stable.
   */
  actsOnTurnOf?: ((messageId: string) => boolean) | undefined;
  /**
   * The runtime the page acquired this render. Held, not used: what the page
   * shows is read through `useHeldChatSnapshot`, and every action reaches the
   * runtime through `liveChat()` when it acts (`HeldChatRuntime`).
   */
  chat: HeldChatRuntime;
  conversationId: string;
  getDocxEditRepresentation?:
    (() => DocxEditRepresentation | undefined) | undefined;
  getEditApplyMode?: (() => ChatEditApplyMode) | undefined;
  /** The matters the surface shows; `undefined` where it shows none. */
  getContextMatterIds: (() => readonly string[]) | undefined;
  /**
   * Whether a new chat's matters wait with its draft (`useDraftMatters`) from
   * its first message until the server has them: of a refused message it
   * stores no chat to read them from. A surface that keeps its matters itself
   * leaves it out.
   */
  holdsDraftMatters?: boolean | undefined;
  getSendMode?: (() => ChatSendMode) | undefined;
  /** Cursor for the first older page, seeded from the thread fetch. */
  initialOlderCursor: string | null;
  /**
   * Invoked once, at the moment `error` transitions from unset (or from a
   * different error) into a new error — never again for the same error
   * instance on subsequent renders. `error` never arrives pre-set from a
   * cache/hydration path (a freshly seeded or re-seeded runtime always
   * starts with `error: undefined`), so there is no mount case to cover
   * here — only the live transition matters.
   */
  onError?: ((error: Error) => void) | undefined;
  /** Whether a playbook this thread saves opens beside it by itself. */
  playbookPane: PlaybookPaneMode;
  /**
   * Asked before every turn the session starts from what the thread already
   * holds: an answer again, a paused turn's next step, a changed answer, an
   * edited message. A message the page prepares asks before its uploads, and
   * the page does.
   */
  sendGate: Pick<ChatSendGate, "awaitPlace">;
  /** Whether the server stores the thread, as its last read said. */
  threadExists: boolean;
  threadRef: ChatThreadRef;
  /** Where the conversation is shown; every send is timed under it. */
  timingSurface: ChatTimingSurface;
  workspaceId?: string | undefined;
};

export type ResendLatestMessageOptions = {
  messageId?: string | undefined;
  sendMode?: ChatSendMode | undefined;
};

const EMPTY_CONTEXT_MATTER_IDS: readonly string[] = [];

type PreparedCreateDocumentDraft = {
  buffer: ArrayBuffer;
  fileName: string;
};

type OpenCreateDocumentDraftOptions = {
  draft: CreateDocumentDraft;
  mode: "automatic" | "explicit";
};

type FollowPlaybookSaveOptions = {
  saved: PlaybookSaveTarget;
  /** The thread pane that was current when the save was reconciled. */
  paneTabId: string;
};

const prepareCreateDocumentDraft = async (
  toolCallId: string,
  input: CreateDocumentInput,
  letterhead: DraftLetterhead,
): Promise<PreparedCreateDocumentDraft | null> => {
  const fileName = buildCreateDocumentDownloadFileName(input.name);
  const prepared = await prepareCreateDocumentDraftBuffer({
    toolCallId,
    compileFallback: async () => {
      const { compileCreateDocumentSourceToDocx } =
        await import("@/components/chat/create-document-compiler");
      const compiled = await compileCreateDocumentSourceToDocx(input.source, {
        titleFallback: input.name,
      });
      return compiled.status === "ok" ? compiled.buffer : null;
    },
  });
  switch (prepared.status) {
    case "failed":
      getAnalytics().captureError(prepared.error, {
        fingerprintKey: "prepareCreateDocumentDraft:failure",
        scope: {
          type: "handler",
          handlerId: "prepareCreateDocumentDraft:failure",
        },
      });
      return null;
    case "ready": {
      if (letterhead === null) {
        return { buffer: prepared.buffer, fileName };
      }
      const authored = await letterhead(prepared.buffer);
      if (Result.isError(authored)) {
        const { error } = authored;
        throw error;
      }
      return { buffer: authored.value, fileName };
    }
    case "unavailable":
      return null;
    default:
      prepared satisfies never;
      return panic(`Unhandled prepared: ${String(prepared)}`);
  }
};

type UploadDocumentDraftOptions = {
  draft: PreparedCreateDocumentDraft;
  draftChatThreadId: string | null;
  draftMessageId: string;
  matterId: string;
  propertyId: PropertyId;
  threadRef: ChatThreadRef;
  toolCallId: string;
};

const uploadDocumentDraft = async ({
  draft,
  draftChatThreadId,
  draftMessageId,
  matterId,
  propertyId,
  threadRef,
  toolCallId,
}: UploadDocumentDraftOptions) => {
  const file = new File([new Uint8Array(draft.buffer)], draft.fileName, {
    type: DOCX_MIME_TYPE,
  });
  const contentSha256Hex = await sha256Hex(draft.buffer);
  const entitiesApi = api.entities({
    workspaceId: toSafeId<"workspace">(matterId),
  });

  const response = await entitiesApi["upload-generated-document"].post({
    file,
    contentSha256Hex,
    messageId: toSafeId<"chatMessage">(draftMessageId),
    name: draft.fileName,
    propertyId,
    ...(draftChatThreadId === null
      ? {}
      : {
          draftChatThreadId: toSafeId<"chatThread">(draftChatThreadId),
        }),
    threadId: toSafeId<"chatThread">(threadRef.threadId),
    ...(threadRef.scope === "workspace"
      ? {
          threadWorkspaceId: toSafeId<"workspace">(threadRef.workspaceId),
        }
      : {}),
    toolCallId,
  });
  if (response.error) {
    throw toAPIError(response.error);
  }
  const created = response.data;
  const fileName = created.fileName;
  const href = entityReferenceHref({
    entityId: created.entityId,
    matterId,
  });
  return {
    success: true,
    fileName,
    entityId: created.entityId,
    fieldId: created.fieldId,
    workspaceId: matterId,
    entityRef: created.entityId,
    matterRef: matterId,
    href,
    mention: `[${fileName}](${href})`,
  } satisfies CreateDocumentMatterSuccess;
};

const downloadCreateDocumentDraft = async (
  toolCallId: string,
  input: CreateDocumentInput,
  letterhead: DraftLetterhead,
) =>
  Result.tryPromise(async () => {
    const offer = prepareDownload({ kind: "chat", id: toolCallId });
    const draft = await prepareCreateDocumentDraft(
      toolCallId,
      input,
      letterhead,
    );
    if (draft === null) {
      return { status: "invalid-source" } as const;
    }
    if (
      !(await offer(
        new Blob([new Uint8Array(draft.buffer)], { type: DOCX_MIME_TYPE }),
        draft.fileName,
      ))
    ) {
      return { status: "cancelled" } as const;
    }
    return { status: "downloaded", fileName: draft.fileName } as const;
  });

const openCreatedDocumentInInspector = async (
  output: CreateDocumentMatterSuccess,
  documentOnScreen: CurrentWorkspaceDocument,
) => {
  await openEntityInInspector({
    documentOnScreen,
    entityId: output.entityId,
    label: output.fileName,
    workspaceId: output.workspaceId,
  });
  const tab = useInspectorTabsStore
    .getState()
    .tabs.find(
      (candidate) =>
        candidate.type === "pdf" && candidate.entityId === output.entityId,
    );
  if (tab) {
    useInspectorCommandStore.getState().requestDocxEdit(tab.id);
  }
};

const EMPTY_CHAT_QUEUE: ChatQueue = { hold: null, items: [] };

const actsOnEveryTurn = () => true;

/** Whether a turn may start from the thread its member saw, and where it then
 *  runs, or why not: `asked` is a second ask while the first one still waits. */
type SendPermission = ChatSendPlace | { type: "asked" | "moved_on" };

/** The thread's last message as shown. An accepted edit of an answer keeps
 *  its id and raises its revision; one that has just ended here carries no
 *  revision yet, and is the original. */
const latestMessage = (chat: ChatRuntime) => {
  const latest = projectCanonicalChatUIMessages(chat.getSnapshot().messages).at(
    -1,
  );
  return { id: latest?.id, revision: latest?.revision ?? 0 };
};

export const useChatSession = ({
  exceptionScope: { handlerId: exceptionHandlerId },
  chat,
  conversationId,
  getDocxEditRepresentation,
  getContextMatterIds,
  holdsDraftMatters = false,
  getEditApplyMode,
  getSendMode,
  initialOlderCursor,
  onError,
  playbookPane,
  sendGate,
  threadExists,
  threadRef,
  timingSurface,
  workspaceId,
  sendRefusalAction,
  seat = { type: "owner" },
  actsOnTurnOf = actsOnEveryTurn,
}: UseChatSessionOptions) => {
  const t = useTranslations();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const queryClient = useQueryClient();
  const router = useRouter();
  const chatToolGrantsQuery = useQuery(
    chatToolGrantsOptions({
      activeOrganizationId: organizationId,
      threadId: conversationId,
      userId,
    }),
  );
  const chatToolGrantsView = queryView(chatToolGrantsQuery);
  useQueryViewError(chatToolGrantsView, "useChatSession:query");
  const storedChatToolGrants =
    chatToolGrantsView.type === "items"
      ? chatToolGrantsView.items.grants
      : undefined;
  const {
    always: alwaysApprovedTools,
    conversation: conversationApprovedTools,
  } = useMemo(
    () => projectChatToolGrants(storedChatToolGrants),
    [storedChatToolGrants],
  );

  const snapshot = useHeldChatSnapshot(chat);
  // Every action reaches the runtime through this, when it acts: it can run
  // after the render it began in (the page awaits the AI's availability, a
  // model being picked, the draft or a write first), and a thread read landing
  // meanwhile may rebuild this idle runtime. Each acts on the runtime the page
  // shows when it runs, never on the one that render held.
  const liveChat = useCallback(() => currentChatRuntime(chat), [chat]);
  // What the thread already waits on when this page opens it: it resumes only
  // once the user acts. Read per page open, not per runtime, because the
  // registry keeps a waiting thread's runtime across a reopen.
  const workAwaitedAtOpen = useMemo(
    () => getChatWorkAwaitedAtOpen(liveChat().getSnapshot().messages),
    [liveChat],
  );
  const {
    error: runtimeError,
    isLoading: clientLoading,
    sessionGenerating,
    reconnecting,
    status,
    stop: stopState,
    turnAbandoned,
    computerWait,
    turnSteering,
    turnSentAt,
    turnsStarted,
  } = snapshot;
  const notifyError = useLatestCallback((nextError: Error) => {
    onError?.(nextError);
  });
  // Latch for the error-transition effect below: `undefined` means "no
  // error has been notified yet" for the current error-free stretch.
  const lastHandledErrorRef = useRef<Error | undefined>(undefined);
  const messages = useMemo(
    () => projectCanonicalChatUIMessages(snapshot.messages),
    [snapshot.messages],
  );
  const authoritativeTurnError = useMemo(
    () => getChatAssistantTurnError(messages.at(-1) ?? null),
    [messages],
  );
  const error = runtimeError ?? authoritativeTurnError;
  const openedCreateDocumentDraftIdsRef = useRef(new Set<string>());
  const openCreateDocumentDraft = useCallback(
    ({ draft, mode }: OpenCreateDocumentDraftOptions) => {
      const inspector = useInspectorTabsStore.getState();
      const id = createDocumentDraftTabId(draft.toolCallId);
      const label = draft.name
        ? buildCreateDocumentDownloadFileName(draft.name)
        : t("chat.createDocument.headerStreaming");
      const existing = inspector.tabs.find((tab) => tab.id === id);
      const basePayload = buildCreateDocumentDraftPayload({
        draft,
        existingPayload:
          existing?.type === "view" &&
          existing.viewType === CREATE_DOCUMENT_DRAFT_VIEW
            ? existing.payload
            : undefined,
        originChatThreadId: threadRef.threadId,
        ...(threadRef.scope === "workspace"
          ? { workspaceId: threadRef.workspaceId }
          : {}),
      });
      const persistence = getCreateDocumentDraftPersistence(draft.toolCallId);
      const payload =
        persistence.status === "saving"
          ? setCreateDocumentDraftPayloadStatus({
              payload: basePayload,
              status: "saving",
            })
          : basePayload;
      for (const tab of inspector.tabs) {
        if (
          tab.id !== id &&
          tab.type === "view" &&
          tab.viewType === CREATE_DOCUMENT_DRAFT_VIEW &&
          isCreateDocumentDraftPayload(tab.payload) &&
          tab.payload.originChatThreadId === threadRef.threadId
        ) {
          inspector.closeTab(tab.id);
        }
      }
      const openDraftView = () => {
        openedCreateDocumentDraftIdsRef.current.add(id);
        if (payload.chatThreadBinding === "unbound") {
          // The draft names its chat, and most have none yet. One the server
          // holds shows it in the read that opens the chat.
          markChatStartedHere(payload.chatThreadId);
        }
        inspector.openView({
          type: CREATE_DOCUMENT_DRAFT_VIEW,
          id,
          label,
          payload,
        });
      };
      if (mode === "explicit") {
        openDraftView();
        return;
      }
      if (existing !== undefined) {
        if (
          existing.type === "view" &&
          existing.viewType === CREATE_DOCUMENT_DRAFT_VIEW &&
          existing.label === label &&
          isSameCreateDocumentDraftPayload(existing.payload, payload)
        ) {
          return;
        }
        inspector.updateView({ id, label, payload });
        return;
      }
      if (openedCreateDocumentDraftIdsRef.current.has(id)) {
        return;
      }
      openDraftView();
    },
    [t, threadRef],
  );
  useExternalSyncEffect(() => {
    const draft = selectCreateDocumentDrafts(messages).at(-1);
    if (draft === undefined) {
      return;
    }
    openCreateDocumentDraft({ draft, mode: "automatic" });
  }, [messages, openCreateDocumentDraft]);
  useExternalSyncEffect(() => {
    const failedDraftIds = new Set(
      selectTerminalCreateDocumentDraftIds(messages),
    );
    if (failedDraftIds.size === 0) {
      return;
    }
    const inspector = useInspectorTabsStore.getState();
    for (const tab of inspector.tabs) {
      if (
        tab.type !== "view" ||
        tab.viewType !== CREATE_DOCUMENT_DRAFT_VIEW ||
        !isCreateDocumentDraftPayload(tab.payload) ||
        tab.payload.originChatThreadId !== threadRef.threadId ||
        !failedDraftIds.has(tab.payload.toolCallId)
      ) {
        continue;
      }
      inspector.closeTab(tab.id);
    }
  }, [messages, threadRef.threadId]);
  const handleOpenCreateDocumentDraft = useCallback(
    (toolCallId: string) => {
      const draft = selectCreateDocumentDrafts(messages).find(
        (candidate) => candidate.toolCallId === toolCallId,
      );
      if (draft !== undefined) {
        openCreateDocumentDraft({ draft, mode: "explicit" });
      }
    },
    [messages, openCreateDocumentDraft],
  );
  const settlingCreateDocumentDraftIdsRef = useRef(new Set<string>());
  const addToolResult = useCallback<ChatRuntime["addToolResult"]>(
    async (result, options) => {
      await liveChat().addToolResult(result, options);
    },
    [liveChat],
  );
  useExternalSyncEffect(() => {
    // TanStack can accept a client tool result while the parent stream is
    // active without issuing its continuation after that stream settles.
    // Wait for the runtime's status transition so the result and resume stay
    // one atomic client operation.
    for (const draft of selectSettleableCreateDocumentDrafts(
      messages,
      status,
    )) {
      if (
        settlingCreateDocumentDraftIdsRef.current.has(draft.toolCallId) ||
        !draft.source.trim()
      ) {
        continue;
      }
      settlingCreateDocumentDraftIdsRef.current.add(draft.toolCallId);
      detached(
        (async () => {
          const settleResult = await settleCreateDocumentDraftWithRetry({
            isActive: () =>
              isCreateDocumentDraftSettlementActive(
                liveChat().getSnapshot().messages,
                draft.toolCallId,
              ),
            settle: async () => {
              const { compileCreateDocumentSourceToDocument } =
                await import("@/components/chat/create-document-compiler");
              const compiled = compileCreateDocumentSourceToDocument(
                draft.source,
                { titleFallback: draft.name || "Draft" },
              );
              // The compiler's report travels with the result so the model
              // can check what it produced (see the tool's RESULT REPORT
              // guidance); the user-facing failure copy stays in `message`.
              const output: CreateDocumentOutput =
                compiled.status === "ok"
                  ? {
                      success: true,
                      destination: "draft",
                      fileName: buildCreateDocumentDownloadFileName(draft.name),
                      fixes: compiled.fixes,
                      warnings: compiled.warnings,
                    }
                  : {
                      success: false,
                      message: t("chat.createDocument.failedHeader"),
                      errors: compiled.errors,
                    };
              await addToolResult({
                tool: "create-document",
                toolCallId: draft.toolCallId,
                output,
              });
            },
            wait: async () => {
              await sleep(250);
            },
          });
          if (settleResult.status === "failed") {
            settlingCreateDocumentDraftIdsRef.current.delete(draft.toolCallId);
            getAnalytics().captureError(settleResult.error, {
              fingerprintKey: "useChatSession:failure",
              scope: { type: "handler", handlerId: exceptionHandlerId },
            });
            showLocalChatMessages(liveChat(), (shown) =>
              terminalizeUnsettledCreateDocumentDraft(shown, draft.toolCallId),
            );
            notifyUserError(
              settleResult.error,
              t("chat.createDocument.failedHeader"),
            );
          }
        })(),
        "use-chat-session.settle-create-document-draft-with-retry",
      );
    }
  }, [addToolResult, liveChat, messages, status, t, exceptionHandlerId]);
  const stop = useCallback(() => {
    liveChat().stop();
  }, [liveChat]);
  // Leaving lets go of the runtime this render held, never a later one.
  const leave = chat.leave;

  // Load-older paging. `olderCursor` seeds from the thread fetch and advances
  // with each older page. Re-seed whenever a fresh runtime is hydrated — both
  // on thread switch and on a same-thread refetch (sending a message
  // invalidates the thread query, which rebuilds the runtime from the newest
  // page plus a new initial cursor). Keying on conversationId alone would
  // leave the cursor stale after such a refetch, hiding "load earlier" or
  // paging from a stale boundary. `isLoadingOlder` gates the
  // IntersectionObserver trigger and shows the top spinner.
  const [olderCursor, setOlderCursor] = useState(initialOlderCursor);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  // Set after a failed older-page fetch: the cursor is kept for retry, but the
  // auto-trigger is suppressed (see ChatThreadMessages) so a still-visible
  // sentinel cannot loop the request. Cleared on a manual retry or a re-seed.
  const [loadOlderError, setLoadOlderError] = useState(false);
  // Who wrote each older page loaded since the last seed, oldest first: the
  // thread read says so of its newest page alone.
  const [olderPages, setOlderPages] = useState<ThreadPageAuthorship[]>([]);
  const [seededChat, setSeededChat] = useState(chat);
  // The runtime an older page is loading for. Once the registry replaced that
  // runtime, only the re-seed clears it: a load before then would put a stale
  // page on the new one.
  const olderLoadRef = useRef<ReturnType<typeof liveChat> | null>(null);
  const olderCursorRef = useRef(olderCursor);
  const historicalPlaybookSaveToolCallIdsRef = useRef(new Set<string>());
  // Render-current runtime identity for the stale-response guard below. A fresh
  // runtime means the thread was rehydrated — a thread switch OR a same-thread
  // refetch (sending a message rebuilds the runtime from a newer first page) —
  // so an in-flight older request must be discarded. A thread-id guard would
  // miss the same-thread case. Written during render (not a passive effect) so
  // a response resolving in the commit→effect window is still caught.
  const seededChatRef = useRef(chat);
  if (seededChat !== chat) {
    setSeededChat(chat);
    setOlderPages([]);
    setOlderCursor(initialOlderCursor);
    setIsLoadingOlder(false);
    setLoadOlderError(false);
    // oxlint-disable-next-line react/refs -- deliberate render-time ref write: mirrors the re-seed synchronously so an older-page response resolving in the commit→effect window is discarded by the stale-response guard
    olderCursorRef.current = initialOlderCursor;
    // oxlint-disable-next-line react/refs -- deliberate render-time ref write: see above, closes the commit→effect race window for the stale-response guard
    olderLoadRef.current = null;
    // oxlint-disable-next-line react/refs -- deliberate render-time ref write: render-current runtime identity for the stale-response guard in loadOlder
    seededChatRef.current = chat;
  }

  const refreshAnswers = useCallback(
    async (messageId: string) => {
      const requestedChat = chat;
      const runtime = liveChat();
      // Taken before the answer is read: a thread read that set out earlier
      // may hold the answer as it was before its edit.
      const readAt = nextChatThreadTick();
      const [refreshed] = await Promise.all([
        fetchChatMessage({ threadId: threadRef.threadId, messageId }),
        invalidateChatThreadAcrossScopes({
          queryClient,
          threadId: threadRef.threadId,
        }),
      ]);
      if (seededChatRef.current === requestedChat && liveChat() === runtime) {
        showReadChatMessages(
          runtime,
          runtime
            .getSnapshot()
            .messages.map((message) =>
              message.id === refreshed.id &&
              (message.revision === undefined ||
                message.revision <= refreshed.revision)
                ? refreshed
                : message,
            ),
          readAt,
        );
      }
    },
    [chat, liveChat, queryClient, threadRef],
  );

  const loadOlder = useCallback(async () => {
    const before = olderCursorRef.current;
    if (before === null || olderLoadRef.current !== null) {
      return;
    }
    const requestedChat = seededChatRef.current;
    const requestedRuntime = liveChat();
    olderLoadRef.current = requestedRuntime;
    setIsLoadingOlder(true);
    setLoadOlderError(false);

    const result = await Result.tryPromise(
      async () => await fetchOlderMessages({ key: threadRef, before }),
    );

    // Discard a response that resolved after the runtime was rehydrated
    // (thread switch OR same-thread refetch): the re-seed already reset paging
    // for the new page, so applying this would corrupt its cursor and prepend
    // a stale page (skipping the boundary message).
    if (
      seededChatRef.current !== requestedChat ||
      liveChat() !== requestedRuntime
    ) {
      return;
    }

    olderLoadRef.current = null;
    setIsLoadingOlder(false);

    if (Result.isError(result)) {
      // `fetchOlderMessages` already throws a converted APIError; capture it
      // for telemetry and surface a toast so the user knows the older history
      // failed to load. Keep the cursor but flag the error so auto-loading
      // pauses (the manual button retries) instead of looping the request.
      getAnalytics().captureError(result.error, {
        fingerprintKey: "useChatSession:failure-2",
        scope: { type: "handler", handlerId: exceptionHandlerId },
      });
      setLoadOlderError(true);
      notifyUserError(result.error, t("chat.loadEarlierMessagesError"));
      return;
    }

    const older = result.value;
    const current = requestedRuntime.getSnapshot().messages;
    const existingIds = new Set(current.map((message) => message.id));
    // Older pages are historical by definition — they can never contain
    // the live turn — so rewriting their dead running tool-call parts is
    // unconditionally safe. `current` is NOT sanitized: its tail may be a
    // live streaming turn.
    const prepend = sanitizeRunningToolCalls({
      activeTurnId: null,
      messages: older.messages,
    }).filter((message) => !existingIds.has(message.id));
    if (prepend.length > 0) {
      // Record provenance before publishing the page to the live runtime.
      // Reconciliation still refreshes caches for these saves.
      consumePlaybookSaveToolCalls({
        handledToolCallIds: historicalPlaybookSaveToolCallIdsRef.current,
        messages: prepend,
      });
      showOlderChatMessages(requestedRuntime, prepend);
    }
    const page = {
      authorship: older.authorship,
      messageIds: older.messages.map((message) => message.id),
    };
    setOlderPages((known) => [page, ...known]);
    olderCursorRef.current = older.olderCursor;
    setOlderCursor(older.olderCursor);
  }, [liveChat, t, threadRef, exceptionHandlerId]);

  // The chat's queue is the server's: it sends the first message as the
  // member once the turn has ended and nothing holds it. Read for a thread
  // the server stores, also one without messages (its first one may wait
  // here), and again on every queue change and every turn's start or end (the
  // user stream).
  const queueThread = useMemo(
    () => ({
      activeOrganizationId: organizationId,
      threadId: threadRef.threadId,
      userId,
    }),
    [organizationId, threadRef.threadId, userId],
  );
  const readsQueue =
    canSendInThread(seat) && (threadExists || messages.length > 0);
  const chatQueueView = queryView(
    useQuery({
      ...chatQueueOptions(queueThread),
      enabled: readsQueue,
    }),
  );
  useQueryViewError(chatQueueView, "useChatSession:queue");
  const chatQueue: ChatQueue =
    readsQueue && chatQueueView.type === "items"
      ? chatQueueView.items
      : EMPTY_CHAT_QUEUE;
  /** Whether the chat holds a message that was sent: something to read, name
   *  the chat after or learn from. */
  const hasSentMessages = messages.length > 0;
  /** Whether the chat was begun: a message was sent, or still waits in the
   *  queue. */
  const hasSentOrQueuedMessages = hasSentMessages || chatQueue.items.length > 0;
  /** The queue as last read, for decisions made in event handlers. */
  const readQueue = useCallback(
    (): ChatQueue =>
      queryClient.getQueryData(chatQueueOptions(queueThread).queryKey) ??
      EMPTY_CHAT_QUEUE,
    [queryClient, queueThread],
  );
  const refreshQueue = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: chatQueueOptions(queueThread).queryKey,
    });
  }, [queryClient, queueThread]);
  /**
   * Read the queue now, also before the page has seen the thread stored. The
   * member is told when that fails: a message of theirs may wait unseen.
   */
  const readQueueAgain = useCallback(async () => {
    const read = await Result.tryPromise(
      async () =>
        await readUnlessOffline(
          async () =>
            await queryClient.query({
              ...chatQueueOptions(queueThread),
              staleTime: 0,
            }),
        ),
    );
    if (Result.isError(read)) {
      notifyUserError(read.error, t("common.loadFailed"));
    }
  }, [queryClient, queueThread, t]);
  const draftManager = useOptionalChatEditorManager();
  /** Queued messages this page removed (or handed to a turn): their leaving
   *  the queue is no turn the server started. */
  const removedHereRef = useRef(new Set<string>());
  /**
   * After a steer the turn took: the server removed the message at the
   * revision the turn was handed. One edited since stays queued, and when the
   * server later sends it, that is a turn this page did not start.
   */
  const settleSteeredHandOff = useCallback(
    async (id: string) => {
      await refreshQueue();
      if (readQueue().items.some((queued) => queued.id === id)) {
        removedHereRef.current.delete(id);
      }
    },
    [readQueue, refreshQueue],
  );
  /** Remove queued message `id` at the `revision` this page read: one
   *  edited since stays queued (the server refuses the removal). */
  const removeFromQueue = useCallback(
    async (id: string, removal: QueueRemoval) => {
      removedHereRef.current.add(id);
      const removed = await Result.tryPromise(
        async () =>
          await removeQueuedChatMessage({
            removal,
            messageId: id,
            threadId: threadRef.threadId,
          }),
      );
      // Not removed here after all: if it leaves the queue later, the
      // server sent it.
      if (Result.isError(removed) || removed.value === "unavailable") {
        removedHereRef.current.delete(id);
      }
      return readQueryResult(removed);
    },
    [threadRef.threadId],
  );

  const withRequestSnapshots = useCallback(
    (options?: ChatSendMessageOptions): ChatSendMessageOptions | undefined => {
      const sendMode = getSendMode?.();
      const editApplyMode = getEditApplyMode?.();
      const docxEditRepresentation =
        editApplyMode === undefined ? undefined : getDocxEditRepresentation?.();
      if (sendMode === undefined && editApplyMode === undefined) {
        return options;
      }
      return snapshotChatRequestOptions({
        docxEditRepresentation,
        editApplyMode,
        options,
        sendMode,
      });
    },
    [getDocxEditRepresentation, getEditApplyMode, getSendMode],
  );

  /** Whether a turn of the thread runs on this page now. */
  const turnRuns = useCallback((): boolean => {
    const runtime = liveChat().getSnapshot();
    const shown = projectCanonicalChatUIMessages(runtime.messages);
    return (
      runtime.isLoading ||
      isChatTurnGenerating({
        hasError:
          (runtime.error ?? getChatAssistantTurnError(shown.at(-1) ?? null)) !==
          undefined,
        messages: shown,
        requestActive:
          runtime.reconnecting || isChatClientRequestActive(runtime.status),
        sessionGenerating: runtime.sessionGenerating,
        stopStatus: runtime.stop.status,
      })
    );
  }, [liveChat]);

  /** What the thread is doing now, as the send routing reads it. */
  const readThreadSend = useCallback((): ChatThreadSendRead => {
    const openChat = liveChat();
    // A wait is read first: a card can show while the request that brought
    // it still ends, and a steer then has to decline it to reach the turn.
    const {
      localRunQuestion,
      messages: shown,
      turnSteering: steering,
    } = openChat.getSnapshot();
    const run = openChat.currentRun();
    const waiting = openSendWaitOf({
      actsOnTurnOf,
      localRunQuestion,
      messages: projectCanonicalChatUIMessages(shown),
    });
    if (waiting !== null) {
      return {
        state: { type: "waiting_on_member", steering, wait: waiting.wait },
        waiting,
        run,
      };
    }
    if (turnRuns()) {
      return { state: { type: "working", steering }, waiting, run };
    }
    // Messages queued ahead that nothing holds go first: the server is
    // about to send them, and refuses a new one that would jump them.
    const current = readQueue();
    return {
      state:
        current.items.length > 0 && current.hold === null
          ? { type: "working", steering: CHAT_TURN_STEERING.notSteerable }
          : { type: "idle" },
      waiting,
      run,
    };
  }, [actsOnTurnOf, liveChat, readQueue, turnRuns]);

  /**
   * Where a message the member sends now goes. Read synchronously, inside the
   * member's gesture and before anything the send waits for: it says whether
   * the message starts a turn, and which question it answers.
   */
  const sendDestinationOf = useCallback(
    (action: ChatMemberSendAction) =>
      chatSendDestination(readThreadSend(), action),
    [readThreadSend],
  );

  // The follow-up read can clear the runtime error while this composer
  // still holds the unsent draft. Keep its notice through that read.
  const noticeThread = getChatThreadKey(threadRef);
  const draftNotice = useChatDraftStore(
    (state) => state.noticesByThreadKey[noticeThread],
  );
  const notifySendRefused = useCallback(
    (
      refused: Error,
      undelivered?: ChatUndelivered,
      openChat?: () => void,
      source: "composer" | "action" = "composer",
    ) => {
      if (undelivered !== undefined) {
        const key = draftNoticeKey(refused, undelivered);
        if (key === "page") {
          return;
        }
        if (key && !openChat && source === "composer") {
          useChatDraftStore.getState().setDraftNotice(noticeThread, key);
          return;
        }
      }
      notifyChatNotSent({
        error: refused,
        openChat,
        refusalAction: sendRefusalAction,
        undelivered,
      });
    },
    [sendRefusalAction, noticeThread],
  );

  // A new chat's first message was sent before the page existed (the landing
  // page, `/new`, Ask AI); this page takes it from the runtime. Refused before
  // the server stored it, it goes back into this chat's composer, like any
  // send the server refused, or waits as the chat's draft when the member
  // left the page meanwhile.
  useExternalSyncEffect(() => {
    const handoff = chat.takeRouteHandoff();
    if (handoff === null) {
      return;
    }
    const threadKey = getChatThreadKey(threadRef);
    const { contextMatterIds } = handoff;
    // Held from the start: the member may leave before the server answers.
    if (holdsDraftMatters && contextMatterIds !== undefined) {
      useChatDraftStore
        .getState()
        .holdDraftMatters(threadKey, contextMatterIds);
    }
    detached(
      (async () => {
        const settled = await settleRouteHandoff(chat, handoff, {
          readQueue: readQueueAgain,
        });
        if (settled.type === "sent") {
          return;
        }
        notifySendRefused(
          settled.error,
          settled.undelivered,
          draftManager?.hasLiveComposer(threadRef) === false
            ? () =>
                detached(
                  router.navigate(
                    chatThreadRoute({
                      threadId: threadRef.threadId,
                      workspaceId:
                        threadRef.scope === "workspace"
                          ? threadRef.workspaceId
                          : undefined,
                    }),
                  ),
                  "use-chat-session.open-refused-chat",
                )
            : undefined,
        );
        draftManager?.returnMessageToThread(
          threadRef,
          composerDraftOfParts(messagePartsOf(handoff.message)),
        );
      })(),
      "use-chat-session.settle-route-handoff",
    );
  }, [
    chat,
    draftManager,
    notifySendRefused,
    holdsDraftMatters,
    readQueueAgain,
    router,
    threadRef,
  ]);

  /**
   * Queue `message` at the end of the chat's queue, as it would be sent now
   * (its mode and document preferences snapshotted). `kept` when the server
   * did not take it: the composer gets it back. `sent` carries the item as
   * the server stored it, which a steer hands to the turn as is
   * (`enqueueAndCacheChatMessage`).
   */
  const enqueueMessage = useCallback(
    async (
      message: ChatUserMessageInput,
      options?: ChatSendMessageOptions,
    ): Promise<
      typeof CHAT_SEND_KEPT | (typeof CHAT_SEND_SENT & { item: ChatQueueItem })
    > => {
      const send = queuedChatSendOf(
        liveChat(),
        message,
        withRequestSnapshots(options),
      );
      const queued = await Result.tryPromise(
        async () =>
          await enqueueAndCacheChatMessage({
            enqueue: async () =>
              await enqueueChatMessage(threadRef.threadId, send),
            queryClient,
            thread: queueThread,
          }),
      );
      if (Result.isError(queued)) {
        notifyUserError(queued.error, t("chat.sendError"));
        return CHAT_SEND_KEPT;
      }
      return { ...CHAT_SEND_SENT, item: queued.value };
    },
    [
      liveChat,
      queryClient,
      queueThread,
      t,
      threadRef.threadId,
      withRequestSnapshots,
    ],
  );

  /** Run a write on the queue, telling the member when it failed; the queue
   *  is read again either way. */
  const writeQueue = useCallback(
    async (write: () => Promise<unknown>): Promise<boolean> => {
      const written = await Result.tryPromise(write);
      if (Result.isError(written)) {
        notifyUserError(written.error, t("errors.actionFailed"));
      }
      await refreshQueue();
      return Result.isOk(written);
    },
    [refreshQueue, t],
  );

  // A steer that left the message queued says why; the queue shows it.
  const notifySteerRefused = useCallback(
    (reason: ChatSteerRefusal) => {
      stellaToast.add({
        title: t("chat.steerRefused.title"),
        description: t(CHAT_STEER_REFUSAL_MESSAGES[reason]),
        type: "info",
      });
    },
    [t],
  );

  /**
   * Hand queued message `id`, whole as `text`, to the turn running on the
   * member's computer. Taken, the server removes it from the queue at the
   * `revision` the turn was handed (one edited since stays queued); not
   * taken, it stays queued for the turn's end. Every steer from this page
   * goes through here, so a message is on screen, queued, from the moment
   * it is sent until the turn shows it as its own.
   */
  const steerQueuedMessage = useCallback(
    async ({
      id,
      revision,
      text,
    }: {
      id: string;
      revision: number;
      text: string;
    }): Promise<ChatSteerOutcome> => {
      removedHereRef.current.add(id);
      const outcome = await liveChat().steerLocalTurn({
        inputId: id,
        run: liveChat().currentRun(),
        source: { type: CHAT_LOCAL_RUN_STEER_SOURCE.queued, revision },
        text,
      });
      if (outcome.type === "steered") {
        await settleSteeredHandOff(id);
      } else {
        removedHereRef.current.delete(id);
      }
      return outcome;
    },
    [liveChat, settleSteeredHandOff],
  );

  /**
   * The edit forms of sent messages open on this page, and whether the page
   * paused the queue for them (`holdQueueForMessageEdit`). An edit drops
   * every later turn, so a new message waits until the edit was sent or
   * cancelled.
   */
  const editPauseRef = useRef<{ paused: boolean; sessions: Set<string> }>({
    paused: false,
    sessions: new Set(),
  });

  /** A message steered into a turn waiting on the member, handed to the
   *  turn once declining the wait lets it run again; it waits queued. */
  const steerOnResumeRef = useRef<{
    id: string;
    revision: number;
    text: string;
  } | null>(null);

  /** Says why the composer still holds a message sent to answer a question. */
  const notifyReplyKept = useCallback(
    (reason: QuestionReplyRefusal) => {
      const { description, title } = questionReplyNotice(reason);
      stellaToast.add({
        title: t(title),
        ...(description === undefined ? {} : { description: t(description) }),
        type: "info",
      });
    },
    [t],
  );

  /** A card's answer that may have arrived says so, as a typed one does. */
  const sayUnconfirmed = useCallback(
    (delivery: ChatAnswerDelivery): ChatAnswerDelivery => {
      if (delivery === "unknown") {
        notifyReplyKept("answer_unconfirmed");
      }
      return delivery;
    },
    [notifyReplyKept],
  );
  const answerLocalRunQuestion = useCallback<
    ChatRuntime["answerLocalRunQuestion"]
  >(
    async (interruptId, answers) =>
      sayUnconfirmed(
        await liveChat().answerLocalRunQuestion(interruptId, answers),
      ),
    [liveChat, sayUnconfirmed],
  );

  /**
   * Sends a message where the member sent it (`sendDestinationOf`): to the
   * question it answers, or into the thread as it is now.
   */
  const sendToDestination = useCallback(
    async (
      message: ChatUserMessageInput,
      destination: ChatSendDestination,
      options?: ChatSendMessageOptions,
      source: "composer" | "action" = "composer",
    ): Promise<ChatSendOutcome> => {
      if (editPauseRef.current.sessions.size > 0) {
        stellaToast.info(t("chat.queue.waitForEdit"));
        return CHAT_SEND_KEPT;
      }
      const html = rawMessageText(message, withRequestSnapshots(options));
      const words = html === null ? null : plainTextOfChatHtml(html);
      const route = await routeMessage({
        destination,
        message: html === null || words === null ? null : { html, words },
        readThread: readThreadSend,
        runtime: liveChat(),
      });
      if (route.type === "sent") {
        return CHAT_SEND_SENT;
      }
      if (route.type === "kept") {
        notifyReplyKept(route.reason);
        return CHAT_SEND_KEPT;
      }
      const { intent, state } = route;
      switch (intent) {
        case CHAT_SEND_INTENT.steer: {
          const text = steerableMessageText(
            message,
            withRequestSnapshots(options),
          );
          if (text === null) {
            // Files or anonymized: only ever a message of its own.
            const queued = await enqueueMessage(message, options);
            if (queued.kind === "sent") {
              notifySteerRefused("message_not_plain");
            }
            return queued;
          }
          // A run on the member's computer that waits only on approvals
          // beside its running turn takes the message now: what they ask is
          // declined below, and the turn never pauses to resume. The runtime
          // they are read from is the one that declines them: its turn runs,
          // so no thread read replaces it while the message is queued.
          const running = liveChat();
          const localApprovalIds = pendingLocalRunApprovalIds(
            running.getSnapshot().messages,
          );
          if (
            state.type === "waiting_on_member" &&
            localApprovalIds.length === 0
          ) {
            // The shown approval is declined, explicitly, as the member's
            // own Deny would, so the turn goes on and is handed the message
            // once it runs again. A question is never dismissed for it:
            // dismissing one stops the run's turn. Either way the message
            // waits queued until then.
            const queued = await enqueueMessage(message, options);
            // The runtime the page shows once the message is queued: the
            // approvals it holds are the ones it answers.
            const shown = liveChat();
            const approvalIds = openHarnessApprovalRequestIds(
              projectCanonicalChatUIMessages(shown.getSnapshot().messages),
            );
            // As queued just now: an edit before the turn resumes keeps it
            // queued rather than remove what the turn was not handed.
            if (queued.kind === "sent" && approvalIds.length > 0) {
              steerOnResumeRef.current = {
                id: queued.item.id,
                revision: queued.item.revision,
                text,
              };
              for (const approvalId of approvalIds) {
                detached(
                  shown.resolveToolApproval({
                    id: approvalId,
                    approved: false,
                  }),
                  "use-chat-session.decline-for-steer",
                );
              }
            }
            return queued;
          }
          // Queued first, so it shows at once and outlives a reload, then
          // handed to the running turn; one the turn does not take keeps
          // its place in the queue for the turn's end, so messages go in
          // the order they were sent.
          const queued = await enqueueMessage(message, options);
          if (queued.kind === "sent") {
            const { item } = queued;
            // A step the run waits on the member's approval for is declined,
            // explicitly, as the member's own Deny would: the message goes
            // to the run instead of that step. Only the steps it still waits
            // on once the message is queued: one answered meanwhile (on
            // another device) is not the run's to hear again.
            // The decision goes first: the run hears it, then the message.
            const declined = Promise.all(
              pendingLocalRunApprovalIds(running.getSnapshot().messages).map(
                async (requestId) =>
                  await running.resolveToolApproval({
                    id: requestId,
                    approved: false,
                  }),
              ),
            );
            detached(
              (async () => {
                await declined;
                // The message as this send queued it, never the cached
                // queue's read of it (`enqueueAndCacheChatMessage`).
                const outcome = await steerQueuedMessage({
                  id: item.id,
                  revision: item.revision,
                  text,
                });
                if (outcome.type === "refused") {
                  notifySteerRefused(outcome.reason);
                }
              })(),
              "use-chat-session.steer",
            );
          }
          return queued;
        }
        case CHAT_SEND_INTENT.queue:
          return await enqueueMessage(message, options);
        case CHAT_SEND_INTENT.start:
          break;
        default:
          intent satisfies never;
          return panic(`Unhandled send intent: ${String(intent)}`);
      }

      const sender = liveChat();
      const shownBefore = sender.getSnapshot().messages;
      const acceptance = await sendThreadChatMessageUntilAccepted(
        sender,
        message,
        { ...withRequestSnapshots(options), timingSurface },
      );
      if (acceptance.status === "accepted") {
        return CHAT_SEND_SENT;
      }
      if (acceptance.status === "queued") {
        // The queue first: the message is on screen throughout.
        await readQueueAgain();
        await showStoredChatThread(sender, shownBefore);
        return CHAT_SEND_SENT;
      }
      if (acceptance.status === "not_started") {
        // Nothing of it was shown or posted: the request the page was still
        // busy with goes first, and the queue sends this one after it.
        return await enqueueMessage(message, options);
      }
      // Refused: the page shows the thread as the server stores it. A message
      // the server stored (it took the turn before the request failed) stays
      // there with its turn; any other goes into the queue when a turn or the
      // queue was ahead of it, or back into the composer.
      await showStoredChatThread(sender, shownBefore);
      if (
        sender.getSnapshot().messages.some((shown) => shown.id === message.id)
      ) {
        return CHAT_SEND_SENT;
      }
      if (isQueueInsteadRefusal(acceptance)) {
        return await enqueueMessage(message, options);
      }
      notifySendRefused(
        acceptance.error,
        acceptance.undelivered,
        undefined,
        source,
      );
      return CHAT_SEND_KEPT;
    },
    [
      enqueueMessage,
      liveChat,
      notifyReplyKept,
      notifySendRefused,
      notifySteerRefused,
      readQueueAgain,
      readThreadSend,
      steerQueuedMessage,
      t,
      timingSurface,
      withRequestSnapshots,
    ],
  );

  const sendMessage = useCallback<typeof sendToDestination>(
    async (message, destination, options, source) => {
      const prior =
        useChatDraftStore.getState().noticesByThreadKey[noticeThread];
      const result = await sendToDestination(
        message,
        destination,
        options,
        source,
      );
      if (
        source !== "action" &&
        result.kind === "sent" &&
        prior &&
        useChatDraftStore.getState().noticesByThreadKey[noticeThread] === prior
      ) {
        prior.dismiss();
      }
      return result;
    },
    [noticeThread, sendToDestination],
  );

  /**
   * "Send now" on a queued message: a running turn on the member's computer
   * that takes a message mid-turn is handed it (and the message leaves the
   * queue); otherwise the server sends it next, stopping a turn that runs.
   * A turn that waits on the member is ended only once the member confirms
   * (`confirm`, then `replaceWithQueuedMessage`).
   */
  const sendQueuedMessageNow = useCallback(
    (id: string): "confirm" | "done" => {
      const item = readQueue().items.find((queued) => queued.id === id);
      if (item === undefined) {
        return "done";
      }
      const route = queuedSendNow(readThreadSend().state, item);
      switch (route.type) {
        case "steer":
          detached(
            (async () => {
              // The queue's read shows only the message's beginning; the
              // turn is handed it whole, or it is sent next as before.
              const whole = await Result.tryPromise(
                async () => await readQueuedChatMessage(threadRef.threadId, id),
              );
              // A read of another revision than the queue showed is a
              // message changed since (switched to anonymized, say): it is
              // sent next, as it now is.
              const steer = Result.isOk(whole)
                ? queuedSteerOf({ item, read: whole.value })
                : null;
              const steered =
                steer !== null &&
                (await steerQueuedMessage({ id, ...steer })).type === "steered";
              if (steered) {
                return;
              }
              await writeQueue(
                async () =>
                  await sendQueuedChatMessageNow(threadRef.threadId, id),
              );
            })(),
            "use-chat-session.steer-queued-message",
          );
          return "done";
        case "replace":
          return "confirm";
        case "send":
          detached(
            writeQueue(
              async () =>
                await sendQueuedChatMessageNow(threadRef.threadId, id),
            ),
            "use-chat-session.send-queued-message-now",
          );
          return "done";
        default:
          route satisfies never;
          return panic("Unhandled send-now route");
      }
    },
    [
      readQueue,
      steerQueuedMessage,
      readThreadSend,
      threadRef.threadId,
      writeQueue,
    ],
  );

  /** The confirmed Send now over a turn waiting on the member: it ends what
   *  the turn waits on, and the message goes next. */
  const replaceWithQueuedMessage = useCallback(
    (id: string) => {
      detached(
        writeQueue(
          async () => await sendQueuedChatMessageNow(threadRef.threadId, id),
        ),
        "use-chat-session.replace-with-queued-message",
      );
    },
    [threadRef.threadId, writeQueue],
  );

  const removeQueuedMessage = useCallback(
    (id: string) => {
      const item = readQueue().items.find((queued) => queued.id === id);
      if (item === undefined) {
        return;
      }
      updateCachedChatQueue({
        queryClient,
        thread: queueThread,
        update: (current) => withQueuedMessageRemoved({ id, queue: current }),
      });
      detached(
        writeQueue(
          async () =>
            await removeFromQueue(id, {
              type: "discard",
              revision: item.revision,
            }),
        ),
        "use-chat-session.remove-queued-message",
      );
    },
    [queryClient, queueThread, readQueue, removeFromQueue, writeQueue],
  );

  /** "Edit": the message leaves the queue and goes back into the composer,
   *  to be written again and sent or queued anew. */
  const editQueuedMessage = useCallback(
    (id: string) => {
      // The message goes back into this chat's composer; without one here
      // it stays queued rather than leave the queue for nowhere.
      if (draftManager?.hasLiveComposer(threadRef) !== true) {
        stellaToast.info(t("chat.queue.editNeedsComposer"));
        return;
      }
      detached(
        (async () => {
          // Read whole and put into the composer first, then removed: a
          // removal whose answer is lost leaves the message in the composer
          // (and at worst still queued), never in neither.
          const whole = await Result.tryPromise(
            async () => await readQueuedChatMessage(threadRef.threadId, id),
          );
          if (Result.isError(whole)) {
            await refreshQueue();
            if (hasChatErrorCode(whole.error, CHAT_QUEUE_ERROR_CODE.notFound)) {
              stellaToast.info(t("chat.queue.noLongerQueued"));
              return;
            }
            notifyUserError(whole.error, t("errors.actionFailed"));
            return;
          }
          await writeQueue(async () => {
            const result = await removeFromQueue(id, {
              type: "edit",
              source: whole.value,
              accept: (draft) =>
                draftManager.restoreMessageDraftIntoThread(threadRef, draft),
            });
            if (result === "unavailable") {
              stellaToast.info(t("chat.queue.editNeedsComposer"));
            }
          });
        })(),
        "use-chat-session.edit-queued-message",
      );
    },
    [draftManager, refreshQueue, removeFromQueue, t, threadRef, writeQueue],
  );

  const moveQueuedMessage = useCallback(
    (id: string, direction: "down" | "up") => {
      const target = queueMoveTarget({
        direction,
        id,
        items: readQueue().items,
      });
      if (target === undefined) {
        return;
      }
      updateCachedChatQueue({
        queryClient,
        thread: queueThread,
        update: (current) =>
          withQueuedMessageMoved({
            beforeId: target.beforeId,
            id,
            queue: current,
          }),
      });
      detached(
        writeQueue(
          async () =>
            await moveQueuedChatMessage({
              beforeId: target.beforeId,
              messageId: id,
              threadId: threadRef.threadId,
            }),
        ),
        "use-chat-session.move-queued-message",
      );
    },
    [queryClient, queueThread, readQueue, threadRef.threadId, writeQueue],
  );

  const pauseQueue = useCallback(() => {
    detached(
      writeQueue(async () => await pauseChatQueue(threadRef.threadId)),
      "use-chat-session.pause-queue",
    );
  }, [threadRef.threadId, writeQueue]);

  const resumeQueue = useCallback(() => {
    detached(
      writeQueue(async () => await resumeChatQueue(threadRef.threadId)),
      "use-chat-session.resume-queue",
    );
  }, [threadRef.threadId, writeQueue]);

  const queue: ChatQueueView = useMemo(
    () => ({
      actions: {
        edit: editQueuedMessage,
        move: moveQueuedMessage,
        pause: pauseQueue,
        remove: removeQueuedMessage,
        replaceWith: replaceWithQueuedMessage,
        resume: resumeQueue,
        sendNow: sendQueuedMessageNow,
      },
      hold: chatQueue.hold,
      items: chatQueue.items,
    }),
    [
      chatQueue,
      editQueuedMessage,
      moveQueuedMessage,
      pauseQueue,
      removeQueuedMessage,
      replaceWithQueuedMessage,
      resumeQueue,
      sendQueuedMessageNow,
    ],
  );

  // The gate may have to read the server, so it is asked about the thread the
  // member saw: a turn that rewinds the thread or answers it again must not do
  // so over a message or a running turn that came while the gate was asked,
  // and a second click in that time is the same ask.
  const isAskingToSendRef = useRef(false);
  const askToSend = useLatestCallback(async (): Promise<SendPermission> => {
    if (isAskingToSendRef.current) {
      return { type: "asked" };
    }
    const seen = latestMessage(liveChat());
    const wasRunning = turnRuns();
    isAskingToSendRef.current = true;
    const place = await sendGate.awaitPlace().finally(() => {
      isAskingToSendRef.current = false;
    });
    if (place.type === "held") {
      return place;
    }
    const latest = latestMessage(liveChat());
    const hasMovedOn =
      latest.id !== seen.id ||
      latest.revision !== seen.revision ||
      (turnRuns() && !wasRunning);
    return hasMovedOn ? { type: "moved_on" } : place;
  });

  // A turn paused on its budget runs its next step only on the user's word:
  // Continue sends that word as their next message, which opens a new budget.
  const continuePausedTurn = useCallback(async () => {
    const permission = await askToSend();
    if (permission.type !== "open") {
      return;
    }
    await sendMessage(
      {
        content: t("chat.turnPaused.continue"),
        id: toSafeId<"chatMessage">(createUuid()),
      },
      THREAD_MESSAGE,
      { body: { runTarget: permission.runTarget } },
      "action",
    );
  }, [askToSend, sendMessage, t]);

  const resendLatestMessage = useCallback(
    async ({ messageId, sendMode }: ResendLatestMessageOptions = {}) => {
      const permission = await askToSend();
      if (permission.type !== "open") {
        return;
      }
      // Reload regenerates the latest answer of the runtime it runs on, so a
      // retry of a named answer is checked against that same runtime: the
      // one the page shows now, which a thread read may have rebuilt with a
      // newer answer since the retry was offered.
      const runtime = liveChat();
      const latestAssistant = projectCanonicalChatUIMessages(
        runtime.getSnapshot().messages,
      ).findLast((message) => message.role === "assistant");
      if (
        messageId !== undefined &&
        latestAssistant !== undefined &&
        latestAssistant.id !== messageId
      ) {
        return;
      }

      await runtime.reload({
        body: {
          runTarget: permission.runTarget,
          ...(sendMode === undefined ? {} : { sendMode }),
        },
      });
    },
    [askToSend, liveChat],
  );

  const handleApprove = useCallback(
    async (
      id: string,
      _toolName?: ApprovalToolName,
      options?: ChatSendMessageOptions,
    ) => await liveChat().resolveToolApproval({ id, approved: true }, options),
    [liveChat],
  );
  // The API stores the grant and decides what it covers; it refuses tools
  // that ask on every call. This call is approved either way, since the user
  // approved it.
  const approveAndStoreGrant = useCallback(
    async (
      id: string,
      toolName: ApprovalToolName,
      scope: ChatToolGrantScope,
    ) => {
      if (
        !requiresPerCallChatApproval(toolName) &&
        !isNonPersistentGrantChatToolName(toolName)
      ) {
        await liveChat().holdToolApproval(id, async () => {
          const stored = await Result.tryPromise({
            try: async () =>
              await storeChatToolGrant({
                scope,
                threadId: conversationId,
                toolName,
              }),
            catch: (cause) =>
              cause instanceof Error
                ? cause
                : new Error("Could not store the approval"),
          });
          if (Result.isError(stored)) {
            notifyError(stored.error);
          }
          // Settings and the cards that link to it list what is always
          // allowed; the answer does not wait for that list.
          if (scope === "always") {
            detached(
              queryClient.invalidateQueries({
                queryKey: chatKeys.standingToolGrants(organizationId, userId),
              }),
              "use-chat-session.invalidate-standing-tool-grants",
            );
          }
          await queryClient.invalidateQueries({
            queryKey: chatKeys.toolGrants(
              organizationId,
              userId,
              conversationId,
            ),
          });
        });
      }
      // The runtime the page shows once the grant is stored: a thread read
      // landing meanwhile may have rebuilt the one the member approved on.
      return await liveChat().resolveToolApproval({ id, approved: true });
    },
    [
      conversationId,
      liveChat,
      notifyError,
      organizationId,
      queryClient,
      userId,
    ],
  );
  const confirmStoredApprovalGrant = useCallback(
    async (toolName: ApprovalToolName): Promise<boolean> =>
      await confirmStoredChatToolGrant({
        activeOrganizationId: organizationId,
        queryClient,
        threadId: conversationId,
        toolName,
        userId,
      }),
    [conversationId, organizationId, queryClient, userId],
  );
  const handleAllowInConversation = useCallback(
    async (id: string, toolName: ApprovalToolName) =>
      await approveAndStoreGrant(id, toolName, "conversation"),
    [approveAndStoreGrant],
  );
  const handleAlwaysAllow = useCallback(
    async (id: string, toolName: ApprovalToolName) =>
      await approveAndStoreGrant(id, toolName, "always"),
    [approveAndStoreGrant],
  );
  const handleDeny = useCallback(
    async (id: string) => {
      await liveChat().resolveToolApproval({ id, approved: false });
    },
    [liveChat],
  );
  /**
   * Approves a step a run on the member's computer asks about, for the rest
   * of that run: a browser step's website is then always allowed there.
   */
  const handleApproveForRun = useCallback(
    async (id: string) =>
      await liveChat().resolveToolApproval({
        id,
        approved: true,
        scope: "session",
      }),
    [liveChat],
  );
  const handleAskUserSubmit = useCallback(
    async (
      toolCallId: string,
      output: AskUserOutput,
    ): Promise<ChatAnswerDelivery> =>
      sayUnconfirmed(await liveChat().answerAskUser({ toolCallId, output })),
    [liveChat, sayUnconfirmed],
  );
  // Submitting the decision and continuing the chat are separate
  // steps: once the server commits a decision, the card keeps the
  // returned receipt (never the value) and retries only the
  // continuation, so a failed continuation never re-sends the value.
  const handleRequestSecret = useCallback(
    async (
      toolCallId: string,
      decision: RequestSecretDecision,
    ): Promise<RequestSecretOutput> =>
      unwrapApiResponse(
        await api.chat
          .threads({ threadId: toSafeId<"chatThread">(conversationId) })
          .secrets({ toolCallId })
          .post(decision),
      ),
    [conversationId],
  );
  const continueRequestSecret = useCallback(
    async (toolCallId: string, receipt: RequestSecretOutput) => {
      await addToolResult({
        tool: "request_secret",
        toolCallId,
        output: receipt,
      });
    },
    [addToolResult],
  );
  // Same two steps as private input: the server confirms the connection and
  // returns the receipt, then the chat continues with it.
  const handleConnectConnector = useCallback(
    async (
      toolCallId: string,
      decision: ConnectConnectorDecision,
    ): Promise<ConnectConnectorOutput> =>
      chatConnectorReceipt.submit({
        threadId: toSafeId<"chatThread">(conversationId),
        toolCallId,
        decision,
      }),
    [conversationId],
  );
  const continueConnectConnector = useCallback(
    async (toolCallId: string, receipt: ConnectConnectorOutput) => {
      await addToolResult({
        tool: "connect_connector",
        toolCallId,
        output: receipt,
      });
    },
    [addToolResult],
  );
  const resolveSecretTarget = useCallback(
    async (
      connectorSlug: string,
      signal: AbortSignal,
    ): Promise<SecretTargetResolution> => {
      const thread = api.chat.threads({
        threadId: toSafeId<"chatThread">(conversationId),
      });
      const response = await thread["saved-secret"].get({
        query: { connectorSlug },
        fetch: { signal },
      });
      return unwrapApiResponse(response);
    },
    [conversationId],
  );

  /**
   * Answer an answered ask-user card again and run the assistant from there.
   * The card hears whether the server took the answer; why it did not is told
   * here, over the thread as the server stores it. The messages are the
   * runtime's when the replay starts, not the rendered ones, so the callback
   * keeps its identity while a turn streams.
   */
  const handleAskUserEditAndRerun = useCallback(
    async (
      toolCallId: string,
      output: AskUserOutput,
    ): Promise<ChatAnswerDelivery> => {
      const permission = await askToSend();
      switch (permission.type) {
        case "open":
          break;
        case "asked":
          notifyUserProblem("chat-send", t(ANSWER_AGAIN_UNSENT_KEYS.not_sent));
          return "not_sent";
        case "held":
          return "not_sent";
        case "moved_on":
          notifyUserProblem("chat-send", t(ANSWER_AGAIN_UNSENT_KEYS.closed));
          return "closed";
        default:
          permission satisfies never;
          return panic("Unknown send permission");
      }
      const { delivery, error: refused } = await answerAskUserAgain({
        chat: liveChat(),
        output,
        runTarget: permission.runTarget,
        sendMode: getSendMode?.(),
        toolCallId,
      });
      if (refused !== undefined) {
        const copy = answerAgainRefusalKey(refused);
        if (copy === undefined) {
          notifySendRefused(refused);
        } else {
          notifyUserProblem("chat-send", t(copy));
        }
      } else if (delivery !== "sent") {
        notifyUserProblem("chat-send", t(ANSWER_AGAIN_UNSENT_KEYS[delivery]));
      }
      return delivery;
    },
    [askToSend, getSendMode, liveChat, notifySendRefused, t],
  );

  /**
   * An open edit form holds the queue: the edit drops every turn after its
   * message, so nothing queued may be sent meanwhile. While any edit form of
   * this page is open, the page pauses the server's queue whenever it has
   * messages nothing holds yet (also ones another tab or device queues
   * later), and resumes it once the last form closes without sending; a
   * sent edit releases it itself (its turn goes first and the queue waits
   * behind it). The page's pause and resume run one at a time, each decided
   * by the forms open when it runs, so a form that closed earlier never
   * releases a newer form's hold.
   */
  const editHoldRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const syncEditHold = useCallback(
    async ({ forStop }: { forStop: boolean }): Promise<boolean> => {
      const run = async (): Promise<boolean> => {
        const pause = editPauseRef.current;
        const current = readQueue();
        if (forStop || pause.sessions.size > 0) {
          if (
            pause.paused ||
            current.items.length === 0 ||
            current.hold !== null
          ) {
            return true;
          }
          pause.paused = await writeQueue(
            async () => await pauseChatQueue(threadRef.threadId),
          );
          return pause.paused;
        }
        if (pause.paused) {
          pause.paused = !(await writeQueue(
            async () => await resumeChatQueue(threadRef.threadId),
          ));
        }
        return true;
      };
      const next = Promise.allSettled([editHoldRef.current]).then(run);
      editHoldRef.current = next;
      return await next;
    },
    [readQueue, threadRef.threadId, writeQueue],
  );

  // Messages another tab or device queues while an edit form is open are
  // held too.
  useExternalSyncEffect(() => {
    const pause = editPauseRef.current;
    if (pause.sessions.size > 0 && !pause.paused && chatQueue.hold === null) {
      detached(
        syncEditHold({ forStop: false }),
        "use-chat-session.pause-for-edit",
      );
    }
  }, [chatQueue, syncEditHold]);

  /**
   * Opening the editor of a sent message while a turn runs stops that turn
   * through the composer's Stop, so the edit can be sent once it settled.
   * The queue is paused first, so the turn's end does not send a queued
   * message ahead of the edit; a pause that did not go through stops
   * nothing (its failure is told).
   */
  const startUserMessageEdit = useCallback(() => {
    if (!turnRuns()) {
      return;
    }
    detached(
      (async () => {
        if (await syncEditHold({ forStop: true })) {
          stop();
        }
      })(),
      "use-chat-session.stop-for-edit",
    );
  }, [stop, syncEditHold, turnRuns]);

  /** The edit form of session `sessionId` opened; the release it returns
   *  runs when that form closes. */
  const holdQueueForMessageEdit = useCallback(
    (sessionId: string) => {
      const pause = editPauseRef.current;
      pause.sessions.add(sessionId);
      detached(
        syncEditHold({ forStop: false }),
        "use-chat-session.pause-for-edit",
      );
      return () => {
        pause.sessions.delete(sessionId);
        detached(
          syncEditHold({ forStop: false }),
          "use-chat-session.resume-after-edit",
        );
      };
    },
    [syncEditHold],
  );

  /**
   * Replace one of the user's own messages and run the assistant again from
   * there: the message and every later turn leave the thread, and the edited
   * message is sent under the same id. Resolves once the server accepted the
   * edit's turn or did not; when it did not, the page shows the thread as the
   * server stores it again. A thread that moved on before the edit could be
   * sent reads as the server's refusal of a changed history. Should that thread no longer hold the edited
   * message, the page's edit sessions hand the edit on, as they do for a
   * message that leaves the thread any other way.
   */
  const editUserMessage = useCallback(
    async (
      messageId: string,
      edit: UserMessageEdit,
    ): Promise<UserMessageEditOutcome> => {
      const permission = await askToSend();
      switch (permission.type) {
        case "open":
          break;
        case "asked":
          return { type: "request-failed", kind: "not_started" };
        case "held":
          return { type: permission.reason };
        case "moved_on":
          return {
            type: "edit-refused",
            code: CHAT_MESSAGE_EDIT_ERROR_CODE.historyChanged,
          };
        default:
          permission satisfies never;
          return panic("Unknown send permission");
      }
      const sender = liveChat();
      const outcome = await replaceUserMessage({
        chat: sender,
        edit,
        messageId,
        runTarget: permission.runTarget,
        sendMode: getSendMode?.(),
        timingSurface,
      });
      if (outcome.type === "accepted") {
        // The edit's acceptance released the queue: nothing to resume.
        editPauseRef.current.paused = false;
      }
      return outcome;
    },
    [askToSend, getSendMode, liveChat, timingSurface],
  );

  const createDocumentMattersView = queryView(
    useQuery({
      ...workspacesNavigationOptions({ organizationId, userId }),
      select: (navigation) =>
        navigation.workspaces.map((matter) => ({
          id: matter.id,
          name: matter.name,
          color: matter.color,
          client: matter.client?.displayName
            ? { displayName: matter.client.displayName }
            : null,
        })),
    }),
  );

  const handledDocumentDeletionToolCallIdsRef = useRef(new Set<string>());
  const handledDocxReplacementToolCallIdsRef = useRef(new Set<string>());
  const handledPlaybookSaveToolCallIdsRef = useRef(new Set<string>());
  const handledSkillSaveToolCallIdsRef = useRef(new Set<string>());
  const handledSkillBuildToolCallIdsRef = useRef(new Set<string>());
  const handledReaderAnnotationWriteToolCallIdsRef = useRef(new Set<string>());

  // Chat registry writes run outside the workspace route's HTTP mutation, so
  // they cannot directly name the deleted entity in this browser: tool inputs
  // contain opaque chat refs by design. Reconcile affected workspace caches
  // and open file tabs once per completed deletion tool call.
  useExternalSyncEffect(() => {
    const contextMatterIds =
      getContextMatterIds === undefined
        ? EMPTY_CONTEXT_MATTER_IDS
        : getContextMatterIds();
    detached(
      reconcileDocumentDeletionToolCalls({
        contextMatterIds,
        handledToolCallIds: handledDocumentDeletionToolCallIdsRef.current,
        messages,
        queryClient,
        tabs: useInspectorTabsStore.getState().tabs,
        workspaceKeys: workspacesKeys,
        workspaceId,
      }),
      "use-chat-session.reconcile-document-deletion-tool-calls",
    );
  }, [getContextMatterIds, messages, queryClient, workspaceId]);

  const playbookPaneTabId = playbookDraftTabId(threadRef.threadId);
  /** The tab label for a playbook: its cached name, until the pane reads it. */
  const playbookPaneLabel = useCallback(
    (playbookId: string) => {
      const detail = queryClient.getQueryData(
        playbookDetailOptions(organizationId, playbookId).queryKey,
      );
      return detail !== undefined && "name" in detail && detail.name !== ""
        ? detail.name
        : t("knowledge.playbooks.review.playbookLabel");
    },
    [organizationId, queryClient, t],
  );

  const isMobile = useIsMobile();
  const openedPlaybookPaneIdsRef = useRef(new Set<string>());
  const playbookPaneShown = useInspectorTabsStore((state) =>
    state.tabs.some(({ id }) => id === playbookPaneTabId),
  );
  // A pane restored with the inspector counts as opened, so closing it keeps
  // the next save from reopening it.
  useExternalSyncEffect(() => {
    if (playbookPaneShown) {
      openedPlaybookPaneIdsRef.current.add(playbookPaneTabId);
    }
  }, [playbookPaneShown, playbookPaneTabId]);
  /** Opens (or focuses) this thread's playbook pane on `playbookId`. */
  const handleOpenPlaybook = useCallback(
    (playbookId: string) => {
      openedPlaybookPaneIdsRef.current.add(playbookPaneTabId);
      useInspectorTabsStore.getState().openView({
        type: PLAYBOOK_DRAFT_VIEW,
        id: playbookPaneTabId,
        label: playbookPaneLabel(playbookId),
        payload: { type: "playbook", playbookId },
      });
    },
    [playbookPaneLabel, playbookPaneTabId],
  );

  /**
   * Moves or opens this thread's pane as `playbookPaneReaction` decides. A
   * save that finishes after the page moved to another thread is dropped.
   */
  const followPlaybookSave = useLatestCallback(
    ({ saved, paneTabId }: FollowPlaybookSaveOptions) => {
      if (paneTabId !== playbookPaneTabId) {
        return;
      }
      const { playbookId } = saved;
      const inspector = useInspectorTabsStore.getState();
      const tab = inspector.tabs.find(({ id }) => id === playbookPaneTabId);
      const reaction = playbookPaneReaction({
        mode: playbookPane,
        isMobile,
        openedThisSession: openedPlaybookPaneIdsRef.current.has(paneTabId),
        pane: playbookPaneState(
          tab?.type === "view" &&
            tab.viewType === PLAYBOOK_DRAFT_VIEW &&
            isPlaybookDraftViewPayload(tab.payload)
            ? tab.payload
            : null,
        ),
        saved,
      });
      switch (reaction) {
        case "none":
          return;
        case "open":
          handleOpenPlaybook(playbookId);
          return;
        case "update":
          inspector.updateView({
            id: playbookPaneTabId,
            label: playbookPaneLabel(playbookId),
            payload: { type: "playbook", playbookId },
          });
          return;
        default:
          reaction satisfies never;
          panic(`Unhandled playbook pane reaction: ${String(reaction)}`);
      }
    },
  );

  // A chat `save_playbook` writes an org-level playbook from any surface, so
  // an open playbooks list or editor refetches once per completed save. The
  // pane follows only the newest save: a refetch that settles after a later
  // save's is dropped.
  const playbookSaveSequenceRef = useRef(0);
  const observedPlaybookSaveRuntimesRef = useRef(new WeakSet<object>());
  useExternalSyncEffect(() => {
    const source = observedPlaybookSaveRuntimesRef.current.has(chat)
      ? "live"
      : "history";
    observedPlaybookSaveRuntimesRef.current.add(chat);
    const reconciliation = reconcilePlaybookSaveToolCalls({
      handledToolCallIds: handledPlaybookSaveToolCallIdsRef.current,
      historicalToolCallIds: historicalPlaybookSaveToolCallIdsRef.current,
      messages,
      organizationId,
      playbookKeys: knowledgeKeys.playbooks,
      queryClient,
      source,
    });
    if (reconciliation === null) {
      return;
    }
    const paneTabId = playbookPaneTabId;
    if (reconciliation.target?.source === "live") {
      playbookSaveSequenceRef.current += 1;
    }
    const sequence = playbookSaveSequenceRef.current;
    const requestedChat = chat;
    detached(
      followReconciledPlaybookSave({
        reconciliation,
        isCurrent: () =>
          seededChatRef.current === requestedChat &&
          playbookSaveSequenceRef.current === sequence,
        follow: (saved) => followPlaybookSave({ saved, paneTabId }),
      }),
      "use-chat-session.reconcile-playbook-save-tool-calls",
    );
  }, [
    chat,
    followPlaybookSave,
    messages,
    organizationId,
    playbookPaneTabId,
    queryClient,
  ]);

  // A chat `save_skill_package` writes outside the skill page's own mutations,
  // so the skills and the catalogue refetch once per completed save, and the
  // page that opened this chat learns which skill it is building.
  useExternalSyncEffect(() => {
    const skillId = consumeSkillSaveToolCalls({
      handledToolCallIds: handledSkillSaveToolCallIdsRef.current,
      messages,
    });
    if (skillId === null) {
      return;
    }
    useThreadSavedSkillStore
      .getState()
      .recordSavedSkill(threadRef.threadId, skillId);
    detached(
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.skills.all(organizationId),
        }),
        queryClient.invalidateQueries({
          queryKey: catalogueKeys.all(organizationId),
        }),
      ]),
      "use-chat-session.reconcile-skill-save-tool-calls",
    );
  }, [messages, organizationId, queryClient, threadRef.threadId]);

  // The page beside a build chat shows what the chat records about the skill.
  useExternalSyncEffect(() => {
    const changed = consumeSkillBuildToolCalls({
      handledToolCallIds: handledSkillBuildToolCallIdsRef.current,
      messages,
    });
    if (changed) {
      detached(
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.skills.build(
            organizationId,
            userId,
            threadRef.threadId,
          ),
        }),
        "use-chat-session.reconcile-skill-build-tool-calls",
      );
    }
  }, [messages, organizationId, queryClient, threadRef.threadId, userId]);

  // A chat highlight or comment on the open decision or statute writes outside
  // the reader's own mutations, so its margin refetches once per completed write.
  useExternalSyncEffect(() => {
    detached(
      reconcileReaderAnnotationWriteToolCalls({
        handledToolCallIds: handledReaderAnnotationWriteToolCallIdsRef.current,
        messages,
        queryClient,
      }),
      "use-chat-session.reconcile-reader-annotation-write-tool-calls",
    );
  }, [messages, queryClient]);

  // Server-side automatic DOCX edits (the apply variant of `suggest_changes`)
  // replace the entity's file field. Follow that replacement immediately in
  // the inspector and refresh entity-backed routes; otherwise an open tab
  // keeps addressing the stale field until a later navigation. The backend
  // moves the file-chat mapping in the same transaction, so resolving the new
  // field id preserves this conversation.
  useExternalSyncEffect(() => {
    const replacedEntityIds: (string | null)[] = [];

    for (const message of messages) {
      if (message.role !== "assistant") {
        continue;
      }
      for (const part of message.parts) {
        if (
          part.type !== "tool-call" ||
          part.name !== SUGGEST_CHANGES_TOOL_NAME ||
          part.state !== "complete" ||
          part.output === undefined ||
          !isSuggestChangesApplyOutput(part.output) ||
          !part.output.success ||
          handledDocxReplacementToolCallIdsRef.current.has(part.id)
        ) {
          continue;
        }

        handledDocxReplacementToolCallIdsRef.current.add(part.id);
        // Read before the tab moves on: a later edit replaces this one's field.
        const { tabs, replaceFileFieldId } = useInspectorTabsStore.getState();
        replacedEntityIds.push(
          openDocumentEntityId({
            tabs,
            fieldId: part.output.replacedFieldId,
          }),
        );
        replaceFileFieldId(part.output.replacedFieldId, part.output.fieldId);
      }
    }

    if (replacedEntityIds.length > 0 && workspaceId !== undefined) {
      detached(
        invalidateReplacedDocuments({
          queryClient,
          workspaceId,
          entityIds: replacedEntityIds,
        }),
        "use-chat-session.invalidate",
      );
    }
  }, [messages, queryClient, workspaceId]);

  const handleCreateDocumentResolve = useCallback(
    async (
      toolCallId: string,
      destination: CreateDocumentDestination,
      input: CreateDocumentInput,
    ) => {
      if (destination.type === "download") {
        const downloadResult = await downloadCreateDocumentDraft(
          toolCallId,
          input,
          destination.letterhead,
        );
        if (Result.isError(downloadResult)) {
          getAnalytics().captureError(downloadResult.error, {
            fingerprintKey: "useChatSession:failure-3",
            scope: { type: "handler", handlerId: exceptionHandlerId },
          });
        }
        if (
          Result.isError(downloadResult) ||
          downloadResult.value.status === "invalid-source"
        ) {
          notifyUserError(
            Result.isError(downloadResult) ? downloadResult.error : undefined,
            t("chat.createDocument.failedHeader"),
          );
        }
        return;
      }

      const matterId = destination.matterId;
      const draftMessageId = findReadyCreateDocumentDraftMessageId(
        liveChat().getSnapshot().messages,
        toolCallId,
      );
      if (draftMessageId === null) {
        return;
      }
      // Saving serializes the draft without its suggested-mode changes, and
      // the persisted inspector view is read-only, so unresolved proposals
      // would vanish. Keep the draft review session alive until the user
      // resolves it.
      const hasPendingDraftReview =
        useReviewStore
          .getState()
          .sessions[createDocumentDraftReviewId(toolCallId)]?.some(
            (item) => item.status === "pending" || item.status === "applying",
          ) === true;
      if (hasPendingDraftReview) {
        stellaToast.add({
          title: t("chat.createDocument.savePendingReview"),
          type: "warning",
        });
        return;
      }
      const inspector = useInspectorTabsStore.getState();
      const boundChatThreadId = resolveBoundCreateDocumentDraftChatThreadId({
        inspector,
        retainedChatThreadId:
          getBoundCreateDocumentDraftChatThreadId(toolCallId),
        toolCallId,
      });
      const persistence = beginCreateDocumentDraftPersistence({
        boundChatThreadId,
        toolCallId,
      });
      if (persistence.status !== "saving") {
        return;
      }
      setCreateDocumentDraftInspectorTabStatus({
        inspector,
        status: "saving",
        toolCallId,
      });
      const draftChatThreadId = persistence.boundChatThreadId;
      const createResult = await Result.tryPromise(async () => {
        const draft = await prepareCreateDocumentDraft(
          toolCallId,
          input,
          destination.letterhead,
        );
        if (draft === null) {
          throw new ClientOperationError({
            action: "prepare-create-document-draft",
            message: "Generated document source could not be compiled",
          });
        }
        const properties = await queryClient.query(propertiesOptions(matterId));
        const fileProperty = properties.find(
          (property) => property.content.type === "file",
        );
        if (fileProperty === undefined) {
          throw new ClientOperationError({
            action: "save-create-document-draft",
            message: "Destination matter has no file property",
          });
        }
        return await uploadDocumentDraft({
          draft,
          draftChatThreadId,
          draftMessageId,
          matterId,
          propertyId: fileProperty.id,
          threadRef,
          toolCallId,
        });
      });

      if (Result.isError(createResult)) {
        endCreateDocumentDraftPersistence(toolCallId);
        resetFailedCreateDocumentDraftInspectorTab({
          getInspector: useInspectorTabsStore.getState,
          toolCallId,
        });
        getAnalytics().captureError(createResult.error, {
          fingerprintKey: "useChatSession:failure-4",
          scope: { type: "handler", handlerId: exceptionHandlerId },
        });
        notifyUserError(
          createResult.error,
          APIError.is(createResult.error)
            ? internalToolErrorMessage(createResult.error)
            : t("chat.createDocument.failedHeader"),
        );
        return;
      }
      const output = createResult.value;

      // The runtime the page shows once the document is saved: a thread
      // read landing during the upload may have rebuilt the one it began on.
      // The server stored the saved output; a read that set out before now
      // may not hold it, so it never takes it off the page.
      const shown = liveChat();
      showSavedChatMessages(
        shown,
        replaceReadyCreateDocumentDraftOutput(
          shown.getSnapshot().messages,
          toolCallId,
          output,
        ),
      );

      const promotedDraftInPlace = promoteCreateDocumentDraftInspectorTab({
        entityId: output.entityId,
        fieldId: output.fieldId,
        fileName: output.fileName,
        getInspector: useInspectorTabsStore.getState,
        persistence,
        toolCallId,
        workspaceId: output.workspaceId,
      });
      completeCreateDocumentDraft(toolCallId);

      await invalidateCreatedDocumentQueries({
        queryClient,
        workspaceId: matterId,
        entityId: output.entityId,
      });

      // Prime the file-bytes cache the moment the server returns —
      // there's typically a multi-second gap before the user clicks
      // "Open in editor", and the docx editor's biggest mount cost
      // is the presigned URL roundtrip + S3 download. We kick this
      // off as a fire-and-forget; failures are silent because the
      // editor will retry the same query on mount.
      detached(
        queryClient.query(
          fileOptions({
            workspaceId: matterId,
            fieldId: output.fieldId,
            purpose: "native-display",
          }),
        ),
        "use-chat-session.prefetch",
      );

      if (!promotedDraftInPlace) {
        await openCreatedDocumentInInspector(
          output,
          getCurrentWorkspaceDocument(router.state.matches),
        );
      }
    },
    [liveChat, queryClient, router, t, threadRef, exceptionHandlerId],
  );

  const handleOpenCreatedDocument = useCallback(
    async (output: CreateDocumentMatterSuccess) => {
      await openCreatedDocumentInInspector(
        output,
        getCurrentWorkspaceDocument(router.state.matches),
      );
    },
    [router],
  );
  const streamdownComponents = useMemo(
    () => ({
      table: (props: Omit<ChatTableChartProps, "cacheScope" | "threadId">) =>
        createElement(LazyChatTableChart, {
          ...props,
          cacheScope: [organizationId, userId],
          threadId: threadRef.threadId,
        }),
      a: (props: ComponentProps<"a">) =>
        createElement(StreamdownMentionLink, {
          ...props,
          interactive: true,
          workspaceId,
        }),
      "stll-anon": (props: ComponentProps<"button"> & { ph?: string }) =>
        createElement(AnonymizedSpan, props),
    }),
    [workspaceId, organizationId, userId, threadRef.threadId],
  );

  const approvalPendingMessageId = useMemo(
    () => getCurrentApprovalPendingMessageId(messages),
    [messages],
  );

  const isGenerating = useMemo(
    () =>
      isChatTurnGenerating({
        hasError: error !== undefined,
        messages,
        requestActive: reconnecting || isChatClientRequestActive(status),
        sessionGenerating,
        stopStatus: stopState.status,
      }),
    [
      error,
      messages,
      reconnecting,
      sessionGenerating,
      status,
      stopState.status,
    ],
  );
  // A turn runs, or the client's request has not ended: TanStack can report a
  // turn ready while it still loads.
  const turnRunning = isGenerating || clientLoading;
  // A turn paused on the member: an approval or a question is open.
  const sendWait = openSendWaitOf({
    actsOnTurnOf,
    localRunQuestion: snapshot.localRunQuestion,
    messages,
  });
  const turnAwaitsMember = sendWait !== null;
  useChatTurnNotifications({
    conversationId,
    phase: getChatTurnPhase({
      awaitingUser: getAwaitedAssistantMessageId(messages) !== null,
      hasError: error !== undefined,
      isGenerating,
    }),
  });

  // Notify `onError` exactly once per new error instance. TanStack keeps
  // the same Error reference alive across renders until the turn is
  // retried or cleared, so a ref latch (not `useState`) distinguishes "the
  // same failed turn is still showing" from "a fresh failure just landed."
  // `notifyError` has a stable identity from `useLatestCallback` (it always
  // reads the latest `onError`), so listing it below is a formality: it
  // never changes and so never re-triggers this effect on its own.
  useExternalSyncEffect(() => {
    if (!runtimeError) {
      lastHandledErrorRef.current = undefined;
      return;
    }
    if (lastHandledErrorRef.current === runtimeError) {
      return;
    }
    lastHandledErrorRef.current = runtimeError;
    notifyError(runtimeError);
  }, [notifyError, runtimeError]);

  // A Stop the server refused leaves the turn running and Stop available;
  // say so once per refusal.
  const lastStopFailureRef = useRef<Error | undefined>(undefined);
  useExternalSyncEffect(() => {
    if (stopState.status !== "failed") {
      return;
    }
    if (lastStopFailureRef.current === stopState.error) {
      return;
    }
    lastStopFailureRef.current = stopState.error;
    getAnalytics().captureError(stopState.error, {
      fingerprintKey: "useChatSession:failure-5",
      scope: { type: "handler", handlerId: exceptionHandlerId },
    });
    notifyUserError(stopState.error, t("chat.stopFailed"));
  }, [stopState, t, exceptionHandlerId]);

  // A message steered into a turn that waited on the member goes to it once
  // the declined wait lets it run again. Taken, it leaves the queue; not
  // taken, it stays queued for the turn's end.
  useExternalSyncEffect(() => {
    const steered = steerOnResumeRef.current;
    if (steered === null || !turnRunning) {
      return;
    }
    steerOnResumeRef.current = null;
    detached(
      (async () => {
        const outcome = await steerQueuedMessage(steered);
        switch (outcome.type) {
          case "steered":
          case "unsettled":
            break;
          case "refused":
            notifySteerRefused(outcome.reason);
            break;
          default:
            outcome satisfies never;
            panic("Unhandled steer outcome");
        }
      })(),
      "use-chat-session.steer-on-resume",
    );
  }, [notifySteerRefused, steerQueuedMessage, turnRunning]);

  // The server sends the first queued message as a turn of its own, which
  // this page did not start: once that message has left the queue (not
  // removed from this page) and the page runs nothing, the page reads the
  // thread again, and the runtime the read rebuilds joins the running turn.
  const queueHeadId = chatQueue.items.at(0)?.id ?? null;
  const queuedIds = chatQueue.items.map(({ id }) => id).join(" ");
  // Every head seen counts, also while this page's turn runs: the server may
  // send one from the queue before this page's request has ended.
  const seenQueueHeadsRef = useRef(new Set<string>());
  useExternalSyncEffect(() => {
    const seen = seenQueueHeadsRef.current;
    if (queueHeadId !== null) {
      seen.add(queueHeadId);
    }
    // Joining waits for this page's own turn to end.
    if (turnRunning) {
      return;
    }
    const queued = new Set(queuedIds.split(" "));
    const left = [...seen].filter((id) => !queued.has(id));
    for (const id of left) {
      seen.delete(id);
    }
    if (left.every((id) => removedHereRef.current.has(id))) {
      return;
    }
    detached(
      invalidateChatThreadAcrossScopes({
        queryClient,
        threadId: threadRef.threadId,
      }),
      "use-chat-session.join-queued-turn",
    );
  }, [queryClient, queueHeadId, queuedIds, threadRef.threadId, turnRunning]);

  return {
    activitySession: chat,
    approvalIdsAwaitedAtOpen: workAwaitedAtOpen.approvalIds,
    questionAnswers: snapshot.questionAnswers,
    browserGate: chat.browserGate,
    workAwaitedAtOpen,
    clientStatus: status,
    reconnecting,
    refreshAnswers,
    draftNotice,
    error,
    messages,
    hasSentMessages,
    hasSentOrQueuedMessages,
    /** Nothing was sent here yet; false while the queue is still read. */
    isEmptyChat:
      !hasSentOrQueuedMessages &&
      !(readsQueue && chatQueueView.type === "pending"),
    loadOlder,
    olderPages,
    olderCursor,
    isLoadingOlder,
    loadOlderError,
    resendLatestMessage,
    sendMessage,
    sendDestinationOf,
    continuePausedTurn,
    queue,
    editQueuedMessage,
    moveQueuedMessage,
    pauseQueue,
    removeQueuedMessage,
    replaceWithQueuedMessage,
    resumeQueue,
    sendQueuedMessageNow,
    stop,
    leave,
    isGenerating,
    /** The turn waits on the member: an approval or a question is open. */
    turnAwaitsMember,
    /** The question a message sent plainly now answers, if one is open. */
    messageAnswers: questionAnsweredBySend(sendWait, snapshot.turnSteering),
    /** A stop was asked for and the turn has not ended yet. */
    stopPending: stopState.status === "pending",
    turnAbandoned,
    computerWait,
    /** Whether the running turn takes a message mid-turn, as the server says. */
    turnSteering,
    turnSentAt,
    turnsStarted,
    alwaysApprovedTools,
    conversationApprovedTools,
    handleApprove,
    handleAllowInConversation,
    handleDeny,
    handleAskUserSubmit,
    handleRequestSecret,
    continueRequestSecret,
    handleConnectConnector,
    continueConnectConnector,
    resolveSecretTarget,
    secretAvailabilityKey: conversationId,
    handleAskUserEditAndRerun,
    startUserMessageEdit,
    holdQueueForMessageEdit,
    editUserMessage,
    handleAlwaysAllow,
    handleApproveForRun,
    confirmStoredApprovalGrant,
    handleCreateDocumentResolve,
    handleOpenCreateDocumentDraft,
    handleOpenCreatedDocument,
    handleOpenPlaybook,
    createDocumentMattersView,
    addToolResult,
    streamdownComponents,
    approvalPendingMessageId,
    localRunQuestion: snapshot.localRunQuestion,
    answerLocalRunQuestion,
  };
};
