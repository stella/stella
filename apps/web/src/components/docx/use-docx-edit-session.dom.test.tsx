import { type Ref, type RefObject, useImperativeHandle, useRef } from "react";

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  test,
} from "bun:test";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { sha256Hex } from "@stll/sha256/browser";

import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import type { LeaveAnswer, LeaveRisk } from "@/hooks/open-work";
import messages from "@/i18n/langs/en.json" with { type: "json" };
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import type { AppFrameScope } from "@/routes/-app-frame-scope";

import { SAVE_RETRY_MAX_MS } from "./checkpoint-retry.logic";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import {
  DOCX_EDITOR_RELEASE_GRACE_MS,
  DOCX_EDITOR_SLOT,
  docxEditorHostKey,
  EMPTY_DOCX_EDITOR_REGISTRY,
} from "./docx-editor-host.logic";
import type { CopyWriter, SnapshotEditor } from "./editor-snapshot";
import {
  changedEditor,
  createTypingEditor,
} from "./editor-snapshot.test-fixtures";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
import type { DocxDownloadSource } from "./use-docx-download-source";
import type { DocxEditorSurface } from "./use-docx-editor-viewport";
import { isStorageFull } from "./use-edit-session.logic";

registerDomEnvironment({
  url: "http://localhost:3000/workspaces/matter-fixture",
});

const originalFetch = globalThis.fetch;
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useComposedRefs } = await import("@stll/ui/effects-refs");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useSharepointPushAfterPublish } =
  await import("@/features/sharepoint/sync/use-sharepoint-push-after-publish");
const { registerOpenWorkQuestion } = await import("@/hooks/open-work");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const pageDocument = await import("@/lib/account/page-document");
const pageFixtures = await import("@/lib/account/page-document.test-fixtures");
const {
  closeSessionExpiredNotice,
  expectSession,
  isSessionExpiredShown,
  tellSessionEnded,
} = await import("@/lib/errors/session-expired");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { detached } = await import("@/lib/detached");
const { stellaToast } = await import("@stll/ui/toast");
const {
  finishReleasedDocxEditors,
  requestDocxEditorLeave,
  finishDocxEditorNow,
  useDocxEditorHostStore,
} = await import("./docx-editor-host-store");
const { useDocxBrowserEditorActions } =
  await import("./use-docx-browser-editor-actions");
const { useDocxCheckpointAutosave } =
  await import("./use-docx-checkpoint-autosave");
const { useReviewStore } =
  await import("@/components/ai-suggestions/review-store");
const { trackReviewSessionWrite } =
  await import("@/components/ai-suggestions/review-session-writes");
const {
  captureDraft,
  createDraftHistoryFollower,
  followOwnEdits,
  leftSavedDrafts,
  readDraftSuggestions,
  readOpenDraft,
  reportSessionEnded,
} = await import("./docx-draft-suggestions");
const { acceptedDirectly } =
  await import("./docx-draft-suggestions.test-fixtures");
const { useDocxDownloadSource } = await import("./use-docx-download-source");
const { useDocxEditOpening } = await import("./use-docx-edit-opening");
const { useDocxEditSession } = await import("./use-docx-session-finish");
const { useDocxSessionLeave } = await import("./use-docx-session-leave");
const { useDocxUnlockTransition } =
  await import("./use-docx-unlock-transition");
const { activeDraft } = await import("./use-edit-session.logic");
const { createCopiedEditor } = await import("./unsaved-copy.test-fixtures");
const { useEndedSession } = await import("./use-ended-session");

/** The page's history, which asks before the tab closes. */
const history = createBrowserHistory();
const MATTER_PATH = "/workspaces/matter-fixture";
const CONTACTS_PATH = "/contacts";
/** A page with a frame of its own, which takes the side panel down. */
const LAW_PATH = "/law";

const createAppRouter = () => {
  const rootRoute = createRootRoute();
  const page = (path: string, appFrame: AppFrameScope) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      staticData: { appFrame },
    });
  return createRouter({
    history,
    routeTree: rootRoute.addChildren([
      page(MATTER_PATH, APP_FRAME_SCOPE.member),
      page(CONTACTS_PATH, APP_FRAME_SCOPE.member),
      page(LAW_PATH, APP_FRAME_SCOPE.shell),
      page(`${LAW_PATH}/statutes`, APP_FRAME_SCOPE.shell),
    ]),
  });
};

/** Where the document is open. */
let shownOn: DocxEditorSurface = "inspector";
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  useReviewStore.setState({ sessions: {} });
  shownOn = "inspector";
  history.replace(MATTER_PATH);
});
afterAll(async () => {
  history.destroy();
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const FINALIZED = {
  outcome: "finalized",
  entityId: ENTITY_ID,
  fieldId: "019a0000-0000-7000-8000-000000000004",
  versionId: "019a0000-0000-7000-8000-000000000005",
  versionNumber: 3,
} as const;
const TYPED = "Text the document cannot hold.";
const DOWNLOAD_URL = "https://files.example.test/engagement-letter.docx";

type EditSession = ReturnType<typeof useDocxEditSession> &
  Pick<ReturnType<typeof useDocxEditOpening>, "handleLockedEditAttempt"> &
  Pick<
    ReturnType<typeof useDocxCheckpointAutosave>,
    "flushPendingChanges" | "handleChange" | "isClosing"
  > &
  Pick<
    ReturnType<typeof useDocxSessionLeave>,
    "handleFinalize" | "leaveWithCopy"
  > & { readDownload: ReturnType<typeof useDocxDownloadSource> };

type DocumentWriter = SnapshotEditor & CopyWriter;

/** The document's editor, which hands out its handle as the real one does. */
const DocumentEditor = ({
  editor,
  ref,
}: {
  editor: DocumentWriter;
  ref: Ref<DocumentWriter>;
}) => {
  useImperativeHandle(ref, () => editor, [editor]);
  return null;
};

/** The browser editor's wiring: the push hook, the autosave and the finish
 *  beside the edit session. */
const Editor = ({
  editor,
  hostActionsRef,
  leave,
  onClose,
  onSaved,
  sessionRef,
  setAutosaveStatus,
  surface,
}: {
  editor: DocumentWriter | null;
  hostActionsRef: RefObject<DocxBrowserEditorActions | null>;
  leave: () => Promise<boolean>;
  onClose: () => void;
  onSaved: ((fieldId: string) => void) | undefined;
  sessionRef: Ref<EditSession>;
  setAutosaveStatus: (status: AutosaveStatus) => void;
  surface: DocxEditorSurface;
}) => {
  const editorRef = useRef<DocumentWriter | null>(null);
  const sharepoint = useSharepointPushAfterPublish({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  const editSession = useDocxEditSession({
    entityId: ENTITY_ID,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    finalizedBufferRef: { current: null },
    host: { onClose, onSaved, sharepoint },
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    propertyId: "019a0000-0000-7000-8000-000000000007",
    setAutosaveStatus,
    workspaceId: WORKSPACE_ID,
  });
  useEndedSession(editSession, leave);
  const { handleLockedEditAttempt, isUnlocked } = useDocxEditOpening({
    canUnlock: true,
    collaboration: {
      canEditCollaboratively: false,
      collaborationEnabled: false,
      isCollaborativeEditing: false,
      requestCollaboration: () => panic("Unexpected collaboration request"),
    },
    compatibility: { canSafelyEdit: true },
    editorRef: { current: null },
    editSession,
    documentLoad: "shown",
    fieldId: "019a0000-0000-7000-8000-000000000006",
    isBeingLeft: false,
    isEditing: false,
    isOlderVersion: false,
    onClose,
    pendingEditRequestRef: useRef(false),
    previewFile: {
      fileId: "preview",
      fileName: "Engagement letter.docx",
      mimeType: DOCX_MIME_TYPE,
      originalMimeType: DOCX_MIME_TYPE,
      buffer: new ArrayBuffer(4),
    },
  });
  useDocxUnlockTransition({
    editorRef: useRef(null),
    isUnlocked,
    setAutosaveStatus,
  });
  const hasSessionChangesRef = useRef(false);
  const {
    finishAfterCheckpoints,
    flushPendingChanges,
    handleChange,
    isClosing,
  } = useDocxCheckpointAutosave({
    editorRef,
    hasSessionChangesRef,
    isCollaborativeEditing: false,
    isUnlocked,
    watchMember: editSession.watchMember,
    keepUnwritten: async (buffer) =>
      await editSession.keepUnwritten(
        {
          ...createCopiedEditor(TYPED),
          ...editorRef.current,
        },
        buffer,
      ),
    record: editSession.record,
    saveCheckpoint: editSession.saveCheckpoint,
    draft: activeDraft(editSession.state),
    setAutosaveStatus,
    timingSurface: "inspector",
  });
  const { handleFinalize, leaveWithCopy, shownDocument } = useDocxSessionLeave({
    finishAfterCheckpoints,
    collaboration: {
      canEditCollaboratively: false,
      cancelCollaboration: () => undefined,
      collaborationState: { status: "connecting", room: null },
      hasUnsentText: false,
      isCollaborativeEditing: false,
      publishCollaborationVersion: async () => panic("Unexpected publication"),
      requestCollaboration: () => panic("Unexpected collaboration request"),
    },
    copySource: { buffer: undefined, shapesAllowed: undefined },
    surface,
    editSession,
    editorRef,
    entityId: ENTITY_ID,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    finalizedBufferRef: { current: null },
    hasSessionChangesRef,
    lastEditingBufferRef: { current: null },
    onClose,
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    setAutosaveStatus,
    workspaceId: WORKSPACE_ID,
  });
  const readDownload = useDocxDownloadSource({
    editSession,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    isLoadingDraft: false,
    shown: shownDocument,
  });
  useDocxBrowserEditorActions({
    actionsKey: undefined,
    actionsMapRef: undefined,
    actionsRef: undefined,
    hostActionsRef,
    editSession,
    editorRef: useRef(null),
    flushPendingChanges,
    handleFinalize,
    isCollaborativeEditing: false,
    requestEditMode: async () => panic("Unexpected edit request"),
  });
  useImperativeHandle(sessionRef, () => ({
    ...editSession,
    flushPendingChanges,
    handleChange,
    isClosing,
    leaveWithCopy,
    handleFinalize,
    handleLockedEditAttempt,
    readDownload,
  }));
  const editorHandle = useComposedRefs<DocumentWriter>(
    editorRef,
    editSession.record.attachEditor,
  );
  return editor && <DocumentEditor editor={editor} ref={editorHandle} />;
};

const confirmed = (rotatedSessionToken: string, refusedIds: string[] = []) =>
  Response.json({
    rotatedSessionToken,
    suggestions: { type: "recorded", refusedIds },
  });

type FinalizeAnswer =
  | typeof FINALIZED
  | { outcome: "no_changes" }
  | { outcome: "diverged" }
  | { outcome: "takenOver" }
  /** The API opens no edit: the file is not the current version's. */
  | { outcome: "olderVersion" };

/**
 * A synced document whose editor may write its SharePoint file; `finalized`
 * is how the API answers the save.
 */
const mount = (
  finalized: FinalizeAnswer = FINALIZED,
  download?: {
    resumedFromCheckpoint: boolean;
    read: () => Promise<Response>;
    heldSuggestions?: { id: string; appliedMode: "direct" }[];
    newerVersionNumber?: number | null;
  },
  editor: DocumentWriter | null = null,
  onSaved?: (fieldId: string) => void,
) => {
  const checkpoints: Request[] = [];
  const opens: Request[] = [];
  const openRefusals: (Response | Promise<Response>)[] = [];
  // Answers taken from here first; an error stands for a reply that was lost.
  const checkpointAnswers: (Response | Error | Promise<Response>)[] = [];
  const copies: Request[] = [];
  const copyAnswers: (Response | Error | Promise<Response>)[] = [];
  const autosaveStatuses: AutosaveStatus[] = [];
  const finalizeFailures: (Response | Error)[] = [];
  const releases: string[] = [];
  const finalizedRequests: {
    request: Request;
    keepalive: boolean | undefined;
  }[] = [];
  const pushes: string[] = [];
  const answerFinalize = Promise.withResolvers<undefined>();
  const finalizeSent = Promise.withResolvers<undefined>();
  let holdFinalize = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === DOWNLOAD_URL) {
        if (download) {
          return await download.read();
        }
        return new Response(new Uint8Array([80, 75, 3, 4]));
      }
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/desktop-edit-sessions/open")) {
        opens.push(request);
        const refused = await openRefusals.shift();
        if (refused) {
          return refused;
        }
        if (finalized.outcome === "olderVersion") {
          return Response.json(
            { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Older." },
            { status: 409 },
          );
        }
        return Response.json({
          sessionId: "019a0000-0000-7000-8000-000000000008",
          sessionToken: "session-token",
          resumedFromCheckpoint: download?.resumedFromCheckpoint ?? false,
          baseVersionNumber: 2,
          newerVersionNumber: download?.newerVersionNumber,
          downloadUrl: DOWNLOAD_URL,
          fileName: "Engagement letter.docx",
          heldSuggestions: download?.heldSuggestions ?? [],
        });
      }
      if (pathname.endsWith("/checkpoint")) {
        checkpoints.push(request);
        const scripted = await checkpointAnswers.shift();
        if (scripted instanceof Error) {
          throw scripted;
        }
        if (scripted) {
          return scripted;
        }
        if (finalized.outcome === "takenOver") {
          return Response.json(
            {
              code: "desktop_edit_session_taken_over",
              message: "Session moved.",
            },
            { status: 409 },
          );
        }
        return confirmed("renewed");
      }
      if (pathname.includes("/unsaved-copies/")) {
        copies.push(request);
        const answer = copyAnswers.shift();
        if (answer instanceof Error) {
          throw answer;
        }
        return answer ?? Response.json({ kept: true });
      }
      if (pathname.endsWith("/finalize")) {
        finalizedRequests.push({ request, keepalive: init?.keepalive });
        releases.push(pathname);
        finalizeSent.resolve(undefined);
        if (holdFinalize) {
          await answerFinalize.promise;
        }
        const failure = finalizeFailures.shift();
        if (failure instanceof Error) {
          throw failure;
        }
        if (failure) {
          return failure;
        }
        if (finalized.outcome === "diverged") {
          return finalizedRequests.length === 1
            ? Response.json(
                {
                  code: "desktop_edit_session_draft_diverged",
                  message: "File changed.",
                },
                { status: 409 },
              )
            : Response.json({ outcome: "no_changes" });
        }
        return Response.json(finalized);
      }
      if (pathname.endsWith("/desktop-edit-sessions/release")) {
        releases.push(pathname);
        return Response.json({ released: true });
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: ["files.read", "files.readwrite"],
            accountLabel: MEMBER_SESSION.user.email,
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities: ["files.read", "files.readwrite"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        return Response.json({
          link: {
            entityId: ENTITY_ID,
            driveId: "b!engagementLetters",
            itemId: "01LETTER",
            webUrl: "https://contoso.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: MEMBER_SESSION.user.id,
            status: SHAREPOINT_FILE_LINK_STATUS.inSync,
            seenAt: null,
            observedAt: null,
            failureCode: null,
          },
        });
      }
      if (pathname.endsWith("/push")) {
        pushes.push(pathname);
        return Response.json({ result: "pushed", link: null });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const onClose = mock(() => {});
  const router = createAppRouter();
  const leave = mock(async () => false);
  const sessionRef: { current: EditSession | null } = { current: null };
  const hostActionsRef: { current: DocxBrowserEditorActions | null } = {
    current: null,
  };
  const page = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            ...MEMBER_SESSION.user,
            activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
            image: null,
            preferredName: null,
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en" timeZone="UTC">
            <RouterContextProvider router={router}>
              <Editor
                editor={editor}
                hostActionsRef={hostActionsRef}
                leave={leave}
                onClose={onClose}
                onSaved={onSaved}
                sessionRef={sessionRef}
                setAutosaveStatus={(status) => {
                  autosaveStatuses.push(status);
                }}
                surface={shownOn}
              />
            </RouterContextProvider>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** Opens the edit session; the answer reads the session as it renders. */
  const opened = async () => {
    const editSession = sessionRef.current;
    if (editSession === null) {
      throw new Error("The editor did not render");
    }
    await act(async () => {
      expect(await editSession.open()).toBe(true);
    });
    return () => {
      const current = sessionRef.current;
      if (current === null) {
        throw new Error("The editor did not render");
      }
      return current;
    };
  };
  /**
   * Keeps the finalize unanswered until the returned answer runs, and waits
   * until it was sent: a save on leaving the document unmounts the editor
   * while the answer is on its way.
   */
  const holdFinalizeAnswer = () => {
    holdFinalize = true;
    return {
      sent: async () => await finalizeSent.promise,
      answer: () => answerFinalize.resolve(undefined),
    };
  };
  return {
    sessionRef,
    opens,
    openRefusals,
    checkpoints,
    checkpointAnswers,
    copies,
    copyAnswers,
    autosaveStatuses,
    finalizeFailures,
    finalizedRequests,
    hostActionsRef,
    releases,
    pushes,
    leave,
    onClose,
    page,
    queryClient,
    router,
    opened,
    holdFinalizeAnswer,
  };
};

/** Lets every read and write the push starts settle. */
const settled = async (server: ReturnType<typeof mount>) => {
  await waitFor(() => expect(server.queryClient.isFetching()).toBe(0));
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
};

test("an edit asks for the file on screen, and says when it is an older version's", async () => {
  const addToast = jest.spyOn(stellaToast, "add");
  const server = mount({ outcome: "olderVersion" });
  await act(async () => {
    expect(await server.sessionRef.current?.open()).toBe(false);
  });
  expect(server.opens).toHaveLength(1);
  expect(await server.opens[0]?.json()).toMatchObject({
    shownFieldId: "019a0000-0000-7000-8000-000000000006",
  });
  expect(addToast.mock.calls.map(([toast]) => toast)).toEqual([
    expect.objectContaining({
      description: messages.docxReview.blockedOlderVersion,
    }),
  ]);
  addToast.mockRestore();
  expect(server.checkpoints).toEqual([]);
});

test("a saved version of a synced document is written to SharePoint once", async () => {
  const server = mount();
  const session = await server.opened();

  await act(async () => {
    expect(await session().finalize()).toBe(true);
  });

  await waitFor(() => expect(server.pushes).toHaveLength(1));
  await settled(server);
  expect(server.pushes).toHaveLength(1);
  expect(server.onClose).toHaveBeenCalledTimes(1);
});

test("the version is still written when the editor closes before the save lands", async () => {
  const server = mount();
  const session = await server.opened();
  const held = server.holdFinalizeAnswer();

  let finishing: ReturnType<EditSession["finalize"]> = Promise.resolve(false);
  act(() => {
    finishing = session().finalize();
  });
  await held.sent();
  server.page.unmount();
  held.answer();
  expect(await finishing).toBe(true);

  await waitFor(() => expect(server.pushes).toHaveLength(1));
});

test("a late save cannot push to SharePoint after an organization switch", async () => {
  const server = mount();
  const session = await server.opened();
  const held = server.holdFinalizeAnswer();

  await act(async () => {
    const finishing = session().finalize();
    await held.sent();
    server.queryClient.setQueryData(sessionOptions.queryKey, {
      user: MEMBER_SESSION.user,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
    });
    held.answer();
    expect(await finishing).toBe(true);
  });

  await settled(server);
  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});

test.each([
  { name: "a new version", answer: FINALIZED, saved: 1, closed: 0 },
  {
    name: "no changes",
    answer: { outcome: "no_changes" } as const,
    saved: 0,
    closed: 1,
  },
])(
  "an edit that ends in $name is told once",
  async ({ answer, saved, closed }) => {
    const onSaved = mock((_fieldId: string) => {});
    const server = mount(answer, undefined, null, onSaved);
    const session = await server.opened();

    await act(async () => {
      expect(await session().finalize()).toBe(true);
    });
    await settled(server);

    expect(onSaved.mock.calls).toEqual(
      Array.from({ length: saved }, () => [FINALIZED.fieldId]),
    );
    expect(server.onClose).toHaveBeenCalledTimes(closed);
  },
);

test("a save with no changes writes nothing to SharePoint", async () => {
  const server = mount({ outcome: "no_changes" });
  const session = await server.opened();

  await act(async () => {
    await session().finalize();
  });
  await settled(server);

  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});

test.each([FINALIZED, { outcome: "no_changes" } as const])(
  "a finished edit names its version until the document is edited again (%j)",
  async (answer) => {
    const server = mount(answer);
    const session = await server.opened();
    expect(session().finishedVersion()).toBeNull();

    await act(async () => {
      await session().finalize();
    });
    await settled(server);
    expect(session().finishedVersion()).toBe(
      answer.outcome === "finalized"
        ? answer.fieldId
        : "019a0000-0000-7000-8000-000000000006",
    );

    act(() => session().handleLockedEditAttempt());
    await waitFor(() => expect(session().state.status).toBe("editing"));
    expect(session().finishedVersion()).toBeNull();
  },
);

test("a resumed edit closed without typing downloads as its new version", async () => {
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
  });
  const session = await server.opened();
  await act(async () => {
    await session().finalize();
  });
  await settled(server);
  const newVersion: DocxDownloadSource = Result.ok({
    type: "version",
    fieldId: FINALIZED.fieldId,
  });
  expect(await session().readDownload()).toEqual(newVersion);

  // The next edit does not open, so the document is still that version.
  server.openRefusals.push(
    Response.json({ message: "Try again later." }, { status: 503 }),
  );
  await act(async () => {
    expect(await session().open()).toBe(false);
  });
  expect(server.opens).toHaveLength(2);
  expect(await session().readDownload()).toEqual(newVersion);
});

test("no file is handed over while the next edit opens after one without changes", async () => {
  const server = mount({ outcome: "no_changes" });
  const session = await server.opened();
  await act(async () => {
    await session().finalize();
  });
  await settled(server);
  expect((await session().readDownload()).isOk()).toBe(true);

  // The edit may hold text typed elsewhere since, which the version lacks.
  const answer = Promise.withResolvers<Response>();
  server.openRefusals.push(answer.promise);
  let opening: ReturnType<EditSession["open"]> = Promise.resolve(true);
  act(() => {
    opening = session().open();
  });
  await waitFor(() => expect(server.opens).toHaveLength(2));
  const download = await session().readDownload();
  expect(download.isErr() && download.error).toMatchObject({
    _tag: "DocumentCopyUnavailableError",
  });

  answer.resolve(
    Response.json({ message: "Try again later." }, { status: 503 }),
  );
  await act(async () => {
    expect(await opening).toBe(false);
  });
});

test.each([true, false])(
  "a failed download body lets the same preview retry (resumed: %s)",
  async (resumedFromCheckpoint) => {
    const bytes = new Uint8Array([80, 75, 3, 4, 17]);
    const read = mock(async () => new Response(bytes)).mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new TypeError("Connection interrupted"));
            },
          }),
        ),
    );
    const server = mount(
      { outcome: "no_changes" },
      { resumedFromCheckpoint, read },
    );
    const current = () =>
      server.sessionRef.current ?? panic("The editor did not render");
    act(() => current().handleLockedEditAttempt());
    await waitFor(() => expect(server.onClose).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(current().state.status).toBe("idle"));
    expect(read).toHaveBeenCalledTimes(1);
    expect(server.finalizedRequests).toHaveLength(
      resumedFromCheckpoint ? 0 : 1,
    );
    expect(await current().saveCheckpoint(bytes.buffer, [])).toEqual({
      type: "noSession",
    });
    expect(server.checkpoints).toHaveLength(0);

    act(() => current().handleLockedEditAttempt());
    await waitFor(() => expect(current().state.status).toBe("editing"));
    expect(current().state).toEqual(
      expect.objectContaining({ buffer: bytes.buffer }),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(server.finalizedRequests).toHaveLength(
      resumedFromCheckpoint ? 0 : 1,
    );
  },
);

