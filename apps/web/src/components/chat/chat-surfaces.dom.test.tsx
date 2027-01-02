import { startTransition, Suspense, useRef, useState } from "react";
import type { ComponentType, ReactNode, RefObject } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { EditorView } from "@tiptap/pm/view";
import { panic } from "better-result";
import { plugin } from "bun";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_RESOURCE_HREF_PREFIX } from "@stll/api-contract";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { toSafeId } from "@stll/api-contract/safe-id";
import type { DocxEditorRef } from "@stll/folio-react";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";
import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import {
  refuseSend,
  type SendFailure,
  sendFailures,
} from "@/__fixtures__/chat-send-refusal";
import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { ChatQueueItem } from "@/features/chat/chat-queue";
import type { WebApiRoutes } from "@/lib/api-contract";
import { type ChatThreadId, getChatThreadKey } from "@/lib/chat-thread-ref";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

// Every surface that shows a stored chat, mounted as the app mounts it over a
// fake server: a plain chat's citation offers the check and names that chat,
// and a chat that cannot send says why and how to go on.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
// Match Vite's worker asset import without replacing a surface or its runtime.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: previousFetch.preconnect,
});

const { Editor } = await import("@tiptap/core");
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider } = await import("@stll/ui/toast");
const { createEmptyDocument } = await import("@stll/folio-react");
const { markChatStartedHere } =
  await import("@/features/chat/chat-started-here");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { ChromeHeaderActionsSlot } = await import("@/lib/chrome-header-actions");
const { roleOptions } = await import("@/lib/auth-queries");
const { useChatAnonymizedStore } = await import("@/lib/chat-anonymized-store");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { templateChatThreadOptions } = await import("@/features/chat/queries");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const {
  claimQueuedChatSend,
  queueChatSend,
  queuedChatSendStatus,
  settleQueuedChatSend,
} = await import("@/features/chat/queued-chat-sends");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { DockedChatStackProvider } =
  await import("@/components/chat/docked-chat-stack");
const { FileChatOverlay } =
  await import("@/components/ai-suggestions/file-chat-overlay");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const { useLatestCallback, useLayoutSyncEffect, useMountEffect } =
  await import("@stll/ui/effects");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const { ChatTabPanel } = await import("@/components/inspector/chat-tab-panel");
const { INSPECTOR_FOCUS_INTENT } =
  await import("@/components/inspector/inspector-store-types");
const { releaseInlinePdfTab, useInlinePdfTabs } =
  await import("@/components/inspector/inline-pdf-tabs");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { CurrentFileFieldSync } =
  await import("@/components/inspector/current-file-field-sync");
const { useUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");
const { InspectorFieldLifecycle } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/full-view-document-tab");
const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { FILE_CHAT_DRAFT_DELIVERY } =
  await import("@/components/inspector/inspector-store-types");
const { composerText } = await import("@/components/chat-editor-source");
const { PDF_SELECTION_CHAT, PdfSelectionToolbar } =
  await import("@/components/pdf/pdf-selection-toolbar");
const { SKILL_BUILDER_SKILL_NAME } =
  await import("@/features/chat/thread-active-skill-store");
const { TemplateStudioChat } =
  await import("@/routes/knowledge/-components/template-studio-chat");
const { createTemplateStudio, TemplateStudioContext } =
  await import("@/routes/knowledge/-components/template-studio-store");
const { ChatThreadPage } =
  await import("@/routes/_protected.chat/-components/chat-thread.page");
const { ChatIndexPage } =
  await import("@/routes/_protected.chat/-components/chat-index.page");

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-0000000000d1");
const NEXT_THREAD_ID = toChatThreadId("00000000-0000-7000-8000-0000000000d2");
const TEMPLATE_ID = "00000000-0000-7000-8000-0000000000e1";

const cited = {
  ...dockedChatLegalPayloads.decision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000301"),
} satisfies PublicCaseLawDecision;

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const threadRef = { scope: "global", threadId: THREAD_ID } as const;

/** A thread the server stores, or a new chat it holds no row for. */
type ServedThread =
  | { type: "stored"; usedAnonymization: boolean }
  | { type: "new" }
  // Stored, with its first message still in the queue.
  | { type: "queued" };

const storedThread = (usedAnonymization: boolean) =>
  ({
    access: { type: "owner" as const, sharing: "private" as const },
    authorship: { type: "owner" as const },
    activeSkill: null,
    activeTurnId: null,
    activeTurnSteering: "not_steerable",
    activeTurnApprovals: null,
    attachedFiles: { fileCount: 0, files: [] },
    context: EMPTY_CHAT_CONTEXT,
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    lastActivityAt: "2026-01-01T00:00:12.000Z",
    messages: [
      {
        createdAt: "2026-01-01T00:00:10.000Z",
        edited: false,
        id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c1"),
        parts: [{ type: "text", content: "Does the period run anew?" }],
        revision: 0,
        role: "user",
      },
      {
        createdAt: "2026-01-01T00:00:12.000Z",
        edited: false,
        id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c2"),
        metadata: { turnOutcome: { type: "completed" } },
        parts: [
          {
            type: "text",
            content: `The debtor acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})).`,
          },
        ],
        revision: 0,
        role: "assistant",
      },
    ],
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    runTarget: { kind: "cloud", approvals: "ask" },
    runTargetSource: "chat",
    threadExists: true,
    threadRevision: "2026-01-01T00:00:12.000Z",
    usedAnonymization,
    webSearchAvailable: false,
    webSearchEnabled: false,
  }) satisfies ThreadResponse;

const newThread = () =>
  ({
    ...storedThread(false),
    lastActivityAt: null,
    messages: [],
    runTargetSource: "available",
    threadExists: false,
    threadRevision: null,
  }) satisfies ThreadResponse;

const queuedThread = () =>
  ({ ...storedThread(false), messages: [] }) satisfies ThreadResponse;

const waitingMessage = () =>
  ({
    attachmentCount: 0,
    createdAt: "2026-01-01T00:00:20.000Z",
    id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c8"),
    position: 1,
    preview: "Run later",
    refusalCode: null,
    revision: 0,
    runTarget: null,
    senderUserId: user.id,
    sendMode: CHAT_SEND_MODE.rawOverride,
  }) satisfies ChatQueueItem;

const servedThread = (thread: ServedThread) => {
  switch (thread.type) {
    case "new":
      return newThread();
    case "queued":
      return queuedThread();
    case "stored":
      return storedThread(thread.usedAnonymization);
    default:
      thread satisfies never;
      return panic("Unhandled served thread");
  }
};

const clients: InstanceType<typeof QueryClient>[] = [];
/** Every check requested, as the endpoint would receive it. */
const checks: unknown[] = [];
/** Every chat whose messages were read, by its path. */
const threadReads: string[] = [];
/** Every turn posted, as the endpoint would receive it. */
const turns: unknown[] = [];
/** Every request to stop a turn, by its path. */
const turnStops: string[] = [];
/** Each posted turn's connection: aborted once the page stops the turn. */
const turnSignals: AbortSignal[] = [];
/** Every message the page queued behind the chat's turn. */
const queuedMessages: unknown[] = [];

/** The server took the turn and answered it. */
const answered = () =>
  new Response(
    [
      { type: "RUN_STARTED", timestamp: 1 },
      { type: "RUN_FINISHED", finishReason: "stop", timestamp: 2 },
    ]
      .map((event) =>
        JSON.stringify({ ...event, runId: "run-1", threadId: THREAD_ID }),
      )
      .map((event) => `data: ${event}\n\n`)
      .join(""),
    {
      headers: {
        "content-type": "text/event-stream",
        [CHAT_RESPONSE_HEADER.turnId]: "00000000-0000-7000-8000-0000000000b1",
      },
    },
  );

type ServeOptions = {
  refusal?: SendFailure | "attachment";
  thread: ServedThread;
  /** Whether the read that says if AI can run succeeds, at each read. */
  availability?: () => "read" | "failed" | Promise<"read" | "failed">;
  /** What that read answers. */
  ai?: OrganizationAIAvailability;
  /** A new thread's read, which stays open until it is answered. */
  newThreadRead?: Promise<ThreadResponse>;
  /** How the server answers a posted turn; it takes none unless told to. */
  answerTurn?: () => Promise<Response> | undefined;
  /** What to ask next, under the chat's answer. */
  followUps?: readonly string[];
  /** Whether a message queued behind the turn is there on the next read. */
  keepsQueue?: boolean;
  /** The chat another session stored first for an open file. */
  fileThreadStoredElsewhere?: string;
};

const serve = ({
  thread,
  refusal,
  availability = () => "read",
  ai = aiAvailableResponse(),
  newThreadRead,
  answerTurn = () => undefined,
  followUps,
  keepsQueue = false,
  fileThreadStoredElsewhere,
}: ServeOptions) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (/\/chat\/threads\/[^/]+\/messages$/u.test(pathname)) {
        threadReads.push(pathname);
        if (refusal && turns.length > 0) {
          return await refuseSend(refusal);
        }
        return Response.json(
          thread.type === "new"
            ? await (newThreadRead ?? newThread())
            : servedThread(thread),
        );
      }
      if (/\/turns\/[^/]+\/cancel$/u.test(pathname)) {
        turnStops.push(pathname);
      }
      if (/\/chat\/threads\/[^/]+\/queue$/u.test(pathname)) {
        if (request.method === "GET") {
          return Response.json({
            hold: null,
            items:
              thread.type === "queued" ||
              (keepsQueue && queuedMessages.length > 0)
                ? [waitingMessage()]
                : [],
          });
        }
        queuedMessages.push(await request.json());
        if (keepsQueue) {
          return Response.json({ item: waitingMessage() });
        }
        return Response.json({
          item: {
            attachmentCount: 0,
            createdAt: "2026-01-01T00:00:20.000Z",
            id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c9"),
            position: 1,
            preview: "",
            refusalCode: null,
            revision: 0,
            runTarget: null,
            senderUserId: user.id,
            sendMode: CHAT_SEND_MODE.rawOverride,
          } satisfies ChatQueueItem,
        });
      }
      if (
        pathname.endsWith("/organization-settings/ai-availability") &&
        (await availability()) === "read"
      ) {
        return Response.json(ai);
      }
      if (followUps !== undefined && pathname.endsWith("/suggested-prompts")) {
        return Response.json({ prompts: followUps });
      }
      if (
        fileThreadStoredElsewhere !== undefined &&
        pathname.endsWith("/file-thread")
      ) {
        return Response.json(
          request.method === "GET"
            ? { ...newThread(), filePropertyId: null, threadId: null }
            : { ...storedThread(false), threadId: fileThreadStoredElsewhere },
        );
      }
      if (pathname.endsWith("/chat/template-thread/rotate")) {
        return Response.json({ threadId: NEXT_THREAD_ID });
      }
      if (pathname.endsWith("/v1/chat") && request.method === "POST") {
        turnSignals.push(request.signal);
        turns.push(await request.json());
        if (refusal) {
          return await refuseSend(refusal);
        }
        const answer = await answerTurn();
        if (answer !== undefined) {
          return answer;
        }
      }
      if (pathname.endsWith("/case/citations/check")) {
        checks.push(await request.json());
      }
      // What a surface reads beside the chat is not what this suite is about.
      return Response.json({ message: "Not served" }, { status: 503 });
    },
    { preconnect: previousFetch.preconnect },
  );
};

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(async () => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
  await import("./linked-citation-check");
});
afterEach(() => {
  testing.cleanup();
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  checks.length = 0;
  turns.length = 0;
  turnSignals.length = 0;
  turnStops.length = 0;
  threadReads.length = 0;
  queuedMessages.length = 0;
  __resetChatRequestStateForTests();
  useChatDraftStore.setState({ draftsByThreadKey: {}, noticesByThreadKey: {} });
  useChatAnonymizedStore.setState({ sendModes: {} });
  // What a case left waiting or refused is not the next one's question.
  settleQueuedChatSend(threadRef, "sent");
  queueChatSend(threadRef, "");
  claimQueuedChatSend(threadRef);
  settleQueuedChatSend(threadRef, "sent");
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  useInspectorCommandStore.setState({
    pdfPassage: null,
    pendingFileChatDraft: null,
  });
  useReviewStore.setState({ sessions: {} });
  publishDocument = null;
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  await unregisterDomEnvironment();
});

