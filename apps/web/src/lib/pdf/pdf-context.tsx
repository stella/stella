import {
  createContext,
  Suspense,
  use,
  useState,
  useSyncExternalStore,
} from "react";
import type { PropsWithChildren, ReactNode } from "react";

import { panic, Result } from "better-result";
import { createStore, useStore } from "zustand";

import type { PdfTextBox } from "@stll/api-contract/pdf-page-lines";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { RecoverableViewerBoundary } from "@/components/viewer/recoverable-viewer-boundary";
import type { ViewerSurface } from "@/components/viewer/recoverable-viewer-boundary";
import { getCoreTranslator } from "@/i18n/translator";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  allocateEntityOverlayId,
  deleteCachedAnonymization,
  getCachedAnonymization,
  registerAnonymizationStore,
  setCachedAnonymization,
} from "@/lib/pdf/anonymization-cache";
import {
  locateOverlayEntities,
  rebuildFileAnonymization,
} from "@/lib/pdf/anonymization-helpers";
import type { FileAnonymization } from "@/lib/pdf/anonymization-types";
import { DEFAULT_PAGE_BUFFER_SIZE } from "@/lib/pdf/consts";
import type { PDFViewerError } from "@/lib/pdf/pdf-errors";
import { fittedPageWidth } from "@/lib/pdf/pdf-fit-width.logic";
import { PDFLayout } from "@/lib/pdf/pdf-layout.logic";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import type { PDFPageFallback } from "@/lib/pdf/pdf-page";
import { renderPage } from "@/lib/pdf/pdf-renderer";
import type { PageViewport, PDFPageProxy } from "@/lib/pdf/viewer-loader";

// ── Types ──────────────────────────────────────────

export type PageInfo = {
  proxy: PDFPageProxy;
  originalWidth: number;
  originalHeight: number;
  viewport: PageViewport;
};

/** A page of the current window. Its text layer lives exactly as long. */
export type ShownPage = PageInfo & {
  text: { layer: HTMLDivElement | null };
};

export type RenderedPage = {
  canvas: HTMLCanvasElement;
  textLayerDiv: HTMLDivElement;
  viewport: PageViewport;
};

export type RenderPageResult = Result<RenderedPage, PDFViewerError>;

/** A place on the displayed page, in points from its top left. */
export type DisplayedPageBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type ScrollToTarget =
  | { kind: "displayedBox"; box: DisplayedPageBox }
  | { kind: "documentMark"; boxes: readonly PdfTextBox[] }
  | { kind: "justification"; id: string }
  | { kind: "anonymizeEntity"; entityId: number }
  | { kind: "searchMatch"; matchIndex: number };

export type PDFScrollTo = {
  pageId: string;
  target?: ScrollToTarget | undefined;
};

type PDFState = {
  fieldId: string;
  fileAnonymization: FileAnonymization | null;
  document: PDFDocument | null;
  noticeChatFieldId: string | null;
  layout: PDFLayout | null;
  pageCount: number;
  firstPageDimensions: PDFDocument["firstPageDimensions"] | null;
  pages: Map<string, ShownPage>;
  attachmentLabels: Map<string, string>;
  scale: number;
  effectiveScale: number;
  fitToWidth: number | undefined;
  scaleOffset: number;
  containerWidth: number;
  scrollTo: PDFScrollTo | null;
  activePages: string[];
  /** The page most of the view shows, once no jump is under way. */
  readingPageId: string | null;
  renderPromises: Map<string, Promise<RenderPageResult>>;
};

type PDFActions = {
  setScrollTo: (scrollTo: PDFScrollTo | null) => void;
  setScaleOffset: (offset: number) => void;
  setDocument: (document: PDFDocument) => void;
  ensurePageLoaded: PDFDocument["loadPage"];
  ensureWindowLoaded: (pageIds: string[]) => void;
  isRenderPromiseStale: (
    pageId: string,
    renderPromise: Promise<RenderPageResult>,
  ) => boolean;
  updateContainerWidth: (containerWidth: number) => void;
  setFileAnonymization: (data: FileAnonymization | null) => void;
  removeAnonymizationEntity: (entityId: number) => void;
  relabelAnonymizationEntity: (entityId: number, newLabel: string) => void;
  addAnonymizationEntityByText: (searchText: string, label: string) => number;
};