test("credentials cannot write or seal a resumed draft before its bytes arrive", async () => {
  const downloading = Promise.withResolvers<undefined>();
  const draft = Promise.withResolvers<Response>();
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => {
      downloading.resolve(undefined);
      return await draft.promise;
    },
  });
  const session =
    server.sessionRef.current ?? panic("The editor did not render");
  await act(async () => {
    const opening = session.open();
    await downloading.promise;
    const early = await session.saveCheckpoint(new ArrayBuffer(17), []);
    window.dispatchEvent(new Event("pagehide"));
    draft.resolve(new Response(new Uint8Array([80, 75, 3, 4])));
    expect(await opening).toBe(true);
    expect(early).toEqual({ type: "noSession" });
  });
  expect(server.checkpoints).toHaveLength(0);
  expect(server.finalizedRequests).toHaveLength(0);
  await act(async () => {
    expect(
      await server.sessionRef.current?.saveCheckpoint(new ArrayBuffer(8), []),
    ).toEqual({ type: "saved" });
  });
  expect(server.checkpoints).toHaveLength(1);
});

// `undefined` is a server of the release before this field.
test.each([
  {
    newerVersionNumber: 4,
    told: [
      "Your saved edits started from version 2; version 4 is now current.",
    ],
  },
  { newerVersionNumber: null, told: [] },
  { newerVersionNumber: undefined, told: [] },
])(
  "a resumed draft names the current version when it is newer: $newerVersionNumber",
  async ({ newerVersionNumber, told }) => {
    const addToast = jest.spyOn(stellaToast, "add");
    try {
      const server = mount(FINALIZED, {
        resumedFromCheckpoint: true,
        read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
        ...(newerVersionNumber !== undefined && { newerVersionNumber }),
      });
      await server.opened();
      expect(addToast.mock.calls).toEqual(
        told.map((title) => [expect.objectContaining({ title })]),
      );
    } finally {
      addToast.mockRestore();
    }
  },
);

test("unmount leaves a persisted browser draft available for recovery", async () => {
  const server = mount();
  const session = await server.opened();
  await act(async () => {
    expect(await session().saveCheckpoint(new ArrayBuffer(4), [])).toEqual({
      type: "saved",
    });
  });
  server.page.unmount();
  await settled(server);
  expect(server.releases).toHaveLength(0);
});

for (const phase of ["clean", "checkpointed", "pending", "cached"]) {
  test(`pagehide for a ${phase} document only seals an acknowledged session`, async () => {
    const server = mount();
    const session = await server.opened();
    await act(async () => {
      if (phase === "checkpointed") {
        await session().saveCheckpoint(new ArrayBuffer(4), []);
      }
      if (phase === "pending") {
        session().record.markUnsaved();
      }
      const event = new Event("pagehide");
      Object.defineProperty(event, "persisted", { value: phase === "cached" });
      window.dispatchEvent(event);
      window.dispatchEvent(event);
    });
    if (phase === "pending" || phase === "cached") {
      expect(server.finalizedRequests).toHaveLength(0);
      return;
    }
    await waitFor(() => expect(server.finalizedRequests).toHaveLength(1));
    const request = server.finalizedRequests.at(0);
    expect(request?.keepalive).toBe(true);
    expect(await request?.request.json()).toEqual({
      sessionToken: phase === "clean" ? "session-token" : "renewed",
    });
  });
}

test.each(["retry", "discard"])(
  "a change of organization stops finalization before %s",
  async (kind) => {
    const server = mount(
      kind === "discard" ? { outcome: "diverged" } : FINALIZED,
    );
    const session = await server.opened();
    const switchOrganization = () =>
      server.queryClient.setQueryData(sessionOptions.queryKey, {
        ...MEMBER_SESSION,
        session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
      });
    if (kind === "retry") {
      const held = server.holdFinalizeAnswer();
      server.finalizeFailures.push(lostReply());
      await act(async () => {
        const saving = session().finalize();
        await held.sent();
        switchOrganization();
        held.answer();
        expect(await saving).toBe(false);
      });
    } else {
      await act(async () => {
        await session().saveCheckpoint(new ArrayBuffer(17), []);
      });
      let saving: ReturnType<EditSession["finalize"]> = Promise.resolve(false);
      act(() => {
        saving = session().finalize();
      });
      await waitFor(() => expect(session().conflict).not.toBeNull());
      await act(async () => {
        switchOrganization();
        session().conflict?.resolve(true);
        expect(await saving).toBe(false);
      });
    }
    expect(server.finalizedRequests).toHaveLength(1);
    expect(session().state.status).toBe("editing");
  },
);

for (const discard of [false, true]) {
  test(`a new base keeps the latest browser bytes until an explicit decision (discard: ${discard})`, async () => {
    const server = mount({ outcome: "diverged" });
    const session = await server.opened();
    const bytes = new Uint8Array([5, 4, 3]);
    await act(async () => {
      await session().saveCheckpoint(new ArrayBuffer(17), []);
      await session().saveCheckpoint(bytes.buffer, []);
    });
    let finishing: ReturnType<EditSession["finalize"]> = Promise.resolve(false);
    act(() => {
      finishing = session().finalize();
    });
    await waitFor(() => expect(session().conflict).not.toBeNull());
    const conflict = session().conflict;
    expect(conflict?.diverged).toBe(true);
    expect(await conflict?.file.arrayBuffer()).toEqual(bytes.buffer);
    await act(async () => {
      conflict?.resolve(discard);
      expect(await finishing).toBe(discard);
    });
    expect(server.finalizedRequests).toHaveLength(discard ? 2 : 1);
    if (discard) {
      expect(await server.finalizedRequests.at(1)?.request.json()).toEqual({
        sessionToken: "renewed",
        onConflict: "discard",
      });
    } else {
      expect(session().state).toMatchObject({
        status: "editing",
        sessionToken: "renewed",
      });
    }
    expect(server.onClose).toHaveBeenCalledTimes(discard ? 1 : 0);
    expect(server.pushes).toEqual([]);
  });
}

test("takeover keeps unsent changes through retries until the latest local copy is confirmed", async () => {
  const server = mount({ outcome: "takenOver" });
  const session = await server.opened();
  const snapshot = async (size: number) => {
    const buffer = new ArrayBuffer(size);
    const answer = await session().saveCheckpoint(buffer, []);
    if (answer.type !== "recover") {
      throw new Error("Missing local draft recovery");
    }
    return answer;
  };
  const first = await act(async () => await snapshot(3));
  expect(session().isDirty).toBe(true);
  expect(await session().finalize()).toBe(false);
  const latest = await act(async () => await snapshot(17));
  expect(await first.recover()).toBe(false);
  for (const discard of [false, true]) {
    let recovery = Promise.resolve(false);
    act(() => {
      recovery = latest.recover();
    });
    expect(session().conflict?.file.size).toBe(17);
    await act(async () => {
      session().conflict?.resolve(discard);
      expect(await recovery).toBe(discard);
    });
    expect(session().isDirty).toBe(!discard);
    expect(server.onClose).toHaveBeenCalledTimes(discard ? 1 : 0);
  }
  expect(server.finalizedRequests).toEqual([]);
  expect(server.pushes).toEqual([]);
});

const sentCheckpoints = async (server: ReturnType<typeof mount>) =>
  await Promise.all(
    server.checkpoints.map(async (request) => {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return panic("The checkpoint carried no file");
      }
      return [form.get("sessionToken"), file.size];
    }),
  );

const lostReply = () => new TypeError("Connection lost");

test("bytes with a lost reply are sent again before newer ones", async () => {
  const server = mount();
  const session = await server.opened();
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    confirmed("recovered"),
    confirmed("newer"),
  );
  await act(async () => {
    expect(
      await session().saveCheckpoint(new ArrayBuffer(3), []),
    ).toMatchObject({
      type: "unreachable",
    });
    expect(await session().saveCheckpoint(new ArrayBuffer(17), [])).toEqual({
      type: "saved",
    });
  });
  expect(await sentCheckpoints(server)).toEqual([
    ["session-token", 3],
    ["session-token", 3],
    ["session-token", 3],
    ["recovered", 17],
  ]);
  expect(session().state).toMatchObject({ sessionToken: "newer" });
});

const documentOf = (text: string) =>
  Uint8Array.from(new TextEncoder().encode(text)).buffer;

test("a document stored when it was sent again is not uploaded once more", async () => {
  const server = mount();
  const session = await server.opened();
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    confirmed("recovered"),
    confirmed("needless"),
  );
  await act(async () => {
    await session().saveCheckpoint(documentOf("draft"), []);
    expect(await session().saveCheckpoint(documentOf("draft"), [])).toEqual({
      type: "saved",
    });
  });
  expect((await sentCheckpoints(server)).map(([token]) => token)).toEqual([
    "session-token",
    "session-token",
    "session-token",
  ]);
  expect(session().state).toMatchObject({ sessionToken: "recovered" });
});

for (const { change, text, suggestions } of [
  { change: "one letter", text: "drift", suggestions: [] },
  {
    change: "an accepted suggestion",
    text: "draft",
    suggestions: [{ id: "suggestion", appliedMode: "direct" as const }],
  },
]) {
  test(`${change} more than what was sent again is uploaded`, async () => {
    const server = mount();
    const session = await server.opened();
    server.checkpointAnswers.push(
      lostReply(),
      lostReply(),
      confirmed("recovered"),
      confirmed("newer"),
    );
    await act(async () => {
      await session().saveCheckpoint(documentOf("draft"), []);
      expect(
        await session().saveCheckpoint(documentOf(text), suggestions),
      ).toEqual({ type: "saved" });
    });
    expect((await sentCheckpoints(server)).at(3)).toEqual(["recovered", 5]);
    expect(session().state).toMatchObject({ sessionToken: "newer" });
  });
}

test("a document refused when it was sent again does not count as saved", async () => {
  const server = mount();
  const session = await server.opened();
  const refused = () => Response.json({ message: "Refused." }, { status: 422 });
  server.checkpointAnswers.push(lostReply(), lostReply(), refused(), refused());
  await act(async () => {
    await session().saveCheckpoint(documentOf("draft"), []);
    expect(
      await session().saveCheckpoint(documentOf("draft"), []),
    ).toMatchObject({ type: "refused" });
  });
  expect(session().state).toMatchObject({ sessionToken: "session-token" });
});

for (const { refusal, status, code, judged } of [
  { refusal: "its content is refused", status: 422, judged: true },
  { refusal: "it is too large", status: 413, judged: true },
  { refusal: "too many are sent", status: 429, judged: false },
  {
    // The first attempt may be what took the last of the storage.
    refusal: "the storage is full",
    status: 413,
    code: "FILE_USAGE_CAPACITY_EXCEEDED",
    judged: false,
  },
]) {
  test(`an unanswered upload ${judged ? "gives way" : "stays first"} when ${refusal}`, async () => {
    const next = ["session-token", judged ? 17 : 3];
    const server = mount();
    const session = await server.opened();
    server.checkpointAnswers.push(
      lostReply(),
      lostReply(),
      Response.json({ message: "Refused.", code }, { status }),
    );
    await act(async () => {
      await session().saveCheckpoint(new ArrayBuffer(3), []);
      await session().saveCheckpoint(new ArrayBuffer(17), []);
      if (!judged) {
        await session().saveCheckpoint(new ArrayBuffer(17), []);
      }
    });
    const sent = await sentCheckpoints(server);
    expect(sent.at(3)).toEqual(next);
    expect(sent.at(-1)?.at(1)).toBe(17);
  });
}

test("while the storage stays full each save is asked once, and none is lost when there is room", async () => {
  const server = mount();
  const session = await server.opened();
  const full = () =>
    Response.json(
      { message: "Full.", code: "FILE_USAGE_CAPACITY_EXCEEDED" },
      { status: 413 },
    );
  server.checkpointAnswers.push(lostReply(), lostReply(), full(), full());
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(3), []);
    for (const typed of [17, 23]) {
      // db-await-in-loop: each save follows the answer to the one before
      const outcome = await session().saveCheckpoint(
        new ArrayBuffer(typed),
        [],
      );
      expect(isStorageFull(outcome)).toBe(true);
    }
  });
  expect(server.checkpoints).toHaveLength(4);
  expect(session().state.status).toBe("editing");

  server.checkpointAnswers.push(confirmed("first"), confirmed("newest"));
  await act(async () => {
    expect(await session().saveCheckpoint(new ArrayBuffer(29), [])).toEqual({
      type: "saved",
    });
  });
  const sent = await sentCheckpoints(server);
  expect(sent.map((save) => save[1])).toEqual([3, 3, 3, 3, 3, 29]);
  expect(session().state).toMatchObject({ sessionToken: "newest" });
});

test("a take-over during a lost reply keeps the newest text", async () => {
  const server = mount();
  const session = await server.opened();
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    Response.json(
      { code: "desktop_edit_session_taken_over", message: "Session moved." },
      { status: 409 },
    ),
  );
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(3), []);
  });
  const outcome = await act(
    async () => await session().saveCheckpoint(new ArrayBuffer(17), []),
  );
  const recover =
    outcome.type === "recover"
      ? outcome.recover
      : panic("The refused text has no way out");
  let recovery = Promise.resolve(false);
  act(() => {
    recovery = recover();
  });
  expect(session().conflict?.file.size).toBe(17);
  await act(async () => {
    session().conflict?.resolve(false);
    expect(await recovery).toBe(false);
  });
  expect(server.checkpoints).toHaveLength(3);
});

test("a decision waits for a save that may come, and not for one that cannot", async () => {
  const server = mount();
  const session = await server.opened();
  const holding = [accepted(SUGGESTION_ID)];
  server.checkpointAnswers.push(
    lostReply(),
    lostReply(),
    Response.json(
      { code: "desktop_edit_session_taken_over", message: "Session moved." },
      { status: 409 },
    ),
  );
  jest.useFakeTimers();
  try {
    const answers: string[] = [];
    const decide = async () => {
      detached(
        leftSavedDrafts(SUGGESTION_ID).then((answer) => answers.push(answer)),
        "test.decide",
      );
      for (let turn = 0; turn < 8; turn++) {
        await Promise.resolve();
      }
    };
    await act(async () => {
      await session().saveCheckpoint(new ArrayBuffer(3), holding);
    });
    await decide();
    expect(answers).toEqual([]);
    await act(async () => {
      const outcome = await session().saveCheckpoint(new ArrayBuffer(17), []);
      expect(outcome.type).toBe("recover");
    });
    expect(answers).toEqual(["failed"]);
    // The clock stands still, so none of these has waited.
    await decide();
    await decide();
    expect(answers).toEqual(["failed", "failed", "failed"]);
  } finally {
    restoreRealTimers();
  }
});