/** The tab the skill page opens to build a skill beside its files. */
const openSkillBuildTab = () => {
  useInspectorTabsStore.getState().openChat({
    id: THREAD_ID,
    activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
  const tab = useInspectorTabsStore
    .getState()
    .tabs.find(({ id }) => id === THREAD_ID);
  return tab?.type === "chat" ? tab : panic("The skill page opened no chat");
};

const SkillBuildChat = () => {
  const [tab] = useState(openSkillBuildTab);
  return (
    <ChatTabPanel
      onClose={() => undefined}
      onLabelContextMenu={() => undefined}
      tab={tab}
    />
  );
};

type BesideDocument = {
  editorRef: RefObject<DocxEditorRef | null>;
  view: EditorView | null;
  viewRef: RefObject<EditorView | null>;
};

type DocumentWithChatProps = {
  Chat: ComponentType<BesideDocument>;
};

const REOPEN = "Reopen the document";

/** An open document and its chat, which follows once the document is in. */
const OpenDocumentWithChat = ({ Chat }: DocumentWithChatProps) => {
  const [document] = useState(() =>
    createEmptyDocument({ initialText: "The lease ends in May." }),
  );
  const editorRef = useRef<DocxEditorRef>(null);
  const viewRef = useRef<EditorView>(null);
  const [view, setView] = useState<EditorView | null>(null);
  const takeView = useLatestCallback((ready: EditorView | null) => {
    viewRef.current = ready;
    setView(ready);
  });
  const [hasDocument, setHasDocument] = useState(false);
  useMountEffect(() => {
    setHasDocument(true);
  });
  return (
    <>
      <DocxEditor
        accessibleName="Lease"
        document={document}
        onEditorViewReady={takeView}
        ref={editorRef}
        showOutline={false}
        showTemplateDirectives={false}
        showToolbar={false}
      />
      <Suspense fallback={null}>
        {hasDocument && (
          <Chat editorRef={editorRef} view={view} viewRef={viewRef} />
        )}
      </Suspense>
    </>
  );
};

const DocumentWithChat = ({ Chat }: DocumentWithChatProps) => {
  const [openings, setOpenings] = useState(1);
  return (
    <>
      <button
        onClick={() => {
          setOpenings((count) => count + 1);
        }}
        type="button"
      >
        {REOPEN}
      </button>
      <OpenDocumentWithChat Chat={Chat} key={openings} />
    </>
  );
};

const StudioChatBeside = ({ editorRef, view, viewRef }: BesideDocument) => (
  <TemplateStudioChat
    awaitView={async () => await Promise.resolve(viewRef.current)}
    documentChangeRef={{ current: null }}
    editorRef={editorRef}
    editorView={view}
    ensureView={() => {
      editorRef.current?.ensureEditorView({ focus: false });
    }}
    fileName="lease.docx"
    getView={() => viewRef.current}
    templateId={TEMPLATE_ID}
    write={() => false}
  />
);

/** The studio's chat beside its editor: it sends only once the editor's text
 *  can be read. */
const StudioChat = () => {
  const [studio] = useState(() =>
    createTemplateStudio({
      updatedAt: "2026-03-16T00:00:00.000Z",
      templateId: TEMPLATE_ID,
      fields: [],
    }),
  );
  return (
    <TemplateStudioContext value={studio}>
      <DocumentWithChat Chat={StudioChatBeside} />
    </TemplateStudioContext>
  );
};

const FileChatBeside = ({ editorRef }: BesideDocument) => (
  <FileChatOverlay
    activeDraft={{
      fileName: "lease.docx",
      originChatMessageId: "00000000-0000-7000-8000-0000000000e1",
      originChatThreadId: THREAD_ID,
      toolCallId: "draft-lease",
    }}
    chatThreadId={THREAD_ID}
    docxEditable
    docxEditorRef={editorRef}
    draftPersistence={{ status: "idle" }}
    onNewThread={() => undefined}
  />
);

/** The chat over a document that the editor beside it holds open. */
const EditedDocumentChat = () => (
  <DockedChatStackProvider>
    <DocumentWithChat Chat={FileChatBeside} />
  </DockedChatStackProvider>
);

type Surface = { surface: string; element: () => ReactNode };

/** The surfaces that show a stored chat. */
const STORED_CHAT_SURFACES: readonly Surface[] = [
  {
    surface: "the chat page",
    element: () => (
      <ChatThreadPage threadRef={{ scope: "global", threadId: THREAD_ID }} />
    ),
  },
  {
    surface: "the inspector's chat tab",
    element: () => (
      <ChatTabPanel
        onClose={() => undefined}
        onLabelContextMenu={() => undefined}
        tab={{
          type: "chat",
          id: THREAD_ID,
          label: "Limitation",
          contextMatterIds: [],
        }}
      />
    ),
  },
  {
    surface: "the chat that builds a skill",
    element: () => <SkillBuildChat />,
  },
  {
    surface: "the chat over a document",
    element: () => (
      <DockedChatStackProvider>
        <FileChatOverlay
          chatThreadId={THREAD_ID}
          draftPersistence={{ status: "idle" }}
          onNewThread={() => undefined}
        />
      </DockedChatStackProvider>
    ),
  },
  {
    surface: "the template studio's chat",
    element: () => <StudioChat />,
  },
];

/** Every surface with a composer that sends to a chat. */
const COMPOSER_SURFACES: readonly Surface[] = [
  ...STORED_CHAT_SURFACES,
  { surface: "the new-chat page", element: () => <ChatIndexPage /> },
];

/** The surface's composer; a document beside it is a textbox too. */
const mountedComposers = () =>
  testing.screen
    .queryAllByRole("textbox")
    .flatMap((textbox) =>
      "editor" in textbox && textbox.editor instanceof Editor
        ? [textbox.editor]
        : [],
    );

const insertInBox = (words: string) => {
  for (const composer of mountedComposers()) {
    composer.commands.insertContent(words);
  }
};

const write = async (words: string) => {
  await testing.waitFor(() => expect(mountedComposers().length).toBe(1));
  insertInBox(words);
};

/** Saves the edits of the document on screen when the page is left. */
let publishDocument: (() => Promise<void>) | null = null;

const EditedDocument = ({ publish }: { publish: () => Promise<void> }) => {
  const [isDirty, setIsDirty] = useState(true);
  const save = async () => {
    await publish();
    setIsDirty(false);
    return true;
  };
  useUnsavedWork({
    surface: "pdf-content-editor",
    guard: "decide-navigation",
    isDirty,
    leavesWork: ({ current, next }) => current.pathname !== next.pathname,
    shouldBlockNavigation: async () => !(await save()),
    onSessionChange: { type: "save", save },
  });
  return (
    <InspectorFieldLifecycle
      entityId={leaseFile.entityId}
      fieldId={leaseFile.id}
    />
  );
};

/** The inspector's own follow-up of a file that got a newer version. */
const FileFieldSync = () => {
  const tabs = useInspectorTabsStore((state) => state.tabs);
  return tabs.map((tab) =>
    tab.type === "pdf" ? (
      <CurrentFileFieldSync
        isActive={false}
        isFieldIdPinned={false}
        key={tab.renderId}
        tab={tab}
      />
    ) : null,
  );
};

const openSurface = async (element: () => ReactNode, workspaceId?: string) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { workspaces: [], features: { timeBilling: false } },
  );
  client.setQueryData(decisionOptions(cited.id).queryKey, cited);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    citationCheckSettings("enabled"),
  );
  client.setQueryData(
    templateChatThreadOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: { templateId: TEMPLATE_ID, userId: user.id },
    }).queryKey,
    THREAD_ID,
  );
  const root = router.createRootRoute({
    component: () => (
      <>
        {publishDocument && <FileFieldSync />}
        <router.Outlet />
      </>
    ),
  });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path:
      workspaceId === undefined
        ? "/chat/$threadId"
        : "/chat/workspaces/$workspaceId/$threadId",
    component: () => (
      <ChatEditorProvider>
        <header>
          <ChromeHeaderActionsSlot />
        </header>
        {element()}
      </ChatEditorProvider>
    ),
  });
  const DocumentWithSideChat = () => {
    const active = useInspectorTabsStore(({ tabs, activeId }) =>
      tabs.find((tab) => tab.id === activeId),
    );
    return (
      <>
        {publishDocument && <EditedDocument publish={publishDocument} />}
        {active?.type === "chat" && (
          <ChatEditorProvider>
            <ChatTabPanel
              tab={active}
              onClose={() => undefined}
              onLabelContextMenu={() => undefined}
            />
          </ChatEditorProvider>
        )}
      </>
    );
  };
  const documentPage = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/$viewId/document",
    component: DocumentWithSideChat,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([page, documentPage]),
    ]),
    history: router.createMemoryHistory({
      initialEntries: [
        workspaceId === undefined
          ? `/chat/${THREAD_ID}`
          : `/chat/workspaces/${workspaceId}/${NEXT_THREAD_ID}`,
      ],
    }),
    isServer: false,
  });
  await appRouter.load();
  testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <WebReaderPresentationProvider>
                <AIAvailabilityProvider>
                  <router.RouterProvider router={appRouter} />
                </AIAvailabilityProvider>
                <ToastProvider closeLabel="Close notification" />
              </WebReaderPresentationProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  return appRouter;
};

