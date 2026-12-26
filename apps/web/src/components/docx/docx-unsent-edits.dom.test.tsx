/**
 * Edits a shared document has not sent yet, through the editor a matter shows:
 * only the socket and the API are stood in for.
 */
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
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

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { createDocx, FolioDocxReviewer } =
  await import("@stll/folio-core/server");
const { createEmptyDocument } = await import("@stll/folio-react");
const { ToastProvider } = await import("@stll/ui/toast");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createBrowserHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { aiAvailableResponse } = await import("@/__fixtures__/ai-availability");
const { activeDocxKey, useActiveDocxStore } =
  await import("@/components/ai-suggestions/active-docx-store");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { fileChatThreadOptions } = await import("@/features/chat/queries");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { APIError } = await import("@/lib/errors/api");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DocxBrowserEditor } = await import("./docx-browser-editor");
await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
const messages = await loadLocaleMessages("en");

const originalFetch = globalThis.fetch;
let closeHistory = () => {};

afterEach(async () => {
  mock.restore();
  await act(async () => cleanup());
  __resetChatRequestStateForTests();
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
/** The provider waits a second or more before it connects again. */
const RECONNECT = { timeout: 8000 };
const TEST_TIMEOUT_MS = 40_000;

const docxOf = async (initialText: string) =>
  await createDocx(createEmptyDocument({ initialText }));

const textOf = async (docx: Blob) => {
  const reviewer = await FolioDocxReviewer.fromBuffer(await docx.arrayBuffer());
  return JSON.stringify(reviewer.getContent());
};

/** The document as a matter shows it, shared and in sync. */
const openSharedDocument = async () => {
  const stored = await docxOf(SHARED_TEXT);
  const storedFile = { reads: 0, status: 200 };
  await server.open(stored);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const answer = server.answer(request);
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
      threadExists: false,
      threadId: toChatThreadId("019a0000-0000-7000-8000-0000000000d1"),
    },
  );
  const hostActionsRef: { current: DocxBrowserEditorActions | null } = {
    current: null,
  };
  const heldOpen: boolean[] = [];
  let closed = 0;
  window.history.replaceState(null, "", "/");
  // The browser asks before the tab closes only over its own history.
  const history = createBrowserHistory();
  closeHistory = () => history.destroy();
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <QueryClientProvider client={queryClient}>
          <AuthenticatedUserProvider user={USER}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <AIAvailabilityProvider>
                  <DocxBrowserEditor
                    canUnlock
                    entityId={ENTITY_ID}
                    fieldId={FIELD_ID}
                    hostActionsRef={hostActionsRef}
                    isEditing
                    onClose={() => {
                      closed += 1;
                    }}
                    onUnlockedChange={(isHeld) => {
                      heldOpen.push(isHeld);
                    }}
                    propertyId={PROPERTY_ID}
                    surface="inspector"
                    workspaceId={WORKSPACE_ID}
                  />
                </AIAvailabilityProvider>
                <ToastProvider closeLabel={messages.common.close} />
              </FormattingProvider>
            </IntlProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      ),
    }),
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
  server.state.network = "online";
};

const keptNotice = async (text: string) =>
  // real-time: the provider connects again on its own delay
  await screen.findByText(text, {}, RECONNECT);

const openCurrentVersion = () =>
  fireEvent.click(
    screen.getByRole("button", { name: messages.folio.openCurrentVersion }),
  );
const downloadCopy = () =>
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.downloadCopy }),
  );

const expectKept = (shared: SharedDocument) => {
  expect(shared.text()).toBe(UNSENT_TEXT);
  expect(shared.registration().editable).toBe(false);
  expect(shared.editor().getReadOnlyReason()).not.toBeNull();
  expect(hasUnsavedWork()).toBe(true);
};

const expectCurrentVersion = async (shared: SharedDocument) => {
  // real-time: the provider connects again on its own delay
  await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT), RECONNECT);
  await waitFor(() => expect(shared.registration().editable).toBe(true));
  expect(hasUnsavedWork()).toBe(false);
};

