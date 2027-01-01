/**
 * Edits a shared document has not sent yet, through the editor a matter shows:
 * only the socket and the API are stood in for.
 */
import type { ReactNode } from "react";

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { FOLIO_COLLAB_SEED_CLAIM_STALE_MS } from "@stll/api-contract/folio-collab";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { sha256Hex } from "@stll/sha256/browser";
import { createTestState } from "@stll/test-state";

import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import { createRoomServer } from "./folio-room-server.test-fixtures";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";

const testState = createTestState({ file: import.meta.path, config: {} });
registerDomEnvironment({ url: "http://localhost:3000/document" });
testState.setEnv("VITE_COLLAB_URL", "ws://localhost:3002");
testState.setEnv("VITE_FEATURE_FOLIO_COLLAB", "true");

const server = createRoomServer();
Object.defineProperty(globalThis, "WebSocket", {
  configurable: true,
  value: server.Socket,
  writable: true,
});

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { createDocx, FolioDocxReviewer } =
  await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { ToastProvider } = await import("@stll/ui/toast");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { FileChatOverlayBoundary } =
  await import("../ai-suggestions/file-chat-overlay-boundary");
const { useState } = await import("react");
const { HocuspocusProviderWebsocket } = await import("@hocuspocus/provider");
const { create } = await import("zustand");
const { aiAvailableResponse } = await import("@/__fixtures__/ai-availability");
const { activeDocxKey, useActiveDocxStore } =
  await import("@/components/ai-suggestions/active-docx-store");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { fileChatThreadOptions } = await import("@/features/chat/queries");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { useUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { useDocxEditorBindings } =
  await import("@/components/inspector/use-docx-editor-bindings");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");
const { detached } = await import("@/lib/detached");
const { APIError } = await import("@/lib/errors/api");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DocxBrowserEditor } = await import("./docx-browser-editor");
const { DocxEditorHost, DocxEditorSlot } = await import("./docx-editor-host");
const { finishReleasedDocxEditors, useDocxEditorHostStore } =
  await import("./docx-editor-host-store");
await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
const messages = await loadLocaleMessages("en");

// The provider waits a second or more before it opens another socket. Here it
// goes at once, and the server's socket waits for the network.
const { setConfiguration: configureSocket } =
  HocuspocusProviderWebsocket.prototype;
beforeEach(() => {
  spyOn(
    HocuspocusProviderWebsocket.prototype,
    "setConfiguration",
  ).mockImplementation(function configureWithoutDelay(
    this: InstanceType<typeof HocuspocusProviderWebsocket>,
    configuration,
  ) {
    configureSocket.call(this, { ...configuration, delay: 0, minDelay: 0 });
  });
});

const originalFetch = globalThis.fetch;
let closeHistory = () => {};