const checkButton = () =>
  [...document.querySelectorAll('[data-slot="reference-peek"] button')].find(
    (button) => button.textContent.trim() === "Check citation",
  );

/** A docked surface keeps a resumed conversation behind its reopen control. */
const reopenButton = () =>
  testing.screen.queryByRole("button", { name: messages.chat.aiThread });

const leaseFile = {
  id: "lease-field",
  entityId: "lease",
  workspaceId: "00000000-0000-7000-8000-0000000000a2",
  label: "Lease",
  fileName: "Lease.pdf",
  mimeType: "application/pdf",
  pdfFileId: null,
};

test("swapping the main chat and a PDF keeps both visible in either direction", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  const inspector = useInspectorTabsStore.getState();
  inspector.openFile({ ...leaseFile, facet: "metadata" });
  const appRouter = await openSurface(() => (
    <ChatThreadPage threadRef={threadRef} />
  ));
  const ordinary = { name: messages.inspector.moveToSide };
  const swap = { name: messages.inspector.swapViews };
  await testing.screen.findByRole("button", ordinary);
  inspector.setMinimized(true);
  inspector.setFileFacet(leaseFile.id, "preview");
  expect(testing.screen.queryByRole("button", swap)).toBeNull();
  inspector.setMinimized(false);
  testing.fireEvent.click(await testing.screen.findByRole("button", swap));
  await testing.waitFor(() => {
    expect(appRouter.state.location.search).toMatchObject({
      entity: leaseFile.entityId,
      field: leaseFile.id,
    });
    const { activeId, minimized } = useInspectorTabsStore.getState();
    expect(activeId).toBe(THREAD_ID);
    expect(minimized).toBe(false);
  });
  testing.fireEvent.click(await testing.screen.findByRole("button", swap));
  await testing.waitFor(() => {
    expect(appRouter.state.location.pathname).toBe(`/chat/${THREAD_ID}`);
    const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
    expect(activeId).toBe(leaseFile.id);
    expect(minimized).toBe(false);
    expect(tabs).toHaveLength(1);
    expect(tabs.at(0)).toMatchObject({ id: leaseFile.id, facet: "preview" });
  });
});

test("swapping a PDF with unsaved edits opens the version they were saved as", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  const savedFieldId = "lease-field-edited";
  useInspectorTabsStore.getState().openFile({ ...leaseFile, facet: "preview" });
  let saves = false;
  const flush = mock(async (): Promise<boolean> => {
    const session = useInlinePdfTabs.getState()[leaseFile.id];
    if (saves && session) {
      useInlinePdfTabs.setState({
        [leaseFile.id]: {
          ...session,
          dirty: false,
          editorRef: {
            current: { dirty: false, flush, downloadField: async () => null },
          },
          receipt: { fieldId: savedFieldId, versionId: "second" },
        },
      });
    }
    return saves;
  });
  useInlinePdfTabs.setState({
    [leaseFile.id]: {
      dirty: true,
      source: {
        workspaceId: leaseFile.workspaceId,
        entityId: leaseFile.entityId,
        fieldId: leaseFile.id,
        fileName: leaseFile.fileName,
        propertyId: "file",
        versionId: "first",
      },
      editorRef: {
        current: { dirty: true, flush, downloadField: async () => null },
      },
      receipt: null,
    },
  });
  try {
    const appRouter = await openSurface(() => (
      <ChatThreadPage threadRef={threadRef} />
    ));
    const before = appRouter.state.location.href;
    const swap = { name: messages.inspector.swapViews };
    testing.fireEvent.click(await testing.screen.findByRole("button", swap));
    await testing.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    await testing.act(async () => await Promise.resolve());
    expect(appRouter.state.location.href).toBe(before);
    expect(useInspectorTabsStore.getState().activeId).toBe(leaseFile.id);

    saves = true;
    testing.fireEvent.click(testing.screen.getByRole("button", swap));
    await testing.waitFor(() => {
      expect(appRouter.state.location.search).toMatchObject({
        field: savedFieldId,
      });
      const { activeId, tabs } = useInspectorTabsStore.getState();
      expect(activeId).toBe(THREAD_ID);
      expect(tabs.filter(({ type }) => type === "pdf")).toMatchObject([
        { id: savedFieldId, metadataLane: "expanded" },
      ]);
    });
  } finally {
    releaseInlinePdfTab(leaseFile.id);
  }
});

test.each([
  { reader: "stays there", end: NEXT_THREAD_ID },
  { reader: "comes back", end: THREAD_ID },
])(
  "opening another chat while the PDF is saved ends the swap, when the reader $reader",
  async ({ end }) => {
    serve({ thread: { type: "stored", usedAnonymization: false } });
    useInspectorTabsStore
      .getState()
      .openFile({ ...leaseFile, facet: "preview" });
    const save = Promise.withResolvers<boolean>();
    const flush = mock(async () => await save.promise);
    useInlinePdfTabs.setState({
      [leaseFile.id]: {
        dirty: true,
        source: {
          workspaceId: leaseFile.workspaceId,
          entityId: leaseFile.entityId,
          fieldId: leaseFile.id,
          fileName: leaseFile.fileName,
          propertyId: "file",
          versionId: "first",
        },
        editorRef: {
          current: { dirty: true, flush, downloadField: async () => null },
        },
        receipt: null,
      },
    });
    try {
      const appRouter = await openSurface(() => (
        <ChatThreadPage threadRef={threadRef} />
      ));
      const start = appRouter.latestLocation.href;
      const swap = { name: messages.inspector.swapViews };
      testing.fireEvent.click(await testing.screen.findByRole("button", swap));
      await testing.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
      await appRouter.navigate({ href: `/chat/${NEXT_THREAD_ID}` });
      if (end === THREAD_ID) {
        await appRouter.navigate({ href: start });
      }
      await testing.act(async () => {
        save.resolve(true);
        await nextMacrotask();
      });
      expect(appRouter.latestLocation.pathname).toBe(`/chat/${end}`);
      const { activeId, tabs } = useInspectorTabsStore.getState();
      expect(activeId).toBe(leaseFile.id);
      expect(tabs).toHaveLength(1);
    } finally {
      releaseInlinePdfTab(leaseFile.id);
    }
  },
);

