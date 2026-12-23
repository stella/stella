import { createRef, useImperativeHandle } from "react";
import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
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

import type { DocumentAnnotation } from "@/components/pdf/annotations/document-annotations-query";
import { toSafeId } from "@/lib/safe-id";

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
const { PdfSelectionActions } =
  await import("@/components/pdf/pdf-selection-actions");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider, usePDFStoreApi } = await import("@/lib/pdf/pdf-context");
const { loadPDF } = await import("@/lib/pdf/pdf-loader");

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
const openDocument = async () => {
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
      isXfa: false,
      numPages: 1,
    }),
  }));
  const opened = await loadPDF({
    buffer: new ArrayBuffer(8),
    fileId: "file",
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

test("Escape closes the question over a mark, and the next one its bar", async () => {
  // The chat beside the file and the organization's settings never answer.
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => await Promise.withResolvers<Response>().promise, {
      preconnect: () => undefined,
    }),
  );
  const pdf = await openDocument();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    documentAnnotationsOptions({
      ...DOCUMENT,
      viewer: {
        organizationId: READER.activeOrganizationId,
        userId: READER.id,
      },
    }).queryKey,
    [COMMENT],
  );
  const store = createRef<Store>();
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={READER}>
            <PDFProvider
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
                workspaceId={DOCUMENT.workspaceId}
              >
                <div {...{ [DOCUMENT_MARK_BOX_ATTRIBUTE]: COMMENT.id }} />
              </PdfSelectionActions>
            </PDFProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await act(async () => {
    store.current?.getState().setDocument(pdf);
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
