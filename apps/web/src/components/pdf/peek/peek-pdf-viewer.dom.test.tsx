import { createRef } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { InlinePdfEditorHandle } from "@/components/pdf/inline-pdf-viewer";
import type {
  ContentPreview,
  EditReply,
  EditRequest,
} from "@/lib/pdf/page-editor/content-edit";
import type { InlinePdfReceipt } from "@/lib/pdf/page-editor/use-inline-pdf-save";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { createAppQueryClient } = await import("@/lib/react-query");
const { createDocx, createEmptyDocument } = await import("@stll/folio-react");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider } = await import("@/lib/pdf/pdf-context");
const { PeekPdfViewer } = await import("@/components/pdf/peek/peek-pdf-viewer");

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SOURCE = {
  workspaceId: id(1),
  entityId: id(2),
  propertyId: id(3),
  fieldId: id(4),
  versionId: id(5),
  fileName: "Lease.pdf",
};
const SAVED = { fieldId: id(14), versionId: id(15) };
const ORIGINAL_BYTE = 1;
const EDITED_BYTE = 2;
const LINE = "Rent 100";
const TYPED = "Rent 200";
const CARD = "The file could not be read";
const OPENED_AT = new Date("2026-01-01T10:00:00Z");
/** A file read counts as old after five minutes. */
const BACK_AT = new Date("2026-01-01T10:06:00Z");
/** The first read and the three that follow a dropped connection. */
const FAILED_READS = 4;

const PREVIEW = {
  page: 1,
  count: 1,
  width: 800,
  height: 600,
  images: [],
  lines: [{ text: LINE, bounds: [0, 0, 800, 600], angle: 0 }],
} satisfies ContentPreview;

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
        bytes: Uint8Array.of(EDITED_BYTE),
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
  setSystemTime(OPENED_AT);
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
  Object.assign(globalThis, { Worker: originalWorker });
  mock.restore();
  setSystemTime();
});
afterAll(async () => await unregisterDomEnvironment());

type OpenFileOptions = {
  bytes?: ArrayBuffer;
  connected?: boolean;
  mimeType?: string;
};

const openFile = ({
  bytes = Uint8Array.of(ORIGINAL_BYTE).buffer,
  connected = true,
  mimeType = PDF_MIME_TYPE,
}: OpenFileOptions = {}) => {
  const network = { connected };
  const failedReads: string[] = [];
  const stored: number[][] = [];
  const answer = async (url: URL, init: RequestInit | undefined) => {
    const { hostname, pathname } = url;
    if (hostname === "storage.example.test") {
      return new Response(bytes.slice(0));
    }
    if (pathname.endsWith(`/url/${SOURCE.fieldId}`)) {
      return Response.json({
        kind: "file",
        fileId: id(9),
        fileName: SOURCE.fileName,
        mimeType,
        originalMimeType: mimeType,
        presignedUrl: "https://storage.example.test/file",
        unscannedContent: [],
      });
    }
    if (pathname.endsWith("/open")) {
      return Response.json({
        sessionId: id(10),
        sessionToken: "first",
        fileType: "pdf",
        fileName: SOURCE.fileName,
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
      return Response.json({ outcome: "finalized", ...SAVED });
    }
    if (pathname.endsWith(`/${SAVED.versionId}`)) {
      return Response.json({
        fields: [
          {
            id: SAVED.fieldId,
            propertyId: SOURCE.propertyId,
            content: { type: "file", id: id(16), mimeType: PDF_MIME_TYPE },
          },
        ],
      });
    }
    return await Promise.withResolvers<Response>().promise;
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (!network.connected) {
          if (url.pathname.endsWith(`/url/${SOURCE.fieldId}`)) {
            failedReads.push(url.pathname);
          }
          throw new TypeError("Failed to fetch");
        }
        return await answer(url, init);
      },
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
    drawn.push(new Uint8Array(data).at(0) ?? 0);
    return {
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
    };
  });

  const client = createAppQueryClient();
  // The app's own rule decides what is read again; only its waits are left out.
  client.setDefaultOptions({
    queries: { ...client.getDefaultOptions().queries, retryDelay: 0 },
  });
  const editor = createRef<InlinePdfEditorHandle>();
  const onSaved = mock((_receipt: InlinePdfReceipt) => {});
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ToastProvider closeLabel={messages.common.close}>
            <PDFProvider
              fieldId={SOURCE.fieldId}
              fitToWidth={null}
              startPage={1}
              surface="document-pdf"
            >
              <PeekPdfViewer
                activePropertyId={SOURCE.propertyId}
                entityId={SOURCE.entityId}
                errorFallback={({ reset }) => (
                  <button onClick={reset} type="button">
                    {CARD}
                  </button>
                )}
                fieldId={SOURCE.fieldId}
                inlineEditor={
                  mimeType === PDF_MIME_TYPE
                    ? {
                        canUpdateEntity: true,
                        currentVersionId: SOURCE.versionId,
                        editorRef: editor,
                        onSaved,
                        source: SOURCE,
                      }
                    : undefined
                }
                interactionMode="preview-only"
                mimeType={mimeType}
                pdfPageSource="document"
                scaleOffset={0}
                underOverlayBar={false}
                viewId={id(7)}
                workspaceId={SOURCE.workspaceId}
              />
            </PDFProvider>
          </ToastProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  const textBox = () => view.container.querySelector("textarea");
  return {
    drawn,
    editor,
    network,
    failedReads,
    onSaved,
    stored,
    textBox,
    view,
    type: async () => {
      const text = await waitFor(
        () =>
          view.container.querySelector("[data-pdf-content]") ??
          panic("The page is not drawn yet"),
      );
      fireEvent.pointerUp(text, { button: 0, isPrimary: true });
      await waitFor(() => expect(textBox()?.value).toBe(LINE));
      fireEvent.change(textBox() ?? panic("No line is open"), {
        target: { value: TYPED },
      });
      expect(textBox()?.value).toBe(TYPED);
    },
    apply: async () => {
      fireEvent.keyDown(textBox() ?? panic("No line is open"), {
        key: "Enter",
      });
      await waitFor(() => expect(drawn.at(-1)).toBe(EDITED_BYTE));
      expect(textBox()).toBeNull();
    },
    /** Leaves the window and comes back once the file's read is old. */
    comeBackWithoutConnection: async () => {
      network.connected = false;
      await act(async () => {
        setSystemTime(BACK_AT);
        document.dispatchEvent(
          new Event("visibilitychange", { bubbles: true }),
        );
      });
      await waitFor(() => expect(failedReads).toHaveLength(FAILED_READS));
      await waitFor(() => expect(client.isFetching()).toBe(0));
    },
  };
};