afterEach(async () => {
  restoreRealTimers();
  setSystemTime();
  mock.restore();
  await act(async () => cleanup());
  __resetChatRequestStateForTests();
  useDocxEditorHostStore.setState({
    attachedSlots: {},
    registry: {},
    slotElements: {},
  });
  globalThis.fetch = originalFetch;
  closeHistory();
  server.reset();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = toSafeId<"entity">("019a0000-0000-7000-8000-000000000003");
const FIELD_ID = toSafeId<"field">("019a0000-0000-7000-8000-000000000006");
const PROPERTY_ID = toSafeId<"property">(
  "019a0000-0000-7000-8000-000000000007",
);
const DOWNLOAD_URL = "https://files.example.test/lease.docx";
const USER = {
  activeOrganizationId: "organization-1",
  email: "reader@example.test",
  id: "user-1",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const SHARED_TEXT = "Pay in 30 days.";
const UNSENT_TEXT = "Pay in 60 days.";
const CURRENT_TEXT = "Pay in 14 days.";
const OTHERS_TEXT = "Pay in 21 days.";

const docxOf = async (initialText: string) =>
  await createDocx(createEmptyDocument({ initialText }));

const textOf = async (docx: Blob) => {
  const reviewer = await FolioDocxReviewer.fromBuffer(await docx.arrayBuffer());
  return JSON.stringify(reviewer.getContent());
};

const DOCUMENT = {
  entityId: ENTITY_ID,
  fileFieldId: FIELD_ID,
  propertyId: PROPERTY_ID,
  workspaceId: WORKSPACE_ID,
};
const noAction = () => undefined;
const HAND_OVER = "Hand over";
const PUBLIC_PAGE = "Published law";

/** Where the app shows the document: the panes hand one editor around. */
type Place = "editor" | "page" | "fullView" | "panel" | "nowhere";

type Screen = {
  canUnlock: boolean;
  isEditing: boolean;
  place: Place;
};
const useScreen = create<Screen>()(() => ({
  canUnlock: true,
  isEditing: true,
  place: "editor",
}));

/** The side panel's own record of which document is being edited. */
const PanelDocument = () => {
  const [editingTabId, setEditingDocxTabId] = useState<string | null>(null);
  const [docxActionsRef] = useState(() => ({
    current: new Map<string, DocxBrowserEditorActions>(),
  }));
  const { bindings } = useDocxEditorBindings({
    docxActionsRef,
    onError: noAction,
    setDocxCompatibilityByTab: noAction,
    setDocxPositionByTab: noAction,
    setEditingDocxTabId,
    setScaleOffsets: noAction,
    tabId: FIELD_ID,
  });
  return (
    <>
      <p>{editingTabId === null ? "Panel reads" : "Panel edits"}</p>
      <button onClick={() => setEditingDocxTabId(null)} type="button">
        {HAND_OVER}
      </button>
      <DocxEditorSlot
        bindings={bindings}
        canUnlock
        document={DOCUMENT}
        fallback={null}
        initialPosition={undefined}
        isEditing={editingTabId === FIELD_ID}
        slot="inspector"
      />
    </>
  );
};

/** The document page opened for editing. */
const FullViewDocument = () => {
  const [bindings] = useState(() => ({
    actionsRef: { current: null },
    onClose: noAction,
  }));
  return (
    <DocxEditorSlot
      bindings={bindings}
      canUnlock
      document={DOCUMENT}
      fallback={null}
      isEditing
      slot="main"
    />
  );
};

/** The document as a matter shows it, shared and in sync. */
const openSharedDocument = async (
  place: Place = "editor",
  beside?: ReactNode,
) => {
  useScreen.setState({ canUnlock: true, isEditing: true, place });
  const stored = await docxOf(SHARED_TEXT);
  const storedFile = { reads: 0, status: 200 };
  await server.open(stored);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const answer = await server.answer(request);
      if (answer !== null) {
        return answer;
      }
      if (request.url === DOWNLOAD_URL) {
        return new Response(stored.slice(0));
      }
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailableResponse());
      }
      if (pathname.endsWith(`/url/${FIELD_ID}`)) {
        storedFile.reads += 1;
        if (storedFile.status !== 200) {
          return Response.json(
            { message: "Not available" },
            { status: storedFile.status },
          );
        }
        return Response.json({
          kind: "file",
          fileId: "file-1",
          fileName: "lease.docx",
          mimeType: DOCX_MIME_TYPE,
          originalMimeType: DOCX_MIME_TYPE,
          presignedUrl: DOWNLOAD_URL,
          stampable: false,
        });
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(
    fileChatThreadOptions({
      activeOrganizationId: USER.activeOrganizationId,
      hasDocxEditSurface: true,
      key: {
        entityId: ENTITY_ID,
        fieldId: FIELD_ID,
        userId: USER.id,
        workspaceId: WORKSPACE_ID,
      },
    }).queryKey,
    {
      filePropertyId: null,
      threadExists: false,
      threadId: toChatThreadId("019a0000-0000-7000-8000-0000000000d1"),
    },
  );
  const hostActionsRef: { current: DocxBrowserEditorActions | null } = {
    current: null,
  };
  const heldOpen: boolean[] = [];
  let closed = 0;
  let onClosed = noAction;
  window.history.replaceState(null, "", "/");
  // The browser asks before the tab closes only over its own history.
  const history = createBrowserHistory();
  closeHistory = () => history.destroy();
  const EditorAlone = () => {
    const [isHeldOpen, setIsHeldOpen] = useState(false);
    const canUnlock = useScreen((state) => state.canUnlock);
    const isEditing = useScreen((state) => state.isEditing);
    // The document page settles its editor before a navigation.
    const isPage = useScreen((state) => state.place === "page");
    useUnsavedWork({
      surface: "document-docx-editor",
      guard: "decide-navigation",
      isDirty: isPage && isHeldOpen,
      onSessionChange: { type: "covered" },
      shouldBlockNavigation: async () =>
        !(await hostActionsRef.current?.leave()),
    });
    return (
      <DocxBrowserEditor
        canUnlock={canUnlock}
        isOlderVersion={false}
        entityId={ENTITY_ID}
        fieldId={FIELD_ID}
        hostActionsRef={hostActionsRef}
        isEditing={isEditing}
        onClose={() => {
          closed += 1;
          setIsHeldOpen(false);
          onClosed();
        }}
        onUnlockedChange={(isHeld) => {
          heldOpen.push(isHeld);
          setIsHeldOpen(isHeld);
        }}
        propertyId={PROPERTY_ID}
        surface="inspector"
        workspaceId={WORKSPACE_ID}
      />
    );
  };
  const Matter = () => {
    const shownIn = useScreen((state) => state.place);
    return (
      <>
        {(shownIn === "editor" || shownIn === "page") && <EditorAlone />}
        {shownIn === "fullView" && <FullViewDocument />}
        {shownIn === "panel" && <PanelDocument />}
        <DocxEditorHost />
        {beside}
      </>
    );
  };
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <AuthenticatedUserProvider user={USER}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AIAvailabilityProvider>
                <Outlet />
              </AIAvailabilityProvider>
              <ToastProvider closeLabel={messages.common.close} />
            </FormattingProvider>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    ),
  });
  const matterRoute = createRoute({
    component: Matter,
    getParentRoute: () => rootRoute,
    path: "/",
    staticData: { appFrame: APP_FRAME_SCOPE.member },
  });
  const publicRoute = createRoute({
    component: () => <p>{PUBLIC_PAGE}</p>,
    getParentRoute: () => rootRoute,
    path: "/law",
    staticData: { appFrame: APP_FRAME_SCOPE.shell },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([matterRoute, publicRoute]),
    history,
  });
  render(<RouterProvider router={router} />);

  const registration = () =>
    useActiveDocxStore.getState().byKey[activeDocxKey(ENTITY_ID, FIELD_ID)]
      ?.registration ?? panic("The document is not registered");
  const editor = () =>
    registration().editorRef.current ?? panic("The editor did not mount");
  const text = () => {
    editor().ensureEditorView({ focus: false });
    return editor().getEditorRef()?.getView()?.state.doc.textContent;
  };
  await waitFor(() => expect(registration().editable).toBe(true));
  await waitFor(() => {
    expect(text()).toBe(SHARED_TEXT);
    expect(editor().getReadOnlyReason()).toBeNull();
  });
  return {
    editor,
    /** The stored file is read again, and the server refuses it. */
    refuseStoredFile: async () => {
      const { reads } = storedFile;
      storedFile.status = 500;
      const reported = Promise.withResolvers<undefined>();
      const stopListening = queryClient.getQueryCache().subscribe((event) => {
        if (
          event.type === "observerResultsUpdated" &&
          APIError.is(event.query.state.error) &&
          event.query.state.error.status === storedFile.status
        ) {
          reported.resolve(undefined);
        }
      });
      await act(async () => {
        await queryClient.invalidateQueries();
        await reported.promise;
        // The screen is told through the same queue, one turn later.
        const told = Promise.withResolvers<undefined>();
        notifyManager.schedule(() => told.resolve(undefined));
        await told.promise;
      });
      stopListening();
      expect(storedFile.reads).toBeGreaterThan(reads);
    },
    registration,
    text,
    heldOpen,
    timesClosed: () => closed,
    router,
    /** What the page does once the editor says it is closed. */
    whenClosed: (run: () => void) => {
      onClosed = () => {
        run();
      };
    },
    leave: async () =>
      (await hostActionsRef.current?.leave()) ??
      panic("The document has no way out"),
    changeThirtyToSixty: () => {
      const snapshot =
        editor().createAIEditSnapshot() ?? panic("The document has no text");
      const block = snapshot.blocks.at(0) ?? panic("The document is empty");
      act(() => {
        const { status } = editor().applyDocumentOperations({
          undefinedReferences: "refuse",
          snapshot,
          batch: {
            version: 1,
            mode: "direct",
            operations: [
              {
                id: "term",
                type: "replaceInBlock",
                blockId: block.id,
                find: "30",
                replace: "60",
              },
            ],
          },
        });
        expect(status).toBe("committed");
      });
      expect(text()).toBe(UNSENT_TEXT);
    },
  };
};
type SharedDocument = Awaited<ReturnType<typeof openSharedDocument>>;

