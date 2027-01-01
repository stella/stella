import { createRef, use, useImperativeHandle } from "react";
import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { DocumentAnnotation } from "@/components/pdf/annotations/document-annotations-query";
import type { PDFViewerCode } from "@/lib/pdf/pdf-errors";
import { toSafeId } from "@/lib/safe-id";
import type { HiddenTextCheck } from "@/lib/workspaces/queries/hidden-text";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { documentAnnotationsOptions } =
  await import("@/components/pdf/annotations/document-annotations-query");
const { DOCUMENT_MARK_BOX_ATTRIBUTE } =
  await import("@/components/pdf/annotations/document-mark-boxes");
const { HiddenTextContext } =
  await import("@/components/pdf/hidden-text/hidden-text-page-layer");
const { hiddenTextOptions } =
  await import("@/lib/workspaces/queries/hidden-text");
const { PdfSelectionActions } =
  await import("@/components/pdf/pdf-selection-actions");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider, usePDFStoreApi } = await import("@/lib/pdf/pdf-context");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { aiAvailableResponse } = await import("@/__fixtures__/ai-availability");
const { EMPTY_CHAT_CONTEXT } = await import("@/__fixtures__/chat-context");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const loader = await import("@/lib/pdf/pdf-loader");
const { loadPDF } = loader;
const { PDFViewport } = await import("@/lib/pdf/pdf-viewport");
const { PDFViewerError } = await import("@/lib/pdf/pdf-errors");
const retries = await import("@/components/viewer/viewer-recovery.logic");
const { pdfFileRecovery } =
  await import("@/components/viewer/document-unavailable");
const scanner = await import("@/lib/anonymize/anonymize-chat-worker-client");
const { setChatAnonymized } = await import("@/lib/chat-anonymized-store");
const { entitiesKeys } = await import("@/lib/workspaces/queries/entities");

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const READER = {
  activeOrganizationId: "org-marks",
  email: "reader@example.test",
  id: "user-1",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const DOCUMENT = {
  entityId: "0199a3c4-5b6d-7e8f-9a0b-000000001001",
  fieldId: "0199a3c4-5b6d-7e8f-9a0b-000000001002",
  workspaceId: "0199a3c4-5b6d-7e8f-9a0b-000000001003",
};
const COMMENT = {
  authorId: READER.id,
  authorImage: null,
  authorName: READER.name,
  body: "Check the delivery term.",
  color: null,
  createdAt: "2026-10-20T09:00:00.000Z",
  endOffset: 17,
  fieldId: DOCUMENT.fieldId,
  groupId: null,
  id: toSafeId<"legalReaderAnnotation">("0199a3c4-5b6d-7e8f-9a0b-000000001004"),
  kind: "comment",
  mine: true,
  pageNumber: 1,
  pageTextSha256: "page-digest",
  pdfOffsetVersion: null,
  quote: "deliver the goods",
  quotePrefix: "",
  quoteSuffix: "",
  startOffset: 0,
  style: null,
  updatedAt: "2026-10-20T09:00:00.000Z",
  versionNumber: 1,
  visibility: "private",
} satisfies DocumentAnnotation;

/** Opens a one-page file with the reader, whose drawing is not under test. */
const openDocument = async (fileId: string) => {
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
  spyOn(engine, "createReader").mockImplementation(() => () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      fingerprints: ["file"],
      getAttachments: async () => [],
      getGlyphs: async () => ({ text: "", boxes: new Float32Array() }),
      getPage: async () => page,
      encrypted: false,
      isXfa: false,
      numPages: 1,
    }),
  }));
  const opened = await loadPDF({
    buffer: new ArrayBuffer(8),
    fileId,
    pageSource: "document",
  });
  return opened.unwrap();
};

type Store = ReturnType<typeof usePDFStoreApi>;
const ExposeStore = ({ ref }: { ref: Ref<Store> }) => {
  const store = usePDFStoreApi();
  useImperativeHandle(ref, () => store, [store]);
  return null;
};

// Happy DOM has no layout engine; every element fills the same box.
beforeEach(() => {
  spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 800, 600),
  );
  spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rect = new DOMRect(20, 40, 120, 20);
    return Object.assign([rect], { item: () => rect });
  });
});

