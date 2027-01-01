import type { Ref } from "react";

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

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const PAGE_WIDTH = 768;
const PAGE_HEIGHT = 1000;
const VIEWPORT_HEIGHT = 600;
const FILE_ID = "court-record";

type FakeOptions = {
  damagedPage?: number;
  attachments?: string[];
  xfa?: boolean;
};

const fakeDocument = (numPages: number, options: FakeOptions = {}) => {
  const getViewport = mock(({ scale }: { scale: number }) => ({
    rotation: 0,
    scale,
    convertToPdfPoint: (x: number, y: number): [number, number] => [
      x / scale,
      PAGE_HEIGHT - y / scale,
    ],
    width: PAGE_WIDTH * scale,
    height: PAGE_HEIGHT * scale,
    convertToViewportPoint: (x: number, y: number): [number, number] => [
      x * scale,
      (PAGE_HEIGHT - y) * scale,
    ],
  }));
  const getPage = mock(async (pageNumber: number) => {
    if (pageNumber === options.damagedPage) {
      throw new DOMException("Damaged page");
    }
    if (pageNumber < 1 || pageNumber > numPages) {
      panic(`Page ${pageNumber} is outside a ${numPages}-page document`);
    }
    return {
      getViewport,
      pageNumber,
      rotate: 0,
      destroyed: false,
      canMask: async () => true,
      caret: async () => 0,
      lines: async () => [
        {
          text: "Selectable text",
          x: 100,
          y: 50,
          width: 90,
          height: 10,
          angle: 0,
        },
      ],
      render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
    };
  });

  return {
    destroy: async () => {},
    promise: Promise.resolve({
      numPages,
      encrypted: false,
      isXfa: options.xfa ?? false,
      getPage,
      fingerprints: [FILE_ID],
      getGlyphs: async () => ({ text: "", boxes: new Float32Array() }),
      getAttachments: async () =>
        (options.attachments ?? []).map((filename) => ({
          filename,
          content: new Uint8Array(8),
        })),
    }),
    getPage,
    getViewport,
  };
};

const documents: ReturnType<typeof fakeDocument>[] = [];
const engine = await import("@/lib/pdf/darkline-viewer");
beforeEach(() => {
  spyOn(engine, "createReader").mockImplementation(
    () =>
      ({ data }: { data: ArrayBuffer | Uint8Array }) => {
        if (data instanceof ArrayBuffer) {
          structuredClone(data, { transfer: [data] });
        }
        return documents.shift() ?? panic("No PDF fixture installed");
      },
  );
});
afterEach(() => {
  mock.restore();
});

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { SCROLL_AREA_VIEWPORT_SELECTOR } = await import("@/lib/pdf/consts");
const { installPDFDocumentCleanup } =
  await import("@/lib/pdf/hooks/use-pdf-document");
const { createRef, useImperativeHandle } = await import("react");
const { PDFProvider, usePDFStoreApi } = await import("@/lib/pdf/pdf-context");
const { destroyPDFDocument } = await import("@/lib/pdf/pdf-cleanup");
const { loadPDF } = await import("@/lib/pdf/pdf-loader");
const { PDFLayout } = await import("@/lib/pdf/pdf-layout.logic");
const { PDFPage } = await import("@/lib/pdf/pdf-page");
const { renderPage } = await import("@/lib/pdf/pdf-renderer");
const { PDFViewport } = await import("@/lib/pdf/pdf-viewport");
const { getPageId } = await import("@/lib/pdf/utils");

// Happy DOM has no layout engine. Give the viewer a fixed height at every size.
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    if (this.matches(SCROLL_AREA_VIEWPORT_SELECTOR)) {
      return VIEWPORT_HEIGHT;
    }
    const height: unknown = originalClientHeight?.get?.call(this);
    return typeof height === "number" ? height : 0;
  },
});

afterAll(async () => {
  if (originalClientHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientHeight",
      originalClientHeight,
    );
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  }
  mock.restore();
  await unregisterDomEnvironment();
});

type Store = ReturnType<typeof usePDFStoreApi>;
type PDFStore = ReturnType<Store["getState"]>;

const ExposeStore = ({ ref }: { ref: Ref<Store> }) => {
  const store = usePDFStoreApi();
  useImperativeHandle(ref, () => store, [store]);
  return null;
};

type OpenPDFOptions = {
  numPages: number;
  startPage?: number;
  jump?: number;
  onReady?: (container: HTMLElement, store: Store) => Promise<unknown>;
};

