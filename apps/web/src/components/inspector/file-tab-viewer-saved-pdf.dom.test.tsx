import { useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxBrowserEditorActions } from "@/components/docx/use-docx-browser-editor-actions";
import type { FileTab } from "@/components/inspector/file-tab";
import type {
  ContentPreview,
  EditReply,
  EditRequest,
} from "@/lib/pdf/page-editor/content-edit";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { createAppQueryClient } = await import("@/lib/react-query");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider } = await import("@/lib/pdf/pdf-context");
const { getFileTabDisplayState } =
  await import("@/components/inspector/file-tab-panel.logic");
const { FileTabViewer } =
  await import("@/components/inspector/file-tab-viewer");
const { useInlinePdfTabs } =
  await import("@/components/inspector/inline-pdf-tabs");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useDocxEditorBindings } =
  await import("@/components/inspector/use-docx-editor-bindings");
const { useEmailAttachmentSelection } =
  await import("@/components/inspector/use-email-attachment-selection");
const { useFileTabEntity } =
  await import("@/components/inspector/use-file-tab-entity");
const { useMarkdownFileDraft } =
  await import("@/components/inspector/use-markdown-file-draft");

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORKSPACE = id(1);
const ENTITY = id(2);
const PROPERTY = id(3);
const OPENED = { fieldId: id(4), versionId: id(5) };
const SAVED = { fieldId: id(14), versionId: id(15) };
const FILE_NAME = "Lease.pdf";
const LINE = "Rent 100";
const ORIGINAL_BYTE = 1;
const EDITED_BYTE = 2;
/** A file the PDF engine cannot open. */
const UNREADABLE_BYTE = 3;
const SECOND_EDIT_BYTE = 4;

const PREVIEW = {
  page: 1,
  count: 1,
  width: 800,
  height: 600,
  images: [],
  lines: [{ text: LINE, bounds: [0, 0, 800, 600], angle: 0 }],
} satisfies ContentPreview;

/** What the next edits write, in order. */
const edits: number[] = [];

const replyTo = ({ command }: EditRequest): EditReply => {
  switch (command.type) {
    case "inspect":
      return { type: "ready", preview: PREVIEW };
    case "read":
      return {
        type: "line",
        angle: 0,
        bounds: [0, 0, 800, 600],
        run: {
          text: LINE,
          size: 12,
          font: "Helvetica",
          bold: false,
          italic: false,
        },
      };
    case "replace":
      return {
        type: "changed",
        bytes: Uint8Array.of(edits.shift() ?? panic("No edit was expected")),
        preview: PREVIEW,
      };
    case "unsignedCopy":
    case "text":
    case "shape":
    case "image":
    case "move":
    case "replaceImage":
      return { type: "failed" };
    default:
      command satisfies never;
      return panic("Unhandled editing command");
  }
};

/** Answers as the editing worker does, without its PDF engine. */
class EditingWorker extends EventTarget {
  postMessage(request: EditRequest) {
    queueMicrotask(() => {
      this.dispatchEvent(
        new MessageEvent("message", { data: replyTo(request) }),
      );
    });
  }

  terminate() {
    // Holds nothing to release.
  }
}
const originalWorker = globalThis.Worker;

beforeEach(() => {
  Object.assign(globalThis, { Worker: EditingWorker });
  // Happy DOM has no layout engine; every element fills the same box.
  spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 800, 600),
  );
});
afterEach(async () => {
  await act(async () => {
    stellaToast.dismiss();
    cleanup();
  });
  edits.length = 0;
  useInlinePdfTabs.setState({}, true);
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
  Object.assign(globalThis, { Worker: originalWorker });
  mock.restore();
});
afterAll(async () => await unregisterDomEnvironment());

const noop = () => undefined;