test("a finish whose reply is lost is asked for once more", async () => {
  const server = mount();
  const session = await server.opened();
  server.finalizeFailures.push(lostReply());
  await act(async () => {
    expect(await session().finalize()).toBe(true);
  });
  expect(server.finalizedRequests).toHaveLength(2);
  expect(server.onClose).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(server.pushes).toHaveLength(1));
});

/** A draft the server had stored, opened again. */
const STORED_DRAFT = {
  resumedFromCheckpoint: true,
  read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
};

/** An edit that ended and left no version: every save and finish says so. */
const endWithoutVersion = ({
  checkpointAnswers,
  finalizeFailures,
}: Pick<
  ReturnType<typeof mount>,
  "checkpointAnswers" | "finalizeFailures"
>) => {
  const refusals = () =>
    Array.from({ length: 6 }, () =>
      Response.json(
        { code: "desktop_edit_session_ended", message: "The edit has ended." },
        { status: 404 },
      ),
    );
  checkpointAnswers.push(...refusals());
  finalizeFailures.push(...refusals());
};

/** The text of each copy the server was asked to keep, in order. */
const copiedTexts = async ({
  copies,
}: Pick<ReturnType<typeof mount>, "copies">) =>
  await Promise.all(
    copies.map(async (request) => {
      const file = (await request.clone().formData()).get("file");
      return file instanceof File
        ? await file.text()
        : panic("The copy carries no file");
    }),
  );

/** An open document whose editor never tells of a change: every test ends before that. */
const openLateEditor = async (
  download?: Parameters<typeof mount>[1],
  options?: Parameters<typeof createTypingEditor>[0],
) => {
  const { editor, setOnPage, type } = createTypingEditor(options);
  if (download?.resumedFromCheckpoint) {
    // What the server stored is on screen, and nobody has typed since.
    type(LATE);
    await editor.save();
  }
  const server = mount(FINALIZED, download, editor);
  const session = await server.opened();
  return {
    server,
    session,
    type,
    /** Takes the page away, and the editor with it. */
    leavePage: () => {
      server.page.unmount();
      setOnPage(false);
    },
    /** The text of each checkpoint, in the order they were sent. */
    sentTexts: async () =>
      await Promise.all(
        server.checkpoints.map(async (request) => {
          const file = (await request.clone().formData()).get("file");
          return file instanceof File
            ? await file.text()
            : panic("The checkpoint carries no file");
        }),
      ),
  };
};

type LateEditor = Awaited<ReturnType<typeof openLateEditor>>;

const EARLIER = "Earlier. ";
const LATE = "Typed just now.";

/** Closes the tab: true when the page asks first. */
const asksBeforeClosing = () =>
  !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const hidePage = () => {
  window.dispatchEvent(new Event("pagehide"));
};
const switchToAnotherTab = () => {
  const visibility = jest
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockRestore();
};

test("typing without a pause is asked about on closing the tab, and never sealed", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  expect(asksBeforeClosing()).toBe(false);
  expect(hasUnsavedWork()).toBe(false);

  type(LATE);
  expect(asksBeforeClosing()).toBe(true);
  // The silent refresh of an old page waits for it as well.
  expect(hasUnsavedWork()).toBe(true);
  act(hidePage);
  await settled(server);
  expect(server.finalizedRequests).toHaveLength(0);

  await act(async () => await session().flushPendingChanges());
  expect(await sentTexts()).toEqual([LATE]);
  expect(asksBeforeClosing()).toBe(false);
  expect(hasUnsavedWork()).toBe(false);
  act(hidePage);
  await waitFor(() => expect(server.finalizedRequests).toHaveLength(1));
});

test("a download during a save leaves the newer words unsaved, and they are saved next", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  jest.useFakeTimers();
  try {
    type(EARLIER);
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { ctrlKey: true, key: "s" }),
      );
    });
    await passTime(CLOCK_STEP_MS);
    expect(server.checkpoints).toHaveLength(1);

    type(LATE);
    await act(async () => {
      const download = await session().readDownload();
      expect(
        Result.isOk(download) && download.value.type === "screen"
          ? new TextDecoder().decode(download.value.buffer)
          : download,
      ).toBe(`${EARLIER}${LATE}`);
    });
    await act(async () => {
      answer.resolve(confirmed("renewed"));
    });
    await passTime(CLOCK_STEP_MS);
    expect(server.checkpoints).toHaveLength(1);
    expect(asksBeforeClosing()).toBe(true);

    // The editor tells of the change late, as without a download. Nothing
    // more is typed, and nobody asks for a save.
    act(() => session().handleChange());
    expect(server.checkpoints).toHaveLength(1);
    // The save waits two seconds for the typing to stop, then at most two more
    // for an idle moment. A later one would leave the words unsaved too long.
    await passTime(5 * CLOCK_STEP_MS);
    expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
    expect(asksBeforeClosing()).toBe(false);
  } finally {
    restoreRealTimers();
  }
});

const downloadedText = async (session: LateEditor["session"]) => {
  const download = await session().readDownload();
  return Result.isOk(download) && download.value.type === "screen"
    ? new TextDecoder().decode(download.value.buffer)
    : panic("Expected the text on the screen");
};

test("a download while the last text is written leaves the close as it is", async () => {
  const gate = Promise.withResolvers<undefined>();
  const { sentTexts, server, session, type } = await openLateEditor(undefined, {
    writing: async () => {
      await gate.promise;
      return true;
    },
  });
  type(LATE);
  let closed: Promise<boolean> | undefined;
  act(() => {
    closed = session().handleFinalize();
  });
  await waitFor(() => expect(session().isClosing).toBe(true));
  const before = server.autosaveStatuses.length;

  await act(async () => {
    const download = downloadedText(session);
    gate.resolve(undefined);
    expect(await download).toBe(LATE);
    expect(await closed).toBe(true);
  });
  await settled(server);
  expect(await sentTexts()).toEqual([LATE]);
  expect(server.finalizedRequests).toHaveLength(1);
  expect(server.autosaveStatuses.slice(before)).not.toContain("pending");
  expect(server.autosaveStatuses.at(-1)).toBe("synced");
});

test("a download while the close waits for an older save leaves the last words to the close", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  type(EARLIER);
  let saving: Promise<void> | undefined;
  act(() => {
    saving = session().flushPendingChanges();
  });
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));

  type(LATE);
  let closed: Promise<boolean> | undefined;
  act(() => {
    closed = session().handleFinalize();
  });
  await act(async () => {
    expect(await downloadedText(session)).toBe(`${EARLIER}${LATE}`);
  });
  // The close still waits: nothing newer was sent, and nothing was finished.
  expect(server.checkpoints).toHaveLength(1);
  expect(server.finalizedRequests).toHaveLength(0);

  await act(async () => {
    answer.resolve(confirmed("renewed"));
    await saving;
    expect(await closed).toBe(true);
  });
  await settled(server);
  expect((await sentTexts()).at(-1)).toBe(`${EARLIER}${LATE}`);
  expect(server.finalizedRequests).toHaveLength(1);
  expect(asksBeforeClosing()).toBe(false);
});

test("a change told after the last snapshot is part of the close, also once downloaded", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  type(EARLIER);
  let closed: Promise<boolean> | undefined;
  act(() => {
    closed = session().handleFinalize();
  });
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));
  expect(session().isClosing).toBe(true);

  type(LATE);
  await act(async () => {
    expect(await downloadedText(session)).toBe(`${EARLIER}${LATE}`);
  });
  await act(async () => {
    answer.resolve(confirmed("renewed"));
    expect(await closed).toBe(true);
  });
  await settled(server);
  expect((await sentTexts()).at(-1)).toBe(`${EARLIER}${LATE}`);
  expect(server.finalizedRequests).toHaveLength(1);
});

test("a download during a flush leaves the newer words to the flush", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  type(EARLIER);
  let flushed: Promise<void> | undefined;
  act(() => {
    flushed = session().flushPendingChanges();
  });
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));

  type(LATE);
  await act(async () => {
    expect(await downloadedText(session)).toBe(`${EARLIER}${LATE}`);
  });
  await act(async () => {
    answer.resolve(confirmed("renewed"));
    await flushed;
  });
  // The caller takes the editor away as soon as the flush is done.
  expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
  expect(asksBeforeClosing()).toBe(false);
});

test("a download after a takeover sends no save to the edit it lost", async () => {
  const { server, session, type } = await openLateEditor();
  server.checkpointAnswers.push(
    Response.json({ message: "Session moved." }, { status: 409 }),
  );
  type(EARLIER);
  await act(async () => await session().flushPendingChanges());
  expect(server.autosaveStatuses.at(-1)).toBe("kept");
  type(LATE);

  await act(async () => {
    expect(await downloadedText(session)).toBe(`${EARLIER}${LATE}`);
  });
  // The newer words are kept beside the document, as after typing.
  await act(async () => await session().flushPendingChanges());
  await settled(server);
  const kept = (await server.copies.at(-1)?.clone().formData())?.get("file");
  expect(kept instanceof File && (await kept.text())).toBe(`${EARLIER}${LATE}`);
  expect(server.autosaveStatuses.at(-1)).toBe("kept");
  expect(server.checkpoints).toHaveLength(1);
  expect(server.opens).toHaveLength(1);
  expect(server.finalizedRequests).toHaveLength(0);
});

test("a download after the server ended the edit sends nothing and opens nothing", async () => {
  const { server, session, type } = await openLateEditor();
  server.checkpointAnswers.push(
    Response.json({ message: "Session not found." }, { status: 404 }),
  );
  type(LATE);
  await act(async () => {
    const saving = session().saveCheckpoint(new ArrayBuffer(4), []);
    reportSessionEnded(draftOf(session));
    await saving;
  });
  await waitFor(() => expect(session().state.status).toBe("released"));
  await settled(server);
  const seen = () => ({
    checkpoints: server.checkpoints.length,
    copies: server.copies.length,
    finalized: server.finalizedRequests.length,
    opens: server.opens.length,
    statuses: [...server.autosaveStatuses],
  });
  const before = seen();

  await act(async () => {
    expect(await downloadedText(session)).toBe(LATE);
  });
  await settled(server);
  expect(seen()).toEqual(before);
  expect(session().state.status).toBe("released");
});

test("closing the document finishes its session only when it holds nothing unsaved", async () => {
  const untouched = await openLateEditor();
  untouched.server.page.unmount();
  await waitFor(() =>
    expect(untouched.server.finalizedRequests).toHaveLength(1),
  );

  const typedInto = await openLateEditor();
  typedInto.type(LATE);
  typedInto.server.page.unmount();
  await settled(typedInto.server);
  expect(typedInto.server.finalizedRequests).toHaveLength(0);
});

/** Changes the session and gives every question the same answer. */
const changeSession = async (
  kind: Parameters<typeof settleBeforeSessionChange>[1],
  answer: LeaveAnswer = "stay",
) => {
  const asked: (LeaveRisk | null)[] = [];
  const unmount = registerOpenWorkQuestion({
    ask: async ({ readRisk }) => {
      asked.push(readRisk());
      return await Promise.resolve(answer);
    },
    showWait: () => () => undefined,
  });
  const change = async () => await Promise.resolve("changed");
  try {
    const outcome = await act(
      async () => await settleBeforeSessionChange(change, kind),
    );
    return { asked, outcome };
  } finally {
    unmount();
  }
};