test("a saved edit stays on the page when the file cannot be read again", async () => {
  const file = openFile();
  await file.type();
  await file.apply();
  await act(async () => expect(await file.editor.current?.flush()).toBe(true));
  expect(file.onSaved).toHaveBeenCalledWith(SAVED);

  await file.comeBackWithoutConnection();

  expect(file.view.queryByText(CARD)).toBeNull();
  expect(file.drawn.at(-1)).toBe(EDITED_BYTE);
  expect(await file.editor.current?.downloadField()).toBe(SAVED.fieldId);
});

test("a line being typed stays when the file cannot be read again", async () => {
  const file = openFile();
  await file.type();

  await file.comeBackWithoutConnection();

  expect(file.view.queryByText(CARD)).toBeNull();
  expect(file.textBox()?.value).toBe(TYPED);
});

test("an edit made without a connection stays, and is stored once there is one", async () => {
  const file = openFile();
  await file.type();
  file.network.connected = false;
  await file.apply();
  await act(async () => expect(await file.editor.current?.flush()).toBe(false));
  expect(file.stored).toEqual([]);

  await file.comeBackWithoutConnection();

  expect(file.view.queryByText(CARD)).toBeNull();
  expect(file.drawn.at(-1)).toBe(EDITED_BYTE);

  file.network.connected = true;
  await act(async () => expect(await file.editor.current?.flush()).toBe(true));
  expect(file.stored).toEqual([[EDITED_BYTE]]);
  expect(file.onSaved).toHaveBeenCalledWith(SAVED);
});

test("a Word file stays open when it cannot be read again", async () => {
  const file = openFile({
    bytes: await createDocx(createEmptyDocument({ initialText: LINE })),
    mimeType: DOCX_MIME_TYPE,
  });
  const preview = await waitFor(
    () =>
      file.view.container.querySelector(".ProseMirror") ??
      panic("The document is not open yet"),
  );
  expect(preview.textContent).toContain(LINE);

  await file.comeBackWithoutConnection();

  expect(file.view.queryByText(CARD)).toBeNull();
  expect(preview.isConnected).toBeTrue();
  expect(preview.textContent).toContain(LINE);
});

test("a file that was never read says so, and opens on the next try", async () => {
  const file = openFile({ connected: false });
  const retry = await file.view.findByText(CARD);
  expect(file.failedReads).toHaveLength(FAILED_READS);
  expect(file.drawn).toEqual([]);

  file.network.connected = true;
  fireEvent.click(retry);

  await waitFor(() => expect(file.drawn).toEqual([ORIGINAL_BYTE]));
  expect(file.view.queryByText(CARD)).toBeNull();
});