const goOffline = async () => await act(async () => server.goOffline());

const editOffline = async (shared: SharedDocument) => {
  await goOffline();
  shared.changeThirtyToSixty();
};

/** The room starts over from another version, and the connection returns. */
const returnToAnotherVersion = async () => {
  await server.startGeneration(await docxOf(CURRENT_TEXT));
  await act(async () => server.goOnline());
};

const keptNotice = async (text: string) => await screen.findByText(text);

/** A button once it takes a press: one still at work ignores it. */
const readyButton = async (name: string) =>
  await waitFor(() => {
    const found = screen.getByRole("button", { name });
    expect(found.matches(":disabled, [aria-disabled=true]")).toBe(false);
    return found;
  });
const press = async (name: string) => {
  fireEvent.click(await readyButton(name));
};
const openCurrentVersion = async () =>
  await press(messages.folio.openCurrentVersion);
const downloadCopy = async () => await press(messages.common.downloadCopy);

const questionIsClosed = async () =>
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
const goBackToEditing = async () => {
  await press(messages.common.goBackToEditing);
  await questionIsClosed();
};
const confirmLeaving = async () =>
  await press(messages.common.leaveUnsavedAction);

const expectKept = (shared: SharedDocument) => {
  expect(shared.text()).toBe(UNSENT_TEXT);
  expect(shared.registration().editable).toBe(false);
  expect(shared.editor().getReadOnlyReason()).not.toBeNull();
  expect(hasUnsavedWork()).toBe(true);
};