test("swapping back from a document saved on the way shows the saved file", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  const savedFieldId = "lease-field-edited";
  const entityKey: readonly unknown[] = entityOptions(
    leaseFile.workspaceId,
    leaseFile.entityId,
  ).queryKey;
  const fields = (id: string) => ({
    fields: [
      {
        id,
        propertyId: "file",
        content: {
          type: "file",
          fileName: leaseFile.fileName,
          mimeType: leaseFile.mimeType,
        },
      },
    ],
  });
  const inspector = useInspectorTabsStore.getState();
  inspector.openFile({ ...leaseFile, propertyId: "file", facet: "preview" });
  inspector.openTask({
    taskId: "unrelated",
    workspaceId: leaseFile.workspaceId,
  });
  inspector.setActive(leaseFile.id);
  const otherFileId = "schedule-field";
  publishDocument = async () => {
    // Another file of the entity, kept open first for its own edits.
    useInlinePdfTabs.setState({
      [otherFileId]: {
        dirty: false,
        source: {
          workspaceId: leaseFile.workspaceId,
          entityId: leaseFile.entityId,
          fieldId: otherFileId,
          fileName: "Schedule.pdf",
          propertyId: "schedule",
          versionId: "first",
        },
        editorRef: { current: null },
        receipt: null,
      },
    });
    useInspectorTabsStore.setState(({ tabs }) => ({
      tabs: [
        {
          ...leaseFile,
          type: "pdf",
          id: otherFileId,
          fileName: "Schedule.pdf",
          propertyId: "schedule",
        },
        ...tabs,
      ],
    }));
    // The save reads the version back before the page may be left.
    clients.at(-1)?.setQueryData(entityKey, fields(savedFieldId));
    await testing.waitFor(() =>
      expect(
        useInspectorTabsStore
          .getState()
          .tabs.some((tab) => tab.id === savedFieldId),
      ).toBe(true),
    );
  };
  const appRouter = await openSurface(() => (
    <ChatThreadPage threadRef={threadRef} />
  ));
  clients.at(-1)?.setQueryData(entityKey, fields(leaseFile.id));
  const swap = { name: messages.inspector.swapViews };
  testing.fireEvent.click(await testing.screen.findByRole("button", swap));
  await testing.waitFor(() =>
    expect(useInspectorTabsStore.getState().activeId).toBe(THREAD_ID),
  );
  testing.fireEvent.click(await testing.screen.findByRole("button", swap));
  await testing.waitFor(() => {
    expect(appRouter.state.location.pathname).toBe(`/chat/${THREAD_ID}`);
    const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
    expect(tabs.some(({ type }) => type === "chat")).toBe(false);
    expect({ activeId, minimized }).toEqual({
      activeId: savedFieldId,
      minimized: false,
    });
    expect(tabs.find(({ id }) => id === savedFieldId)).toMatchObject({
      facet: "preview",
      metadataLane: "closed",
    });
  });
});

test("a passage shown earlier leaves the first answer of the file's chat open", async () => {
  serve({
    thread: { type: "new" },
    answerTurn: async () => await Promise.resolve(answered()),
  });
  markChatStartedHere(THREAD_ID);
  useInspectorTabsStore.getState().openFile({ ...leaseFile, facet: "preview" });
  useInspectorCommandStore
    .getState()
    .requestPdfPassage({ tabId: leaseFile.id, text: "lease term" });
  await openSurface(
    () => (
      <DockedChatStackProvider>
        <FileChatOverlay
          workspaceId={leaseFile.workspaceId}
          activeFile={{
            entityId: leaseFile.entityId,
            fileFieldId: leaseFile.id,
            fileName: leaseFile.fileName,
          }}
          chatThreadId={THREAD_ID}
          draftPersistence={{ status: "idle" }}
          onNewThread={() => undefined}
        />
      </DockedChatStackProvider>
    ),
    leaseFile.workspaceId,
  );
  await write("When does it end?");
  await testing.waitFor(() => expect(isReadyToSend()).toBe(true));
  testing.fireEvent.click(sendButton() ?? panic("Expected the action"));
  await testing.waitFor(() => expect(turns).toHaveLength(1));
  const hide = { name: messages.chat.hideThread };
  expect(await testing.screen.findByRole("button", hide)).not.toBeNull();
  testing.act(() => {
    useInspectorCommandStore
      .getState()
      .requestPdfPassage({ tabId: leaseFile.id, text: "lease term" });
  });
  expect(testing.screen.queryByRole("button", hide)).toBeNull();
});

test("moving a file chat to main restores Preview with the conversation tucked away", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  useInspectorTabsStore.getState().openFile({
    ...leaseFile,
    metadataLane: "expanded",
    facet: "metadata",
  });
  await openSurface(
    () => (
      <DockedChatStackProvider>
        <FileChatOverlay
          workspaceId={leaseFile.workspaceId}
          activeFile={{
            entityId: leaseFile.entityId,
            fileFieldId: leaseFile.id,
            fileName: leaseFile.fileName,
          }}
          chatThreadId={THREAD_ID}
          draftPersistence={{ status: "idle" }}
          onNewThread={() => undefined}
        />
      </DockedChatStackProvider>
    ),
    leaseFile.workspaceId,
  );

  const move = { name: messages.inspector.moveToMain };
  const hide = { name: messages.chat.hideThread };
  const link = await testing.screen.findByRole("link", move);
  testing.fireEvent.click(link, { metaKey: true });
  expect(useInspectorTabsStore.getState().tabs.at(0)).toMatchObject({
    facet: "metadata",
  });
  testing.fireEvent.click(link);
  await testing.waitFor(() => {
    const { tabs, activeId, minimized } = useInspectorTabsStore.getState();
    expect(activeId).toBe(leaseFile.id);
    expect(minimized).toBe(false);
    expect(tabs.at(0)).toMatchObject({
      id: leaseFile.id,
      facet: "preview",
      metadataLane: "closed",
    });
    expect(reopenButton()).not.toBeNull();
  });
  expect(testing.screen.queryByRole("button", hide)).toBeNull();
  testing.fireEvent.click(
    testing.screen.getByRole("button", { name: messages.chat.aiThread }),
  );
  expect(testing.screen.queryByRole("link", move)).toBeNull();
  testing.fireEvent.click(testing.screen.getByRole("button", hide));
  testing.fireEvent.click(
    testing.screen.getByRole("button", { name: messages.chat.aiThread }),
  );
  testing.fireEvent.keyDown(window, { key: "Escape" });
  expect(reopenButton()).not.toBeNull();

  const reveal = (tabId: string) =>
    testing.act(() => {
      useInspectorCommandStore
        .getState()
        .requestPdfPassage({ tabId, text: "lease term" });
    });
  for (let click = 0; click < 2; click++) {
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: messages.chat.aiThread }),
    );
    if (click === 0) {
      reveal("another-file");
    }
    expect(testing.screen.queryByRole("button", hide)).not.toBeNull();
    reveal(leaseFile.id);
    expect(reopenButton()).not.toBeNull();
  }
});

test("a letter typed as a document's new chat opens is kept with the new chat", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  const opened = Promise.withResolvers<ChatThreadId>();
  const Opened = ({ threadId }: { threadId: ChatThreadId }) => {
    useLayoutSyncEffect(() => {
      if (threadId !== THREAD_ID) {
        // After the commit, before the browser's next task.
        queueMicrotask(() => {
          insertInBox("x");
          opened.resolve(threadId);
        });
      }
    }, [threadId]);
    return null;
  };
  const DocumentChat = () => {
    const [threadId, setThreadId] = useState(THREAD_ID);
    return (
      <>
        <FileChatOverlay
          chatThreadId={threadId}
          draftPersistence={{ status: "idle" }}
          onNewThread={(next) => {
            startTransition(() => {
              setThreadId(next);
            });
          }}
        />
        <Opened threadId={threadId} />
      </>
    );
  };
  await openSurface(() => (
    <DockedChatStackProvider>
      <DocumentChat />
    </DockedChatStackProvider>
  ));
  await write("Words");
  const stored = (threadId: ChatThreadId) =>
    JSON.stringify(
      useChatDraftStore
        .getState()
        .getDraft(getChatThreadKey({ scope: "global", threadId }))?.doc ?? null,
    );
  await testing.waitFor(() => expect(stored(THREAD_ID)).toContain("Words"));
  testing.fireEvent.click(
    await testing.screen.findByRole("button", { name: messages.chat.newChat }),
  );
  const next = await opened.promise;
  await testing.waitFor(() => expect(stored(next)).toContain('"x"'));
  expect(stored(THREAD_ID)).toContain('"Words"');
  expect(boxText()).toBe("x");
});

test.each([
  { choice: "kept", name: messages.docxReview.keepInReview },
  { choice: "dismissed", name: messages.common.dismiss },
])(
  "/new with a message sends it with its file to the new chat once suggestions are $choice",
  async ({ name }) => {
    serve({
      thread: { type: "new" },
      answerTurn: async () => await Promise.resolve(answered()),
    });
    markChatStartedHere(THREAD_ID);
    const workspaceId = "00000000-0000-7000-8000-0000000000a2";
    useReviewStore.getState().appendSuggestions("lease", [
      {
        applyMode: null,
        area: "Spelling",
        blockId: "b-001",
        id: "suggestion",
        origin: "chat",
        pendingOperation: null,
        preview: {
          type: "replaceInBlock",
          contextBefore: "",
          before: "x",
          after: "y",
          contextAfter: "",
        },
        proposalBatchId: "proposal",
        revisionIds: null,
        severity: "low",
        snapshot: null,
        status: "pending",
        summary: "Spelling",
        type: "replaceInBlock",
        undoHandle: null,
      },
    ]);
    const opened: ChatThreadId[] = [];
    const FileChat = () => {
      const [threadId, setThreadId] = useState(THREAD_ID);
      return (
        <FileChatOverlay
          workspaceId={workspaceId}
          activeFile={{
            entityId: "lease",
            fileFieldId: "lease-field",
            fileName: "Lease.pdf",
          }}
          chatThreadId={threadId}
          draftPersistence={{ status: "idle" }}
          onNewThread={(next) => {
            opened.push(next);
            startTransition(() => {
              setThreadId(next);
            });
          }}
        />
      );
    };
    await openSurface(
      () => (
        <DockedChatStackProvider>
          <FileChat />
        </DockedChatStackProvider>
      ),
      workspaceId,
    );
    await write(`/new ${QUESTION}`);
    await attachLease();
    await pressWhenEnabled(() =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    const choose = await testing.screen.findByRole("button", { name });
    expect(turns).toEqual([]);
    expect(boxText()).toContain(QUESTION);

    testing.fireEvent.click(choose);
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    await testing.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened).not.toContain(THREAD_ID);
    expect(turns.at(0)).toMatchObject({
      forwardedProps: { threadId: opened.at(0) },
    });
    expect(JSON.stringify(turns.at(0))).toContain(QUESTION);
    expect(JSON.stringify(turns.at(0))).toContain("lease.txt");
    await testing.waitFor(() => expect(boxText()).toBe(""));
    expect(useChatDraftStore.getState().draftsByThreadKey).toEqual({});
  },
);