const Viewer = ({
  onViewerError,
  tab,
}: {
  onViewerError: (error: unknown) => void;
  tab: FileTab;
}) => {
  const docxActionsRef = useRef(new Map<string, DocxBrowserEditorActions>());
  const [scaleOffsets] = useState(() => new Map<string, number>());
  const display = getFileTabDisplayState({
    activeId: tab.id,
    minimized: false,
    scaleOffsets,
    tab,
  });
  const savedFieldId = useInlinePdfTabs(
    (state) => state[tab.id]?.receipt?.fieldId,
  );
  const entity = useFileTabEntity({
    canUpdateEntity: true,
    desktopEditFileType: display.desktopEditFileType,
    isActive: true,
    isEmailViewerActive: false,
    isPdfDisplay: display.isPdfDisplay,
    minimized: false,
    needsConversionStatus: display.needsConversionStatus,
    needsPropertyResolution: display.needsPropertyResolution,
    tab: savedFieldId ? { ...tab, id: savedFieldId } : tab,
  });
  return (
    <FileTabViewer
      canUpdateEntity
      closeAll={noop}
      desktopEditTarget={null}
      display={display}
      docxEditor={useDocxEditorBindings({
        docxActionsRef,
        onError: onViewerError,
        setDocxCompatibilityByTab: noop,
        setDocxPositionByTab: noop,
        setEditingDocxTabId: noop,
        setScaleOffsets: noop,
        tabId: tab.id,
      })}
      docxInitialPosition={undefined}
      emailAttachments={useEmailAttachmentSelection({
        handleResetZoom: noop,
        handleZoom: noop,
        isActive: true,
        scaleOffsets,
        tab,
      })}
      entity={entity}
      handleResetZoom={noop}
      handleWheelZoom={noop}
      handleZoom={noop}
      isEditingNativeDocx={false}
      isZoomOverlayVisible={false}
      markdown={useMarkdownFileDraft({
        filePropertyId: PROPERTY,
        isMarkdownDisplay: false,
        tab,
      })}
      onPdfColorModeChange={noop}
      onViewerError={onViewerError}
      pdfColorMode="system"
      peekPdfViewId={id(7)}
      tab={tab}
    />
  );
};

/** The open tab as the panel mounts it: afresh for each `renderId`. */
const Panel = ({
  onViewerError,
}: {
  onViewerError: (error: unknown) => void;
}) => {
  const tab = useInspectorTabsStore((state) => state.tabs.at(0));
  if (tab?.type !== "pdf") {
    return panic("Expected the file's tab");
  }
  return (
    <PDFProvider
      fieldId={tab.id}
      fitToWidth={null}
      key={tab.renderId}
      startPage={1}
      surface="inspector-pdf"
    >
      <Viewer onViewerError={onViewerError} tab={tab} />
    </PDFProvider>
  );
};