describe("going on to another page from a document in the side panel", () => {
  const goTo = async ({ router }: LateEditor["server"], to: string) => {
    await act(async () => await router.navigate({ to }));
  };
  /** Goes on without waiting for the page to arrive. */
  const setOff = async ({ router }: LateEditor["server"], to: string) =>
    await act(async () => ({ arrived: router.navigate({ to }) }));

  test("stores what was just typed before a page with a frame of its own", async () => {
    const { sentTexts, server, type } = await openLateEditor();
    type(LATE);
    await goTo(server, LAW_PATH);

    expect(await sentTexts()).toEqual([LATE]);
    expect(server.finalizedRequests).toHaveLength(1);
    expect(history.location.pathname).toBe(LAW_PATH);
    expect(hasUnsavedWork()).toBe(false);
  });

  test("waits there until the version is saved", async () => {
    const { server, type } = await openLateEditor();
    const finalize = server.holdFinalizeAnswer();
    type(LATE);
    const { arrived } = await setOff(server, LAW_PATH);
    await act(async () => await finalize.sent());
    expect(history.location.pathname).toBe(MATTER_PATH);

    await act(async () => {
      finalize.answer();
      await arrived;
    });
    expect(history.location.pathname).toBe(LAW_PATH);
  });

  test("waits for the same save when the person goes on twice", async () => {
    const { server, type } = await openLateEditor();
    const finalize = server.holdFinalizeAnswer();
    type(LATE);
    const first = await setOff(server, LAW_PATH);
    await act(async () => await finalize.sent());
    const second = await setOff(server, `${LAW_PATH}/statutes`);
    expect(history.location.pathname).toBe(MATTER_PATH);

    await act(async () => {
      finalize.answer();
      await Promise.all([first.arrived, second.arrived]);
    });
    expect(history.location.pathname).toBe(`${LAW_PATH}/statutes`);
    expect(server.finalizedRequests).toHaveLength(1);
  });

  test("stays and says so when the text cannot be stored", async () => {
    const { server, session, type } = await openLateEditor();
    type(LATE);
    server.checkpointAnswers.push(
      ...Array.from({ length: 6 }, () => new TypeError("connection reset")),
    );
    await goTo(server, LAW_PATH);

    expect(history.location.pathname).toBe(MATTER_PATH);
    expect(server.finalizedRequests).toHaveLength(0);
    expect(server.onClose).not.toHaveBeenCalled();
    expect(server.autosaveStatuses.at(-1)).toBe("failed");
    expect(session().state.status).toBe("editing");
    expect(hasUnsavedWork()).toBe(true);
  });

  const refuseFinish = ({ finalizeFailures }: LateEditor["server"]) => {
    finalizeFailures.push(
      ...Array.from({ length: 6 }, () => new TypeError("connection reset")),
    );
  };

  test("finishes a stored edit that could not be finished the first time", async () => {
    const { server, session, type } = await openLateEditor();
    type(LATE);
    refuseFinish(server);
    await goTo(server, LAW_PATH);
    expect(server.checkpoints).toHaveLength(1);
    expect(history.location.pathname).toBe(MATTER_PATH);
    expect(session().state.status).toBe("editing");

    server.finalizeFailures.length = 0;
    const refused = server.finalizedRequests.length;
    await goTo(server, LAW_PATH);
    expect(server.finalizedRequests).toHaveLength(refused + 1);
    expect(history.location.pathname).toBe(LAW_PATH);
  });

  test("stays each time a stored edit cannot be finished", async () => {
    const { server, session, type } = await openLateEditor();
    type(LATE);
    refuseFinish(server);
    await goTo(server, LAW_PATH);
    const refused = server.finalizedRequests.length;

    refuseFinish(server);
    await goTo(server, LAW_PATH);
    expect(server.finalizedRequests.length).toBeGreaterThan(refused);
    expect(history.location.pathname).toBe(MATTER_PATH);
    expect(session().state.status).toBe("editing");
  });

  test("finishes an edit that was stored before the person goes on", async () => {
    const { server, type } = await openLateEditor();
    type(LATE);
    await act(async () => switchToAnotherTab());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    expect(server.checkpoints).toHaveLength(1);

    await goTo(server, LAW_PATH);
    expect(server.finalizedRequests).toHaveLength(1);
    expect(history.location.pathname).toBe(LAW_PATH);
  });

  test("shares the finish of a stored edit that is already on its way", async () => {
    const { server, type } = await openLateEditor();
    type(LATE);
    await act(async () => switchToAnotherTab());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    const finalize = server.holdFinalizeAnswer();

    const { closed } = await act(async () => ({
      closed: server.hostActionsRef.current?.leave(),
    }));
    await act(async () => await finalize.sent());
    const { arrived } = await setOff(server, LAW_PATH);
    expect(history.location.pathname).toBe(MATTER_PATH);

    await act(async () => {
      finalize.answer();
      await Promise.all([closed, arrived]);
    });
    expect(await closed).toBe(true);
    expect(server.finalizedRequests).toHaveLength(1);
    expect(history.location.pathname).toBe(LAW_PATH);
  });

  test.each([{ kind: "sign-out" }, { kind: "organization" }] as const)(
    "finishes a stored edit before the session changes ($kind)",
    async ({ kind }) => {
      const { server, type } = await openLateEditor();
      type(LATE);
      await act(async () => switchToAnotherTab());
      await waitFor(() =>
        expect(server.autosaveStatuses.at(-1)).toBe("synced"),
      );
      const change = mock(async () => {
        await Promise.resolve();
        return server.finalizedRequests.length;
      });

      const outcome = await act(
        async () => await settleBeforeSessionChange(change, kind),
      );
      expect(outcome).toEqual({ type: "ran", result: 1 });
      expect(change).toHaveBeenCalledTimes(1);
    },
  );

  test("a stored edit whose finish is refused does not hold the session change back", async () => {
    const { server, type } = await openLateEditor();
    type(LATE);
    await act(async () => switchToAnotherTab());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    refuseFinish(server);
    const change = mock(async () => await Promise.resolve("changed"));

    // No dialog is mounted here to ask, and then the person may leave.
    const outcome = await act(
      async () => await settleBeforeSessionChange(change, "sign-out"),
    );
    expect(server.finalizedRequests.length).toBeGreaterThan(0);
    expect(outcome).toEqual({ type: "ran", result: "changed" });
  });

  describe("a stored edit the server no longer holds open", () => {
    const ENDED_EDITS = [
      {
        ended: "its hold is over",
        code: "desktop_edit_session_token_expired",
        status: 401,
        finishAnswered: false,
      },
      {
        ended: "the person is signed out",
        code: "unauthorized",
        status: 401,
        finishAnswered: false,
      },
      {
        ended: "another tab has it",
        code: "desktop_edit_session_taken_over",
        status: 409,
        finishAnswered: false,
      },
      {
        // The server answers the finish of such an edit with that version.
        ended: "it has a version",
        code: "desktop_edit_session_ended",
        status: 404,
        finishAnswered: true,
      },
    ] as const;
    type EndedEdit = {
      code: string;
      status: number;
      finishAnswered: boolean;
    };
    afterEach(() => jest.restoreAllMocks());

    const openEnded = async (
      { code, status, finishAnswered }: EndedEdit,
      text: "typed here" | "reopened" = "typed here",
    ) => {
      const opened = await openLateEditor(
        text === "reopened" ? STORED_DRAFT : undefined,
      );
      const { server, type } = opened;
      if (text === "typed here") {
        type(LATE);
        await act(async () => switchToAnotherTab());
        await waitFor(() =>
          expect(server.autosaveStatuses.at(-1)).toBe("synced"),
        );
      }
      const refusals = () =>
        Array.from({ length: 6 }, () =>
          Response.json({ code, message: "The edit has ended." }, { status }),
        );
      server.checkpointAnswers.push(...refusals());
      if (!finishAnswered) {
        server.finalizeFailures.push(...refusals());
      }
      const addToast = jest.spyOn(stellaToast, "add");
      /** Without the one every new version of this document brings. */
      const notices = () =>
        addToast.mock.calls
          .map(([{ title }]) =>
            typeof title === "string" ? title : "not a plain text",
          )
          .filter((title) => title !== "Save to SharePoint or OneDrive");
      return { ...opened, notices };
    };
    const ENDED_WITHOUT_VERSION = {
      code: "desktop_edit_session_ended",
      status: 404,
      finishAnswered: false,
    } as const;

    test("keeps a copy and says so when it ended without a version", async () => {
      const { notices, server } = await openEnded(ENDED_WITHOUT_VERSION);
      await goTo(server, LAW_PATH);
      await settled(server);

      expect(server.copies).toHaveLength(1);
      expect(notices()).toHaveLength(1);
      expect(history.location.pathname).toBe(LAW_PATH);
    });

    describe("opened again with nothing typed since", () => {
      test("keeps a copy of the stored text and goes on", async () => {
        const { notices, server } = await openEnded(
          ENDED_WITHOUT_VERSION,
          "reopened",
        );
        await goTo(server, LAW_PATH);
        await settled(server);

        expect(server.copies).toHaveLength(1);
        const file = (await server.copies.at(0)?.formData())?.get("file");
        if (!(file instanceof File)) {
          panic("Missing copy");
        }
        expect(await file.text()).toBe(LATE);
        expect(notices()).toEqual([messages.folio.unsavedCopyKeptTitle]);
        expect(history.location.pathname).toBe(LAW_PATH);
      });

      test("keeps the copy the second time when the first could not be stored", async () => {
        const { notices, server } = await openEnded(
          ENDED_WITHOUT_VERSION,
          "reopened",
        );
        server.copyAnswers.push(new TypeError("Failed to fetch"));
        await goTo(server, LAW_PATH);
        expect(history.location.pathname).toBe(MATTER_PATH);
        expect(notices()).toEqual([messages.folio.unsavedCopyNotKeptTitle]);

        await goTo(server, LAW_PATH);
        await settled(server);
        expect(server.copies).toHaveLength(2);
        expect(notices()).toEqual([
          messages.folio.unsavedCopyNotKeptTitle,
          messages.folio.unsavedCopyKeptTitle,
        ]);
        expect(history.location.pathname).toBe(LAW_PATH);
      });

      test("keeps a copy and lets the session change", async () => {
        const { notices, server } = await openEnded(
          ENDED_WITHOUT_VERSION,
          "reopened",
        );
        const { asked, outcome } = await changeSession("sign-out");
        await settled(server);

        expect(server.copies).toHaveLength(1);
        expect(asked).toEqual([]);
        expect(outcome).toEqual({ type: "ran", result: "changed" });
        expect(notices()).toEqual([messages.folio.unsavedCopyKeptTitle]);
      });

      test("finishing it where it stands keeps one copy, however often it is pressed", async () => {
        const { notices, server } = await openEnded(
          ENDED_WITHOUT_VERSION,
          "reopened",
        );
        const finish = async () =>
          await act(async () => await server.hostActionsRef.current?.leave());
        expect(await finish()).toBe(true);
        expect(await finish()).toBe(true);

        expect(await copiedTexts(server)).toEqual([LATE]);
        expect(notices()).toEqual([messages.folio.unsavedCopyKeptTitle]);
      });

      test("stays as today: finishing it where it stands keeps no copy while the server still has the edit", async () => {
        const { notices, server, session } = await openEnded(
          {
            code: "desktop_edit_session_token_expired",
            status: 401,
            finishAnswered: false,
          },
          "reopened",
        );
        await act(async () => {
          expect(await server.hostActionsRef.current?.leave()).toBe(false);
        });

        expect(server.copies).toHaveLength(0);
        expect(notices()).toHaveLength(1);
        expect(session().state.status).toBe("editing");
      });

      test("stays as today: goes on without a copy when the edit has a version", async () => {
        const { notices, server } = await openEnded(
          { ...ENDED_WITHOUT_VERSION, finishAnswered: true },
          "reopened",
        );
        await goTo(server, LAW_PATH);
        await settled(server);

        expect(server.copies).toHaveLength(0);
        expect(notices()).toEqual([]);
        expect(history.location.pathname).toBe(LAW_PATH);
      });
    });

    test("keeps a copy of words typed since the last confirmed save", async () => {
      const { server, type } = await openEnded(ENDED_EDITS[0]);
      type(EARLIER);
      await goTo(server, LAW_PATH);
      await settled(server);

      expect(server.copies).toHaveLength(1);
      const file = (await server.copies.at(0)?.formData())?.get("file");
      if (!(file instanceof File)) {
        panic("Missing copy");
      }
      expect(await file.text()).toBe(`${LATE}${EARLIER}`);
    });

    test("stays and says so when the document has a newer version", async () => {
      const { notices, server, session } = await openEnded({
        code: "desktop_edit_session_base_changed",
        status: 409,
        finishAnswered: false,
      });
      await goTo(server, LAW_PATH);

      expect(history.location.pathname).toBe(MATTER_PATH);
      expect(notices()).toHaveLength(1);
      expect(session().state.status).toBe("editing");
      expect(server.copies).toHaveLength(0);
    });

    test.each(ENDED_EDITS)(
      "goes on to another page without a copy ($ended)",
      async (ended) => {
        const { notices, server } = await openEnded(ended);
        await goTo(server, LAW_PATH);
        await settled(server);

        expect(server.copies).toHaveLength(0);
        expect(history.location.pathname).toBe(LAW_PATH);
        expect(notices()).toEqual([]);
      },
    );

    test.each(ENDED_EDITS)(
      "lets the session change without a copy or a question ($ended)",
      async (ended) => {
        const { notices, server } = await openEnded(ended);
        const { asked, outcome } = await changeSession("sign-out");
        await settled(server);

        expect(server.copies).toHaveLength(0);
        expect(asked).toEqual([]);
        expect(outcome).toEqual({ type: "ran", result: "changed" });
        expect(notices()).toEqual([]);
      },
    );
  });

  /** Opens the editor on a page the server takes nothing from any more. */
  const openOnRefusedPage = async (
    refusedFor: "another organization" | "ended session",
    text: "typed" | "stored",
  ) => {
    pageDocument.claimPage(pageDocument.memberOfSession(MEMBER_SESSION));
    expectSession(true);
    const opened = await openLateEditor();
    const { server, type } = opened;
    const storeText = async () => {
      type(LATE);
      await act(async () => switchToAnotherTab());
      await waitFor(() =>
        expect(server.autosaveStatuses.at(-1)).toBe("synced"),
      );
    };
    if (text === "stored") {
      await storeText();
    }
    if (refusedFor === "ended session") {
      act(() => tellSessionEnded());
    } else {
      await act(
        async () =>
          await pageDocument.readSessionForPage({
            read: async () =>
              await Promise.resolve({
                ...MEMBER_SESSION,
                session: {
                  ...MEMBER_SESSION.session,
                  activeOrganizationId: "org_2",
                },
              }),
            shown: () => MEMBER_SESSION,
          }),
      );
      expect(pageDocument.isPageHeld()).toBe(true);
    }
    if (text === "typed") {
      type(LATE);
    }
    return opened;
  };
  const REFUSED_PAGES = [
    { refusedFor: "another organization", kind: "held-page" },
    { refusedFor: "another organization", kind: "sign-out" },
    { refusedFor: "ended session", kind: "sign-out" },
  ] as const;

  describe("on a page the server takes nothing from", () => {
    beforeEach(() => pageDocument.setPageHost(pageFixtures.testPageHost()));
    afterEach(() => {
      expectSession(false);
      pageDocument.setPageHost(null);
    });

    test.each(REFUSED_PAGES)(
      "typed text is asked about once, and nothing is sent ($refusedFor, $kind)",
      async ({ refusedFor, kind }) => {
        const { server } = await openOnRefusedPage(refusedFor, "typed");
        const { asked, outcome } = await changeSession(kind);

        expect(asked).toEqual(["unsaved-changes"]);
        expect(outcome).toEqual({ type: "stayed" });
        expect(server.checkpoints).toHaveLength(0);
        expect(server.finalizedRequests).toHaveLength(0);
      },
    );

    test.each(REFUSED_PAGES)(
      "a stored edit is left to the server, and nobody is asked ($refusedFor, $kind)",
      async ({ refusedFor, kind }) => {
        const { server } = await openOnRefusedPage(refusedFor, "stored");
        const { asked, outcome } = await changeSession(kind);

        expect(asked).toEqual([]);
        expect(outcome).toEqual({ type: "ran", result: "changed" });
        expect(server.finalizedRequests).toHaveLength(0);
      },
    );

    test.each([{ notice: "on screen" }, { notice: "not there yet" }] as const)(
      "typed text holds the move to another page under the sign-in notice ($notice)",
      async ({ notice }) => {
        const { server } = await openOnRefusedPage("ended session", "typed");
        if (notice === "not there yet") {
          act(() => closeSessionExpiredNotice());
        }
        server.checkpointAnswers.push(
          ...Array.from({ length: 6 }, () =>
            Response.json({ message: "Sign in again." }, { status: 401 }),
          ),
        );
        await goTo(server, LAW_PATH);

        expect(history.location.pathname).toBe(MATTER_PATH);
        expect(hasUnsavedWork()).toBe(true);
        expect(isSessionExpiredShown()).toBe(true);
        expect(server.autosaveStatuses.at(-1)).toBe("failed");
        expect(server.finalizedRequests).toHaveLength(0);
      },
    );

    test("a stored edit holds no move to another page", async () => {
      const { server } = await openOnRefusedPage("ended session", "stored");
      await goTo(server, LAW_PATH);

      expect(history.location.pathname).toBe(LAW_PATH);
      expect(server.finalizedRequests).toHaveLength(0);
    });
  });

  test("a finish refused for a reason the page cannot know is one question", async () => {
    const { server, type } = await openLateEditor();
    type(LATE);
    await act(async () => switchToAnotherTab());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    refuseFinish(server);
    const { asked, outcome } = await changeSession("sign-out");

    expect(server.finalizedRequests.length).toBeGreaterThan(0);
    expect(asked).toEqual(["unfinished-work"]);
    expect(outcome).toEqual({ type: "stayed" });
  });

  test("the session changes at once when nothing was typed", async () => {
    const { server } = await openLateEditor();
    const change = mock(async () => await Promise.resolve("changed"));
    const outcome = await act(
      async () => await settleBeforeSessionChange(change, "sign-out"),
    );
    expect(outcome).toEqual({ type: "ran", result: "changed" });
    expect(server.finalizedRequests).toHaveLength(0);
  });

  test("goes at once when nothing was typed", async () => {
    const { server } = await openLateEditor();
    await goTo(server, LAW_PATH);

    expect(history.location.pathname).toBe(LAW_PATH);
    expect(server.checkpoints).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);
  });

  test("sends nothing for a page that keeps the panel", async () => {
    const { server, session, type } = await openLateEditor();
    type(LATE);
    await goTo(server, CONTACTS_PATH);

    expect(history.location.pathname).toBe(CONTACTS_PATH);
    expect(server.checkpoints).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);
    expect(session().state.status).toBe("editing");
  });

  test("leaves a document on its own page to that page", async () => {
    shownOn = "fullView";
    const { server, type } = await openLateEditor();
    type(LATE);
    await goTo(server, LAW_PATH);

    expect(server.checkpoints).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);
  });
});

test("hiding the page checkpoints typing the editor has not told of", async () => {
  const { sentTexts, server, type } = await openLateEditor();
  await act(async () => switchToAnotherTab());
  expect(server.checkpoints).toHaveLength(0);

  type(LATE);
  await act(async () => switchToAnotherTab());
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));
  expect(await sentTexts()).toEqual([LATE]);
});

test("a document that is not being edited is never asked about", async () => {
  mount(FINALIZED, undefined, {
    getEditor: () => null,
    hasPendingChanges: () => true,
    save: async () => panic("Nothing is stored"),
  });
  expect(asksBeforeClosing()).toBe(false);
  expect(hasUnsavedWork()).toBe(false);
});

/** They go on only once the server has the document as it then stands. */
const STARTS_THAT_WAIT = {
  "the hand-over to full view": async ({ session }) => {
    await session().flushPendingChanges();
  },
  "finishing the document": async ({ session }) => {
    await session().handleFinalize();
  },
} as const satisfies Record<string, (opened: LateEditor) => Promise<void>>;

/** Everything that checkpoints a document, each by its own way in only. */
const CHECKPOINT_STARTS = {
  ...STARTS_THAT_WAIT,
  "the save shortcut": async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { ctrlKey: true, key: "s" }),
    );
  },
  "hiding the page": async () => {
    switchToAnotherTab();
  },
} as const satisfies Record<string, (opened: LateEditor) => Promise<void>>;

const lostReplies = () => Array.from({ length: 20 }, lostReply);
/** A checkpoint without an answer is sent once more before it counts as failed. */
const TRIES = 2;

/** The page keeps asking for text the server lacks, and seals nothing. */
const expectUnsaved = async ({ server }: LateEditor) => {
  expect(server.autosaveStatuses.at(-1)).not.toBe("synced");
  expect(hasUnsavedWork()).toBe(true);
  expect(asksBeforeClosing()).toBe(true);
  act(hidePage);
  await settled(server);
  expect(server.finalizedRequests).toHaveLength(0);
};

/** Leaving refuses while the server is away, and stores all of `text` after. */
const expectLeavingStores = async (
  { sentTexts, server, session }: LateEditor,
  text: string,
) => {
  await act(async () => {
    expect(await session().handleFinalize()).toBe(false);
  });
  expect(server.finalizedRequests).toHaveLength(0);
  expect(server.onClose).not.toHaveBeenCalled();

  server.checkpointAnswers.length = 0;
  await act(async () => {
    expect(await session().handleFinalize()).toBe(true);
  });
  expect((await sentTexts()).at(-1)).toBe(text);
  expect(server.finalizedRequests).toHaveLength(1);
  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(hasUnsavedWork()).toBe(false);
};

for (const [name, start] of Object.entries(CHECKPOINT_STARTS)) {
  for (const stored of ["", EARLIER]) {
    /** The document after a checkpoint of the late edit did not get through. */
    const openAfterFailedCheckpoint = async () => {
      const opened = await openLateEditor();
      const { server, session, type } = opened;
      if (stored !== "") {
        type(stored);
        await act(async () => await session().flushPendingChanges());
        expect(hasUnsavedWork()).toBe(false);
      }
      const sentBefore = server.checkpoints.length;
      type(LATE);
      server.checkpointAnswers.push(...lostReplies());
      await act(async () => await start(opened));
      await waitFor(() =>
        expect(server.checkpoints).toHaveLength(sentBefore + TRIES),
      );
      return opened;
    };
    const after = stored === "" ? "" : ", after a stored one";

    test(`an edit made just before ${name} is unsaved when that does not get through${after}`, async () => {
      const opened = await openAfterFailedCheckpoint();
      await expectUnsaved(opened);
      opened.server.page.unmount();
      await settled(opened.server);
      expect(opened.server.finalizedRequests).toHaveLength(0);
    });

    test(`leaving stores an edit made just before ${name} when that did not get through${after}`, async () => {
      await expectLeavingStores(
        await openAfterFailedCheckpoint(),
        `${stored}${LATE}`,
      );
    });
  }

  test(`text typed while ${name} uploads is unsaved until that is stored too`, async () => {
    const opened = await openLateEditor();
    const { server, type } = opened;
    type(EARLIER);
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise, ...lostReplies());
    let started = Promise.resolve();
    act(() => {
      started = start(opened);
    });
    await waitFor(() => expect(server.checkpoints).toHaveLength(1));
    type(LATE);
    await act(async () => {
      answer.resolve(confirmed("renewed"));
      await started;
    });

    await expectUnsaved(opened);
    await expectLeavingStores(opened, `${EARLIER}${LATE}`);
  });
}

for (const [name, start] of Object.entries(STARTS_THAT_WAIT)) {
  test(`${name} waits until text typed during its upload is stored`, async () => {
    const opened = await openLateEditor();
    const { sentTexts, server, type } = opened;
    type(EARLIER);
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise);
    let started = Promise.resolve();
    act(() => {
      started = start(opened);
    });
    await waitFor(() => expect(server.checkpoints).toHaveLength(1));
    type(LATE);
    await act(async () => {
      answer.resolve(confirmed("renewed"));
      await started;
    });

    expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    expect(hasUnsavedWork()).toBe(false);
  });
}

const refusedCopy = () =>
  Response.json({ message: "Document not found." }, { status: 404 });

/** Leaves with `EARLIER`; `LATE` comes in before the server gives `answers`. */
const leaveWhileTyping = async (
  answers: (Response | Error)[],
  copyAnswer: Response | Error,
) => {
  const opened = await openLateEditor();
  const { server, session, type } = opened;
  type(EARLIER);
  const [first = panic("The server gives no answer"), ...rest] = answers;
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise, ...rest);
  server.copyAnswers.push(copyAnswer);
  let finished = Promise.resolve(true);
  act(() => {
    finished = session().handleFinalize();
  });
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));
  type(LATE);
  await act(async () => {
    if (first instanceof Error) {
      answer.reject(first);
    } else {
      answer.resolve(first);
    }
  });
  return { ...opened, finished };
};

test.each([
  {
    name: "refuses",
    answers: () =>
      Array.from({ length: 20 }, () =>
        Response.json({ message: "Refused." }, { status: 422 }),
      ),
  },
  { name: "cannot be reached", answers: lostReplies },
])(
  "leaving says so when the server $name while more is typed",
  async ({ answers }) => {
    const addToast = jest.spyOn(stellaToast, "add");
    try {
      const { finished, ...opened } = await leaveWhileTyping(
        answers(),
        lostReply(),
      );
      await act(async () => {
        expect(await finished).toBe(false);
      });
      expect(addToast).toHaveBeenCalledTimes(1);
      expect(opened.server.autosaveStatuses.at(-1)).toBe("failed");
      await expectUnsaved(opened);
      await expectLeavingStores(opened, `${EARLIER}${LATE}`);
    } finally {
      addToast.mockRestore();
    }
  },
);

test("leaving a document edited elsewhere asks about a copy with all that was typed", async () => {
  const { finished, server, session } = await leaveWhileTyping(
    [
      Response.json(
        { code: "desktop_edit_session_taken_over", message: "Session moved." },
        { status: 409 },
      ),
    ],
    refusedCopy(),
  );
  await waitFor(() => expect(session().conflict).not.toBeNull());
  const { file, resolve } =
    session().conflict ?? panic("The person was not asked");
  expect(await file.text()).toBe(`${EARLIER}${LATE}`);
  expect(server.checkpoints).toHaveLength(1);
  await act(async () => {
    resolve(false);
    expect(await finished).toBe(false);
  });
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(hasUnsavedWork()).toBe(true);
});

test("text typed before the edit ended stays on screen, and leaving offers all of it as a copy", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  server.checkpointAnswers.push(
    Response.json(
      {
        code: "desktop_edit_session_ended",
        message: "Desktop edit session not found.",
      },
      { status: 404 },
    ),
  );
  // Neither the checkpoint nor the fallback copy can be stored.
  server.copyAnswers.push(refusedCopy(), refusedCopy());
  type(EARLIER);
  await act(async () => await session().flushPendingChanges());
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(session().state.status).toBe("editing");
  expect(hasUnsavedWork()).toBe(true);
  expect(asksBeforeClosing()).toBe(true);

  type(LATE);
  let finished = Promise.resolve(true);
  act(() => {
    finished = session().handleFinalize();
  });
  await waitFor(() => expect(session().conflict).not.toBeNull());
  const { file, resolve } =
    session().conflict ?? panic("The person was not asked");
  expect(await file.text()).toBe(`${EARLIER}${LATE}`);
  await act(async () => {
    resolve(false);
    expect(await finished).toBe(false);
  });
  expect(session().state.status).toBe("editing");
  expect(hasUnsavedWork()).toBe(true);
  expect(await sentTexts()).toEqual([EARLIER]);
  expect(server.releases).toEqual([]);
  expect(server.onClose).not.toHaveBeenCalled();
});