const openCard = async () => {
  const chip = await testing.waitFor(() => {
    const reopen = reopenButton();
    if (reopen !== null) {
      testing.fireEvent.click(reopen);
    }
    const drawn = document.querySelector("[data-decision-citation]");
    expect(drawn !== null).toBe(true);
    return drawn;
  });
  if (chip !== null) {
    testing.fireEvent.click(chip);
  }
  await testing.waitFor(() =>
    expect(
      document.querySelector('[data-slot="reference-peek"]') !== null,
    ).toBe(true),
  );
};

test.each(STORED_CHAT_SURFACES)(
  "a plain chat on $surface offers the check and names itself",
  async ({ element }) => {
    serve({ thread: { type: "stored", usedAnonymization: false } });
    await openSurface(element);
    await openCard();
    const button = await testing.waitFor(() => {
      const offered = checkButton();
      expect(offered !== undefined).toBe(true);
      return offered;
    });
    expect(checks).toEqual([]);

    if (button !== undefined) {
      testing.fireEvent.click(button);
    }
    await testing.waitFor(() => expect(checks).toHaveLength(1));
    expect(checks.at(0)).toMatchObject({
      cited: { as: "link", decisionId: cited.id, threadId: THREAD_ID },
    });
  },
);

test.each(STORED_CHAT_SURFACES)(
  "an anonymized chat on $surface offers no check",
  async ({ element }) => {
    serve({ thread: { type: "stored", usedAnonymization: true } });
    await openSurface(element);
    await openCard();

    expect(checkButton() === undefined).toBe(true);
  },
);

/** The surfaces whose composer takes the reserved commands. */
const COMMAND_SURFACES = STORED_CHAT_SURFACES.filter(
  ({ surface }) =>
    surface === "the chat page" ||
    surface === "the inspector's chat tab" ||
    surface === "the chat over a document",
);

test.each(COMMAND_SURFACES)(
  "a chat whose only message is queued, on $surface, offers a new chat but no skill to make",
  async ({ element }) => {
    serve({ thread: { type: "queued" } });
    await openSurface(element);
    await testing.waitFor(() => {
      const name = messages.chat.newChat;
      // The chat page offers it as a link, the docked chats as a button.
      const offered = [
        ...testing.screen.queryAllByRole("link", { name }),
        ...testing.screen.queryAllByRole("button", { name }),
      ].filter((control) => !isDisabledControl(control));
      expect(offered.length).toBeGreaterThan(0);
    });
    await write("/make-skill");
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    await testing.waitFor(() =>
      expect(
        testing.screen.queryAllByText(messages.chat.makeSkill.emptyThread)
          .length,
      ).toBeGreaterThan(0),
    );
    expect(turns).toEqual([]);
  },
);

test.each(COMPOSER_SURFACES)(
  "$surface says that AI cannot be reached, and sends once a retry reaches it",
  async ({ element }) => {
    let availability: "read" | "failed" = "failed";
    serve({
      thread: { type: "stored", usedAnonymization: false },
      availability: () => availability,
    });
    await openSurface(element);
    await write("When does the lease end?");
    const send = () =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt });
    // Send says the same for a screen reader; the notice is the status.
    const notices = () =>
      testing.screen
        .queryAllByRole("status")
        .filter(({ textContent }) =>
          textContent.includes(messages.chat.sendErrorProviderUnavailable),
        );

    await testing.waitFor(() => expect(notices().length).toBe(1));
    expect(isDisabledControl(send())).toBe(true);

    availability = "read";
    for (const notice of notices()) {
      testing.fireEvent.click(
        testing
          .within(notice)
          .getByRole("button", { name: messages.common.retry }),
      );
    }
    await testing.waitFor(() => expect(notices().length).toBe(0));
    await pressWhenEnabled(() => send());

    await testing.waitFor(() => expect(turns).toHaveLength(1));
    expect(JSON.stringify(turns.at(0))).toContain("When does the lease end?");
  },
);

const attachLease = async () => {
  testing.fireEvent.click(
    testing.screen.getByRole("button", {
      name: messages.chat.composerMenu.open,
    }),
  );
  testing.fireEvent.click(
    await testing.screen.findByRole("menuitem", {
      name: messages.chat.attachFile,
    }),
  );
  // The chat picker is appended to the body. Studio also has a file input
  // inside its document editor.
  const picker =
    document.querySelector('body > input[type="file"][multiple]') ??
    panic("File picker missing");
  testing.fireEvent.change(picker, {
    target: { files: [new File(["one"], "lease.txt", { type: "text/plain" })] },
  });
  await testing.screen.findAllByText("lease.txt");
};

const recoverySurfaces: readonly Surface[] = [
  ...STORED_CHAT_SURFACES,
  {
    surface: "the matter chat",
    element: () => (
      <ChatThreadPage
        threadRef={{
          scope: "workspace",
          threadId: THREAD_ID,
          workspaceId: "00000000-0000-7000-8000-0000000000a2",
        }}
      />
    ),
  },
];

test.each(
  recoverySurfaces.flatMap((surface) =>
    sendFailures(messages).map(({ refusal }) => ({ ...surface, refusal })),
  ),
)(
  "$surface keeps the draft with its file after $refusal",
  async ({ element, refusal }) => {
    serve({ thread: { type: "stored", usedAnonymization: false }, refusal });
    await openSurface(element);
    await write(QUESTION);
    const textbox = () =>
      testing.screen
        .getAllByRole("textbox")
        .find((box) => "editor" in box && box.editor instanceof Editor) ??
      panic("Composer missing");
    await attachLease();
    await pressWhenEnabled(() =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    await testing.waitFor(() => {
      expect(turns.length).toBeGreaterThan(0);
      expect(textbox().textContent).toContain(QUESTION);
      expect(testing.screen.getAllByText("lease.txt").length).toBeGreaterThan(
        0,
      );
    });
    if (refusal === "computer") {
      // The refusal also appears in a transient toast. The thread retains
      // the instruction after the toast closes.
      await testing.screen.findByText(
        messages.chat.localRun.refusalPermissionAboveLimit,
        {
          selector: "p",
        },
      );
      await testing.screen.findByText(
        messages.chat.localRun.refusalPermissionAboveLimit,
        {
          selector: '[data-slot="toast-title"]',
        },
      );
      expect(
        testing.screen.queryByText(messages.chat.sendDraftRefused),
      ).toBeNull();
    } else if (refusal === "changed page") {
      expect(
        testing.screen.queryByText(messages.session.otherOrganization.title),
      ).toBeNull();
      expect(
        testing.screen.queryByText(messages.chat.sendDraftRefused),
      ).toBeNull();
    } else {
      const expected = {
        offline: messages.chat.sendDraftUnknown,
        server: messages.chat.sendDraftUnknown,
        "changed chat": messages.chat.sendDraftRefused,
        "plan limit": messages.chat.sendDraftLimit,
        "usage limit": messages.chat.sendDraftLimit,
      }[refusal];
      const notice = await testing.screen.findByText(expected);
      expect(notice.getAttribute("role")).toBe("status");
      expect(
        testing.screen.queryByText(messages.chat.replyKept.messageUnconfirmed),
      ).toBeNull();
      await write(" More");
      await testing.waitFor(() =>
        expect(testing.screen.queryByText(expected) === null).toBe(true),
      );
    }
    expect(JSON.stringify(turns.at(0))).toContain("lease.txt");
    expect(
      testing.screen.queryByRole("button", { name: messages.chat.resend }),
    ).toBeNull();
  },
);

/** An answer the server writes piece by piece, as the test hands them over. */
const openAnswer = () => {
  const encoder = new TextEncoder();
  const run = { runId: "run-1", threadId: THREAD_ID };
  const messageId = "00000000-0000-7000-8000-0000000000b2";
  const body = deferred<ReadableStreamDefaultController<Uint8Array>>();
  const response = new Response(
    new ReadableStream<Uint8Array>({ start: (to) => body.resolve(to) }),
    {
      headers: {
        "content-type": "text/event-stream",
        [CHAT_RESPONSE_HEADER.turnId]: "00000000-0000-7000-8000-0000000000b1",
      },
    },
  );
  const send = async (events: readonly object[]) => {
    const to = await body.promise;
    for (const event of events) {
      to.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    }
    return to;
  };
  const add = async (delta: string) =>
    await send([{ type: "TEXT_MESSAGE_CONTENT", messageId, delta }]);
  return {
    response,
    start: async (delta: string) => {
      await send([
        { type: "RUN_STARTED", ...run },
        { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
      ]);
      await add(delta);
    },
    add,
    finish: async () => {
      const to = await send([
        { type: "TEXT_MESSAGE_END", messageId },
        { type: "RUN_FINISHED", finishReason: "stop", ...run },
      ]);
      to.close();
    },
  };
};

test.each([{ direction: "to the side" }, { direction: "to the main view" }])(
  "swapping a chat $direction keeps its running answer, its waiting message and its draft",
  async ({ direction }) => {
    const answer = openAnswer();
    serve({
      thread: { type: "stored", usedAnonymization: false },
      answerTurn: async () => await Promise.resolve(answer.response),
      keepsQueue: true,
    });
    const inspector = useInspectorTabsStore.getState();
    inspector.openFile({ ...leaseFile, facet: "preview" });
    const appRouter = await openSurface(() => (
      <ChatThreadPage threadRef={threadRef} />
    ));
    const swap = async () => {
      testing.fireEvent.click(
        await testing.screen.findByRole("button", {
          name: messages.inspector.swapViews,
        }),
      );
    };
    const isBesideDocument = () =>
      appRouter.state.location.pathname.endsWith("/document") &&
      useInspectorTabsStore.getState().activeId === THREAD_ID;
    const isInMain = () =>
      appRouter.state.location.pathname === `/chat/${THREAD_ID}` &&
      useInspectorTabsStore.getState().activeId === leaseFile.id;
    const [startsAt, endsAt] =
      direction === "to the side"
        ? [isInMain, isBesideDocument]
        : [isBesideDocument, isInMain];
    if (direction === "to the main view") {
      await swap();
    }
    await testing.waitFor(() => expect(startsAt()).toBe(true));

    const send = () =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt });
    await write(QUESTION);
    await pressWhenEnabled(send);
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    await answer.start("The lease on Long Street ");
    await testing.screen.findByText(/The lease on Long Street/u);
    // So the check below that it is gone proves the answer ended.
    testing.screen.getByRole("button", { name: messages.chat.stopResponse });
    await write("Run later");
    testing.fireEvent.keyDown(
      mountedComposers().at(0)?.view.dom ?? panic("Composer missing"),
      { key: "Enter" },
    );
    await testing.waitFor(() => expect(queuedMessages).toHaveLength(1));
    await testing.screen.findByText("Run later");
    await write(NEXT_QUESTION);
    await attachLease();

    await swap();
    await testing.waitFor(() => expect(endsAt()).toBe(true));
    await answer.add("ends in May.");
    await testing.screen.findByText(/The lease on Long Street ends in May\./u);
    await testing.screen.findByText("Run later");
    await testing.screen.findAllByText("lease.txt");
    await testing.waitFor(() => expect(boxText()).toBe(NEXT_QUESTION));
    await answer.finish();
    await testing.waitFor(() =>
      expect(
        testing.screen.queryByRole("button", {
          name: messages.chat.stopResponse,
        }) === null,
      ).toBe(true),
    );
    expect(turns).toHaveLength(1);
    expect(turnSignals.map(({ aborted }) => aborted)).toEqual([false]);
    expect(turnStops).toEqual([]);
    expect(queuedMessages).toHaveLength(1);
    expect(boxText()).toBe(NEXT_QUESTION);
  },
);