const openTab = () => {
  const stored: number[][] = [];
  /** The field each editing session was opened on. */
  const editedFields: unknown[] = [];
  let published = false;
  const answer = async (url: URL, init: RequestInit | undefined) => {
    const { hostname, pathname } = url;
    if (hostname === "storage.example.test") {
      return new Response(
        Uint8Array.of(pathname === "/saved" ? EDITED_BYTE : ORIGINAL_BYTE),
      );
    }
    const opened = [OPENED, SAVED].find(({ fieldId }) =>
      pathname.endsWith(`/url/${fieldId}`),
    );
    if (opened) {
      return Response.json({
        kind: "file",
        fileId: id(9),
        fileName: FILE_NAME,
        mimeType: PDF_MIME_TYPE,
        originalMimeType: PDF_MIME_TYPE,
        presignedUrl: `https://storage.example.test/${opened === SAVED ? "saved" : "opened"}`,
        unscannedContent: [],
      });
    }
    if (pathname.endsWith("/open")) {
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      editedFields.push(
        typeof body === "object" && body !== null && "shownFieldId" in body
          ? body.shownFieldId
          : undefined,
      );
      return Response.json({
        sessionId: id(10),
        sessionToken: "first",
        fileType: "pdf",
        fileName: FILE_NAME,
        resumedFromCheckpoint: false,
      });
    }
    if (pathname.endsWith("/events")) {
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith("/checkpoint")) {
      const file = init?.body instanceof FormData && init.body.get("file");
      if (file instanceof Blob) {
        stored.push([...new Uint8Array(await file.arrayBuffer())]);
      }
      return Response.json({ rotatedSessionToken: "next" });
    }
    if (pathname.endsWith("/finalize")) {
      published = true;
      return Response.json({ outcome: "finalized", ...SAVED });
    }
    const current = published ? SAVED : OPENED;
    const fields = [
      {
        id: current.fieldId,
        propertyId: PROPERTY,
        content: {
          type: "file",
          version: 1,
          id: id(16),
          fileName: FILE_NAME,
          mimeType: PDF_MIME_TYPE,
          sizeBytes: 1,
          sha256Hex: "",
          encrypted: false,
          pdfFileId: null,
        },
      },
    ];
    if (pathname.endsWith(`/versions/${SAVED.versionId}`)) {
      return Response.json({ fields });
    }
    if (pathname.endsWith(`/entity/${ENTITY}`)) {
      return Response.json({
        hasUnsavedCopies: false,
        entityId: ENTITY,
        kind: "document",
        name: FILE_NAME,
        currentVersionId: current.versionId,
        currentVersionNumber: 1,
        currentVersionCreatedAt: "2026-01-01T00:00:00.000Z",
        currentVersionReference: null,
        extractionFileFieldId: null,
        emailFilingRefusal: null,
        fields,
      });
    }
    return await Promise.withResolvers<Response>().promise;
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        await answer(
          new URL(input instanceof Request ? input.url : String(input)),
          init,
        ),
      { preconnect: () => undefined },
    ),
  );

  /** The bytes of each document the pages were drawn from. */
  const drawn: number[] = [];
  const page = {
    canMask: async () => true,
    caret: async () => 0,
    destroyed: false,
    getViewport: ({ scale }: { scale: number }) => ({
      convertToPdfPoint: (x: number, y: number): [number, number] => [x, y],
      convertToViewportPoint: (x: number, y: number): [number, number] => [
        x,
        y,
      ],
      height: 600 * scale,
      rotation: 0,
      scale,
      width: 800 * scale,
    }),
    lines: async () => [],
    pageNumber: 1,
    render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
    rotate: 0,
  };
  spyOn(engine, "createReader").mockImplementation(() => ({ data }) => {
    const byte = new Uint8Array(data).at(0) ?? 0;
    drawn.push(byte);
    return {
      destroy: async () => {},
      promise:
        byte === UNREADABLE_BYTE
          ? Promise.reject(new TypeError("The file cannot be opened"))
          : Promise.resolve({
              fingerprints: ["file"],
              getAttachments: async () => [],
              getGlyphs: async () => ({ text: "", boxes: new Float32Array() }),
              getPage: async () => page,
              encrypted: false,
              isXfa: false,
              numPages: 1,
            }),
    };
  });

  const client = createAppQueryClient();
  client.setDefaultOptions({
    queries: { ...client.getDefaultOptions().queries, retryDelay: 0 },
  });
  useInspectorTabsStore.getState().openFile({
    id: OPENED.fieldId,
    entityId: ENTITY,
    fileName: FILE_NAME,
    label: FILE_NAME,
    mimeType: PDF_MIME_TYPE,
    pdfFileId: null,
    propertyId: PROPERTY,
    workspaceId: WORKSPACE,
  });
  const onViewerError = mock((_error: unknown) => {});
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <Panel onViewerError={onViewerError} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: id(20),
              id: id(21),
              email: "editor@example.test",
              image: null,
              name: "Editor",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <ToastProvider closeLabel={messages.common.close}>
              <RouterProvider router={router} />
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  const textBox = () => view.container.querySelector("textarea");
  const tabId = () => useInspectorTabsStore.getState().tabs.at(0)?.id;
  const editor = () =>
    useInlinePdfTabs.getState()[tabId() ?? ""]?.editorRef.current ??
    panic("Nothing was edited in this tab");
  return {
    drawn,
    editedFields,
    onViewerError,
    stored,
    tabId,
    view,
    /** Changes the line; the page is then drawn from `byte`. */
    edit: async (byte: number) => {
      edits.push(byte);
      const before = drawn.length;
      const text = await waitFor(
        () =>
          view.container.querySelector("[data-pdf-content]") ??
          panic("The page is not drawn yet"),
      );
      fireEvent.pointerUp(text, { button: 0, isPrimary: true });
      await waitFor(() => expect(textBox()?.value).toBe(LINE));
      fireEvent.change(textBox() ?? panic("No line is open"), {
        target: { value: `Rent ${String(byte)}` },
      });
      fireEvent.keyDown(textBox() ?? panic("No line is open"), {
        key: "Enter",
      });
      await waitFor(() => expect(drawn.slice(before)).toContain(byte));
    },
    save: async () =>
      await act(async () => expect(await editor().flush()).toBe(true)),
    downloadedField: async () => await editor().downloadField(),
  };
};

test("a viewer that fails before any save keeps its file and says so", async () => {
  const file = openTab();

  await file.edit(UNREADABLE_BYTE);

  await file.view.findByText(messages.common.tryAgain);
  expect(file.tabId()).toBe(OPENED.fieldId);
  expect(file.onViewerError).toHaveBeenCalledTimes(1);
});

test("a viewer that fails after a save opens the saved file", async () => {
  const file = openTab();
  await file.edit(EDITED_BYTE);
  await file.save();
  expect(file.tabId()).toBe(OPENED.fieldId);

  await file.edit(UNREADABLE_BYTE);

  await waitFor(() => expect(file.tabId()).toBe(SAVED.fieldId));
  await waitFor(() => expect(file.drawn.at(-1)).toBe(EDITED_BYTE));
  expect(file.onViewerError).toHaveBeenCalledTimes(1);
  expect(file.view.queryByText(messages.common.tryAgain)).toBeNull();

  await file.edit(SECOND_EDIT_BYTE);
  await file.save();
  expect(file.editedFields).toEqual([OPENED.fieldId, SAVED.fieldId]);
  expect(file.stored).toEqual([[EDITED_BYTE], [SECOND_EDIT_BYTE]]);
  expect(await file.downloadedField()).toBe(SAVED.fieldId);
});