const expectCurrentVersion = async (shared: SharedDocument) => {
  await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT));
  await waitFor(() => expect(shared.registration().editable).toBe(true));
  expect(hasUnsavedWork()).toBe(false);
};

test("a failed file chat import and retry keep the open editor and its unsent text", async () => {
  const load = mock(async () => ({
    default: () => <aside data-testid="loaded-chat" />,
  }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const Chat = () => {
    const [opened, setOpened] = useState(false);
    return opened ? (
      <FileChatOverlayBoundary
        area="file-chat-overlay"
        overlayKey={FIELD_ID}
        pending={null}
        props={{}}
        load={load}
      />
    ) : (
      <button type="button" onClick={() => setOpened(true)}>
        {messages.common.open}
      </button>
    );
  };
  const shared = await openSharedDocument(
    "fullView",
    <aside data-testid="file-chat">
      <Chat />
    </aside>,
  );
  const chat = within(screen.getByTestId("file-chat"));
  await editOffline(shared);
  // The React handle can be refreshed while the same editor remains mounted.
  const currentView = () => shared.editor().getEditorRef()?.getView();
  const view = currentView();
  expect(view).toBeDefined();
  fireEvent.click(chat.getByRole("button", { name: messages.common.open }));
  await chat.findByText(messages.common.partLoadFailed);
  expect(currentView()).toBe(view);
  expect(shared.text()).toBe(UNSENT_TEXT);
  fireEvent.click(chat.getByRole("button", { name: messages.common.retry }));
  await chat.findByTestId("loaded-chat");
  expect(load).toHaveBeenCalledTimes(2);
  expect(currentView()).toBe(view);
  expect(shared.text()).toBe(UNSENT_TEXT);
});

test("unsent text stays on screen, read-only, until the current version is asked for", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await waitFor(() => expect(server.state.joins).toBe(2));
  await waitFor(() => expect(shared.registration().editable).toBe(false));
  expectKept(shared);
  screen.getByText(messages.folio.unsentNewerVersion);

  await openCurrentVersion();
  await expectCurrentVersion(shared);
  expect(screen.queryByText(messages.folio.unsentNewerVersion)).toBeNull();
});

test("the copy holds the text that was never sent", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  const copies: Blob[] = [];
  spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    copies.push(blob instanceof Blob ? blob : panic("The copy is not a file"));
    return "blob:copy";
  });
  spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(noAction);

  await downloadCopy();
  await waitFor(() => expect(copies).toHaveLength(1));
  const blob = copies.at(0) ?? panic("Nothing was downloaded");
  expect(blob.type).toBe(DOCX_MIME_TYPE);
  const copy = await textOf(blob);
  expect(copy).toContain(UNSENT_TEXT);
  expect(copy).not.toContain(SHARED_TEXT);
  expectKept(shared);
});