type PDFStore = PDFState & PDFActions;

// ── Store factory ──────────────────────────────────

type CreatePDFStoreArgs = {
  fieldId: string;
  startPage: number;
  scaleOffset: number;
  fitToWidth: number | undefined;
};

class PageBuffer {
  readonly #pageIds = new Map<string, true>();
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  clear() {
    this.#pageIds.clear();
  }

  retain(window: string[]) {
    for (const id of window) {
      this.#pageIds.delete(id);
      this.#pageIds.set(id, true);
    }
    // All window entries are now newer than the evictable ones. A live
    // selection or a zoomed-out viewport can exceed the normal cache size.
    const limit = Math.max(this.#max, window.length);
    for (const id of this.#pageIds.keys()) {
      if (this.#pageIds.size <= limit) {
        break;
      }
      this.#pageIds.delete(id);
    }
    return this.#pageIds;
  }
}

/**
 * How long the fit-to-width scale must hold before the pages are drawn again
 * at it. Until then the existing canvases and text layers are scaled by CSS,
 * so a pane drag does not redraw every page on every frame.
 */
const FIT_TO_WIDTH_RERENDER_DELAY_MS = 150;

const pdfScaleRules = (fullDocument: boolean) => {
  // The full document's toolbar reports 1 + offset relative to its fitted
  // width. Keep that proportion as the screen turns, even at minimum zoom.
  const effectiveScaleFor = (base: number, offset: number) =>
    fullDocument ? base * (1 + offset) : Math.max(base * 0.1, base + offset);

  const scaleForWidth = (width: number, document: PDFDocument) => {
    const fit =
      fittedPageWidth(width) / document.firstPageDimensions.originalWidth;
    return fullDocument ? Math.min(document.baseScale, fit) : fit;
  };

  return { effectiveScaleFor, scaleForWidth };
};

const createPDFStore = ({
  fieldId,
  startPage,
  scaleOffset,
  fitToWidth,
}: CreatePDFStoreArgs) => {
  const pageBuffer = new PageBuffer(DEFAULT_PAGE_BUFFER_SIZE);

  let renderAbort: AbortController = new AbortController();
  let fitToWidthRerender: ReturnType<typeof setTimeout> | undefined;

  const cancelFitToWidthRerender = () => {
    clearTimeout(fitToWidthRerender);
    fitToWidthRerender = undefined;
  };

  const { effectiveScaleFor, scaleForWidth } = pdfScaleRules(
    fitToWidth === undefined,
  );

  const atScale = <TPage extends PageInfo>(page: TPage, scale: number) =>
    page.viewport.scale === scale
      ? page
      : { ...page, viewport: page.proxy.getViewport({ scale }) };

  const shownAtScale = (page: PageInfo, scale: number): ShownPage => ({
    ...atScale(page, scale),
    text: { layer: null },
  });

  const rescale = (scale: number, offset: number, redraw: boolean) => {
    const state = store.getState();
    const effectiveScale = effectiveScaleFor(scale, offset);
    const pages = new Map<string, ShownPage>();
    const renderPromises = new Map<string, Promise<RenderPageResult>>();
    if (redraw) {
      renderAbort.abort();
      renderAbort = new AbortController();
    }
    pageBuffer.clear();
    pageBuffer.retain(state.activePages);
    for (const id of state.activePages) {
      const current = state.pages.get(id);
      const previous = state.renderPromises.get(id);
      if (current) {
        const page = atScale(current, effectiveScale);
        pages.set(id, page);
        if (redraw) {
          renderPromises.set(id, renderPage(page, renderAbort.signal));
          continue;
        }
      }
      if (previous) {
        renderPromises.set(id, previous);
      }
    }
    store.setState({
      scale,
      effectiveScale,
      scaleOffset: offset,
      pages,
      renderPromises,
    });
  };

  const initialAnon = getCachedAnonymization(fieldId) ?? null;

  const store = createStore<PDFStore>((set, get) => ({
    layout: null,
    pageCount: 0,
    firstPageDimensions: null,
    fieldId,
    fileAnonymization: initialAnon,
    document: null,
    noticeChatFieldId: null,
    pages: new Map(),
    attachmentLabels: new Map(),
    scale: 1,
    effectiveScale: effectiveScaleFor(1, scaleOffset),
    fitToWidth,
    scaleOffset,
    containerWidth: fitToWidth ?? 0,
    scrollTo: null,
    activePages: [],
    readingPageId: null,
    renderPromises: new Map(),

    setScrollTo: (scrollTo) => {
      const { document } = get();
      if (
        scrollTo &&
        (!document ||
          document.getPageNumberForId(scrollTo.pageId) === undefined)
      ) {
        return;
      }
      set(scrollTo ? { scrollTo, readingPageId: null } : { scrollTo });
    },

    setFileAnonymization: (data) => {
      const fid = get().fieldId;
      if (data) {
        setCachedAnonymization(fid, data);
      } else {
        deleteCachedAnonymization(fid);
      }
      set({ fileAnonymization: data });
    },

    removeAnonymizationEntity: (entityId) => {
      const file = get().fileAnonymization;
      if (!file) {
        return;
      }
      const entities = file.entities.filter((e) => e.id !== entityId);
      const updated = rebuildFileAnonymization(file, entities);
      const fid = get().fieldId;
      setCachedAnonymization(fid, updated);
      set({ fileAnonymization: updated });
    },

    relabelAnonymizationEntity: (entityId, newLabel) => {
      const file = get().fileAnonymization;
      if (!file) {
        return;
      }
      const entities = file.entities.map((e) =>
        e.id === entityId ? { ...e, label: newLabel } : e,
      );
      const updated = rebuildFileAnonymization(file, entities);
      const fid = get().fieldId;
      setCachedAnonymization(fid, updated);
      set({ fileAnonymization: updated });
    },

    addAnonymizationEntityByText: (searchText, label) => {
      const file = get().fileAnonymization;
      if (!file) {
        return 0;
      }

      // Matched and positioned exactly as detected terms are, so a term the
      // reader adds is covered by the same boxes the export masks.
      const located = locateOverlayEntities({
        extraction: file.extraction,
        term: searchText,
        label,
        allocateId: allocateEntityOverlayId,
        seenRanges: new Set(),
      });
      if (located.isErr()) {
        getAnalytics().captureError(located.error, {
          fingerprintKey: "createPDFStore.addAnonymizationEntityByText:failure",
          scope: {
            type: "handler",
            handlerId: "createPDFStore.addAnonymizationEntityByText:failure",
          },
        });
        notifyUserError(
          located.error,
          getCoreTranslator()("errors.actionFailed"),
        );
        return 0;
      }
      const newEntities = located.value;

      if (newEntities.length === 0) {
        return 0;
      }

      const entities = [...file.entities, ...newEntities];
      const updated = rebuildFileAnonymization(file, entities);
      const fid = get().fieldId;
      setCachedAnonymization(fid, updated);
      set({ fileAnonymization: updated });

      return newEntities.length;
    },
    isRenderPromiseStale: (pageId, renderPromise) =>
      get().renderPromises.get(pageId) !== renderPromise,
    setScaleOffset: (nextScaleOffset) => {
      if (nextScaleOffset === get().scaleOffset) {
        return;
      }

      cancelFitToWidthRerender();
      rescale(get().scale, nextScaleOffset, true);
    },

    setDocument: (document) => {
      if (get().document === document) {
        return;
      }
      cancelFitToWidthRerender();
      renderAbort.abort();
      renderAbort = new AbortController();
      pageBuffer.clear();

      const { firstPageDimensions, pageCount } = document;
      const { containerWidth } = get();
      const scale =
        containerWidth > 0
          ? scaleForWidth(containerWidth, document)
          : document.baseScale;
      const effectiveScale = effectiveScaleFor(scale, get().scaleOffset);
      const firstId = document.getPageIdForNumber(1);
      const first =
        document.pages.get(firstId) ?? panic("Missing first PDF page");
      const initialPage =
        Number.isInteger(startPage) && startPage > 1 && startPage <= pageCount
          ? document.getPageIdForNumber(startPage)
          : null;
      set({
        document,
        pageCount,
        firstPageDimensions,
        layout: new PDFLayout(document).withPage(firstId, first),
        pages: new Map([[firstId, shownAtScale(first, effectiveScale)]]),
        attachmentLabels: document.attachmentLabels,
        scale,
        effectiveScale,
        activePages: [],
        readingPageId: null,
        scrollTo: initialPage ? { pageId: initialPage } : null,
        renderPromises: new Map(),
      });
    },

    ensurePageLoaded: async (pageId) => {
      const document = get().document ?? panic("PDF document not loaded");
      const result = await document.loadPage(pageId);
      const state = get();
      // The document caches late results. Only the current window needs
      // a scaled viewport, a canvas and a notification to subscribers.
      if (
        state.document !== document ||
        !state.activePages.includes(pageId) ||
        state.renderPromises.has(pageId)
      ) {
        return result;
      }
      const renderPromises = new Map(state.renderPromises);
      if (result.isErr()) {
        renderPromises.set(pageId, Promise.resolve(Result.err(result.error)));
        set({ renderPromises });
        return result;
      }
      const page =
        state.pages.get(pageId) ??
        shownAtScale(result.value, state.effectiveScale);
      renderPromises.set(pageId, renderPage(page, renderAbort.signal));
      set({
        layout: state.layout?.withPage(pageId, page) ?? null,
        pages: new Map(state.pages).set(pageId, page),
        renderPromises,
      });
      return Result.ok(page);
    },

    ensureWindowLoaded: (pageIds) => {
      const state = get();
      if (
        pageIds.length === state.activePages.length &&
        pageIds.every((id, index) => id === state.activePages[index])
      ) {
        return;
      }
      const retained = pageBuffer.retain(pageIds);
      const pages = new Map(state.pages);
      const renderPromises = new Map(state.renderPromises);
      for (const id of renderPromises.keys()) {
        if (!retained.has(id)) {
          renderPromises.delete(id);
          pages.delete(id);
        }
      }
      set({ activePages: pageIds, pages, renderPromises });
      const target = state.scrollTo?.pageId;
      if (target && !renderPromises.has(target)) {
        detached(state.ensurePageLoaded(target), "pdf-viewer.load-page");
      }
      for (const id of pageIds) {
        if (id !== target && !renderPromises.has(id)) {
          detached(state.ensurePageLoaded(id), "pdf-viewer.load-page");
        }
      }
    },

    updateContainerWidth: (containerWidth) => {
      const { document, scale, scaleOffset: offset } = get();
      if (containerWidth !== get().containerWidth) {
        set({ containerWidth });
      }
      if (!document) {
        return;
      }
      const next = scaleForWidth(containerWidth, document);
      if (next === scale) {
        return;
      }
      rescale(next, offset, false);
      cancelFitToWidthRerender();
      fitToWidthRerender = setTimeout(() => {
        rescale(get().scale, get().scaleOffset, true);
      }, FIT_TO_WIDTH_RERENDER_DELAY_MS);
    },
  }));

  const destroy = () => {
    cancelFitToWidthRerender();
    renderAbort.abort();
    pageBuffer.clear();
    store.setState({
      document: null,
      noticeChatFieldId: null,
      layout: null,
      pageCount: 0,
      firstPageDimensions: null,
      attachmentLabels: new Map(),
      renderPromises: new Map(),
      pages: new Map(),
      activePages: [],
      readingPageId: null,
      scrollTo: null,
    });
  };

  return { store, destroy };
};

type PDFStoreApi = ReturnType<typeof createPDFStore>["store"];

const PDFStoreContext = createContext<PDFStoreApi | null>(null);

export const usePDFStoreApi = (): PDFStoreApi => {
  const store = use(PDFStoreContext);
  if (!store) {
    panic("usePDFStoreApi must be used within PDFProvider");
  }
  return store;
};

export const usePDFStore = <T,>(selector: (state: PDFStore) => T): T => {
  const store = use(PDFStoreContext);
  if (!store) {
    panic("usePDFStore must be used within PDFProvider");
  }
  return useStore(store, selector);
};

/** Like {@link usePDFStore} but returns `undefined` when rendered
 *  outside a {@link PDFProvider}. Use when the surrounding context is
 *  optional (e.g. the metadata panel can render in a full-view lane
 *  with no peek viewer mounted).
 *
 *  Implemented on top of `useSyncExternalStore` directly so we don't
 *  need a fake `PDFStore` sentinel for `useStore`: when no provider is
 *  present, both the subscribe and snapshot functions are no-ops that
 *  yield `undefined`, which is a stable value across renders. */
export const useOptionalPDFStore = <T,>(
  selector: (state: PDFStore) => T,
): T | undefined => {
  const store = use(PDFStoreContext);
  const subscribe = store?.subscribe ?? noopSubscribe;
  const getSnapshot: () => T | undefined = store
    ? () => selector(store.getState())
    : returnUndefined;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};

const noNoopUnsubscribe = (): void => undefined;
const noopSubscribe = () => noNoopUnsubscribe;
const returnUndefined = (): undefined => undefined;

const Recovery = createContext<PDFFileRecovery | undefined>(undefined);
export const usePDFRecovery = () => use(Recovery);
export type PDFFileRecovery = {
  noticeActions: ReactNode;
  renderFailure: (error: Error, retry: () => void) => ReactNode;
};
type PDFProviderProps = PropsWithChildren<{
  recovery?: PDFFileRecovery | undefined;
  fieldId: string;
  startPage: number;
  /** Names the viewer in telemetry; see {@link RecoverableViewerBoundary}. */
  surface: ViewerSurface;
  initialScaleOffset?: number | undefined;
  /**
   * Previews start with the measured width and fill their box as it changes.
   * The full document passes null to shrink only when the normal reading
   * width would overflow. An explicit zoom takes precedence in both modes.
   */
  fitToWidth: number | null;
  /** `error` replaces the generic failed state for a final failure only. */
  fallback?: PDFPageFallback | undefined;
  onDownload?: (() => void) | undefined;
  onError?: ((error: Error) => void) | undefined;
}>;

type PDFStoreProviderProps = PropsWithChildren<{
  fieldId: string;
  startPage: number;
  initialScaleOffset?: number | undefined;
  fitToWidth: number | null;
  suspense: ReactNode;
}>;

const PDFStoreProvider = ({
  fieldId,
  startPage,
  initialScaleOffset = 0,
  fitToWidth,
  children,
  suspense,
}: PDFStoreProviderProps) => {
  const [{ store, destroy }] = useState(() =>
    createPDFStore({
      fieldId,
      startPage,
      scaleOffset: initialScaleOffset,
      fitToWidth: fitToWidth ?? undefined,
    }),
  );

  useExternalSyncEffect(() => {
    const unregister = registerAnonymizationStore(fieldId, store);
    const cached = getCachedAnonymization(fieldId);
    if (cached) {
      store.setState({ fileAnonymization: cached });
    }
    return () => {
      unregister();
    };
  }, [fieldId, store]);

  useExternalSyncEffect(() => destroy, [destroy]);

  return (
    <PDFStoreContext value={store}>
      <Suspense fallback={suspense}>{children}</Suspense>
    </PDFStoreContext>
  );
};

/**
 * The recoverable boundary sits outside the store, so every retry starts a
 * fresh store and loads the document on a fresh PDF worker.
 */
export const PDFProvider = ({
  recovery,
  fallback,
  onDownload,
  onError,
  surface,
  ...props
}: PDFProviderProps) => (
  <RecoverableViewerBoundary
    renderFailure={recovery?.renderFailure}
    finalFallback={fallback?.error}
    onDownload={onDownload}
    onError={onError}
    pending={fallback?.suspense}
    surface={surface}
  >
    <Recovery value={recovery}>
      <PDFStoreProvider {...props} suspense={fallback?.suspense} />
    </Recovery>
  </RecoverableViewerBoundary>
);