const CODEX = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatLocalRunTarget;

const QUESTION = "Which leases end in May?";
const NEXT_QUESTION = "And which in June?";

test("the shield controls the kept attachment and the next question separately", async () => {
  const thread = { type: "stored", usedAnonymization: true } as const;
  serve({ thread, refusal: "attachment" });
  await openSurface(() => <ChatThreadPage threadRef={threadRef} />);
  const shield = () =>
    testing.screen.getByRole("button", { name: messages.chat.anonymizedMode });
  const send = async () =>
    await pressWhenEnabled(() =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
    );
  await write(QUESTION);
  await attachLease();
  await pressWhenEnabled(shield);
  await send();
  await testing.screen.findByText(messages.chat.sendErrorAnonymizationBlocked);
  expect(shield().getAttribute("aria-pressed")).toBe("true");
  expect(turns.at(0)).toMatchObject({
    forwardedProps: { sendMode: CHAT_SEND_MODE.anonymized },
  });
  for (const name of [
    messages.chat.resend,
    messages.chat.sendWithoutAnonymization,
  ]) {
    expect(testing.screen.queryByRole("button", { name })).toBeNull();
  }
  serve({ thread, answerTurn: async () => await Promise.resolve(answered()) });
  await pressWhenEnabled(shield);
  expect(shield().getAttribute("aria-pressed")).toBe("false");
  await send();
  await testing.waitFor(() => expect(turns).toHaveLength(2));
  expect(turns.at(1)).toMatchObject({
    forwardedProps: { sendMode: CHAT_SEND_MODE.rawOverride },
  });
  expect(JSON.stringify(turns.at(1))).toContain(QUESTION);
  expect(JSON.stringify(turns.at(1))).toContain("lease.txt");
  await pressWhenEnabled(shield);
  expect(shield().getAttribute("aria-pressed")).toBe("true");
  await write(NEXT_QUESTION);
  await send();
  await testing.waitFor(() => expect(turns).toHaveLength(3));
  expect(turns.at(2)).toMatchObject({
    forwardedProps: { sendMode: CHAT_SEND_MODE.anonymized },
  });
  expect(JSON.stringify(turns.at(2))).toContain(NEXT_QUESTION);
});

/** The server took no turn, so the page reports the question as not sent. */
const refusal = async () =>
  await testing.waitFor(() =>
    expect(queuedChatSendStatus(threadRef)).toBe("refused"),
  );

test("a question asked into a new chat tab waits for the chat's place, and goes there once", async () => {
  const read = Promise.withResolvers<ThreadResponse>();
  serve({ thread: { type: "new" }, newThreadRead: read.promise });
  markChatStartedHere(threadRef.threadId);
  queueChatSend(threadRef, `<p>${QUESTION}</p>`);
  await openSurface(() => (
    <ChatTabPanel
      onClose={() => undefined}
      onLabelContextMenu={() => undefined}
      tab={{ type: "chat", id: THREAD_ID, label: "", contextMatterIds: [] }}
    />
  ));
  expect(queuedChatSendStatus(threadRef)).toBe("queued");
  expect(turns).toEqual([]);

  // The member chose no place; the server starts the chat on their computer.
  read.resolve({
    ...newThread(),
    runTarget: CODEX,
    runTargetSource: "available",
  });
  await testing.waitFor(() => expect(turns).toHaveLength(1));
  expect(turns.at(0)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });

  // The next turn is the next question: the first one went once.
  await refusal();
  queueChatSend(threadRef, `<p>${NEXT_QUESTION}</p>`);
  await testing.waitFor(() => expect(turns).toHaveLength(2));
  expect(JSON.stringify(turns.at(1))).toContain(NEXT_QUESTION);
});

test.each([
  { first: "is taken", answer: answered, notices: 0 },
  {
    first: "is refused",
    answer: () => Response.json({ message: "Not allowed" }, { status: 403 }),
    notices: 1,
  },
])(
  "a question asked while another one of its chat is sent goes after it, once that one $first",
  async ({ answer, notices }) => {
    const first = Promise.withResolvers<Response>();
    serve({
      thread: { type: "stored", usedAnonymization: false },
      answerTurn: async () =>
        await (turns.length === 1
          ? first.promise
          : Promise.resolve(answered())),
    });
    queueChatSend(threadRef, `<p>${QUESTION}</p>`);
    await openSurface(() => (
      <ChatTabPanel
        onClose={() => undefined}
        onLabelContextMenu={() => undefined}
        tab={{ type: "chat", id: THREAD_ID, label: "", contextMatterIds: [] }}
      />
    ));
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    queueChatSend(threadRef, `<p>${NEXT_QUESTION}</p>`);

    first.resolve(answer());
    await testing.waitFor(() =>
      expect(queuedChatSendStatus(threadRef)).toBeUndefined(),
    );
    // The next one starts its own turn, or waits in the chat's queue behind
    // an answer that still arrives.
    const sent = [...turns, ...queuedMessages].map((message) =>
      JSON.stringify(message),
    );
    expect(sent).toHaveLength(2);
    expect(sent.at(0)).toContain(QUESTION);
    expect(sent.at(1)).toContain(NEXT_QUESTION);
    // Why the first one did not go is said, the next one notwithstanding.
    await testing.waitFor(() =>
      expect(
        testing.screen.queryAllByText(messages.errors.apiCodes.forbidden)
          .length,
      ).toBe(notices),
    );
  },
);

/**
 * Two chat tabs of the inspector. One panel shows each chat tab in turn; it is
 * gone while a tab of another kind is shown, as a panel of the tab's own is.
 */
const PANELS = [{ panel: "shared" }, { panel: "own" }] as const;

const openTabs = async (panel: (typeof PANELS)[number]["panel"]) => {
  const label = (id: string) => `Open ${id}`;
  const Tabs = () => {
    const [shown, setShown] = useState(THREAD_ID);
    return (
      <>
        {[THREAD_ID, NEXT_THREAD_ID].map((id) => (
          <button key={id} onClick={() => setShown(id)} type="button">
            {label(id)}
          </button>
        ))}
        <ChatTabPanel
          key={panel === "own" ? shown : panel}
          onClose={() => undefined}
          onLabelContextMenu={() => undefined}
          tab={{ type: "chat", id: shown, label: shown, contextMatterIds: [] }}
        />
      </>
    );
  };
  const isShown = async (id: string) =>
    await testing.waitFor(() => {
      const shown = document.querySelector(`[data-chat-thread-id="${id}"]`);
      expect(shown?.querySelector('[role="textbox"]') instanceof Element).toBe(
        true,
      );
    });
  await openSurface(() => <Tabs />);
  await isShown(THREAD_ID);
  return async (id: string) => {
    testing.fireEvent.click(testing.screen.getByText(label(id)));
    await isShown(id);
  };
};

test.each(
  PANELS.flatMap(({ panel }) => [
    { answer: "read" as const, panel, sent: 1 },
    { answer: "failed" as const, panel, sent: 0 },
  ]),
)(
  "a message stays with its tab when another one opens before the AI check is $answer ($panel panel)",
  async ({ answer, panel, sent }) => {
    const check = Promise.withResolvers<"read" | "failed">();
    let reads = 0;
    serve({
      thread: { type: "stored", usedAnonymization: false },
      availability: async () => {
        reads += 1;
        return reads === 1 ? "read" : await check.promise;
      },
      answerTurn: async () => await Promise.resolve(answered()),
    });
    const show = await openTabs(panel);
    await write(QUESTION);
    const send = () =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt });
    await testing.waitFor(() => expect(isDisabledControl(send())).toBe(false));
    // The send asks again, and that answer is open while the tab changes.
    await clients.at(-1)?.invalidateQueries({ refetchType: "none" });
    testing.fireEvent.click(send());
    await testing.waitFor(() => expect(reads).toBe(2));
    await show(NEXT_THREAD_ID);
    await write(NEXT_QUESTION);

    check.resolve(answer);
    await testing.waitFor(() => expect(turns).toHaveLength(sent));
    const kept = () =>
      JSON.stringify(
        useChatDraftStore.getState().getDraft(getChatThreadKey(threadRef))
          ?.doc ?? null,
      ).includes(QUESTION);
    await testing.waitFor(() => expect(kept()).toBe(sent === 0));
    for (const turn of turns) {
      expect(turn).toMatchObject({ forwardedProps: { threadId: THREAD_ID } });
      expect(JSON.stringify(turn)).toContain(QUESTION);
      expect(JSON.stringify(turn)).not.toContain(NEXT_QUESTION);
    }
    expect(boxText()).toBe(NEXT_QUESTION);
  },
);