test("a copy that cannot be written says so and leaves the text on screen", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  const download = await readyButton(messages.common.downloadCopy);
  // The editor replaces its ref as its state changes, so nothing may run
  // between the stand-in and the press that reads it.
  const write = spyOn(
    shared.editor().getEditor() ?? panic("The editor has no document"),
    "getDocx",
  ).mockResolvedValue(null);
  fireEvent.click(download);

  await screen.findByText(messages.folio.downloadCopyFailedTitle);
  expect(write).toHaveBeenCalledTimes(1);
  expectKept(shared);
  screen.getByText(messages.folio.unsentNewerVersion);
});

test("a current version that cannot be joined leaves the text on screen", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);

  server.state.joinStatus = 403;
  await openCurrentVersion();
  await screen.findByText(messages.errors.api.forbidden);
  expectKept(shared);

  server.state.joinStatus = 200;
  await openCurrentVersion();
  await expectCurrentVersion(shared);
});

test("a current version that cannot be downloaded leaves the text on screen", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);

  server.state.seedStatus = 500;
  // The join hands the seed out once; the next one is told to wait for it.
  server.state.seed = "wanted";
  await openCurrentVersion();
  await screen.findByText(messages.folio.editOpenFailed);
  expectKept(shared);
  screen.getByRole("button", { name: messages.common.downloadCopy });

  server.state.seedStatus = 200;
  const { seedReads } = server.state;
  await openCurrentVersion();
  await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT));
  expect(server.state.seedReads).toBe(seedReads + 1);
});

test("a person who leaves while the current version is downloaded is left alone", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);

  const download = Promise.withResolvers<undefined>();
  server.state.seedGate = download.promise;
  const { seedReads } = server.state;
  await openCurrentVersion();
  await waitFor(() => expect(server.state.seedReads).toBe(seedReads + 1));
  expectKept(shared);

  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  const { joins } = server.state;
  await act(async () => {
    download.resolve(undefined);
    await download.promise;
  });
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(server.state.joins).toBe(joins);
  expect(server.state.seedReads).toBe(seedReads + 1);
  expect(shared.timesClosed()).toBe(1);
  expect(screen.queryByText(messages.folio.editOpenFailed)).toBeNull();
});