test.each([
  { moment: "before the server answers", isAsking: false },
  { moment: "while it asks", isAsking: true },
])(
  "a page that goes $moment ends its leave without discarding a document edited elsewhere",
  async ({ isAsking }) => {
    const { leavePage, sentTexts, server, session, type } =
      await openLateEditor();
    type(EARLIER);
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise);
    let finished = Promise.resolve(true);
    act(() => {
      finished = session().handleFinalize();
    });
    await waitFor(() => expect(server.checkpoints).toHaveLength(1));
    type(LATE);
    server.copyAnswers.push(refusedCopy());
    if (!isAsking) {
      leavePage();
    }
    await act(async () => {
      answer.resolve(
        Response.json(
          {
            code: "desktop_edit_session_taken_over",
            message: "Session moved.",
          },
          { status: 409 },
        ),
      );
    });
    if (isAsking) {
      await waitFor(() => expect(session().conflict).not.toBeNull());
      expect(await session().conflict?.file.text()).toBe(`${EARLIER}${LATE}`);
      leavePage();
    }

    // A question left open would never let this end.
    expect(await finished).toBe(false);
    await settled(server);
    expect(await sentTexts()).toEqual([EARLIER]);
    expect(server.releases).toEqual([]);
    expect(server.onClose).not.toHaveBeenCalled();
  },
);

/** A review decision on its way to the server until it is `decide`d. */
const sendDecision = () => {
  const answer = Promise.withResolvers<undefined>();
  detached(
    trackReviewSessionWrite(ENTITY_ID, answer.promise),
    "test.review-decision",
  );
  return {
    decide: async () => {
      await act(async () => {
        answer.resolve(undefined);
        await answer.promise;
      });
    },
  };
};

/** Asks to leave; the leave is still under way in what this returns. */
const startLeave = async (session: LateEditor["session"]) => {
  let finished = Promise.resolve(false);
  await act(async () => {
    finished = session().handleFinalize();
    await Promise.resolve();
  });
  return { finished };
};

const tokenOf = async (request: Request | undefined) =>
  (await request?.clone().formData())?.get("sessionToken");

test.each([
  { moment: "with the save on its way", isAnswered: false },
  { moment: "after the save", isAnswered: true },
])(
  "a page that goes $moment, before a decision lands, has sent all that was typed and ends nothing",
  async ({ isAnswered }) => {
    const { leavePage, sentTexts, server, session, type } =
      await openLateEditor();
    // An older copy the server could make a version of.
    type(EARLIER);
    await act(async () => await session().flushPendingChanges());
    type(LATE);
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise);
    const { decide } = sendDecision();

    const { finished } = await startLeave(session);
    await waitFor(() => expect(server.checkpoints).toHaveLength(2));
    if (isAnswered) {
      await act(async () => answer.resolve(confirmed("newest")));
    }
    leavePage();
    await act(async () => answer.resolve(confirmed("newest")));
    await decide();

    expect(await finished).toBe(false);
    await settled(server);
    expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
    expect(server.releases).toEqual([]);
    expect(server.onClose).not.toHaveBeenCalled();
  },
);

test("what is typed while a leave waits is saved last, with the token the first save returned", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  type(EARLIER);
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));

  type(LATE);
  await decide();
  await settled(server);
  // The first save is still unanswered, so nothing may follow it yet.
  expect(server.checkpoints).toHaveLength(1);
  expect(server.releases).toEqual([]);

  await act(async () => {
    answer.resolve(confirmed("after-first"));
    expect(await finished).toBe(true);
  });
  expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
  expect(await tokenOf(server.checkpoints.at(1))).toBe("after-first");
  expect(server.finalizedRequests).toHaveLength(1);
  expect(server.onClose).toHaveBeenCalledTimes(1);
});

test("typing that starts while a leave waits is saved before the document closes", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  expect(server.checkpoints).toHaveLength(0);

  type(LATE);
  await decide();
  await act(async () => {
    expect(await finished).toBe(true);
  });
  expect(await sentTexts()).toEqual([LATE]);
  expect(server.finalizedRequests).toHaveLength(1);
});

test("a save that fails as a leave waits is sent again before the document closes", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  type(EARLIER);
  // The page sends a save again by itself once, so both are lost.
  server.checkpointAnswers.push(
    new TypeError("connection reset"),
    new TypeError("connection reset"),
  );
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("failed"));
  expect(server.releases).toEqual([]);
  expect(server.onClose).not.toHaveBeenCalled();
  expect(asksBeforeClosing()).toBe(true);

  type(LATE);
  await decide();
  await act(async () => {
    expect(await finished).toBe(true);
  });
  expect((await sentTexts()).at(-1)).toBe(`${EARLIER}${LATE}`);
  expect(server.finalizedRequests).toHaveLength(1);
});

const serverError = () =>
  Response.json({ message: "Unexpected" }, { status: 500 });

describe("a document whose finish is still on its way when the page lets go of it", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    useDocxEditorHostStore.setState({ registry: EMPTY_DOCX_EDITOR_REGISTRY });
  });

  const DOCUMENT = {
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
    fileFieldId: "019a0000-0000-7000-8000-000000000006",
    propertyId: "019a0000-0000-7000-8000-000000000007",
  };
  const HOST_KEY = docxEditorHostKey(DOCUMENT);
  const hosted = () => useDocxEditorHostStore.getState().registry[HOST_KEY];

  const showInPanel = (server: LateEditor["server"]) => {
    useDocxEditorHostStore.getState().claimSlot(HOST_KEY, {
      bindings: { onClose: () => undefined },
      canUnlock: true,
      document: DOCUMENT,
      initialPosition: undefined,
      isEditing: true,
      scaleOffset: undefined,
      sequence: 1,
      slot: DOCX_EDITOR_SLOT.inspector,
      surface: "inspector",
    });
    const entry = hosted() ?? panic("The host does not hold the editor");
    useDocxEditorHostStore.setState({
      registry: {
        [HOST_KEY]: { ...entry, hostActionsRef: server.hostActionsRef },
      },
    });
  };

  const releasePanel = () => {
    useDocxEditorHostStore.getState().releaseSlot({
      hostKey: HOST_KEY,
      sequence: 1,
      slot: DOCX_EDITOR_SLOT.inspector,
    });
    const releasedAt = hosted()?.releasedAt;
    return typeof releasedAt === "number"
      ? releasedAt + DOCX_EDITOR_RELEASE_GRACE_MS
      : panic("The host did not note the release");
  };

  /** A stored edit whose tab was closed with its X, before its finish. */
  const closeStoredEdit = async (
    text: "typed here" | "reopened" = "typed here",
  ) => {
    const opened = await openLateEditor(
      text === "reopened" ? STORED_DRAFT : undefined,
    );
    const { server, type } = opened;
    showInPanel(server);
    if (text === "typed here") {
      type(LATE);
      await act(async () => switchToAnotherTab());
      await waitFor(() =>
        expect(server.autosaveStatuses.at(-1)).toBe("synced"),
      );
    }
    let due: number | undefined;
    await act(async () =>
      requestDocxEditorLeave({
        document: DOCUMENT,
        proceed: () => {
          due = releasePanel();
        },
      }),
    );
    expect(server.finalizedRequests).toHaveLength(0);
    const finish = async () => {
      const finishAt = due ?? panic("The tab did not close");
      await act(async () => await finishReleasedDocxEditors(finishAt));
    };
    const goToLaw = async () =>
      await act(async () => await server.router.navigate({ to: LAW_PATH }));
    return { ...opened, finish, goToLaw };
  };

  const refuseForGood = ({ finalizeFailures }: LateEditor["server"]) => {
    finalizeFailures.push(
      ...Array.from({ length: 6 }, () =>
        Response.json({ message: "Not allowed." }, { status: 403 }),
      ),
    );
  };

  test("the tab of a stored edit closes at once, and its finish follows", async () => {
    const { finish, server } = await closeStoredEdit();
    await finish();
    expect(server.finalizedRequests).toHaveLength(1);
    expect(hosted()).toBeUndefined();
  });

  /** Goes on without waiting for the page to arrive. */
  const setOffToLaw = async ({ router }: LateEditor["server"]) =>
    await act(async () => ({ arrived: router.navigate({ to: LAW_PATH }) }));
  /** Lets the time run out in which a slot may take the document back. */
  const runOut = async () =>
    await act(async () => {
      const ended = finishReleasedDocxEditors(Number.MAX_SAFE_INTEGER);
      await Promise.resolve();
      return { ended };
    });

  test("going on from a closed document waits for its finish, and the time running out sends no other", async () => {
    const { server } = await closeStoredEdit();
    const finalize = server.holdFinalizeAnswer();
    const { arrived } = await setOffToLaw(server);
    await act(async () => await finalize.sent());
    expect(history.location.pathname).toBe(MATTER_PATH);

    const { ended } = await runOut();
    await act(async () => {
      finalize.answer();
      await Promise.all([arrived, ended]);
    });
    expect(history.location.pathname).toBe(LAW_PATH);
    await runOut();
    expect(server.finalizedRequests).toHaveLength(1);
    expect(hosted()).toBeUndefined();
  });

  test("going on just after the time ran out waits for the finish that began then", async () => {
    const { server } = await closeStoredEdit();
    const finalize = server.holdFinalizeAnswer();
    const { ended } = await runOut();
    await act(async () => await finalize.sent());
    const { arrived } = await setOffToLaw(server);
    expect(history.location.pathname).toBe(MATTER_PATH);

    await act(async () => {
      finalize.answer();
      await Promise.all([arrived, ended]);
    });
    expect(history.location.pathname).toBe(LAW_PATH);
    expect(server.finalizedRequests).toHaveLength(1);
    expect(hosted()).toBeUndefined();
  });

  test("stays as today: a closed document opened again in time is not finished", async () => {
    const { finish, goToLaw, server, session } = await closeStoredEdit();
    showInPanel(server);
    await finish();
    expect(server.finalizedRequests).toHaveLength(0);
    expect(hosted()?.releasedAt).toBeNull();
    expect(session().state.status).toBe("editing");

    await goToLaw();
    expect(history.location.pathname).toBe(LAW_PATH);
    expect(server.finalizedRequests).toHaveLength(1);
  });

  const failFinish = ({ finalizeFailures }: LateEditor["server"]) => {
    finalizeFailures.push(...Array.from({ length: 6 }, serverError));
  };
  const watchErrors = () => {
    const addToast = jest.spyOn(stellaToast, "add");
    return () =>
      addToast.mock.calls.filter(([toast]) => toast.type === "error");
  };

  test.each([
    { name: "fails", refuse: failFinish },
    {
      name: "meets a newer version",
      refuse: ({ finalizeFailures }: LateEditor["server"]) => {
        finalizeFailures.push(
          Response.json(
            { code: "desktop_edit_session_base_changed", message: "Newer." },
            { status: 409 },
          ),
        );
      },
    },
  ])(
    "going on from a closed document whose finish $name says so once, and then the way is free",
    async ({ refuse }) => {
      const { finish, goToLaw, server } = await closeStoredEdit();
      const errors = watchErrors();
      refuse(server);
      await goToLaw();
      expect(history.location.pathname).toBe(MATTER_PATH);
      expect(hosted()?.releasedAt).toBe("failed");
      const sent = server.finalizedRequests.length;
      expect(sent).toBeGreaterThan(0);

      await finish();
      expect(server.finalizedRequests).toHaveLength(sent);
      expect(errors()).toHaveLength(1);

      await goToLaw();
      expect(history.location.pathname).toBe(LAW_PATH);
      expect(server.finalizedRequests).toHaveLength(sent);
    },
  );

  test.each([
    { code: "desktop_edit_session_token_expired", status: 401 },
    { code: "desktop_edit_session_taken_over", status: 409 },
  ])(
    "a closed document whose edit is the server's now lets the person go ($code)",
    async ({ code, status }) => {
      const { goToLaw, server } = await closeStoredEdit();
      const errors = watchErrors();
      server.finalizeFailures.push(
        Response.json({ code, message: "The edit has ended." }, { status }),
      );
      await goToLaw();
      expect(history.location.pathname).toBe(LAW_PATH);
      expect(server.finalizedRequests).toHaveLength(1);
      expect(server.checkpoints).toHaveLength(1);
      expect(server.copies).toHaveLength(0);
      expect(errors()).toEqual([]);
    },
  );

  describe("a closed document whose edit ended without a version", () => {
    const watchNotices = () => {
      const addToast = jest.spyOn(stellaToast, "add");
      return () =>
        addToast.mock.calls.map(([{ title }]) =>
          typeof title === "string" ? title : "not a plain text",
        );
    };

    test.each([{ text: "typed here" }, { text: "reopened" }] as const)(
      "keeps one copy, says so and is gone ($text)",
      async ({ text }) => {
        const { finish, goToLaw, server } = await closeStoredEdit(text);
        const notices = watchNotices();
        endWithoutVersion(server);
        await finish();
        expect(await copiedTexts(server)).toEqual([LATE]);
        expect(notices()).toEqual([messages.folio.unsavedCopyKeptTitle]);
        expect(hosted()).toBeUndefined();

        await goToLaw();
        expect(history.location.pathname).toBe(LAW_PATH);
        expect(server.copies).toHaveLength(1);
      },
    );

    test("keeps the copy of a last save that came just before the end", async () => {
      const { server, type } = await openLateEditor();
      showInPanel(server);
      type(LATE);
      const notices = watchNotices();
      server.checkpointAnswers.push(confirmed("renewed"));
      endWithoutVersion(server);
      await act(async () => {
        expect(await server.hostActionsRef.current?.leave()).toBe(true);
      });
      expect(await copiedTexts(server)).toEqual([LATE]);
      expect(notices()).toEqual([messages.folio.unsavedCopyKeptTitle]);
    });

    test.each([
      { way: "a link" },
      { way: "sign-out" },
      { way: "Try again" },
    ] as const)(
      "keeps the copy with the next step when it could not be stored at first ($way)",
      async ({ way }) => {
        const { finish, goToLaw, server } = await closeStoredEdit("reopened");
        const notices = watchNotices();
        endWithoutVersion(server);
        server.copyAnswers.push(new TypeError("Failed to fetch"));
        await finish();
        expect(hosted()?.releasedAt).toBe("failed");
        expect(notices()).toEqual([messages.folio.unsavedCopyNotKeptTitle]);

        switch (way) {
          case "a link":
            await goToLaw();
            expect(history.location.pathname).toBe(LAW_PATH);
            break;
          case "sign-out": {
            const { asked, outcome } = await changeSession("sign-out");
            expect(asked).toEqual([]);
            expect(outcome).toEqual({ type: "ran", result: "changed" });
            break;
          }
          case "Try again":
            await act(async () => await finishDocxEditorNow(HOST_KEY));
            break;
          default:
            way satisfies never;
            panic("Unhandled way");
        }
        expect(await copiedTexts(server)).toEqual([LATE, LATE]);
        expect(notices()).toEqual([
          messages.folio.unsavedCopyNotKeptTitle,
          messages.folio.unsavedCopyKeptTitle,
        ]);
        expect(hosted()).toBeUndefined();
      },
    );
  });

  test("a closed document whose finish was refused holds no move", async () => {
    const { finish, goToLaw, server } = await closeStoredEdit();
    refuseForGood(server);
    await finish();
    expect(hosted()?.releasedAt).toBe("failed");
    const refused = server.finalizedRequests.length;

    await goToLaw();
    expect(history.location.pathname).toBe(LAW_PATH);
    expect(server.finalizedRequests).toHaveLength(refused);
    // The notice still offers it again.
    expect(hosted()?.releasedAt).toBe("failed");
  });

  test("a document refused twice while it is open closes, and then the way is free", async () => {
    const { server, type } = await openLateEditor();
    showInPanel(server);
    type(LATE);
    await act(async () => switchToAnotherTab());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    refuseForGood(server);
    const goToLaw = async () =>
      await act(async () => await server.router.navigate({ to: LAW_PATH }));
    await goToLaw();
    await goToLaw();
    expect(history.location.pathname).toBe(MATTER_PATH);

    const proceed = mock(() => undefined);
    requestDocxEditorLeave({ document: DOCUMENT, proceed });
    expect(proceed).toHaveBeenCalledTimes(1);
    const due = releasePanel();
    await act(async () => await finishReleasedDocxEditors(due));
    await goToLaw();
    expect(history.location.pathname).toBe(LAW_PATH);
  });

  test.each([{ kind: "sign-out" }, { kind: "organization" }] as const)(
    "a closed document is finished before the session changes ($kind)",
    async ({ kind }) => {
      const { finish, server } = await closeStoredEdit();
      const { asked, outcome } = await changeSession(kind);
      expect(asked).toEqual([]);
      expect(outcome).toEqual({ type: "ran", result: "changed" });
      expect(server.finalizedRequests).toHaveLength(1);
      await finish();
      expect(server.finalizedRequests).toHaveLength(1);
    },
  );

  test.each([
    { when: "then", runsOutFirst: false },
    { when: "before", runsOutFirst: true },
  ])(
    "a closed document whose finish failed $when is one question before the session changes",
    async ({ runsOutFirst }) => {
      const { finish, server } = await closeStoredEdit();
      failFinish(server);
      if (runsOutFirst) {
        await finish();
        expect(hosted()?.releasedAt).toBe("failed");
        failFinish(server);
      }
      const stayed = await changeSession("sign-out");
      expect(stayed.asked).toHaveLength(1);
      expect(stayed.outcome.type).not.toBe("ran");

      failFinish(server);
      const left = await changeSession("sign-out", "leave");
      expect(left.asked).toHaveLength(1);
      expect(left.outcome).toEqual({ type: "ran", result: "changed" });
    },
  );

  test.each([
    { way: "its X", isSheetPutAway: false },
    { way: "a phone's sheet put away", isSheetPutAway: true },
  ])(
    "words no save has reached keep the page, however often the person goes on ($way)",
    async ({ isSheetPutAway }) => {
      const { server, session, type } = await openLateEditor();
      showInPanel(server);
      type(LATE);
      server.checkpointAnswers.push(
        ...Array.from({ length: 30 }, () => new TypeError("connection reset")),
      );
      if (isSheetPutAway) {
        releasePanel();
      } else {
        const proceed = mock(() => undefined);
        await act(async () =>
          requestDocxEditorLeave({ document: DOCUMENT, proceed }),
        );
        await waitFor(() =>
          expect(server.autosaveStatuses.at(-1)).toBe("failed"),
        );
        expect(proceed).not.toHaveBeenCalled();
      }
      const goOnInVain = async () => {
        await act(async () => await server.router.navigate({ to: LAW_PATH }));
        expect(history.location.pathname).toBe(MATTER_PATH);
        expect(hasUnsavedWork()).toBe(true);
        expect(asksBeforeClosing()).toBe(true);
      };
      await goOnInVain();
      await goOnInVain();
      await goOnInVain();
      expect(session().state.status).toBe("editing");
      expect(server.finalizedRequests).toHaveLength(0);
    },
  );

  test("text typed after a refused finish still holds the way on", async () => {
    const { finish, goToLaw, server, type } = await closeStoredEdit();
    refuseForGood(server);
    await finish();
    type(EARLIER);
    await goToLaw();
    expect(history.location.pathname).toBe(MATTER_PATH);
  });

  test("the tab of a stored edit that somebody took over closes, and the message says so", async () => {
    const { finish, server, session } = await closeStoredEdit();
    server.finalizeFailures.push(
      Response.json(
        { code: "desktop_edit_session_taken_over", message: "Session moved." },
        { status: 409 },
      ),
    );
    await finish();
    expect(session().state.status).toBe("released");
    expect(server.finalizedRequests).toHaveLength(1);
  });

  test("closing the tab of an unchanged document asks nothing of the server", async () => {
    const { server } = await openLateEditor();
    showInPanel(server);
    const proceed = mock(() => undefined);
    requestDocxEditorLeave({ document: DOCUMENT, proceed });
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(server.finalizedRequests).toHaveLength(0);
  });

  /** The editor in the side panel, its finish sent and not answered. */
  const finishOnItsWay = async () => {
    const opened = await openLateEditor();
    const { server, session, type } = opened;
    showInPanel(server);
    const addToast = jest.spyOn(stellaToast, "add");
    const closeToast = jest.spyOn(stellaToast, "close");
    type(EARLIER);
    const held = server.holdFinalizeAnswer();
    const { finished } = await startLeave(session);
    await act(async () => await held.sent());
    expect(session().state.status).toBe("saving");
    /**
     * The panel moves on to another version, the person's own or somebody
     * else's, and the time a slot may take to come back runs out.
     */
    const letGo = async () => {
      const due = releasePanel();
      let left = Promise.resolve();
      await act(async () => {
        left = finishReleasedDocxEditors(due);
        await Promise.resolve();
      });
      return { left };
    };
    const errors = () =>
      addToast.mock.calls.filter(([toast]) => toast.type === "error");
    return { ...opened, closeToast, errors, finished, held, letGo };
  };

  test.each([
    { name: "that comes late", failures: () => [], sent: 1 },
    {
      name: "that only the second request brings",
      failures: () => [lostReply()],
      sent: 2,
    },
  ])("closes without a message on a good answer $name", async (given) => {
    const { errors, finished, held, letGo, sentTexts, server } =
      await finishOnItsWay();
    server.finalizeFailures.push(...given.failures());

    const { left } = await letGo();
    expect(hosted()?.releasedAt).toBe("finishing");
    await act(async () => {
      held.answer();
      expect(await finished).toBe(true);
      await left;
    });

    expect(hosted()).toBeUndefined();
    expect(errors()).toEqual([]);
    expect(await sentTexts()).toEqual([EARLIER]);
    expect(server.finalizedRequests).toHaveLength(given.sent);
    expect(server.onClose).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      name: "is refused",
      failures: () => [
        Response.json({ message: "Not allowed." }, { status: 403 }),
      ],
      sent: 1,
    },
    {
      name: "gets no answer, both times",
      failures: () => [lostReply(), lostReply()],
      sent: 2,
    },
  ])("says once that a finish failed that $name", async (given) => {
    const {
      closeToast,
      errors,
      finished,
      held,
      letGo,
      sentTexts,
      server,
      session,
      type,
    } = await finishOnItsWay();
    server.finalizeFailures.push(...given.failures());
    // The last snapshot is taken with the input locked, so a finish that is
    // joined covers all the person could type.
    expect(session().isClosing).toBe(true);

    const { left } = await letGo();
    await act(async () => {
      held.answer();
      expect(await finished).toBe(false);
      await left;
    });
    expect(hosted()?.releasedAt).toBe("failed");
    expect(server.onClose).not.toHaveBeenCalled();
    expect(server.finalizedRequests).toHaveLength(given.sent);
    expect(errors()).toHaveLength(1);
    expect(session().state.status).toBe("editing");

    // The document is open again, and "Try again" takes what was typed since.
    type(LATE);
    await act(async () => await finishDocxEditorNow(HOST_KEY));
    expect(hosted()).toBeUndefined();
    expect(server.onClose).toHaveBeenCalledTimes(1);
    expect((await sentTexts()).at(-1)).toBe(`${EARLIER}${LATE}`);
    expect(errors()).toHaveLength(1);
    // The message about the failure does not outlast it.
    expect(closeToast.mock.calls).toContainEqual([errors().at(0)?.[0].id]);
    expect(errors().at(0)?.[0].id).toBeString();
  });

  test("what is typed after the leave was asked for is in the finish the others join", async () => {
    const { sentTexts, server, session, type } = await openLateEditor();
    type(EARLIER);
    const { decide } = sendDecision();
    const { finished } = await startLeave(session);
    type(LATE);
    const joined =
      server.hostActionsRef.current?.leave() ??
      panic("The editor registered no actions");
    await decide();
    await act(async () => {
      expect(await Promise.all([finished, joined])).toEqual([true, true]);
    });
    expect((await sentTexts()).at(-1)).toBe(`${EARLIER}${LATE}`);
    expect(server.finalizedRequests).toHaveLength(1);
  });

  test("a last save that failed says so until the finish succeeds", async () => {
    const { server, session, type } = await openLateEditor();
    const addToast = jest.spyOn(stellaToast, "add");
    const closeToast = jest.spyOn(stellaToast, "close");
    type(EARLIER);
    server.checkpointAnswers.push(lostReply(), lostReply());
    const refused = await startLeave(session);
    await act(async () => {
      expect(await refused.finished).toBe(false);
    });
    const id = addToast.mock.calls.at(-1)?.[0].id;
    expect(id).toBeString();
    expect(closeToast.mock.calls).not.toContainEqual([id]);

    const again = await startLeave(session);
    await act(async () => {
      expect(await again.finished).toBe(true);
    });
    expect(closeToast.mock.calls).toContainEqual([id]);
  });

  test("a leave asked for right at a refusal finds the document open again", async () => {
    const { finished, held, server, session } = await finishOnItsWay();
    const refusal = () =>
      Response.json({ message: "Not allowed." }, { status: 403 });
    server.finalizeFailures.push(refusal(), refusal());
    await act(async () => {
      held.answer();
      expect(await finished).toBe(false);
      expect(await server.hostActionsRef.current?.leave()).toBe(false);
    });
    expect(session().state.status).toBe("editing");
  });

  test("everyone who asks to leave meanwhile waits for that one finish", async () => {
    const { finished, held, server } = await finishOnItsWay();
    const leave = async () =>
      await (server.hostActionsRef.current?.leave() ??
        panic("The editor registered no actions"));
    await act(async () => {
      // A link pressed twice, or a sign-out given up and asked for again.
      const asked = [leave(), leave()];
      held.answer();
      expect(await Promise.all([finished, ...asked])).toEqual([
        true,
        true,
        true,
      ]);
    });
    expect(server.finalizedRequests).toHaveLength(1);
    expect(server.onClose).toHaveBeenCalledTimes(1);
  });
});