const measureOpen = async ({
  numPages,
  startPage = 1,
  jump,
  onReady,
}: OpenPDFOptions) => {
  const fixture = fakeDocument(numPages);
  documents.push(fixture);
  const queryClient = new QueryClient();
  installPDFDocumentCleanup(queryClient);
  const buffer = new ArrayBuffer(8);
  const storeRef = createRef<Store>();
  const viewer = (page?: number) => (
    <QueryClientProvider client={queryClient}>
      <PDFProvider
        fieldId={FILE_ID}
        fitToWidth={null}
        startPage={startPage}
        surface="document-pdf"
      >
        <ExposeStore ref={storeRef} />
        <PDFViewport
          fileId={FILE_ID}
          pageSource="document"
          buffer={buffer}
          page={page}
          renderPage={(props) => <PDFPage {...props} />}
        />
      </PDFProvider>
    </QueryClientProvider>
  );

  const view = render(viewer());
  try {
    const pageSelector = `[data-page-id="${getPageId(FILE_ID, startPage)}"]`;
    await waitFor(() => {
      expect(
        view.container.querySelector(`${pageSelector} canvas`) !== null,
      ).toBe(true);
      expect(
        view.container.querySelectorAll("[data-page-id] canvas").length,
      ).toBe(view.container.querySelectorAll("[data-page-id]").length);
    });
    if (jump !== undefined) {
      view.rerender(viewer(jump));
      await waitFor(() => {
        const selector = `[data-page-id="${getPageId(FILE_ID, jump)}"] canvas`;
        expect(view.container.querySelector(selector) !== null).toBe(true);
        expect(view.container.querySelector(pageSelector) === null).toBe(true);
      });
    }
    await onReady?.(
      view.container,
      storeRef.current ?? panic("Missing PDF store"),
    );
    const requestedPages = fixture.getPage.mock.calls
      .map(([page]) => page)
      .toSorted((left, right) => left - right);
    return {
      requestedPages,
      counts: {
        getPage: requestedPages.length,
        getViewport: fixture.getViewport.mock.calls.length,
        mountedPages: view.container.querySelectorAll("[data-page-id]").length,
      },
    };
  } finally {
    view.unmount();
    queryClient.clear();
    documents.length = 0;
  }
};

test("opening a PDF requests and mounts a fixed amount of page work", async () => {
  const { counts, requestedPages } = await measureOpen({ numPages: 10 });
  expect((await measureOpen({ numPages: 100 })).counts).toEqual(counts);
  expect((await measureOpen({ numPages: 1000 })).counts).toEqual(counts);

  expect(requestedPages).toEqual([1, 2]);
  expect(counts.getViewport).toBe(4);
  expect(counts.mountedPages).toBe(2);
});

test("opening a deep link loads its page neighborhood directly", async () => {
  const startPage = 900;
  const { requestedPages } = await measureOpen({ numPages: 1000, startPage });

  expect(requestedPages).toEqual([1, 899, 900, 901]);
});

test("changing the controlled page skips intervening pages", async () => {
  const { requestedPages } = await measureOpen({ numPages: 1000, jump: 900 });
  expect(requestedPages).toEqual([1, 2, 899, 900, 901]);
});

test("a comment jump waits for a distant page and centres the passage above the composer", async () => {
  const pageNumber = 90;
  const pageId = getPageId(FILE_ID, pageNumber);
  await measureOpen({
    numPages: 100,
    onReady: async (container, store) => {
      const viewport =
        container.querySelector<HTMLElement>(SCROLL_AREA_VIEWPORT_SELECTOR) ??
        panic("Missing PDF viewport");
      viewport.style.scrollPaddingBlockEnd = "160px";
      await act(async () => {
        store.getState().setScrollTo({
          pageId,
          target: {
            kind: "documentMark",
            boxes: [{ x: 10, y: 30, width: 70, height: 20 }],
          },
        });
      });
      await waitFor(() => {
        expect(
          container.querySelector(`[data-page-id="${pageId}"] canvas`) !== null,
        ).toBe(true);
        expect(store.getState().scrollTo).toBeNull();
      });
      const pageTop = (pageNumber - 1) * (PAGE_HEIGHT + 8);
      const centre = pageTop + PAGE_HEIGHT - 40;
      expect(centre - viewport.scrollTop).toBe((VIEWPORT_HEIGHT - 160) / 2);
    },
  });
});