test("a current version this person was asked to seed opens without waiting for it", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  server.state.seed = "wanted";
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  expect(server.state.joins).toBe(2);

  await openCurrentVersion();
  await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT));
  expect(server.state.joins).toBe(3);
});

const CLAIMED_AT = Date.UTC(2026, 0, 5, 9);
/** This person was asked to seed the room, let the time for it pass, and
 *  another editor is at it now, from a version of its own. */
const keepPastSeedClaim = async () => {
  setSystemTime(CLAIMED_AT);
  const shared = await openSharedDocument();
  await editOffline(shared);
  server.state.seed = "wanted";
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  await server.startGeneration(await docxOf(OTHERS_TEXT));
  server.state.seed = "claimed";
  return { shared, now: CLAIMED_AT + FOLIO_COLLAB_SEED_CLAIM_STALE_MS + 1 };
};

const CLOCK_STEPS = 200;
const passTimeUntil = async (isReached: () => boolean) => {
  for (let step = 0; step < CLOCK_STEPS; step += 1) {
    if (isReached()) {
      return;
    }
    await act(async () => {
      jest.advanceTimersByTime(100);
      // Real work off the thread, which lets the requests in between run.
      await sha256Hex(new Uint8Array(1));
    });
  }
  panic("The clock ran out");
};

test("a current version this person was asked to seed a minute ago still opens", async () => {
  setSystemTime(CLAIMED_AT);
  const shared = await openSharedDocument();
  await editOffline(shared);
  server.state.seed = "wanted";
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  const { joins } = server.state;

  // The server now says "preparing" to everyone, until its window ends.
  setSystemTime(CLAIMED_AT + 61_000);
  await openCurrentVersion();
  await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT));
  await waitFor(() => expect(shared.registration().editable).toBe(true));
  expect(server.state.joins).toBe(joins + 1);
  expect(screen.queryByText(messages.folio.editOpenFailed)).toBeNull();
});

test("a current version another editor prepares opens once it is there", async () => {
  const { shared, now } = await keepPastSeedClaim();
  const { joins } = server.state;
  jest.useFakeTimers({ now });
  fireEvent.click(
    screen.getByRole("button", { name: messages.folio.openCurrentVersion }),
  );
  await passTimeUntil(() => server.state.joins >= joins + 2);
  expectKept(shared);
  screen.getByText(messages.folio.unsentNewerVersion);

  server.state.seed = "stored";
  const asked = server.state.joins;
  await passTimeUntil(() => server.state.joins > asked);
  restoreRealTimers();
  await waitFor(() => expect(shared.text()).toBe(OTHERS_TEXT));
  await waitFor(() => expect(shared.registration().editable).toBe(true));
  expect(hasUnsavedWork()).toBe(false);
});

test("a person who leaves while another editor prepares the version is left alone", async () => {
  const { shared, now } = await keepPastSeedClaim();
  const { joins } = server.state;
  setSystemTime(now);
  await openCurrentVersion();
  await waitFor(() => expect(server.state.joins).toBe(joins + 1));
  expectKept(shared);

  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(server.state.joins).toBe(joins + 1);
  expect(screen.queryByText(messages.folio.editOpenFailed)).toBeNull();
});

test("a new version opens at once when every edit was confirmed", async () => {
  const shared = await openSharedDocument();
  shared.changeThirtyToSixty();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  await goOffline();
  await returnToAnotherVersion();
  await expectCurrentVersion(shared);
  expect(screen.queryByText(messages.folio.unsentNewerVersion)).toBeNull();
});

test("an unreadable journal stops the editing and keeps the text", async () => {
  const shared = await openSharedDocument();
  await act(async () => server.writeUnreadableJournalEntry());
  await screen.findByText(messages.folio.unsentStopped);
  expect(shared.text()).toBe(SHARED_TEXT);
  expect(shared.registration().editable).toBe(false);
  screen.getByRole("button", { name: messages.common.downloadCopy });
  // Which edits the journal holds is unknown, so whoever goes is asked.
  expect(hasUnsavedWork()).toBe(true);
  const warned = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(warned);
  expect(warned.defaultPrevented).toBe(true);
});