const CLOCK_STEP_MS = 1000;

/** Lets time pass; the digest lets the answers of each step arrive. */
const passTime = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += CLOCK_STEP_MS) {
    await act(async () => {
      jest.advanceTimersByTime(CLOCK_STEP_MS);
      await sha256Hex(new Uint8Array(1));
    });
  }
};

describe("a save the server ended with an error", () => {
  afterEach(() => restoreRealTimers());

  /** The page asks once more at once, so both have to fail. */
  const failedSave = async () => {
    const editor = await openLateEditor();
    jest.useFakeTimers();
    const { server, session, type } = editor;
    type(EARLIER);
    server.checkpointAnswers.push(serverError(), serverError());
    await act(async () => await session().flushPendingChanges());
    expect(server.autosaveStatuses.at(-1)).toBe("failed");
    expect(asksBeforeClosing()).toBe(true);
    return editor;
  };

  test("is sent again without another edit", async () => {
    const { sentTexts, server, session } = await failedSave();
    // Whether the first one was stored only the server knows: it answers the
    // same bytes under the same token as the save they were.
    server.checkpointAnswers.push(confirmed("recovered"));
    await passTime(SAVE_RETRY_MAX_MS);

    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    expect(asksBeforeClosing()).toBe(false);
    expect(session().conflict).toBeNull();
    expect(new Set(await sentTexts())).toEqual(new Set([EARLIER]));
    expect((await sentCheckpoints(server)).map(([token]) => token)).toEqual([
      "session-token",
      "session-token",
      "session-token",
    ]);
    expect(session().state).toMatchObject({ sessionToken: "recovered" });

    const sent = server.checkpoints.length;
    await passTime(10 * SAVE_RETRY_MAX_MS);
    expect(server.checkpoints).toHaveLength(sent);

    // Leaving right after publishes the text that was sent again.
    const { finished } = await startLeave(session);
    await passTime(CLOCK_STEP_MS);
    expect(await finished).toBe(true);
    expect((await sentTexts()).at(-1)).toBe(EARLIER);
    expect(server.finalizedRequests).toHaveLength(1);
  });

  test("leaves what is typed while it is sent again to a save of its own", async () => {
    const { sentTexts, server, session, type } = await failedSave();
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise, confirmed("newer"));
    await passTime(SAVE_RETRY_MAX_MS);
    expect(await sentTexts()).toEqual([EARLIER, EARLIER, EARLIER]);

    type(LATE);
    act(() => session().handleChange());
    expect(asksBeforeClosing()).toBe(true);
    answer.resolve(confirmed("recovered"));
    await passTime(SAVE_RETRY_MAX_MS);

    expect((await sentTexts()).slice(3)).toEqual([`${EARLIER}${LATE}`]);
    expect((await sentCheckpoints(server)).at(3)?.at(0)).toBe("recovered");
    expect(session().state).toMatchObject({ sessionToken: "newer" });
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    expect(asksBeforeClosing()).toBe(false);
  });

  test("is followed by what was typed since", async () => {
    const { sentTexts, server, type } = await failedSave();
    type(LATE);
    await passTime(SAVE_RETRY_MAX_MS);
    expect((await sentTexts()).slice(2)).toEqual([
      EARLIER,
      `${EARLIER}${LATE}`,
    ]);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
  });

  test("is tried for as long as the document is open", async () => {
    const { server, leavePage } = await failedSave();
    server.checkpointAnswers.push(
      ...Array.from({ length: 1000 }, () => serverError()),
    );
    for (let minute = 0; minute < 10; minute++) {
      const sent = server.checkpoints.length;
      await passTime(SAVE_RETRY_MAX_MS);
      expect(server.checkpoints.length).toBeGreaterThan(sent);
      expect(server.autosaveStatuses.at(-1)).toBe("failed");
    }
    leavePage();
    const sent = server.checkpoints.length;
    await passTime(10 * SAVE_RETRY_MAX_MS);
    expect(server.checkpoints).toHaveLength(sent);
  });

  test("is sent again after a leave it stopped", async () => {
    const { sentTexts, server, session, type } = await openLateEditor();
    type(LATE);
    jest.useFakeTimers();
    server.checkpointAnswers.push(
      ...Array.from({ length: 4 }, () => serverError()),
    );
    await act(async () => {
      expect(await session().handleFinalize()).toBe(false);
    });
    expect(server.autosaveStatuses.at(-1)).toBe("failed");
    expect(server.releases).toEqual([]);
    server.checkpointAnswers.length = 0;

    await passTime(SAVE_RETRY_MAX_MS);
    expect((await sentTexts()).at(-1)).toBe(LATE);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    // Leaving again stays the person's decision.
    expect(server.releases).toEqual([]);
  });

  test.each([
    { status: 401, requests: 1 },
    { status: 403, requests: 1 },
    { status: 404, requests: 1 },
    { status: 409, requests: 1 },
    // Too large says nothing about the newest text, which is asked about once.
    { status: 413, requests: 2 },
  ])(
    "is not tried again once the server refuses it ($status)",
    async ({ status, requests }) => {
      const { server } = await failedSave();
      server.checkpointAnswers.push(
        ...Array.from({ length: 10 }, () =>
          Response.json({ message: "Refused" }, { status }),
        ),
      );
      await passTime(11 * SAVE_RETRY_MAX_MS);
      expect(server.checkpoints).toHaveLength(2 + requests);
      if (status === 401) {
        expect(server.copies).toHaveLength(0);
        expect(server.autosaveStatuses.at(-1)).toBe("failed");
        expect(asksBeforeClosing()).toBe(true);
      } else {
        expect(server.copies).toHaveLength(1);
        const file = (await server.copies.at(0)?.formData())?.get("file");
        if (!(file instanceof File)) {
          panic("Missing copy");
        }
        expect(await file.text()).toBe(EARLIER);
        expect(server.autosaveStatuses.at(-1)).toBe("kept");
      }
      expect(server.finalizedRequests).toHaveLength(0);
    },
  );
});

describe("a save turned away for too many requests", () => {
  afterEach(() => restoreRealTimers());

  /** The answer of the API's limiter, which refuses before the save is read. */
  const tooMany = (retryAfter?: string) =>
    new Response("rate-limit reached", {
      status: 429,
      headers: {
        "content-type": "text/plain",
        ...(retryAfter !== undefined && { "retry-after": retryAfter }),
      },
    });

  const reconnect = () => {
    window.dispatchEvent(new Event("online"));
  };

  test("a pause on leave retries the latest text without finalizing the earlier save", async () => {
    const { server, session, type, sentTexts } = await openLateEditor();
    type(EARLIER);
    await act(async () => await session().flushPendingChanges());
    jest.useFakeTimers();
    type(LATE);
    server.checkpointAnswers.push(tooMany("40"));
    await act(async () => {
      expect(await session().handleFinalize()).toBe(false);
    });
    expect(asksBeforeClosing()).toBe(true);
    await passTime(39_000);
    expect(server.checkpoints).toHaveLength(2);
    await passTime(6000);
    expect(await sentTexts()).toEqual([
      EARLIER,
      EARLIER + LATE,
      EARLIER + LATE,
    ]);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    expect(server.copies).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);
  });

  test("signing back in after a copy refusal honors an earlier checkpoint pause and retries", async () => {
    let writable = true;
    const server = mount(
      FINALIZED,
      undefined,
      changedEditor(async () => (writable ? new ArrayBuffer(17) : null)),
    );
    const session = await server.opened();
    jest.useFakeTimers();
    server.checkpointAnswers.push(tooMany("40"));
    await act(async () => await session().flushPendingChanges());
    writable = false;
    act(() => session().handleChange());
    server.copyAnswers.push(
      Response.json({ message: "Sign in again." }, { status: 401 }),
    );
    await act(async () => {
      expect(await session().handleFinalize()).toBe(false);
    });
    expect(server.copies).toHaveLength(1);
    expect(asksBeforeClosing()).toBe(true);
    await act(async () => {
      server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    });
    await passTime(39_000);
    expect(server.copies).toHaveLength(1);
    await passTime(6000);
    expect(server.copies).toHaveLength(2);
    expect(server.autosaveStatuses.at(-1)).toBe("kept");
    expect(server.checkpoints).toHaveLength(1);
    expect(server.finalizedRequests).toHaveLength(0);
  });

  test("waits its time out also when the connection comes back", async () => {
    const { server, session, type } = await openLateEditor();
    type(EARLIER);
    jest.useFakeTimers();
    const answer = Promise.withResolvers<Response>();
    server.checkpointAnswers.push(answer.promise);
    await act(async () => {
      const flushed = session().flushPendingChanges();
      reconnect();
      answer.resolve(tooMany("40"));
      await flushed;
    });
    expect(server.checkpoints).toHaveLength(1);
    await passTime(1000);
    act(reconnect);
    await passTime(38_000);
    expect(server.checkpoints).toHaveLength(1);
    await passTime(6000);
    expect(server.checkpoints).toHaveLength(2);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
  });

  test("leaves no wait behind for a later save that fails otherwise", async () => {
    const { sentTexts, server, session, type } = await openLateEditor();
    type(EARLIER);
    jest.useFakeTimers();
    server.checkpointAnswers.push(tooMany("300"), serverError(), serverError());
    await act(async () => await session().flushPendingChanges());
    await act(async () => await session().flushPendingChanges());
    expect(server.checkpoints).toHaveLength(3);
    expect(server.autosaveStatuses.at(-1)).toBe("failed");

    // The second failure in a row waits four seconds, a quarter more at most.
    await passTime(5000);
    expect(new Set(await sentTexts())).toEqual(new Set([EARLIER]));
    expect(server.checkpoints.length).toBeGreaterThan(3);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
  });

  // Up to five seconds later than asked, and never earlier.
  test.each([
    { retryAfter: "40", quietMs: 39_000, spreadMs: 6000 },
    { retryAfter: undefined, quietMs: 1000, spreadMs: 4000 },
    { retryAfter: "soon", quietMs: 1000, spreadMs: 4000 },
  ])(
    "is sent again once, when the server allows it (Retry-After: $retryAfter)",
    async ({ retryAfter, quietMs, spreadMs }) => {
      const { sentTexts, server, session, type } = await openLateEditor();
      type(EARLIER);
      jest.useFakeTimers();
      server.checkpointAnswers.push(tooMany(retryAfter));
      await act(async () => await session().flushPendingChanges());
      expect(server.checkpoints).toHaveLength(1);
      expect(server.autosaveStatuses.at(-1)).toBe("failed");
      expect(asksBeforeClosing()).toBe(true);

      await passTime(quietMs);
      expect(server.checkpoints).toHaveLength(1);
      expect(server.autosaveStatuses.at(-1)).toBe("failed");

      await passTime(spreadMs);
      expect(await sentTexts()).toEqual([EARLIER, EARLIER]);
      expect((await sentCheckpoints(server)).map(([token]) => token)).toEqual([
        "session-token",
        "session-token",
      ]);
      expect(server.autosaveStatuses.at(-1)).toBe("synced");
      expect(asksBeforeClosing()).toBe(false);
    },
  );
});

test("text whose save failed before a leave is sent as the leave begins", async () => {
  const { leavePage, sentTexts, server, session, type } =
    await openLateEditor();
  type(LATE);
  server.checkpointAnswers.push(
    new TypeError("connection reset"),
    new TypeError("connection reset"),
  );
  await act(async () => await session().flushPendingChanges());
  const sentBefore = server.checkpoints.length;
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() =>
    expect(server.checkpoints.length).toBeGreaterThan(sentBefore),
  );
  leavePage();
  await decide();
  expect(await finished).toBe(false);
  await settled(server);
  expect((await sentTexts()).at(-1)).toBe(LATE);
  expect(server.releases).toEqual([]);
});

test("a save that keeps failing leaves the document open and says so", async () => {
  const { server, session, type } = await openLateEditor();
  type(LATE);
  server.checkpointAnswers.push(
    ...Array.from({ length: 6 }, () => new TypeError("connection reset")),
  );
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("failed"));
  await decide();
  await act(async () => {
    expect(await finished).toBe(false);
  });
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(session().state.status).toBe("editing");
  expect(asksBeforeClosing()).toBe(true);
  expect(server.releases).toEqual([]);
  expect(server.onClose).not.toHaveBeenCalled();
});