/** The pages the viewer asks to outline, by number. */
const PagesWithHiddenText = () => {
  const surface = use(HiddenTextContext);
  return (
    <output data-testid="outlined">
      {surface === null ? "none" : [...surface.findingsByPage.keys()].join(",")}
    </output>
  );
};

type OpenViewerOptions = {
  comments: DocumentAnnotation[];
  /** What the server found, or the status it refuses the request with. */
  hiddenText: HiddenTextCheck | { refusedWith: number };
  /** The file whose pages the viewer holds. */
  loadedFieldId?: string;
  notice?: PDFViewerCode;
  readyField?: string;
};

/** The viewer of one file, with what the server answered about it. */
const openViewer = async ({
  comments,
  hiddenText,
  loadedFieldId = DOCUMENT.fieldId,
  notice,
  readyField,
}: OpenViewerOptions) => {
  const withChat = readyField !== undefined || notice !== undefined;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (withChat) {
          const { pathname } = new URL(url);
          if (pathname.endsWith("/organization-settings/ai-availability")) {
            return Response.json(aiAvailableResponse());
          }
          if (pathname.endsWith("/file-thread")) {
            return Response.json({
              threadId: fileThread.threadId,
              activeTurnId: null,
              activeTurnApprovals: null,
              attachedFiles: { fileCount: 0, files: [] },
              messages: [
                {
                  id: "0199a3c4-5b6d-7e8f-9a0b-000000001010",
                  role: "user",
                  revision: 0,
                  edited: false,
                  createdAt: "2026-01-01T10:00:00Z",
                  parts: [
                    { type: "text", content: "When does the lease end?" },
                  ],
                },
              ],
              olderCursor: null,
              contextMatterIds: [],
              lastActivityAt: null,
              usedAnonymization: false,
              webSearchAvailable: false,
              webSearchEnabled: false,
              model: null,
              reasoningEffort: null,
              runTarget: { kind: "cloud", approvals: "ask" },
              runTargetSource: "available",
              context: EMPTY_CHAT_CONTEXT,
            });
          }
          if (pathname.endsWith("/queue")) {
            return Response.json({ hold: null, items: [] });
          }
          if (pathname.endsWith("/workspaces/navigation")) {
            return Response.json({
              items: [],
              nextCursor: null,
              workspaces: [],
              features: { timeBilling: false },
            });
          }
        }
        return "refusedWith" in hiddenText && url.includes("/hidden-text")
          ? new Response("{}", {
              headers: { "content-type": "application/json" },
              status: hiddenText.refusedWith,
            })
          : await Promise.withResolvers<Response>().promise;
      },
      { preconnect: () => undefined },
    ),
  );
  const pdf = await openDocument(loadedFieldId);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, staleTime: Infinity },
    },
  });
  client.setQueryData(
    documentAnnotationsOptions({
      ...DOCUMENT,
      viewer: {
        organizationId: READER.activeOrganizationId,
        userId: READER.id,
      },
    }).queryKey,
    comments,
  );
  if (!("refusedWith" in hiddenText)) {
    client.setQueryData(hiddenTextOptions(DOCUMENT).queryKey, hiddenText);
  }
  if (notice) {
    spyOn(loader, "loadPDF").mockImplementation(async ({ password }) =>
      password === "correct"
        ? Result.ok(pdf)
        : Result.err(new PDFViewerError({ code: notice, message: "PDF" })),
    );
  }
  if (withChat) {
    client.setQueryData(detailKey, detail(readyField));
  }
  const store = createRef<Store>();
  const contents = (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={READER}>
            <AIAvailabilityProvider>
              <PDFProvider
                recovery={notice ? recovery : undefined}
                fieldId={DOCUMENT.fieldId}
                fitToWidth={null}
                startPage={1}
                surface="document-pdf"
              >
                <ExposeStore ref={store} />
                <PdfSelectionActions
                  entityId={DOCUMENT.entityId}
                  file={{ buffer: new ArrayBuffer(8), fileId: "file" }}
                  fileFieldId={DOCUMENT.fieldId}
                  fileName="Contract.pdf"
                  underOverlayBar={false}
                  workspaceId={DOCUMENT.workspaceId}
                >
                  <div {...{ [DOCUMENT_MARK_BOX_ATTRIBUTE]: COMMENT.id }} />
                  {notice ? (
                    <PDFViewport
                      fileId={DOCUMENT.fieldId}
                      buffer={new ArrayBuffer(8)}
                      pageSource="document"
                      renderPage={() => null}
                    />
                  ) : (
                    <PagesWithHiddenText />
                  )}
                </PdfSelectionActions>
              </PDFProvider>
            </AIAvailabilityProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = withChat
    ? render(
        <RouterProvider
          router={createRouter({
            routeTree: createRootRoute({ component: () => contents }),
            history: createMemoryHistory({ initialEntries: ["/"] }),
          })}
        />,
      )
    : render(contents);
  if (!notice && withChat) {
    await waitFor(() => expect(store.current).toBeTruthy());
  }
  await act(async () => {
    if (!notice) {
      store.current?.getState().setDocument(pdf);
    }
  });
  return { client, store, view };
};