test("an unreadable journal keeps an edit that was not confirmed before it", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  server.writeUnreadableJournalEntry();
  await act(async () => server.goOnline());
  await keptNotice(messages.folio.unsentStopped);
  expectKept(shared);
});

test("whoever leaves text that was never sent is asked first", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  // The pane goes on treating the document as open work.
  expect(shared.heldOpen.at(-1)).toBe(true);
  const warned = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(warned);
  expect(warned.defaultPrevented).toBe(true);

  const stayed = shared.leave();
  await goBackToEditing();
  expect(await stayed).toBe(false);
  expectKept(shared);

  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  expect(shared.timesClosed()).toBe(1);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test("a stored file that cannot be read again leaves the open document alone", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await shared.refuseStoredFile();
  expect(shared.text()).toBe(UNSENT_TEXT);
  expect(shared.registration().editable).toBe(true);
  expect(hasUnsavedWork()).toBe(true);
});

const show = async (next: Partial<Screen>) =>
  await act(async () => useScreen.setState(next));

/** The grace the panes have to hand the editor over is up. */
const outlastHandOver = async () =>
  await finishReleasedDocxEditors(Number.MAX_SAFE_INTEGER);

const keepUnsentText = async (place: Place) => {
  const shared = await openSharedDocument(place);
  await editOffline(shared);
  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  expectKept(shared);
  return shared;
};