test("a save refused as a leave waits ends in the question about the newest copy", async () => {
  const { server, session, type } = await openLateEditor();
  server.copyAnswers.push(refusedCopy(), refusedCopy());
  type(EARLIER);
  server.checkpointAnswers.push(
    Response.json(
      { code: "desktop_edit_session_taken_over", message: "Session moved." },
      { status: 409 },
    ),
  );
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("failed"));
  expect(session().conflict).toBeNull();
  expect(server.onClose).not.toHaveBeenCalled();

  type(LATE);
  await decide();
  await waitFor(() => expect(session().conflict).not.toBeNull());
  expect(await session().conflict?.file.text()).toBe(`${EARLIER}${LATE}`);
  await act(async () => {
    session().conflict?.resolve(false);
    expect(await finished).toBe(false);
  });
  expect(server.releases).toEqual([]);
  expect(server.onClose).not.toHaveBeenCalled();
});

test("closing the tab while a leave waits asks until the text is saved", async () => {
  const { server, session, type } = await openLateEditor();
  type(LATE);
  const answer = Promise.withResolvers<Response>();
  server.checkpointAnswers.push(answer.promise);
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));

  expect(asksBeforeClosing()).toBe(true);
  act(hidePage);
  expect(server.releases).toEqual([]);
  await act(async () => answer.resolve(confirmed("renewed")));
  await waitFor(() => expect(asksBeforeClosing()).toBe(false));

  await decide();
  await act(async () => {
    expect(await finished).toBe(true);
  });
});

test.each([
  { wait: "at once", isDeciding: false },
  { wait: "after a decision", isDeciding: true },
])(
  "leaving an unchanged document $wait sends one request, also when asked twice",
  async ({ isDeciding }) => {
    const { server, session } = await openLateEditor();
    const decision = isDeciding ? sendDecision() : null;
    const { answer, sent } = server.holdFinalizeAnswer();
    const first = await startLeave(session);
    const second = await startLeave(session);
    await decision?.decide();
    await act(sent);
    await act(async () => {
      answer();
      expect(await Promise.all([first.finished, second.finished])).toEqual([
        true,
        true,
      ]);
    });
    expect(server.checkpoints).toHaveLength(0);
    expect(server.releases).toHaveLength(1);
    expect(server.onClose).toHaveBeenCalledTimes(1);
  },
);

const SUGGESTION_ID = "019a0000-0000-7000-8000-000000000021";
const OTHER_SUGGESTION_ID = "019a0000-0000-7000-8000-000000000022";
const accepted = (id: string) => ({ id, appliedMode: "direct" }) as const;

const reviewRow = (
  id: string,
  row: Partial<ReviewSuggestion> = {},
): ReviewSuggestion => ({
  id,
  origin: "chat",
  blockId: "block",
  type: "deleteBlock",
  summary: "Delete the clause",
  preview: { type: "deleteBlock", before: "text" },
  severity: "medium",
  area: "Body",
  status: "pending",
  applyMode: null,
  revisionIds: null,
  proposalBatchId: "proposal",
  undoHandle: null,
  pendingOperation: { id, type: "deleteBlock", blockId: "block" },
  snapshot: null,
  persisted: true,
  ...row,
});
const reviewRows = () =>
  (useReviewStore.getState().sessions[ENTITY_ID] ?? []).map(
    ({ id, status }) => ({ id, status }),
  );
const showRows = (...rows: ReviewSuggestion[]) => {
  useReviewStore.setState({ sessions: { [ENTITY_ID]: rows } });
};
type OpenedSession = Awaited<ReturnType<ReturnType<typeof mount>["opened"]>>;
const draftOf = (session: OpenedSession) =>
  activeDraft(session().state) ?? panic("No session is open");
const accept = (session: OpenedSession, id: string) => {
  const draft = draftOf(session);
  const { noteApply } = createDraftHistoryFollower(() => draft);
  const draftApply = noteApply([acceptedDirectly(id)], "inserted");
  showRows(reviewRow(id, { status: "accepted", draftApply }));
};
const sentSuggestions = async (
  request: Request | undefined,
): Promise<unknown> => {
  const list = (await request?.formData())?.get("suggestions");
  return typeof list === "string" ? JSON.parse(list) : list;
};

test("a leave whose finish fails answers everyone who asked, and can be asked again", async () => {
  const { server, session } = await openLateEditor();
  const held = server.holdFinalizeAnswer();
  server.finalizeFailures.push(lostReply(), lostReply());
  const first = await startLeave(session);
  await waitFor(() => expect(session().state.status).toBe("saving"));
  const second = await startLeave(session);
  await act(async () => {
    held.answer();
    expect(await Promise.all([first.finished, second.finished])).toEqual([
      false,
      false,
    ]);
  });
  expect(server.finalizedRequests).toHaveLength(2);
  expect(server.onClose).not.toHaveBeenCalled();
  await waitFor(() => expect(session().state.status).toBe("editing"));

  const again = await startLeave(session);
  await act(async () => {
    expect(await again.finished).toBe(true);
  });
  expect(server.finalizedRequests).toHaveLength(3);
  expect(server.onClose).toHaveBeenCalledTimes(1);
});

test("a leave with no room for the version stays and says why, each time it is asked", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  type(EARLIER);
  // The second leave has nothing new to save.
  for (const attempt of [1, 2]) {
    const addToast = jest.spyOn(stellaToast, "add");
    try {
      server.finalizeFailures.push(
        Response.json(
          { message: "Full.", code: "FILE_USAGE_CAPACITY_EXCEEDED" },
          { status: 413 },
        ),
      );
      // db-await-in-loop: the second leave follows the refusal of the first
      const refused = await startLeave(session);
      await act(async () => {
        expect(await refused.finished).toBe(false);
      });
      expect(server.finalizedRequests).toHaveLength(attempt);
      expect(server.onClose).not.toHaveBeenCalled();
      expect(session().state.status).toBe("editing");
      expect(server.autosaveStatuses.at(-1)).toBe("storageFull");
      // The text is stored: only the version is missing.
      expect(await sentTexts()).toEqual([EARLIER]);
      expect(addToast.mock.calls.map(([toast]) => toast)).toEqual([
        expect.objectContaining({
          title: messages.folio.notSavedStorageFull,
          description: messages.folio.storageFullVersionDescription,
          type: "error",
        }),
      ]);
    } finally {
      addToast.mockRestore();
    }
  }

  type(LATE);
  const finished = await startLeave(session);
  await act(async () => {
    expect(await finished.finished).toBe(true);
  });
  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
});

test("a leave refused as too large, without a word about storage, names no full storage", async () => {
  const { server, session, type } = await openLateEditor();
  type(EARLIER);
  const addToast = jest.spyOn(stellaToast, "add");
  try {
    server.finalizeFailures.push(
      Response.json({ message: "Too large." }, { status: 413 }),
    );
    const refused = await startLeave(session);
    await act(async () => {
      expect(await refused.finished).toBe(false);
    });
    expect(server.finalizedRequests).toHaveLength(1);
    expect(server.onClose).not.toHaveBeenCalled();
    expect(session().state.status).toBe("editing");
    expect(server.autosaveStatuses).not.toContain("storageFull");
    expect(addToast.mock.calls.map(([toast]) => toast)).toEqual([
      expect.objectContaining({
        title: messages.folio.editSaveFailedTitle,
        type: "error",
      }),
    ]);
  } finally {
    addToast.mockRestore();
  }
});

test("each save of a leave names the acceptances whose text it holds", async () => {
  const { sentTexts, server, session, type } = await openLateEditor();
  type(EARLIER);
  const { decide } = sendDecision();
  const { finished } = await startLeave(session);
  await waitFor(() => expect(server.checkpoints).toHaveLength(1));

  // An acceptance puts its text in and is noted in one step.
  act(() => {
    type(LATE);
    accept(session, SUGGESTION_ID);
  });
  await decide();
  await act(async () => {
    expect(await finished).toBe(true);
  });
  expect(await sentTexts()).toEqual([EARLIER, `${EARLIER}${LATE}`]);
  expect(await Promise.all(server.checkpoints.map(sentSuggestions))).toEqual([
    [],
    [accepted(SUGGESTION_ID)],
  ]);
});

test("a save sent again names the suggestions its bytes contained", async () => {
  const server = mount();
  const session = await server.opened();
  accept(session, SUGGESTION_ID);
  server.checkpointAnswers.push(
    new TypeError("connection reset"),
    new TypeError("connection reset"),
  );
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(4), [
      accepted(SUGGESTION_ID),
    ]);
    await session().saveCheckpoint(new ArrayBuffer(8), [
      accepted(SUGGESTION_ID),
      accepted(OTHER_SUGGESTION_ID),
    ]);
  });
  const lists = await Promise.all(server.checkpoints.map(sentSuggestions));
  const first = [accepted(SUGGESTION_ID)];
  expect(lists).toEqual([
    first,
    first,
    first,
    [accepted(SUGGESTION_ID), accepted(OTHER_SUGGESTION_ID)],
  ]);
});

test("a resumed draft shows what it holds as accepted, also a suggestion being applied", async () => {
  showRows(
    reviewRow(SUGGESTION_ID, { status: "applying" }),
    reviewRow(OTHER_SUGGESTION_ID),
  );
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
    heldSuggestions: [accepted(SUGGESTION_ID)],
  });
  const session = await server.opened();
  expect(reviewRows()).toEqual([
    { id: SUGGESTION_ID, status: "accepted" },
    { id: OTHER_SUGGESTION_ID, status: "pending" },
  ]);
  expect(readDraftSuggestions(draftOf(session))).toEqual([
    accepted(SUGGESTION_ID),
  ]);
});

test("a server that names no suggestions opens the document and stores a save", async () => {
  const server = mount(FINALIZED, {
    resumedFromCheckpoint: true,
    read: async () => new Response(new Uint8Array([80, 75, 3, 4])),
  });
  const answer = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (...request: Parameters<typeof fetch>) => {
      const response = await answer(...request);
      if (!response.headers.get("content-type")?.includes("json")) {
        return response;
      }
      const named: object = await response.json();
      return Response.json(
        Object.fromEntries(
          Object.entries(named).filter(
            ([key]) => key !== "heldSuggestions" && key !== "suggestions",
          ),
        ),
        { status: response.status },
      );
    },
    { preconnect: answer.preconnect },
  );
  const session = await server.opened();
  expect(session().state.status).toBe("editing");
  accept(session, SUGGESTION_ID);
  await act(async () => {
    expect(
      await session().saveCheckpoint(new ArrayBuffer(4), [
        accepted(SUGGESTION_ID),
      ]),
    ).toEqual({ type: "saved" });
  });
  expect(readDraftSuggestions(draftOf(session))).toEqual([
    accepted(SUGGESTION_ID),
  ]);
  expect(session().state).toMatchObject({
    status: "editing",
    sessionToken: "renewed",
  });
});

test("a refused suggestion leaves the next save, and the text stays saved", async () => {
  const server = mount();
  const session = await server.opened();
  accept(session, SUGGESTION_ID);
  server.checkpointAnswers.push(confirmed("renewed", [SUGGESTION_ID]));
  await act(async () => {
    expect(
      await session().saveCheckpoint(new ArrayBuffer(4), [
        accepted(SUGGESTION_ID),
      ]),
    ).toEqual({ type: "saved" });
  });
  expect(readDraftSuggestions(draftOf(session))).toEqual([]);
});

test.each<{
  answer: Parameters<typeof mount>[0];
  /** What the last copy the server confirmed names. */
  named: ReturnType<typeof accepted>[];
  statuses: ReviewSuggestion["status"][];
}>([
  {
    answer: FINALIZED,
    named: [accepted(SUGGESTION_ID)],
    statuses: ["accepted"],
  },
  // The version lacks its text, so the server says how it stands.
  { answer: FINALIZED, named: [], statuses: [] },
  {
    answer: { outcome: "no_changes" },
    named: [accepted(SUGGESTION_ID)],
    statuses: [],
  },
])(
  "a finish answered $answer.outcome settles the accepted suggestion as saved: $named",
  async ({ answer, named, statuses }) => {
    const server = mount(answer);
    const session = await server.opened();
    accept(session, SUGGESTION_ID);
    server.checkpointAnswers.push(confirmed("renewed"));
    await act(async () => {
      expect(await session().saveCheckpoint(new ArrayBuffer(4), named)).toEqual(
        { type: "saved" },
      );
    });
    await act(async () => {
      expect(await session().finalize()).toBe(true);
    });
    expect(reviewRows().map(({ status }) => status)).toEqual(statuses);
    expect(readOpenDraft(ENTITY_ID)).toBeNull();
  },
);

test("leaving an unfinished draft stops showing its acceptance", async () => {
  const server = mount();
  const session = await server.opened();
  accept(session, SUGGESTION_ID);
  act(() => session().record.markUnsaved());
  server.page.unmount();
  await waitFor(() => expect(reviewRows()).toEqual([]));
  expect(server.finalizedRequests).toHaveLength(0);
});

test("a session the server ended is left with a way back in", async () => {
  const server = mount();
  const session = await server.opened();
  // The change was put in and taken out again, so a save is refused as well.
  server.checkpointAnswers.push(
    Response.json({ message: "Session not found." }, { status: 404 }),
  );
  await act(async () => {
    session().record.markUnsaved();
    const saving = session().saveCheckpoint(new ArrayBuffer(4), []);
    reportSessionEnded(draftOf(session));
    await saving;
  });
  await waitFor(() =>
    expect(session().state).toEqual({ status: "released", reason: "ended" }),
  );
  expect(session().isDirty).toBe(false);
  expect(server.leave).not.toHaveBeenCalled();
  await act(async () => {
    expect(await session().open()).toBe(true);
  });
  expect(session().state.status).toBe("editing");
});

test("an ended session keeps text only this tab has, every time it is reported", async () => {
  const server = mount();
  const session = await server.opened();
  let version = 0;
  const draft = draftOf(session);
  const unfollow = followOwnEdits(draft, () => `1:${version}`);
  version += 1;
  const early = captureDraft(draft);
  // Typed while the save was on its way.
  version += 1;
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(4), []);
    early.noteStored();
  });
  for (const reports of [1, 2]) {
    act(() => reportSessionEnded(draft));
    await waitFor(() => expect(server.leave).toHaveBeenCalledTimes(reports));
  }
  expect(session().state.status).toBe("editing");

  // A finish that fails brings the session back without asking again. Its
  // answer waits until the page has drawn that the session was being saved.
  const held = server.holdFinalizeAnswer();
  server.finalizeFailures.push(lostReply(), lostReply());
  const finished = session().finalize();
  await waitFor(() => expect(session().state.status).toBe("saving"));
  held.answer();
  await act(async () => {
    expect(await finished).toBe(false);
  });
  await waitFor(() => expect(session().state.status).toBe("editing"));
  await act(async () => await Promise.resolve());
  expect(server.leave).toHaveBeenCalledTimes(2);

  const late = captureDraft(draft);
  await act(async () => {
    await session().saveCheckpoint(new ArrayBuffer(8), []);
    late.noteStored();
    reportSessionEnded(draft);
  });
  await waitFor(() => expect(session().state.status).toBe("released"));
  expect(server.leave).toHaveBeenCalledTimes(2);
  unfollow();
});

/** An editor whose document cannot be written until `repair` runs. */
const unwritableEditor = () => {
  let isBroken = true;
  const editor = changedEditor(async () =>
    isBroken ? null : new ArrayBuffer(4),
  );
  return {
    editor,
    repair: () => {
      isBroken = false;
    },
  };
};

/** The copy a request sent, and the state of the text it stands for. */
const sentCopy = async (request: Request | undefined) => {
  const form = (await request?.formData()) ?? panic("No copy was sent");
  return {
    path: new URL(request?.url ?? "").pathname,
    format: form.get("format"),
    revision: form.get("revision"),
  };
};

test.each(["no bytes", "refusal"])(
  "a kept copy after %s never finalizes an older checkpoint",
  async (kind) => {
    let next = false;
    const editor = changedEditor(async () =>
      next && kind === "no bytes" ? null : new ArrayBuffer(next ? 17 : 8),
    );
    const server = mount(FINALIZED, undefined, editor);
    const session = await server.opened();
    await act(async () => await session().flushPendingChanges());
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    next = true;
    act(() => session().handleChange());
    if (kind === "refusal") {
      server.checkpointAnswers.push(
        Response.json({ message: "Too large" }, { status: 413 }),
      );
    }
    let left = false;
    await act(async () => {
      left = await session().handleFinalize();
    });
    expect(server.copies.length).toBeGreaterThan(0);
    expect(server.autosaveStatuses.at(-1)).toBe("kept");
    expect(server.finalizedRequests).toHaveLength(0);
    expect(left).toBe(false);
    expect(session().confirmedCopy?.asked).toBe(true);
    expect(session().state.status).toBe("editing");
    expect(asksBeforeClosing()).toBe(true);
  },
);

test.each(["unchanged", "typed", "still unreported"])(
  "leave with a copy checks the last confirmed text (%s)",
  async (kind) => {
    const { editor } = unwritableEditor();
    let current = createCopiedEditor(TYPED).getEditorRef()?.getState() ?? null;
    const server = mount(FINALIZED, undefined, {
      ...editor,
      getEditorRef: () => ({ getState: () => current }),
    });
    const session = await server.opened();
    await act(async () => await session().flushPendingChanges());
    const copy = session().confirmedCopy ?? panic("No copy was confirmed");
    if (kind === "typed") {
      act(() => session().handleChange());
    }
    if (kind === "still unreported") {
      current = createCopiedEditor(LATE).getEditorRef()?.getState() ?? null;
    }
    await act(async () => {
      expect(await session().leaveWithCopy(copy.leave)).toBe(
        kind === "unchanged",
      );
    });
    expect(server.onClose).toHaveBeenCalledTimes(kind === "unchanged" ? 1 : 0);
    expect(server.finalizedRequests).toHaveLength(0);
  },
);

const unreadableDocx = () =>
  Response.json({ message: "Unreadable" }, { status: 422 });
test("a rejected DOCX is rebuilt before the copy falls back to the editor state", async () => {
  const server = mount(
    FINALIZED,
    undefined,
    changedEditor(async () => new ArrayBuffer(17)),
  );
  const session = await server.opened();
  server.checkpointAnswers.push(unreadableDocx());
  server.copyAnswers.push(unreadableDocx(), unreadableDocx());
  await act(async () => await session().flushPendingChanges());
  expect(
    await Promise.all(
      server.copies.map(async (request) => (await sentCopy(request)).format),
    ),
  ).toEqual(["docx", "docx", "editor-state"]);
  expect(server.autosaveStatuses.at(-1)).toBe("kept");
  expect(server.finalizedRequests).toHaveLength(0);
});

test("a copy refusal while the organization changes cannot send a fallback until the original member returns", async () => {
  const server = mount(FINALIZED, undefined, unwritableEditor().editor);
  const session = await server.opened();
  const answer = Promise.withResolvers<Response>();
  server.copyAnswers.push(answer.promise);
  let saving = Promise.resolve();
  act(() => {
    saving = session().flushPendingChanges();
  });
  await waitFor(() => expect(server.copies).toHaveLength(1));
  await act(async () => {
    server.queryClient.setQueryData(sessionOptions.queryKey, {
      ...MEMBER_SESSION,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
    });
    answer.resolve(unreadableDocx());
    await saving;
  });
  expect(server.copies).toHaveLength(1);
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  await act(async () => {
    server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  });
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("kept"));
  expect(server.copies).toHaveLength(2);
});