test("an uncertain Ask in chat leaves the composer's own draft alone", async () => {
  serve({
    thread: { type: "stored", usedAnonymization: false },
    refusal: "server",
  });
  await openTabs("own");
  await write(NEXT_QUESTION);
  queueChatSend(threadRef, QUESTION);
  await refusal();
  await testing.screen.findByText(messages.chat.replyKept.messageUnconfirmed);
  expect(testing.screen.queryByText(messages.chat.sendDraftUnknown)).toBeNull();
  expect(testing.screen.getByRole("textbox").textContent).toContain(
    NEXT_QUESTION,
  );
});

/** How the server meets a prompt a button sends, and the message before it. */
const PROMPT_SENDS = [
  { meeting: "it is taken", another: null, own: "taken" },
  { meeting: "it is refused", another: null, own: "refused" },
  {
    meeting: "another message is being sent, and taken",
    another: "taken",
    own: "taken",
  },
  {
    meeting: "another message is being sent, and refused",
    another: "refused",
    own: "taken",
  },
] as const;
const PASSAGE_PROMPT_SURFACES = COMMAND_SURFACES.filter(
  ({ surface }) => surface !== "the chat page",
);

test.each(
  PASSAGE_PROMPT_SURFACES.flatMap((surface) =>
    PROMPT_SENDS.map((send) => ({ ...surface, ...send })),
  ),
)(
  "$surface keeps the words and the file in its box when a button sends a prompt and $meeting",
  async ({ element, another, own }) => {
    const answer = (meeting: "taken" | "refused") =>
      meeting === "taken"
        ? answered()
        : Response.json({ message: "Not allowed" }, { status: 403 });
    const first = Promise.withResolvers<Response>();
    serve({
      thread: { type: "stored", usedAnonymization: false },
      answerTurn: async () =>
        await (another !== null && turns.length === 1
          ? first.promise
          : Promise.resolve(answer(own))),
    });
    await openSurface(element);
    if (another !== null) {
      await write(QUESTION);
      await pressWhenEnabled(() =>
        testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
      );
      await testing.waitFor(() => expect(turns).toHaveLength(1));
    }
    await write("My own words");
    await attachLease();

    queueChatSend(threadRef, `<p>${NEXT_QUESTION}</p>`);
    if (another !== null) {
      first.resolve(answer(another));
    }
    await testing.waitFor(() =>
      expect(JSON.stringify([...turns, ...queuedMessages])).toContain(
        NEXT_QUESTION,
      ),
    );
    await testing.waitFor(() =>
      expect(queuedChatSendStatus(threadRef)).toBe(
        own === "refused" ? "refused" : undefined,
      ),
    );

    const sent = [...turns, ...queuedMessages].map((message) =>
      JSON.stringify(message),
    );
    const prompt = sent.find((message) => message.includes(NEXT_QUESTION));
    expect(prompt).not.toContain("My own words");
    expect(prompt).not.toContain("lease.txt");
    const draft = useChatDraftStore
      .getState()
      .getDraft(getChatThreadKey(threadRef));
    expect(draft?.attachments).toHaveLength(1);
    const box = testing.screen
      .getAllByRole("textbox")
      .find((textbox) => "editor" in textbox);
    expect(box?.textContent).toContain("My own words");
    expect(testing.screen.getAllByText("lease.txt").length).toBeGreaterThan(0);
  },
);

const FILE_MATTER_ID = "00000000-0000-7000-8000-0000000000a2";
const FILE_FIELD_ID = "00000000-0000-7000-8000-0000000000f1";
const PASSAGE = "The seller shall deliver the goods.";
const OWN_WORDS = "My own words";

/** A matter's PDF with its selection bar and its chat. */
const PdfWithChat = ({ chatThreadId }: { chatThreadId?: typeof THREAD_ID }) => {
  const rootRef = useRef<HTMLDivElement>(null);
  return (
    <DockedChatStackProvider>
      <div ref={rootRef}>
        <div data-page-id="page-a">
          <div data-text-layer="page-a">
            <span>{PASSAGE}</span>
          </div>
        </div>
      </div>
      <PdfSelectionToolbar
        chat={PDF_SELECTION_CHAT.fileChat}
        citedDocument={{
          fileFieldId: FILE_FIELD_ID,
          name: "Lease.pdf",
          reference: null,
        }}
        pageNumberOf={() => 1}
        rootRef={rootRef}
      />
      <FileChatOverlay
        activeFile={{
          entityId: "00000000-0000-7000-8000-0000000000f2",
          fileFieldId: FILE_FIELD_ID,
          fileName: "Lease.pdf",
        }}
        {...(chatThreadId === undefined ? {} : { chatThreadId })}
        draftPersistence={{ status: "idle" }}
        onNewThread={() => undefined}
        workspaceId={FILE_MATTER_ID}
      />
    </DockedChatStackProvider>
  );
};

const pressExplain = async () => {
  const words = testing.screen.getByText(PASSAGE);
  const range = document.createRange();
  range.selectNodeContents(words);
  const rect = new DOMRect(20, 40, 120, 20);
  spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  );
  Object.defineProperty(range, "getClientRects", { value: () => [rect] });
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  testing.fireEvent.click(
    await testing.screen.findByRole("button", {
      name: messages.readerAnswers.explain,
    }),
  );
};

const boxText = () =>
  testing.screen
    .queryAllByRole("textbox")
    .find((textbox) => "editor" in textbox)?.textContent ?? "";

const sentMessages = () =>
  [...turns, ...queuedMessages].map((message) => JSON.stringify(message));

/** Only the prompt went out; the box still has what the person put there. */
const expectSentAlone = async (prompt: string) => {
  await testing.waitFor(() =>
    expect(sentMessages().some((sent) => sent.includes(prompt))).toBe(true),
  );
  expect(sentMessages()).toHaveLength(1);
  expect(sentMessages().at(0)).not.toContain(OWN_WORDS);
  expect(sentMessages().at(0)).not.toContain("lease.txt");
  expect(boxText()).toBe(OWN_WORDS);
  expect(testing.screen.queryAllByText("lease.txt").length).toBeGreaterThan(0);
};

test.each(COMMAND_SURFACES)(
  "a follow-up on $surface goes out alone, beside the words and the file in the box",
  async ({ element }) => {
    const followUp = "What about the annex?";
    serve({
      thread: { type: "stored", usedAnonymization: false },
      answerTurn: async () => await Promise.resolve(answered()),
      followUps: [followUp],
    });
    await openSurface(element);
    await testing.waitFor(() => {
      const reopen = reopenButton();
      if (reopen !== null) {
        testing.fireEvent.click(reopen);
      }
      expect(testing.screen.queryAllByText(followUp).length).toBe(1);
    });
    await write(OWN_WORDS);
    await attachLease();
    await testing.waitFor(() =>
      expect(
        isDisabledControl(
          testing.screen.getByRole("button", {
            name: messages.chat.sendPrompt,
          }),
        ),
      ).toBe(false),
    );
    testing.fireEvent.click(testing.screen.getByText(followUp));

    await expectSentAlone(followUp);
  },
);

test("a follow-up held by the credential warning is not sent once the document beside it cannot be read", async () => {
  const followUp = `Explain sk-${"a".repeat(32)}`;
  serve({
    thread: { type: "stored", usedAnonymization: false },
    answerTurn: async () => await Promise.resolve(answered()),
    followUps: [followUp],
  });
  let isReadable = true;
  const readable = new WeakSet<object>();
  const EditedChat = ({ editorRef }: BesideDocument) => {
    const [readableRef] = useState(() => ({
      get current() {
        const live = editorRef.current;
        if (live !== null && !readable.has(live)) {
          readable.add(live);
          const read = live.createAIEditSnapshot.bind(live);
          live.createAIEditSnapshot = () => (isReadable ? read() : null);
        }
        return live;
      },
    }));
    return (
      <FileChatBeside
        editorRef={readableRef}
        view={null}
        viewRef={{ current: null }}
      />
    );
  };
  await openSurface(() => (
    <DockedChatStackProvider>
      <DocumentWithChat Chat={EditedChat} />
    </DockedChatStackProvider>
  ));
  await testing.waitFor(() => {
    const reopen = reopenButton();
    if (reopen !== null) {
      testing.fireEvent.click(reopen);
    }
    expect(testing.screen.queryAllByText(followUp).length).toBe(1);
  });
  const anyway = () =>
    testing.screen.queryAllByRole("button", {
      name: messages.chat.credentialSendAction,
    });
  await testing.waitFor(() => {
    if (anyway().length === 0) {
      testing.fireEvent.click(testing.screen.getByText(followUp));
    }
    expect(anyway().length).toBe(1);
  });

  isReadable = false;
  testing.fireEvent.click(anyway().at(0) ?? panic("Expected the action"));
  // Not sent: the prompt waits in the box.
  await testing.waitFor(() => expect(boxText()).toBe(followUp));
  expect(sentMessages()).toEqual([]);
});