test("page requests share work and isolate damaged pages", async () => {
  const fixture = fakeDocument(10, { damagedPage: 4 });
  documents.push(fixture);
  const pdf = (
    await loadPDF({
      buffer: new ArrayBuffer(8),
      fileId: FILE_ID,
      pageSource: "document",
    })
  ).unwrap();
  try {
    expect(pdf.pages.size).toBe(1);
    const id = pdf.getPageIdForNumber(9);
    const [first, second] = await Promise.all([
      pdf.loadPage(id),
      pdf.loadPage(id),
    ]);
    expect(first.unwrap() === second.unwrap()).toBe(true);
    expect((await pdf.loadPage(id)).unwrap() === first.unwrap()).toBe(true);
    expect((await pdf.loadPage(pdf.getPageIdForNumber(4))).isErr()).toBe(true);
    expect((await pdf.loadPage(pdf.getPageIdForNumber(5))).isOk()).toBe(true);
    expect(fixture.getPage.mock.calls.map(([number]) => number)).toEqual([
      1, 9, 4, 5,
    ]);
    expect((await pdf.materializeAllPages()).isErr()).toBe(true);
  } finally {
    await destroyPDFDocument(pdf);
    documents.length = 0;
  }
});

test("out-of-order landscape measurements preserve page offsets at every zoom", async () => {
  documents.push(fakeDocument(1000));
  const pdf = (
    await loadPDF({
      buffer: new ArrayBuffer(8),
      fileId: FILE_ID,
      pageSource: "document",
    })
  ).unwrap();
  try {
    const landscape = {
      originalHeight: PAGE_WIDTH,
      originalWidth: PAGE_HEIGHT,
    };
    const layout = new PDFLayout(pdf)
      .withPage(pdf.getPageIdForNumber(900), landscape)
      .withPage(pdf.getPageIdForNumber(7), landscape);
    for (const scale of [0.5, 1, 1.75]) {
      const geometry = layout.geometry(scale);
      let offset = 0;
      for (let number = 1; number <= pdf.pageCount; number++) {
        const height =
          number === 7 || number === 900 ? PAGE_WIDTH : PAGE_HEIGHT;
        expect(geometry.top(number)).toBe(offset);
        expect(geometry.pageAt(offset + (height * scale) / 2)).toBe(number);
        offset += height * scale + 8;
      }
      expect(geometry.height).toBe(offset);
    }
  } finally {
    await destroyPDFDocument(pdf);
    documents.length = 0;
  }
});

test("scrolling keeps selected text layers mounted until the range clears", async () => {
  await measureOpen({
    numPages: 100,
    onReady: async (container) => {
      const viewport =
        container.querySelector<HTMLElement>(SCROLL_AREA_VIEWPORT_SELECTOR) ??
        panic("Missing PDF viewport");
      const [first, second] = container.querySelectorAll("[data-text-layer]");
      if (!first || !second) {
        panic("Expected both initial text layers");
      }
      const selection = document.getSelection() ?? panic("Missing selection");
      const range = document.createRange();
      range.setStart(
        first.querySelector("span")?.firstChild ??
          panic("Missing first page text"),
        0,
      );
      range.setEnd(
        second.querySelector("span")?.firstChild ??
          panic("Missing second page text"),
        5,
      );
      selection.addRange(range);
      const selectedText = selection.toString();
      expect(selectedText.length).toBeGreaterThan(0);
      viewport.scrollTop = 30_000;
      fireEvent.scroll(viewport);
      await waitFor(() => {
        expect(
          container.querySelector(
            '[data-page-id="court-record-page-30"] canvas',
          ) !== null,
        ).toBe(true);
      });
      expect(first.isConnected && second.isConnected).toBe(true);
      expect(selection.toString()).toBe(selectedText);
      await act(async () => {
        selection.removeAllRanges();
        fireEvent(document, new Event("selectionchange"));
      });
      await waitFor(() => {
        expect(first.isConnected || second.isConnected).toBe(false);
      });
    },
  });
});

test("a page drawn at another size keeps its text layer, and lets it go with the page", async () => {
  await measureOpen({
    numPages: 100,
    onReady: async (container, store) => {
      const first = `[data-page-id="${getPageId(FILE_ID, 1)}"]`;
      const layerOf = () =>
        container.querySelector(`${first} [data-text-layer]`);
      const layer = layerOf() ?? panic("Missing text layer");
      const redrawnAfter = async (change: (state: PDFStore) => void) => {
        const canvas = container.querySelector(`${first} canvas`);
        await act(async () => change(store.getState()));
        await waitFor(() => {
          const next = container.querySelector(`${first} canvas`);
          expect(next !== null && next !== canvas).toBe(true);
        });
      };

      await redrawnAfter((state) => state.updateContainerWidth(500));
      expect(layerOf() === layer).toBe(true);
      await redrawnAfter((state) => state.setScaleOffset(1));
      expect(layerOf() === layer).toBe(true);

      const viewport =
        container.querySelector<HTMLElement>(SCROLL_AREA_VIEWPORT_SELECTOR) ??
        panic("Missing PDF viewport");
      const scrollTo = (top: number) => {
        viewport.scrollTop = top;
        fireEvent.scroll(viewport);
      };
      // The buffer keeps the latest pages, so page 1 leaves it only after
      // enough others were shown.
      for (const page of [20, 30, 40, 50, 60, 70, 80, 90]) {
        const pageId = getPageId(FILE_ID, page);
        const { effectiveScale, layout } = store.getState();
        scrollTo(
          layout?.geometry(effectiveScale).top(page) ?? panic("Missing layout"),
        );
        await waitFor(() => {
          expect(store.getState().pages.has(pageId)).toBe(true);
        });
      }
      expect(store.getState().pages.has(getPageId(FILE_ID, 1))).toBe(false);
      scrollTo(0);
      await waitFor(() => {
        expect(layerOf() !== null).toBe(true);
      });
      expect(layerOf() === layer).toBe(false);
    },
  });
});

