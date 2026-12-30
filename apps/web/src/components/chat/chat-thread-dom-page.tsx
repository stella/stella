import { Profiler, StrictMode, Suspense } from "react";
import type { ProfilerOnRenderCallback, ReactNode } from "react";

import {
  QueryClient,
  QueryClientProvider,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { render, waitFor, within } from "@testing-library/react";
import { panic } from "better-result";
import { IntlProvider } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import { ChatEditorProvider } from "@/components/chat-editor-provider";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatLocalRunQuestionContext } from "@/components/chat/chat-local-run-question-context";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import type { ChatSendGate } from "@/components/chat/chat-send-gate";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import { useUserMessageEditActions } from "@/components/chat/user-message-edit";
import { WebReaderPresentationProvider } from "@/components/legal-reader/web-reader-presentation";
import type { ChatSurfaceContext } from "@/features/chat/chat-query-contract";
import type { ChatRouteHandoffMessage } from "@/features/chat/chat-runtime";
import {
  acquireChatRuntime,
  useChatThreadAnonymization,
} from "@/features/chat/chat-runtime-registry";
import { chatToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import type { ChatToolGrantsResponse } from "@/features/chat/chat-tool-grants";
import { useChatSession } from "@/features/chat/hooks/use-chat-session";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { chatThreadOptions } from "@/features/chat/queries";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import {
  resolveChatContextMatterIds,
  toChatThreadId,
} from "@/lib/chat-thread-ref";
import { ChatThreadTestRouter } from "@/lib/chat-thread-test-router";
import {
  mcpConnectionsOptions,
  mcpConnectorsOptions,
} from "@/lib/knowledge/queries";
import { ensureRouteQueryData } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

// The thread page's chat, mounted in a test DOM: the page's own wiring
// (`chatThreadOptions`, `useChatThreadRuntime`, `useChatSession`,
// `ChatThreadMessages` and its cards) over whatever `fetch` the test
// installed. Load this module only once the DOM exists (a DOM test imports it
// dynamically after registering one).

export type ChatThreadDomSession = ReturnType<typeof useChatSession>;

/** What the page shows while a part of it is still loading. */
const SUSPENDED = "The page is loading";

/**
 * Whether a part of the page is still loading. Checked as a boolean because a
 * `waitFor` callback fails on every poll until the page settles, and a failed
 * matcher formats what it received: for a DOM node that is its whole
 * document, which costs about a second per poll.
 */
export const isThreadPageSuspended = (container: HTMLElement) =>
  within(container).queryByText(SUSPENDED) !== null;

const CHAT_THREAD_CONTEXT = {
  ...CLOUD_CHAT_SURFACE,
  allowMissingThread: true,
} as const;

type GetRunTarget = ChatSurfaceContext["getRunTarget"];
type GetSendMode = ChatSurfaceContext["getSendMode"];

const threadRefOf = (threadId: string) =>
  ({ scope: "global", threadId: toChatThreadId(threadId) }) as const;

/** The thread query the page suspends on, keyed as `ChatThreadPage` keys it. */
const threadQueryOptions = (organizationId: string, threadId: string) =>
  chatThreadOptions({
    activeOrganizationId: organizationId,
    context: CHAT_THREAD_CONTEXT,
    key: threadRefOf(threadId),
  });

/**
 * Sends `message` as the new-chat route does (`routes/_protected.chat/
 * index.tsx`): the thread query read once, the runtime acquired under the
 * context the thread page acquires it with, the stream started before the
 * page exists.
 */
const startRouteHandoff = async ({
  getSendMode,
  message,
  organizationId,
  queryClient,
  threadId,
}: {
  getSendMode: GetSendMode;
  message: ChatRouteHandoffMessage;
  organizationId: string;
  queryClient: QueryClient;
  threadId: string;
}) => {
  const data = await queryClient.query({
    ...threadQueryOptions(organizationId, threadId),
    staleTime: "static",
  });
  const chat = acquireChatRuntime({
    activeOrganizationId: organizationId,
    context: {
      ...CHAT_THREAD_CONTEXT,
      getSendMode,
      getContextMatterIds: () =>
        resolveChatContextMatterIds(
          threadRefOf(threadId),
          data.contextMatterIds,
        ),
    },
    data,
    key: threadRefOf(threadId),
    queryClient,
  });
  const started = await chat.startRouteHandoffMessage(message, {
    timingSurface: "chat-thread",
  });
  started.unwrap("The handoff message did not start in a fresh thread");
};

/** The thread page's chat, wired as `ChatThreadPage` wires it. */
const ChatThreadDomPage = ({
  getRunTarget,
  getSendMode,
  onSession,
  renderComposer,
  organizationId,
  sendGate,
  threadId,
}: {
  getRunTarget: GetRunTarget;
  getSendMode: GetSendMode;
  onSession: (session: ChatThreadDomSession) => void;
  sendGate: ChatSendGate;
  renderComposer?: ((session: ChatThreadDomSession) => ReactNode) | undefined;
  organizationId: string;
  threadId: string;
}) => {
  const threadRef = threadRefOf(threadId);
  const { data } = useSuspenseQuery(
    threadQueryOptions(organizationId, threadId),
  );
  const getContextMatterIds = useLatestCallback(() =>
    resolveChatContextMatterIds(threadRef, data.contextMatterIds),
  );
  const chat = useChatThreadRuntime({
    activeOrganizationId: organizationId,
    context: {
      ...CHAT_THREAD_CONTEXT,
      getContextMatterIds,
      getRunTarget,
      getSendMode,
    },
    data,
    key: threadRef,
  });
  const threadAnonymization = useChatThreadAnonymization(chat, data);
  const session = useChatSession({
    exceptionScope: { type: "handler", handlerId: "chat-session.dom-page" },
    chat,
    timingSurface: "chat-thread",
    conversationId: threadId,
    getContextMatterIds,
    initialOlderCursor: data.olderCursor,
    playbookPane: "on-request",
    sendGate,
    threadExists: data.threadExists,
    threadRef,
  });
  onSession(session);
  // Wired as the thread page wires it.
  const userMessageEdit = useUserMessageEditActions({
    editUserMessage: session.editUserMessage,
    holdQueueForMessageEdit: session.holdQueueForMessageEdit,
    messages: session.messages,
    startUserMessageEdit: session.startUserMessageEdit,
    threadRef,
  });
  return (
    <ChatMattersContext
      value={{
        createDocumentMattersView: session.createDocumentMattersView,
      }}
    >
      <ChatApprovalContext
        value={{
          activeOrganizationId: organizationId,
          threadRef,
          approvalIdsAwaitedAtOpen: session.approvalIdsAwaitedAtOpen,
          questionAnswers: session.questionAnswers,
          browserGate: session.browserGate,
          alwaysApprovedTools: session.alwaysApprovedTools,
          conversationApprovedTools: session.conversationApprovedTools,
          confirmStoredApprovalGrant: session.confirmStoredApprovalGrant,
          handleAllowInConversation: session.handleAllowInConversation,
          handleAlwaysAllow: session.handleAlwaysAllow,
          handleApprove: session.handleApprove,
          handleDeny: session.handleDeny,
          handleApproveForRun: session.handleApproveForRun,
          handleRequestSecret: session.handleRequestSecret,
          continueRequestSecret: session.continueRequestSecret,
          handleConnectConnector: session.handleConnectConnector,
          continueConnectConnector: session.continueConnectConnector,
          resolveSecretTarget: session.resolveSecretTarget,
          secretAvailabilityKey: session.secretAvailabilityKey,
        }}
      >
        <ChatLocalRunQuestionContext
          value={{
            pause: session.localRunQuestion,
            answer: session.answerLocalRunQuestion,
            threadRef,
          }}
        >
          {renderComposer?.(session)}
          <ChatThreadMessages
            activitySession={session.activitySession}
            error={session.error}
            hasOlderMessages={session.olderCursor !== null}
            isGenerating={session.isGenerating}
            isLoadingOlder={session.isLoadingOlder}
            loadOlderError={session.loadOlderError}
            messages={session.messages}
            onAskUserEditAndRerun={session.handleAskUserEditAndRerun}
            onAskUserSubmit={session.handleAskUserSubmit}
            onCreateDocumentResolve={session.handleCreateDocumentResolve}
            onLoadOlder={session.loadOlder}
            onOpenCreateDocumentDraft={session.handleOpenCreateDocumentDraft}
            onOpenCreatedDocument={session.handleOpenCreatedDocument}
            onOpenPlaybook={session.handleOpenPlaybook}
            onContinuePausedTurn={session.continuePausedTurn}
            onResend={session.resendLatestMessage}
            queue={session.queue}
            streamdownComponents={session.streamdownComponents}
            threadAnonymization={threadAnonymization}
            threadRef={threadRef}
            userMessageEdit={userMessageEdit}
          />
        </ChatLocalRunQuestionContext>
      </ChatApprovalContext>
    </ChatMattersContext>
  );
};

/** The member whose chat the page shows. */
export const CHAT_THREAD_DOM_USER_ID = "00000000-0000-7000-8000-00000000fffe";

/**
 * A tab on thread `threadId`, loaded the way the page loads it. `onRender`
 * hears every commit of the page, as a `Profiler` at its root reports it.
 */
export const openChatThreadDomPage = async ({
  getRunTarget = CLOUD_CHAT_SURFACE.getRunTarget,
  getSendMode,
  onRender,
  organizationId,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  routeHandoff,
  seedQueries,
  threadId,
  toolGrants = [],
  renderComposer,
  sendGate = OPEN_CHAT_SEND_GATE,
}: {
  /** What the composer's Run on shows; stella unless the test says otherwise. */
  getRunTarget?: GetRunTarget | undefined;
  /** The mode the composer sends in; its default unless the test says so. */
  getSendMode?: GetSendMode;
  /** Whether a turn can start; always, unless the test says otherwise. */
  sendGate?: ChatSendGate | undefined;
  renderComposer?: ((session: ChatThreadDomSession) => ReactNode) | undefined;
  onRender?: ProfilerOnRenderCallback | undefined;
  organizationId: string;
  /** Reuse the tab's cache when returning to the thread in the same page. */
  queryClient?: QueryClient | undefined;
  /**
   * A first message sent the way the new-chat route sends it: through the
   * runtime registry, before the page mounts, so the page adopts a runtime
   * whose turn is already streaming.
   */
  routeHandoff?: ChatRouteHandoffMessage | undefined;
  /** Puts what the page reads beside the thread in its cache first. */
  seedQueries?: ((queryClient: QueryClient) => void) | undefined;
  threadId: string;
  /** Stored tool approvals the API holds for this conversation. */
  toolGrants?: ChatToolGrantsResponse["grants"];
}) => {
  const userId = CHAT_THREAD_DOM_USER_ID;
  // Lists the chat reads beside the thread, answered as empty.
  queryClient.setQueryData(mcpConnectorsOptions(organizationId).queryKey, {
    canManageCustomConnectors: false,
    connectors: [],
    nativeTools: [],
  });
  queryClient.setQueryData(
    mcpConnectionsOptions(organizationId, userId).queryKey,
    {
      connections: [
        {
          id: toSafeId<"mcpUserConnection">(
            "00000000-0000-7000-8000-00000000fffc",
          ),
          connectorId: toSafeId<"mcpConnector">(
            "00000000-0000-7000-8000-00000000fffd",
          ),
          connectorSlug: "external",
          responseDisposition: "normal",
          writePolicy: "allow_writes",
          readOnlyExposedToolNames: [],
          status: "connected",
          enabled: true,
          suppliesTools: true,
          scope: null,
          expiresAt: null,
          lastUsedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  );
  queryClient.setQueryData(
    chatToolGrantsOptions({
      activeOrganizationId: organizationId,
      threadId,
      userId,
    }).queryKey,
    { grants: toolGrants },
  );
  queryClient.setQueryData(
    workspacesNavigationOptions({ organizationId, userId }).queryKey,
    { workspaces: [], features: { timeBilling: false } },
  );
  seedQueries?.(queryClient);
  if (routeHandoff !== undefined) {
    await startRouteHandoff({
      getSendMode,
      message: routeHandoff,
      organizationId,
      queryClient,
      threadId,
    });
  }
  // The thread route's loader fills a cold thread query before the page
  // mounts, so the page renders its messages on first paint instead of
  // suspending on them.
  await ensureRouteQueryData(
    queryClient,
    threadQueryOptions(organizationId, threadId),
  );
  let session: ChatThreadDomSession | undefined;
  // StrictMode as in `client.tsx`: the dev app mounts every effect twice,
  // so the page's runtime subscription drops to no viewer once on mount.
  const view = render(
    <StrictMode>
      <Profiler
        id="chat-thread-dom-page"
        onRender={onRender ?? (() => undefined)}
      >
        <ChatThreadTestRouter>
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <AuthenticatedUserProvider
                  user={{
                    activeOrganizationId: organizationId,
                    email: "user@example.com",
                    id: userId,
                    image: null,
                    name: "User",
                    preferredName: null,
                    timezoneId: "UTC",
                    wordEditShortcut: null,
                  }}
                >
                  <Suspense fallback={<p>{SUSPENDED}</p>}>
                    {/* Above the page, as the app mounts it: the selection bar
                        quotes into the composer, and an edit hands its draft
                        back to it, through the editor manager. */}
                    <WebReaderPresentationProvider>
                      <ChatEditorProvider>
                        <ChatThreadDomPage
                          getRunTarget={getRunTarget}
                          getSendMode={getSendMode}
                          renderComposer={renderComposer}
                          onSession={(next) => {
                            session = next;
                          }}
                          organizationId={organizationId}
                          sendGate={sendGate}
                          threadId={threadId}
                        />
                      </ChatEditorProvider>
                    </WebReaderPresentationProvider>
                  </Suspense>
                </AuthenticatedUserProvider>
              </FormattingProvider>
            </IntlProvider>
          </QueryClientProvider>
        </ChatThreadTestRouter>
      </Profiler>
    </StrictMode>,
  );
  await waitFor(() => {
    if (session === undefined || isThreadPageSuspended(view.container)) {
      panic("The page is not rendered yet");
    }
  });
  return {
    /** The page's query cache, for a test that refreshes what it reads. */
    queryClient,
    session: (): ChatThreadDomSession =>
      session ?? panic("The page is not rendered"),
    view,
  };
};