test("Explain on a PDF sends the passage alone, beside the words and the file in the box", async () => {
  serve({
    thread: { type: "stored", usedAnonymization: false },
    answerTurn: async () => await Promise.resolve(answered()),
  });
  await openSurface(
    () => <PdfWithChat chatThreadId={THREAD_ID} />,
    FILE_MATTER_ID,
  );
  await write(OWN_WORDS);
  await attachLease();
  await pressExplain();

  await expectSentAlone(PASSAGE);
});

test("Explain on a PDF whose chat another session stored first keeps everything in that chat's box", async () => {
  serve({
    thread: { type: "stored", usedAnonymization: false },
    fileThreadStoredElsewhere: NEXT_THREAD_ID,
  });
  await openSurface(() => <PdfWithChat />, FILE_MATTER_ID);
  await write(OWN_WORDS);
  await attachLease();
  await pressExplain();

  await testing.waitFor(() => {
    expect(Object.keys(useChatDraftStore.getState().draftsByThreadKey)).toEqual(
      [
        getChatThreadKey({
          scope: "workspace",
          threadId: NEXT_THREAD_ID,
          workspaceId: FILE_MATTER_ID,
        }),
      ],
    );
    expect(boxText()).toMatch(new RegExp(`${PASSAGE}.*${OWN_WORDS}$`, "u"));
    expect(testing.screen.queryAllByText("lease.txt").length).toBeGreaterThan(
      0,
    );
  });
  expect(sentMessages()).toEqual([]);
});

test("a playbook's Ask in chat joins the words and the file in the box", async () => {
  serve({ thread: { type: "stored", usedAnonymization: false } });
  await openSurface(
    () => <PdfWithChat chatThreadId={THREAD_ID} />,
    FILE_MATTER_ID,
  );
  await write(OWN_WORDS);
  await attachLease();
  // What the playbook's card asks of the open document's chat.
  useInspectorCommandStore.getState().requestFileChatDraft({
    fileFieldId: FILE_FIELD_ID,
    handoff: {
      type: "prose",
      delivery: FILE_CHAT_DRAFT_DELIVERY.draft,
      markdown: composerText("The cap is missing."),
    },
  });

  await testing.waitFor(() =>
    expect(boxText()).toBe(`${OWN_WORDS}The cap is missing.`),
  );
  expect(testing.screen.queryAllByText("lease.txt").length).toBeGreaterThan(0);
  expect(sentMessages()).toEqual([]);
});

test.each(PANELS)(
  "a draft notice follows the tab that submitted it ($panel panel)",
  async ({ panel }) => {
    const answer = Promise.withResolvers<Response>();
    serve({
      thread: { type: "stored", usedAnonymization: false },
      answerTurn: async () => await answer.promise,
    });
    const show = await openTabs(panel);
    await write(QUESTION);
    await pressWhenEnabled(() =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    await show(NEXT_THREAD_ID);
    answer.resolve(await refuseSend("usage limit"));
    await testing.waitFor(() =>
      expect(
        useChatDraftStore.getState().noticesByThreadKey[
          getChatThreadKey(threadRef)
        ]?.key,
      ).toBe("sendDraftLimit"),
    );
    expect(testing.screen.queryByText(messages.chat.sendDraftLimit)).toBeNull();
    await show(THREAD_ID);
    await testing.screen.findByText(messages.chat.sendDraftLimit);
    await attachLease();
    await testing.waitFor(() =>
      expect(
        testing.screen.queryByText(messages.chat.sendDraftLimit) === null,
      ).toBe(true),
    );
    expect(turns).toHaveLength(1);
  },
);

test.each(PANELS)(
  "a question whose tab was left while the AI check ran waits for its tab ($panel panel)",
  async ({ panel }) => {
    const check = Promise.withResolvers<"read">();
    serve({
      thread: { type: "stored", usedAnonymization: false },
      availability: async () => await check.promise,
    });
    queueChatSend(threadRef, `<p>${QUESTION}</p>`);
    const show = await openTabs(panel);
    await show(NEXT_THREAD_ID);
    await write("Who signs the lease?");
    const send = () =>
      testing.screen.getByRole("button", { name: messages.chat.sendPrompt });
    expect(isDisabledControl(send())).toBe(true);
    check.resolve("read");
    await testing.waitFor(() => expect(isDisabledControl(send())).toBe(false));

    // The first turn is the next chat's own message.
    testing.fireEvent.click(send());
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns.at(0)).toMatchObject({
      forwardedProps: { threadId: NEXT_THREAD_ID },
    });
    expect(JSON.stringify(turns.at(0))).toContain("Who signs the lease?");
    expect(queuedChatSendStatus(threadRef)).toBe("queued");

    await show(THREAD_ID);
    await testing.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns.at(1)).toMatchObject({
      forwardedProps: { threadId: THREAD_ID },
    });
    expect(JSON.stringify(turns.at(1))).toContain(QUESTION);
  },
);

test.each([
  { asked: "the refused question", question: QUESTION },
  { asked: "another question", question: NEXT_QUESTION },
])(
  "$asked, asked while another tab is shown, goes once its own tab is",
  async ({ question }) => {
    serve({ thread: { type: "stored", usedAnonymization: false } });
    queueChatSend(threadRef, `<p>${QUESTION}</p>`);
    const show = await openTabs("shared");
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    await refusal();

    await show(NEXT_THREAD_ID);
    queueChatSend(threadRef, `<p>${question}</p>`);
    await show(THREAD_ID);
    await testing.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns.at(1)).toMatchObject({
      forwardedProps: { threadId: THREAD_ID },
    });
    expect(JSON.stringify(turns.at(1))).toContain(question);
    await refusal();
    expect(turns).toHaveLength(2);
  },
);

test.each(PANELS)(
  "a refused question does not go again because its tab is shown again ($panel panel)",
  async ({ panel }) => {
    serve({ thread: { type: "stored", usedAnonymization: false } });
    queueChatSend(threadRef, `<p>${QUESTION}</p>`);
    const show = await openTabs(panel);
    await testing.waitFor(() => expect(turns).toHaveLength(1));
    await refusal();

    await show(NEXT_THREAD_ID);
    await show(THREAD_ID);
    // The next turn is the next question.
    queueChatSend(threadRef, `<p>${NEXT_QUESTION}</p>`);
    await testing.waitFor(() => expect(turns).toHaveLength(2));
    expect(JSON.stringify(turns.at(1))).toContain(NEXT_QUESTION);
  },
);

test("a new chat in the template studio does not ask for a provider again", async () => {
  // The studio's turns need a cloud model; a computer still lets a chat start.
  serve({
    thread: { type: "stored", usedAnonymization: false },
    ai: aiUnavailableResponse({ computer: { status: "ready" } }),
  });
  await openSurface(() => <StudioChat />);
  const providerDialog = { name: messages.ai.keyRequired.title };
  const isAsking = () =>
    testing.screen.queryByRole("dialog", providerDialog) !== null;
  const dialog = await testing.screen.findByRole("dialog", providerDialog);
  testing.fireEvent.click(
    testing
      .within(dialog)
      .getByRole("button", { name: messages.common.cancel }),
  );
  await testing.waitFor(() => expect(isAsking()).toBe(false));
  const notice = () =>
    testing.screen
      .queryAllByRole("status", { hidden: true })
      .find(({ textContent }) =>
        textContent.includes(messages.ai.keyRequired.description),
      );
  const before = notice();
  expect(before !== undefined).toBe(true);

  testing.fireEvent.click(
    await testing.screen.findByRole("button", { name: messages.chat.newChat }),
  );
  await testing.waitFor(() =>
    expect(threadReads.some((path) => path.includes(NEXT_THREAD_ID))).toBe(
      true,
    ),
  );
  // The new chat draws its own notice, so it knows that it cannot send.
  await testing.waitFor(() => {
    const drawn = notice();
    expect(drawn !== undefined && drawn !== before).toBe(true);
  });
  // What the notice's own commit would open has been drawn by then.
  for (let task = 0; task < 20; task += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  expect(isAsking()).toBe(false);
});

/** Each chat that reads the text of an editor beside it. */
const EDITING_SURFACES: readonly Surface[] = [
  {
    surface: "the template studio's chat",
    element: () => <StudioChat />,
  },
  {
    surface: "the chat over a document",
    element: () => <EditedDocumentChat />,
  },
];

const sendButton = () =>
  testing.screen.queryByRole("button", { name: messages.chat.sendPrompt });

const isReadyToSend = () => {
  const send = sendButton();
  return send !== null && !isDisabledControl(send);
};

for (const { surface, element } of EDITING_SURFACES) {
  test(`${surface} asks the editor for its text only after it has rendered, and opens a kept draft ready to send`, async () => {
    serve({ thread: { type: "stored", usedAnonymization: false } });
    const reported = spyOn(console, "error");
    await openSurface(element);
    await write("Shorten the term");
    await testing.waitFor(() => expect(isReadyToSend()).toBe(true));

    // The chat is known by now, so it renders with the document, before the
    // editor has built the view that its text is read from.
    const readyWhenSeen: boolean[] = [];
    const watch = new MutationObserver(() => {
      if (sendButton() !== null) {
        readyWhenSeen.push(isReadyToSend());
      }
    });
    watch.observe(document.body, {
      attributes: true,
      childList: true,
      subtree: true,
    });
    const sendBefore = sendButton();
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: REOPEN }),
    );
    await testing.waitFor(() => {
      expect(sendBefore?.isConnected).toBe(false);
      expect(isReadyToSend()).toBe(true);
    });
    watch.disconnect();
    const errors = reported.mock.calls.map(([first]) => String(first));
    expect(
      errors.filter((error) => error.startsWith("Cannot update a component")),
    ).toEqual([]);
    expect(new Set(readyWhenSeen)).toEqual(new Set([true]));
  });
}