// timeout: the provider waits a second or more before it connects again.
test(
  "unsent text stays on screen, read-only, until the current version is asked for",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    await returnToAnotherVersion();
    // real-time: the provider connects again on its own delay
    await waitFor(() => expect(server.state.joins).toBe(2), RECONNECT);
    await waitFor(() => expect(shared.registration().editable).toBe(false));
    expectKept(shared);
    screen.getByText(messages.folio.unsentNewerVersion);

    openCurrentVersion();
    await expectCurrentVersion(shared);
    expect(screen.queryByText(messages.folio.unsentNewerVersion)).toBeNull();
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "the copy holds the text that was never sent",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    await returnToAnotherVersion();
    await keptNotice(messages.folio.unsentNewerVersion);
    const copies: Blob[] = [];
    spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      copies.push(
        blob instanceof Blob ? blob : panic("The copy is not a file"),
      );
      return "blob:copy";
    });

    downloadCopy();
    await waitFor(() => expect(copies).toHaveLength(1));
    const blob = copies.at(0) ?? panic("Nothing was downloaded");
    expect(blob.type).toBe(DOCX_MIME_TYPE);
    const copy = await textOf(blob);
    expect(copy).toContain(UNSENT_TEXT);
    expect(copy).not.toContain(SHARED_TEXT);
    expectKept(shared);
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "a copy that cannot be written says so and leaves the text on screen",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    await returnToAnotherVersion();
    await keptNotice(messages.folio.unsentNewerVersion);
    const save = spyOn(shared.editor(), "save").mockResolvedValue(null);

    downloadCopy();
    await screen.findByText(messages.folio.downloadCopyFailedTitle);
    expect(save).toHaveBeenCalledTimes(1);
    expectKept(shared);
    screen.getByText(messages.folio.unsentNewerVersion);
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "a current version that cannot be joined leaves the text on screen",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    await returnToAnotherVersion();
    await keptNotice(messages.folio.unsentNewerVersion);

    server.state.joinStatus = 403;
    openCurrentVersion();
    await screen.findByText(messages.errors.api.forbidden);
    expectKept(shared);

    server.state.joinStatus = 200;
    openCurrentVersion();
    await expectCurrentVersion(shared);
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "a current version this person was asked to seed opens without waiting for it",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    server.state.seed = "wanted";
    await returnToAnotherVersion();
    await keptNotice(messages.folio.unsentNewerVersion);
    expect(server.state.joins).toBe(2);

    openCurrentVersion();
    await waitFor(() => expect(shared.text()).toBe(CURRENT_TEXT));
    expect(server.state.joins).toBe(3);
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "a new version opens at once when every edit was confirmed",
  async () => {
    const shared = await openSharedDocument();
    shared.changeThirtyToSixty();
    await waitFor(() => expect(hasUnsavedWork()).toBe(false));
    await goOffline();
    await returnToAnotherVersion();
    await expectCurrentVersion(shared);
    expect(screen.queryByText(messages.folio.unsentNewerVersion)).toBeNull();
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "an unreadable journal stops the editing and keeps the text",
  async () => {
    const shared = await openSharedDocument();
    await act(async () => server.writeUnreadableJournalEntry());
    await screen.findByText(messages.folio.unsentStopped);
    expect(shared.text()).toBe(SHARED_TEXT);
    expect(shared.registration().editable).toBe(false);
    screen.getByRole("button", { name: messages.common.downloadCopy });
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "an unreadable journal keeps an edit that was not confirmed before it",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    server.writeUnreadableJournalEntry();
    server.state.network = "online";
    await keptNotice(messages.folio.unsentStopped);
    expectKept(shared);
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "whoever leaves text that was never sent is asked first",
  async () => {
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
    fireEvent.click(
      await screen.findByRole("button", {
        name: messages.common.goBackToEditing,
      }),
    );
    expect(await stayed).toBe(false);
    expectKept(shared);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );

    const left = shared.leave();
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.confirm }),
    );
    expect(await left).toBe(true);
    expect(shared.timesClosed()).toBe(1);
    await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  },
  TEST_TIMEOUT_MS,
);

// timeout: the provider waits a second or more before it connects again.
test(
  "a stored file that cannot be read again leaves the open document alone",
  async () => {
    const shared = await openSharedDocument();
    await editOffline(shared);
    await shared.refuseStoredFile();
    expect(shared.text()).toBe(UNSENT_TEXT);
    expect(shared.registration().editable).toBe(true);
    expect(hasUnsavedWork()).toBe(true);
  },
  TEST_TIMEOUT_MS,
);