test("Escape closes the question over a mark, and the next one its bar", async () => {
  const { client, view } = await openViewer({
    comments: [COMMENT],
    hiddenText: { status: "none_found" },
  });
  const mark = view.container.querySelector(`[${DOCUMENT_MARK_BOX_ATTRIBUTE}]`);
  if (mark === null) {
    throw new TypeError("The mark is not drawn");
  }
  await act(async () => {
    fireEvent.pointerUp(mark, { button: 0, clientX: 0, clientY: 0 });
  });
  const remove = async () =>
    await view.findByRole("button", { name: messages.common.delete });
  fireEvent.click(await remove());
  const question = await view.findByRole("alertdialog");
  expect(
    within(question).getByRole("button", {
      name: messages.common.deleteComment,
    }),
  ).toBeTruthy();

  fireEvent.keyDown(document.body, { key: "Escape" });
  await waitFor(() =>
    expect(view.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(await remove()).toBeTruthy();

  fireEvent.keyDown(document.body, { key: "Escape" });
  await waitFor(() =>
    expect(
      view.queryByRole("button", { name: messages.common.delete }) === null,
    ).toBe(true),
  );
  client.clear();
});

const FINDING = {
  pageNumber: 1,
  text: "Liability is <b>unlimited</b>",
  reason: "noContrast",
  box: { left: 72, top: 72, width: 120, height: 12 },
} as const;

const HIDDEN = {
  status: "found",
  findings: {
    hiddenTotal: 1,
    hidden: [FINDING],
    hidingPages: [1],
  },
} satisfies HiddenTextCheck;

test("a page that hides text says so, and shows the text only when asked", async () => {
  const { client, store, view } = await openViewer({
    comments: [],
    hiddenText: HIDDEN,
  });
  const words = messages.workspaces.pdf.hiddenText;
  expect(view.getByText(words.onPage.replace("{page}", "1"))).toBeTruthy();
  expect(view.queryByText(FINDING.text)).toBeNull();
  expect(view.getByTestId("outlined").textContent).toBe("none");

  fireEvent.click(
    view.getByRole("button", { name: messages.fileDetail.showText }),
  );
  // The file's words stay words: no markup in them takes effect.
  expect(view.getByText("Liability is <b>unlimited</b>")).toBeTruthy();
  expect(view.getByText(words.reasons.noContrast)).toBeTruthy();
  expect(view.getByTestId("outlined").textContent).toBe("1");

  fireEvent.click(view.getByRole("button", { name: "Page 1" }));
  expect(store.current?.getState().scrollTo?.target).toEqual({
    kind: "displayedBox",
    box: FINDING.box,
  });

  fireEvent.click(view.getByRole("button", { name: words.hide }));
  expect(view.getByTestId("outlined").textContent).toBe("none");
  client.clear();
});

test("a finding waits until the viewer holds the file it is about", async () => {
  const { client, store, view } = await openViewer({
    comments: [],
    hiddenText: HIDDEN,
    loadedFieldId: "previous-version",
  });
  const show = { name: messages.fileDetail.showText };
  expect(view.queryByRole("button", show)).toBeNull();

  const pdf = await openDocument(DOCUMENT.fieldId);
  await act(async () => {
    store.current?.getState().setDocument(pdf);
  });
  expect(view.getByRole("button", show)).toBeTruthy();
  client.clear();
});

test.each([404, 500])(
  "a server that answers %d leaves the file as one without a finding",
  async (refusedWith) => {
    const clean = await openViewer({
      comments: [],
      hiddenText: { status: "none_found" },
    });
    const cleanText = clean.view.container.textContent;
    clean.client.clear();
    clean.view.unmount();

    const { client, view } = await openViewer({
      comments: [],
      hiddenText: { refusedWith },
    });
    await waitFor(() => {
      expect(
        client.getQueryState(hiddenTextOptions(DOCUMENT).queryKey)?.status,
      ).toBe("error");
    });
    expect(view.container.textContent).toBe(cleanText);
    client.clear();
  },
);

test("a file without a finding has no line above it", async () => {
  for (const hiddenText of [
    { status: "none" },
    { status: "none_found" },
    { status: "not_pdf" },
    { status: "not_checked", reason: "encrypted" },
  ] as const satisfies HiddenTextCheck[]) {
    const { client, view } = await openViewer({ comments: [], hiddenText });
    expect(
      view.queryByRole("button", {
        name: messages.fileDetail.showText,
      }),
    ).toBeNull();
    client.clear();
    await act(async () => cleanup());
  }
});

const recovery = pdfFileRecovery({ ...DOCUMENT, fileName: "Contract.pdf" });
const fileThread = {
  scope: "workspace",
  workspaceId: DOCUMENT.workspaceId,
  threadId: toSafeId<"chatThread">("0199a3c4-5b6d-7e8f-9a0b-000000001009"),
} as const;
const detailKey = entitiesKeys.detail(DOCUMENT.workspaceId, DOCUMENT.entityId);
const detail = (fieldId?: string) => ({
  fields: [],
  fileText: fieldId ? { fieldId, status: "ready" } : null,
});
const withNotice = async (
  notice: PDFViewerCode,
  readyField = DOCUMENT.fieldId,
) =>
  await openViewer({
    comments: [],
    hiddenText: { status: "none_found" },
    notice,
    readyField,
  });
const chatRoot = (root: HTMLElement) =>
  root.querySelector('[data-file-viewer-ai="true"]');

test("browser without PDF display, readable text, the file chat is there", async () => {
  const { view } = await withNotice("BROWSER_UNSUPPORTED");
  await view.findByText(messages.browserUpdate.pdfTitle);
  expect(
    view.getByRole("button", { name: messages.common.download }),
  ).toBeTruthy();
  await waitFor(() => expect(chatRoot(view.container)).toBeTruthy());
  expect(await view.findByRole("textbox")).toBeTruthy();
  expect(
    await view.findByText(messages.chat.sourcePlaceholderAction),
  ).toBeTruthy();
  expect(
    view.queryByText(messages.chat.editableFilePlaceholderAction),
  ).toBeNull();
});
test("browser without PDF display ignores text from a different version", async () => {
  const { view } = await withNotice("BROWSER_UNSUPPORTED", "older");
  await view.findByText(messages.browserUpdate.pdfTitle);
  expect(chatRoot(view.container)).toBeNull();
  expect(
    view.getByRole("button", { name: messages.common.download }),
  ).toBeTruthy();
});

const partialDetail = {
  fields: [],
  fileText: { fieldId: DOCUMENT.fieldId, status: "partial", unreadPages: [2] },
};

test("an open PDF announces partial text once only for this anonymized chat and this file", async () => {
  spyOn(scanner, "anonymizeChatTextInWorker").mockResolvedValue({
    listed: [],
    pairs: [],
    redactedText: "",
    entityCount: 0,
    redactionMap: new Map(),
  });
  const { view, client, store } = await openViewer({
    comments: [],
    hiddenText: { status: "none_found" },
    readyField: DOCUMENT.fieldId,
  });
  const line = messages.fileDetail.displayTextPartial;
  await view.findByText(messages.chat.sourcePlaceholderAction);
  await act(async () => setChatAnonymized(fileThread, false));
  try {
    await act(async () => {
      client.setQueryData(detailKey, partialDetail);
    });
    expect(view.queryByText(line)).toBeNull();
    await act(async () => setChatAnonymized(fileThread, true));
    const status = await view.findByText(line);
    expect(status.getAttribute("role")).toBe("status");
    expect(view.getAllByText(line)).toHaveLength(1);
    await act(async () => setChatAnonymized(fileThread, false));
    expect(view.queryByText(line)).toBeNull();
    await act(async () => {
      client.setQueryData(detailKey, detail(DOCUMENT.fieldId));
    });
    await act(async () => setChatAnonymized(fileThread, true));
    expect(view.queryByText(line)).toBeNull();
    await act(async () => {
      client.setQueryData(detailKey, partialDetail);
    });
    await view.findByText(line);
    const other = await openDocument("another-file");
    await act(async () => {
      store.current?.getState().setDocument(other);
    });
    expect(view.queryByText(line)).toBeNull();
  } finally {
    await act(async () => setChatAnonymized(fileThread, false));
  }
});

const openPartialNotice = async () => {
  const { OpenPdfTextNotice } =
    await import("@/components/ai-suggestions/open-pdf-text-notice");
  const next = {
    entityId: "0199a3c4-5b6d-7e8f-9a0b-000000001011",
    fieldId: "0199a3c4-5b6d-7e8f-9a0b-000000001012",
    workspaceId: DOCUMENT.workspaceId,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(detailKey, partialDetail);
  client.setQueryData(
    entitiesKeys.detail(next.workspaceId, next.entityId),
    detail(next.fieldId),
  );
  const store = createRef<Store>();
  const chat = (file: typeof DOCUMENT) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <PDFProvider
          fieldId={file.fieldId}
          fitToWidth={null}
          startPage={1}
          surface="document-pdf"
        >
          <ExposeStore ref={store} />
          <OpenPdfTextNotice
            anonymized
            workspaceId={file.workspaceId}
            file={{ entityId: file.entityId, fileFieldId: file.fieldId }}
          />
        </PDFProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(chat(DOCUMENT));
  const first = await openDocument(DOCUMENT.fieldId);
  await act(async () => {
    store.current?.getState().setDocument(first);
  });
  const line = messages.fileDetail.displayTextPartial;
  expect(await view.findByText(line)).toBeTruthy();
  return { view, client, chat, line, next, store };
};

test("a failed background refetch keeps the partial text notice for the open PDF", async () => {
  const { view, client, chat, line } = await openPartialNotice();
  await act(async () => {
    expect(
      await rejectionOf(
        client.query({
          queryKey: detailKey,
          queryFn: async () => {
            throw new Error("Background refresh failed");
          },
          staleTime: 0,
          retry: false,
        }),
      ),
    ).toEqual(new Error("Background refresh failed"));
  });
  expect(client.getQueryState(detailKey)?.status).toBe("error");
  view.rerender(chat(DOCUMENT));
  expect(view.getByRole("status").textContent).toBe(line);
});

test("switching from a partial PDF to another file clears the notice in an anonymized chat", async () => {
  const { view, chat, line, next, store } = await openPartialNotice();
  const second = await openDocument(next.fieldId);
  view.rerender(chat(next));
  await act(async () => {
    store.current?.getState().setDocument(second);
  });
  expect(view.queryByText(line)).toBeNull();
  expect(view.getByRole("status").textContent).toBe("");
});

const checkPartialChat = async (code: PDFViewerCode) => {
  // Run every automatic attempt without waiting for the production backoff.
  const delays = retries.VIEWER_RETRY_DELAYS_MS.map(() => 0);
  spyOn(retries, "viewerRetryDelayMs").mockImplementation((attempt) =>
    delays.at(attempt),
  );
  const { view, client } = await withNotice(code, "older");
  await view.findByRole("button", { name: messages.common.download });
  if (code === "LOAD_FAILED") {
    expect(loader.loadPDF).toHaveBeenCalledTimes(1 + delays.length);
  }
  const line = messages.fileDetail.displayTextPartial;
  expect(chatRoot(view.container)).toBeNull();
  await act(async () => {
    client.setQueryData(detailKey, partialDetail);
  });
  expect(await view.findByText(line)).toBeTruthy();
  const composer = await view.findByRole("textbox");
  expect(
    view.getByRole("button", { name: messages.common.download }),
  ).toBeTruthy();
  await act(async () => {
    client.setQueryData(detailKey, detail(DOCUMENT.fieldId));
  });
  await waitFor(() => expect(view.queryByText(line) === null).toBe(true));
  expect(view.getByRole("textbox")).toBe(composer);
};
test("load failure offers chat for partial text and keeps it when reading finishes", async () =>
  await checkPartialChat("LOAD_FAILED"));
test("unsupported browser keeps partial chat when reading finishes", async () =>
  await checkPartialChat("BROWSER_UNSUPPORTED"));
test("a PDF without renderable pages keeps partial chat when reading finishes", async () =>
  await checkPartialChat("NO_RENDERABLE_PAGES"));

test("PASSWORD_REQUIRED keeps the partly typed password when file chat appears and retains the same chat after unlock", async () => {
  const { view, client, store } = await withNotice(
    "PASSWORD_REQUIRED",
    "older",
  );
  const label = messages.workspaces.pdf.passwordLabel;
  const input = await view.findByLabelText(label);
  fireEvent.change(input, { target: { value: "corr" } });
  expect(chatRoot(view.container)).toBeNull();
  await act(async () => {
    client.setQueryData(detailKey, detail(DOCUMENT.fieldId));
  });
  await waitFor(() => expect(chatRoot(view.container)).toBeTruthy());
  const chat = await view.findByRole("textbox");
  const previous = await waitFor(() => {
    const open = view.queryByRole("button", { name: messages.chat.aiThread });
    if (open) {
      fireEvent.click(open);
    }
    return view.getByText("When does the lease end?");
  });
  expect(view.getByDisplayValue("corr")).toBe(input);
  fireEvent.change(input, { target: { value: "correct" } });
  fireEvent.click(
    view.getByRole("button", { name: messages.workspaces.pdf.unlock }),
  );
  await waitFor(() => expect(store.current?.getState().document).toBeTruthy());
  expect(view.queryByLabelText(label)).toBeNull();
  expect(view.getByRole("textbox")).toBe(chat);
  expect(view.getByText("When does the lease end?")).toBe(previous);
});
test("INCORRECT_PASSWORD keeps the prompt, original download and chat about readable text", async () => {
  const { view } = await withNotice("INCORRECT_PASSWORD");
  await view.findByText(messages.workspaces.pdf.incorrectPassword);
  expect(await view.findByRole("textbox")).toBeTruthy();
  expect(
    view.getByRole("button", { name: messages.common.download }),
  ).toBeTruthy();
  await waitFor(() => expect(chatRoot(view.container)).toBeTruthy());
});

const retryPanel = async (code: "LOAD_FAILED" | "NO_RENDERABLE_PAGES") => {
  const error = new PDFViewerError({ code, message: "Unavailable" });
  const client = new QueryClient();
  client.setQueryData(detailKey, detail());
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        {recovery.renderFailure(error, () => undefined)}
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(
    view.getByRole("button", { name: messages.common.download }),
  ).toBeTruthy();
  expect(
    await view.findByRole("button", { name: messages.common.tryAgain }),
  ).toBeTruthy();
  expect(chatRoot(view.container)).toBeNull();
};
test("LOAD_FAILED offers download and retry at the file boundary", async () =>
  await retryPanel("LOAD_FAILED"));
test("NO_RENDERABLE_PAGES offers download and retry at the file boundary", async () =>
  await retryPanel("NO_RENDERABLE_PAGES"));
test("CANCELLED does not offer a file or a chat for a cancelled load", () => {
  const view = render(
    <div>
      {recovery.renderFailure(
        new PDFViewerError({ code: "CANCELLED", message: "Cancelled" }),
        () => undefined,
      )}
    </div>,
  );
  expect(view.queryByRole("button")).toBeNull();
  expect(chatRoot(view.container)).toBeNull();
});