test("a text layer that failed half way is made anew by the next drawing", async () => {
  documents.push(fakeDocument(1));
  const pdf = (
    await loadPDF({
      buffer: new ArrayBuffer(8),
      fileId: FILE_ID,
      pageSource: "document",
    })
  ).unwrap();
  try {
    const { proxy, viewport } =
      [...pdf.pages.values()].at(0) ?? panic("Missing first page");
    const line = { text: "Whole", x: 1, y: 1, width: 1, height: 1, angle: 0 };
    const broken = {
      ...line,
      get angle(): number {
        return panic("Unreadable line");
      },
    };
    const lines = spyOn(proxy, "lines")
      .mockResolvedValueOnce([line, broken])
      .mockResolvedValue([line, line]);
    const shown = { proxy, text: { layer: null }, viewport };
    const { signal } = new AbortController();

    expect((await renderPage(shown, signal)).isErr()).toBe(true);
    const drawn = (await renderPage(shown, signal)).unwrap();
    expect(drawn.textLayerDiv.textContent).toBe("WholeWhole");
    const again = (await renderPage(shown, signal)).unwrap();
    expect(again.textLayerDiv === drawn.textLayerDiv).toBe(true);
    expect(lines).toHaveBeenCalledTimes(2);
  } finally {
    await destroyPDFDocument(pdf);
  }
});

test("materialization returns logical order after loading the last page first", async () => {
  const fixture = fakeDocument(5);
  documents.push(fixture);
  const pdf = (
    await loadPDF({
      buffer: new ArrayBuffer(8),
      fileId: FILE_ID,
      pageSource: "document",
    })
  ).unwrap();
  try {
    await pdf.loadPage(pdf.getPageIdForNumber(5));
    const pages = (await pdf.materializeAllPages()).unwrap();
    expect([...pages.keys()]).toEqual(
      [1, 2, 3, 4, 5].map(pdf.getPageIdForNumber),
    );
    expect(fixture.getPage.mock.calls.length).toBe(5);
  } finally {
    await destroyPDFDocument(pdf);
    documents.length = 0;
  }
});

test("XFA detection leaves the caller's buffer attached", async () => {
  const buffer = new ArrayBuffer(16);
  documents.push(fakeDocument(100, { xfa: true }));
  const pdf = (
    await loadPDF({
      buffer,
      fileId: FILE_ID,
      pageSource: "document",
    })
  ).unwrap();
  try {
    expect(buffer.byteLength).toBe(16);
    expect(pdf.isXfa).toBe(true);
    expect(pdf.pages.size).toBe(1);
  } finally {
    await destroyPDFDocument(pdf);
  }
});

test("portfolio IDs flatten local page numbers and retain attachment labels", async () => {
  const first = fakeDocument(3);
  const second = fakeDocument(2);
  documents.push(
    fakeDocument(1, { attachments: ["first.pdf", "second.pdf"] }),
    first,
    second,
  );
  const pdf = (
    await loadPDF({
      buffer: new ArrayBuffer(8),
      fileId: FILE_ID,
      pageSource: "portfolio",
    })
  ).unwrap();
  try {
    expect(pdf.pageCount).toBe(5);
    expect([...pdf.attachmentLabels]).toEqual([
      [getPageId(FILE_ID, 1), "1. first.pdf"],
      [getPageId(FILE_ID, 4), "2. second.pdf"],
    ]);
    const id = pdf.getPageIdForNumber(5);
    expect(pdf.getPageNumberForId(id)).toBe(5);
    expect((await pdf.loadPage(id)).isOk()).toBe(true);
    expect(first.getPage.mock.calls).toEqual([[1]]);
    expect(second.getPage.mock.calls).toEqual([[2]]);
  } finally {
    await destroyPDFDocument(pdf);
  }
});