test("a refused checkpoint keeps the actual DOCX separately without replacing a newer version", async () => {
  const bytes = new Uint8Array([5, 4, 3]);
  const server = mount(
    { outcome: "takenOver" },
    undefined,
    changedEditor(async () => bytes.buffer),
  );
  const session = await server.opened();
  await act(async () => await session().flushPendingChanges());
  expect(server.copies).toHaveLength(1);
  const form = await server.copies[0]?.formData();
  const file = form?.get("file");
  if (!(file instanceof File)) {
    panic("Missing document");
  }
  expect(await file.arrayBuffer()).toEqual(bytes.buffer);
  expect(form?.get("format")).toBe("docx");
  expect(server.autosaveStatuses.at(-1)).toBe("kept");
  expect(server.finalizedRequests).toHaveLength(0);
});

test("after a takeover, signing back in keeps the latest text without writing the document again", async () => {
  const { server, session, type } = await openLateEditor();
  server.checkpointAnswers.push(
    Response.json({ message: "Session moved." }, { status: 409 }),
  );
  server.copyAnswers.push(
    Response.json({ message: "Sign in again." }, { status: 401 }),
  );
  type(EARLIER);
  await act(async () => await session().flushPendingChanges());
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(asksBeforeClosing()).toBe(true);
  type(LATE);
  await act(async () => {
    server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  });
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("kept"));
  expect(server.checkpoints).toHaveLength(1);
  expect(server.copies).toHaveLength(2);
  const file = (await server.copies.at(-1)?.formData())?.get("file");
  if (!(file instanceof File)) {
    panic("Missing document");
  }
  expect(await file.text()).toBe(EARLIER + LATE);
  expect(server.finalizedRequests).toHaveLength(0);
});

test.each(["pagehide", "unmount"])(
  "a held page leaving after an organization change skips %s finalization",
  async (how) => {
    const {
      claimPage,
      memberOfSession,
      readSessionForPage,
      setPageHost,
      leaveHeldPage,
      isDocumentEnding,
    } = await import("@/lib/account/page-document");
    const { testPageHost } =
      await import("@/lib/account/page-document.test-fixtures");
    setPageHost(testPageHost());
    try {
      claimPage(memberOfSession(MEMBER_SESSION));
      const server = mount();
      await server.opened();
      const shown = await readSessionForPage({
        read: async () => ({
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
        }),
        shown: () => MEMBER_SESSION,
      });
      server.queryClient.setQueryData(sessionOptions.queryKey, shown);
      leaveHeldPage();
      expect(isDocumentEnding()).toBe(true);
      if (how === "pagehide") {
        window.dispatchEvent(new Event("pagehide"));
      } else {
        server.page.unmount();
      }
      await settled(server);
      expect(server.finalizedRequests).toHaveLength(0);
    } finally {
      setPageHost(null);
    }
  },
);

test.each(["before open", "while editing"])(
  "a missing session cache entry %s does not stop a checkpoint",
  async (when) => {
    const server = mount(
      FINALIZED,
      undefined,
      changedEditor(async () => new ArrayBuffer(17)),
    );
    const evict = () =>
      server.queryClient.removeQueries({
        queryKey: sessionOptions.queryKey,
        exact: true,
      });
    if (when === "before open") {
      evict();
    }
    const session = await server.opened();
    act(() => session().handleChange());
    if (when === "while editing") {
      evict();
    }
    expect(
      server.queryClient.getQueryState(sessionOptions.queryKey),
    ).toBeUndefined();
    await act(async () => await session().flushPendingChanges());
    expect(server.checkpoints).toHaveLength(1);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
  },
);

test.each(["account", "organization"])(
  "a known change of %s survives eviction until the page owner returns",
  async (change) => {
    const server = mount(
      FINALIZED,
      undefined,
      changedEditor(async () => new ArrayBuffer(17)),
    );
    const session = await server.opened();
    const other =
      change === "account"
        ? { ...MEMBER_SESSION, user: { ...MEMBER_SESSION.user, id: "user_2" } }
        : {
            ...MEMBER_SESSION,
            session: {
              ...MEMBER_SESSION.session,
              activeOrganizationId: "org_2",
            },
          };
    const toast = jest.spyOn(stellaToast, "add");
    try {
      await act(async () => {
        session().handleChange();
        server.queryClient.setQueryData(sessionOptions.queryKey, other);
        server.queryClient.removeQueries({
          queryKey: sessionOptions.queryKey,
          exact: true,
        });
        await session().flushPendingChanges();
      });
      await act(async () => {
        expect(await session().handleFinalize()).toBe(false);
      });
      const expectLeaveFeedback = () => {
        if (change === "organization") {
          expect(toast).toHaveBeenCalledTimes(1);
          expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
              title: "Your changes are not saved yet",
              description:
                "You are now signed in to a different account or organization. Switch back to save them.",
            }),
          );
        } else {
          expect(toast).not.toHaveBeenCalled();
        }
      };
      expectLeaveFeedback();
      toast.mockClear();
      await act(async () => {
        expect(await session().finalize()).toBe(false);
      });
      expect(server.checkpoints).toHaveLength(0);
      expect(server.finalizedRequests).toHaveLength(0);
      expect(server.copies).toHaveLength(0);
      expectLeaveFeedback();
      await act(async () => {
        server.queryClient.setQueryData(
          sessionOptions.queryKey,
          MEMBER_SESSION,
        );
      });
      await waitFor(() =>
        expect(server.autosaveStatuses.at(-1)).toBe("synced"),
      );
      expect(server.checkpoints).toHaveLength(1);
    } finally {
      toast.mockRestore();
    }
  },
);

test("an open document keeps its text while no organization is open and stores it once its own is open again", async () => {
  const {
    claimPage,
    currentPageHold,
    memberOfSession,
    readSessionForPage,
    setPageHost,
  } = await import("@/lib/account/page-document");
  const { testPageHost } =
    await import("@/lib/account/page-document.test-fixtures");
  const { isTypedTextHeld } = await import("@/hooks/typed-text");
  // Only a page with typed text stays without an organization.
  setPageHost(testPageHost({ isTypedTextHeld }));
  try {
    claimPage(memberOfSession(MEMBER_SESSION));
    const { sentTexts, server, session, type } = await openLateEditor();
    const readSession = async (activeOrganizationId: string | null) => {
      const shown = await readSessionForPage({
        read: async () => ({
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, activeOrganizationId },
        }),
        shown: () => MEMBER_SESSION,
      });
      server.queryClient.setQueryData(sessionOptions.queryKey, shown);
    };
    type(EARLIER);
    await act(async () => await readSession(null));
    expect(currentPageHold()).toEqual({ reason: "no-organization" });
    type(LATE);
    await act(async () => await session().flushPendingChanges());
    expect(server.checkpoints).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);

    await act(
      async () =>
        await readSession(MEMBER_SESSION.session.activeOrganizationId),
    );
    expect(currentPageHold()).toBeNull();
    await act(async () => await session().flushPendingChanges());
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    const stored = (await sentTexts()).at(-1);
    expect(stored).toContain(EARLIER);
    expect(stored).toContain(LATE);
  } finally {
    setPageHost(null);
  }
});

test("a held page still shows the original organization but waits for its return before saving", async () => {
  const {
    claimPage,
    memberOfSession,
    readSessionForPage,
    setPageHost,
    isPageHeld,
  } = await import("@/lib/account/page-document");
  const { testPageHost } =
    await import("@/lib/account/page-document.test-fixtures");
  setPageHost(testPageHost());
  try {
    claimPage(memberOfSession(MEMBER_SESSION));
    const { server, session, type } = await openLateEditor();
    type(EARLIER);
    server.checkpointAnswers.push(lostReply(), lostReply());
    await act(async () => await session().flushPendingChanges());
    const attempts = server.checkpoints.length;
    expect(attempts).toBeGreaterThan(0);
    const read = async (activeOrganizationId: string) => {
      const shown = await readSessionForPage({
        read: async () => ({
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, activeOrganizationId },
        }),
        shown: () => MEMBER_SESSION,
      });
      server.queryClient.setQueryData(sessionOptions.queryKey, shown);
    };
    await act(async () => await read("org_2"));
    expect(isPageHeld()).toBe(true);
    expect(server.checkpoints).toHaveLength(attempts);
    expect(server.copies).toHaveLength(0);
    await act(
      async () => await read(MEMBER_SESSION.session.activeOrganizationId),
    );
    await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
    expect(isPageHeld()).toBe(false);
  } finally {
    setPageHost(null);
  }
});

test("a signed-out page holds later typing until its owner returns, then saves once", async () => {
  const { server, session, type, sentTexts } = await openLateEditor();
  jest.useFakeTimers();
  try {
    type(EARLIER);
    server.checkpointAnswers.push(
      Response.json({ message: "Sign in again." }, { status: 401 }),
    );
    await act(async () => await session().flushPendingChanges());
    await act(async () => {
      server.queryClient.setQueryData(sessionOptions.queryKey, null);
      window.dispatchEvent(new Event("online"));
    });
    type(LATE);
    await passTime(SAVE_RETRY_MAX_MS);
    expect(await sentTexts()).toEqual([EARLIER]);
    expect(server.copies).toHaveLength(0);
    expect(asksBeforeClosing()).toBe(true);
    await act(async () => {
      server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    });
    await passTime(SAVE_RETRY_MAX_MS);
    expect(await sentTexts()).toEqual([EARLIER, EARLIER + LATE]);
    expect(server.autosaveStatuses.at(-1)).toBe("synced");
    expect(server.finalizedRequests).toHaveLength(0);
  } finally {
    restoreRealTimers();
  }
});

test("another person signing in after a 401 ends the old document without sending its text", async () => {
  const {
    claimPage,
    memberOfSession,
    readSessionForPage,
    setPageHost,
    isDocumentEnding,
  } = await import("@/lib/account/page-document");
  const { testPageHost } =
    await import("@/lib/account/page-document.test-fixtures");
  setPageHost(testPageHost({ isTypedTextHeld: () => true }));
  try {
    claimPage(memberOfSession(MEMBER_SESSION));
    const { server, session, type, sentTexts, leavePage } =
      await openLateEditor();
    type(EARLIER);
    server.checkpointAnswers.push(
      Response.json({ message: "Sign in again." }, { status: 401 }),
    );
    await act(async () => await session().flushPendingChanges());
    expect(asksBeforeClosing()).toBe(true);
    await act(async () => {
      const shown = await readSessionForPage({
        read: async () => ({
          ...MEMBER_SESSION,
          user: { ...MEMBER_SESSION.user, id: "user_2" },
        }),
        shown: () => MEMBER_SESSION,
      });
      server.queryClient.setQueryData(sessionOptions.queryKey, shown);
      window.dispatchEvent(new Event("online"));
    });
    expect(isDocumentEnding()).toBe(true);
    leavePage();
    await settled(server);
    expect(await sentTexts()).toEqual([EARLIER]);
    expect(server.copies).toHaveLength(0);
    expect(server.finalizedRequests).toHaveLength(0);
  } finally {
    setPageHost(null);
  }
});

test("only the original member returning to the same organization retries a signed-out checkpoint", async () => {
  const { server, session, type, sentTexts } = await openLateEditor();
  type(EARLIER);
  server.checkpointAnswers.push(
    Response.json({ message: "Sign in again." }, { status: 401 }),
  );
  await act(async () => await session().flushPendingChanges());
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(session().state.status).toBe("editing");
  expect(server.copies).toHaveLength(0);
  for (const other of [
    { ...MEMBER_SESSION, user: { ...MEMBER_SESSION.user, id: "user_2" } },
    {
      ...MEMBER_SESSION,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
    },
  ]) {
    await act(async () => {
      server.queryClient.setQueryData(sessionOptions.queryKey, other);
      window.dispatchEvent(new Event("online"));
    });
    expect(server.checkpoints).toHaveLength(1);
    expect(server.copies).toHaveLength(0);
  }
  await act(async () => {
    server.queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  });
  await waitFor(() => expect(server.autosaveStatuses.at(-1)).toBe("synced"));
  expect(await sentTexts()).toEqual([EARLIER, EARLIER]);
  expect(server.checkpoints).toHaveLength(2);
  expect(server.finalizedRequests).toHaveLength(0);
});

test("text a document cannot hold goes to a copy, which the next good save names", async () => {
  const { editor, repair } = unwritableEditor();
  const server = mount(FINALIZED, undefined, editor);
  const session = await server.opened();
  await act(async () => await session().flushPendingChanges());
  const sent = await Promise.all(server.copies.map(sentCopy));
  expect(sent.length).toBeGreaterThan(0);
  // Every state of the text has a higher number than the one before.
  expect(sent.map(({ revision }) => revision)).toEqual(
    sent.map((_, at) => String(at + 1)),
  );
  expect(new Set(sent.map(({ format }) => format))).toEqual(new Set(["docx"]));
  expect(server.checkpoints).toHaveLength(0);
  expect(server.autosaveStatuses.at(-1)).toBe("kept");
  // One copy for the whole session.
  expect(new Set(sent.map(({ path }) => path)).size).toBe(1);

  repair();
  await act(async () => await session().flushPendingChanges());
  const saved = await server.checkpoints.at(0)?.formData();
  const copyId = saved?.get("unsavedCopyId");
  if (typeof copyId !== "string") {
    panic("The checkpoint must name its copy");
  }
  expect(server.copies.at(0)?.url).toEndWith(copyId);
  expect(saved?.get("unsavedCopyRevision")).toBe(String(sent.length));
});

test("another session never names the copy of the one before", async () => {
  const { editor, repair } = unwritableEditor();
  const server = mount({ outcome: "no_changes" }, undefined, editor);
  const session = await server.opened();
  await act(async () => {
    expect(await session().handleFinalize()).toBe(true);
  });
  expect(server.copies.length).toBeGreaterThan(0);
  repair();
  await server.opened();
  await act(async () => await session().flushPendingChanges());
  const saved = await server.checkpoints.at(-1)?.formData();
  expect(saved?.get("unsavedCopyId")).toBeNull();
});

test("closing waits for the server to confirm the copy before reporting it kept", async () => {
  const server = mount(FINALIZED, undefined, unwritableEditor().editor);
  const session = await server.opened();
  const reply = Promise.withResolvers<Response>();
  server.copyAnswers.push(reply.promise);
  let leaving = Promise.resolve(false);
  act(() => {
    leaving = session().handleFinalize();
  });
  await waitFor(() => expect(server.copies).toHaveLength(1));
  const pending = server.autosaveStatuses.at(-1);
  expect(server.finalizedRequests).toHaveLength(0);
  expect(server.onClose).not.toHaveBeenCalled();
  expect(session().state.status).toBe("editing");
  await act(async () => {
    reply.resolve(Response.json({ ok: true }));
    expect(await leaving).toBe(true);
  });
  expect(pending).toBe("syncing");
  expect(server.autosaveStatuses).toContain("kept");
});

test("closing keeps changes made while an earlier copy was in flight", async () => {
  const server = mount(FINALIZED, undefined, unwritableEditor().editor);
  const session = await server.opened();
  const reply = Promise.withResolvers<Response>();
  server.copyAnswers.push(reply.promise);
  let leaving = Promise.resolve(false);
  act(() => {
    leaving = session().handleFinalize();
  });
  await waitFor(() => expect(server.copies).toHaveLength(1));
  await act(async () => {
    session().handleChange();
    reply.resolve(Response.json({ ok: true }));
    expect(await leaving).toBe(true);
  });
  expect(server.copies).toHaveLength(2);
});

test("closing notices a changed document before the editor reports it", async () => {
  const { editor } = unwritableEditor();
  let shown = createCopiedEditor(TYPED);
  let current = shown.getEditorRef()?.getState() ?? null;
  const server = mount(FINALIZED, undefined, {
    ...editor,
    getEditorRef: () => ({ getState: () => current }),
    getDocument: () => shown.getDocument(),
  });
  const session = await server.opened();
  const reply = Promise.withResolvers<Response>();
  server.copyAnswers.push(reply.promise);
  let leaving = Promise.resolve(false);
  act(() => {
    leaving = session().handleFinalize();
  });
  await waitFor(() => expect(server.copies).toHaveLength(1));
  await act(async () => {
    shown = createCopiedEditor("Final edit");
    current = shown.getEditorRef()?.getState() ?? null;
    reply.resolve(Response.json({ ok: true }));
    expect(await leaving).toBe(true);
  });
  expect(server.copies).toHaveLength(2);
});

test("a copy that reaches no server keeps the document open", async () => {
  const server = mount(FINALIZED, undefined, unwritableEditor().editor);
  const session = await server.opened();
  server.copyAnswers.push(lostReply(), lostReply());
  await act(async () => {
    expect(await session().handleFinalize()).toBe(false);
  });
  expect(server.finalizedRequests).toHaveLength(0);
  expect(server.onClose).not.toHaveBeenCalled();
  expect(session().state.status).toBe("editing");
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
});

test("text the server may not take after a lost right is offered to the person", async () => {
  const server = mount(FINALIZED, undefined, unwritableEditor().editor);
  const session = await server.opened();
  server.copyAnswers.push(
    Response.json({ message: "Document not found." }, { status: 404 }),
  );
  let leaving = Promise.resolve(true);
  act(() => {
    leaving = session().handleFinalize();
  });
  await waitFor(() => expect(session().conflict).not.toBeNull());
  expect(session().conflict?.file.size).toBeGreaterThan(0);
  expect(server.autosaveStatuses.at(-1)).toBe("failed");
  expect(server.onClose).not.toHaveBeenCalled();
  expect(server.finalizedRequests).toHaveLength(0);
  await act(async () => {
    session().conflict?.resolve(false);
    expect(await leaving).toBe(false);
  });
  expect(session().state.status).toBe("editing");
});

test.each(["no document", "refused reconstruction"])(
  "a refused copy with only a text download never closes the editor (%s)",
  async (kind) => {
    const editor =
      kind === "no document"
        ? { ...unwritableEditor().editor, getDocument: () => null }
        : unwritableEditor().editor;
    const server = mount(FINALIZED, undefined, editor);
    const session = await server.opened();
    if (kind === "no document") {
      server.copyAnswers.push(
        Response.json({ message: "Document not found." }, { status: 404 }),
      );
    } else {
      server.copyAnswers.push(unreadableDocx(), unreadableDocx());
    }
    let leaving = Promise.resolve(true);
    act(() => {
      leaving = session().handleFinalize();
    });
    await waitFor(() => expect(session().conflict).not.toBeNull());
    expect(session().conflict?.file.name).toEndWith(".txt");
    expect(server.autosaveStatuses.at(-1)).toBe("failed");
    expect(server.onClose).not.toHaveBeenCalled();
    expect(server.finalizedRequests).toHaveLength(0);
    await act(async () => {
      session().conflict?.resolve(true);
      expect(await leaving).toBe(false);
    });
    expect(server.onClose).not.toHaveBeenCalled();
    expect(session().state.status).toBe("editing");
  },
);