test.each([
  { name: "the pane stops asking for the edit", asked: { isEditing: false } },
  { name: "the edit permission goes", asked: { canUnlock: false } },
])("unsent text stays on screen when $name", async ({ asked }) => {
  const shared = await keepUnsentText("editor");
  await show(asked);
  expectKept(shared);
  screen.getByText(messages.folio.unsentNewerVersion);

  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test("an edit made offline outlasts the pane that asked for it", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  await show({ isEditing: false });
  expect(shared.text()).toBe(UNSENT_TEXT);
  expect(hasUnsavedWork()).toBe(true);

  await returnToAnotherVersion();
  await keptNotice(messages.folio.unsentNewerVersion);
  expectKept(shared);
});

test("the current version opens in a pane that no longer asks for the edit", async () => {
  const shared = await keepUnsentText("editor");
  await show({ isEditing: false });
  await openCurrentVersion();
  await expectCurrentVersion(shared);
});

test("unsent text goes along from the full view to the side panel and back", async () => {
  const shared = await keepUnsentText("fullView");
  await show({ place: "panel" });
  await screen.findByText("Panel edits");
  expectKept(shared);

  // The panel gives the edit up before the full view has taken it over.
  await press(HAND_OVER);
  await screen.findByText("Panel reads");
  expectKept(shared);
  await show({ place: "fullView" });
  await outlastHandOver();
  expectKept(shared);
  expect(screen.queryByRole("alertdialog") === null).toBe(true);
});

test("a document no pane shows any more asks before its unsent text goes", async () => {
  const shared = await keepUnsentText("fullView");
  await show({ place: "panel" });
  await show({ place: "nowhere" });
  const stayed = outlastHandOver();
  await goBackToEditing();
  await stayed;
  expectKept(shared);

  await show({ place: "panel" });
  expectKept(shared);
  await show({ place: "nowhere" });
  const left = outlastHandOver();
  await confirmLeaving();
  await left;
  expect(useDocxEditorHostStore.getState().registry).toEqual({});
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test.each([
  {
    name: "kept",
    open: async () => await keepUnsentText("fullView"),
  },
  {
    name: "typed offline",
    open: async () => {
      const shared = await openSharedDocument("fullView");
      await editOffline(shared);
      return shared;
    },
  },
])(
  "text $name is asked about before the page takes its editor down",
  async ({ open }) => {
    const shared = await open();
    detached(shared.router.navigate({ to: "/law" }), "test.refused-navigation");
    await goBackToEditing();
    expect(shared.router.state.location.pathname).toBe("/");
    expect(shared.text()).toBe(UNSENT_TEXT);
    expect(hasUnsavedWork()).toBe(true);

    detached(shared.router.navigate({ to: "/law" }), "test.navigation");
    await confirmLeaving();
    await screen.findByText(PUBLIC_PAGE);
    expect(hasUnsavedWork()).toBe(false);
  },
);

test("closing unsent text and going on from there is one question", async () => {
  const shared = await keepUnsentText("page");
  // The page goes on before it has rendered that the document is closed.
  shared.whenClosed(() => {
    detached(shared.router.navigate({ to: "/law" }), "test.navigation");
  });
  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  await screen.findByText(PUBLIC_PAGE);
  expect(shared.timesClosed()).toBe(1);
});

test("an editor that lost the right to edit keeps its unsent text and takes no more", async () => {
  const shared = await openSharedDocument("page");
  await editOffline(shared);
  await show({ canUnlock: false });
  expectKept(shared);
  expect(shared.heldOpen.at(-1)).toBe(true);

  // Nothing can be published from here, so whoever leaves is asked.
  const stayed = shared.leave();
  await goBackToEditing();
  expect(await stayed).toBe(false);
  expectKept(shared);

  await show({ canUnlock: true });
  await waitFor(() => expect(shared.registration().editable).toBe(true));
  expect(shared.text()).toBe(UNSENT_TEXT);

  await show({ canUnlock: false });
  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test("an edit on its way over an open connection leaves with the page in silence", async () => {
  const shared = await openSharedDocument();
  server.state.network = "silent";
  shared.changeThirtyToSixty();
  expect(hasUnsavedWork()).toBe(true);
  detached(shared.router.navigate({ to: "/law" }), "test.navigation");
  await screen.findByText(PUBLIC_PAGE);
});

test("a person who may no longer edit is asked before the page takes an unconfirmed edit down", async () => {
  const shared = await openSharedDocument();
  server.state.network = "silent";
  shared.changeThirtyToSixty();
  await show({ canUnlock: false });
  expectKept(shared);

  detached(shared.router.navigate({ to: "/law" }), "test.refused-navigation");
  await goBackToEditing();
  expect(shared.router.state.location.pathname).toBe("/");
  expectKept(shared);

  detached(shared.router.navigate({ to: "/law" }), "test.navigation");
  await confirmLeaving();
  await screen.findByText(PUBLIC_PAGE);
  expect(hasUnsavedWork()).toBe(false);
});

test("a refused person keeps reading an unconfirmed edit and is asked once before it goes", async () => {
  const shared = await openSharedDocument();
  await editOffline(shared);
  server.state.joinStatus = 403;
  await returnToAnotherVersion();
  await waitFor(() => expect(server.state.joins).toBe(2));
  await waitFor(() => expect(shared.registration().editable).toBe(false));
  expectKept(shared);
  expect(shared.heldOpen.at(-1)).toBe(true);
  for (const name of [
    messages.common.downloadCopy,
    messages.folio.openCurrentVersion,
  ]) {
    expect(screen.queryByRole("button", { name }) === null).toBe(true);
  }

  const stayed = shared.leave();
  await goBackToEditing();
  expect(await stayed).toBe(false);
  expectKept(shared);

  // Leave the reader with the page so its replacement cannot keep loading
  // after the test has released the document.
  shared.whenClosed(() => {
    detached(shared.router.navigate({ to: "/law" }), "test.navigation");
  });
  const left = shared.leave();
  await confirmLeaving();
  expect(await left).toBe(true);
  await screen.findByText(PUBLIC_PAGE);
  expect(shared.timesClosed()).toBe(1);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});
