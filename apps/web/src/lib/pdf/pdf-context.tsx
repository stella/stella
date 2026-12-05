import {
  createContext,
  Suspense,
  use,
  useState,
  useSyncExternalStore,
} from "react";
import type { PropsWithChildren, ReactNode } from "react";

import { panic } from "better-result";
import type { Result } from "better-result";
import { createStore, useStore } from "zustand";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { RecoverableViewerBoundary } from "@/components/viewer/recoverable-viewer-boundary";
import type { ViewerSurface } from "@/components/viewer/recoverable-viewer-boundary";
import { getCoreTranslator } from "@/i18n/translator";
import { getAnalytics } from "@/lib/analytics/provider";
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
import {
  DEFAULT_PAGE_BUFFER_SIZE,
  SCROLL_AREA_VIEWPORT_SELECTOR,
} from "@/lib/pdf/consts";
import type { PDFViewerError } from "@/lib/pdf/pdf-errors";
import { fittedPageWidth } from "@/lib/pdf/pdf-fit-width.logic";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import type { PDFPageFallback } from "@/lib/pdf/pdf-page";
import { renderPage } from "@/lib/pdf/pdf-renderer";
import type { PageViewport, PDFPageProxy } from "@/lib/pdf/pdfjs-loader";
import type { ScrollAnchor } from "@/lib/pdf/utils";
import { captureScrollAnchor } from "@/lib/pdf/utils";

// ── Types ──────────────────────────────────────────

export type PageInfo = {
  proxy: PDFPageProxy;
  originalWidth: number;
  originalHeight: number;
  viewport: PageViewport;
};

export type RenderedPage = {
  canvas: HTMLCanvasElement;
  textLayerDiv: HTMLDivElement;
  viewport: PageViewport;
};

export type RenderPageResult = Result<RenderedPage, PDFViewerError>;

type ScrollToTarget =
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
  pages: Map<string, PageInfo>;
  attachmentLabels: Map<string, string>;
  scale: number;
  fitToWidth: number | undefined;
  scaleOffset: number;
  containerWidth: number;
  scrollTo: PDFScrollTo | null;
  activePages: string[];
  renderPromises: Map<string, Promise<RenderPageResult>>;
};

type PDFActions = {
  setScrollTo: (scrollTo: PDFScrollTo | null) => void;
  setScaleOffset: (offset: number) => void;
  setDocument: (document: PDFDocument) => void;
  updateVisiblePages: (visiblePageIds: string[]) => void;
  isRenderPromiseStale: (
    pageId: string,
    renderPromise: Promise<RenderPageResult>,
  ) => boolean;
  updateContainerWidth: (
    containerWidth: number,
    container: HTMLElement,
  ) => void;
  consumePendingScrollAnchor: () => ScrollAnchor | null;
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

  has(pageId: string) {
    return this.#pageIds.has(pageId);
  }

  markUsed(pageId: string) {
    this.#pageIds.delete(pageId);
    this.#pageIds.set(pageId, true);

    while (this.#pageIds.size > this.#max) {
      const oldestPageId = this.#pageIds.keys().next().value;
      if (oldestPageId === undefined) {
        return;
      }
      this.#pageIds.delete(oldestPageId);
    }
  }

  keys() {
    return [...this.#pageIds.keys()].toReversed();
  }
}

/**
 * How long the fit-to-width scale must hold before the pages are drawn again
 * at it. Until then the existing canvases and text layers are scaled by CSS,
 * so a pane drag does not redraw every page on every frame.
 */
const FIT_TO_WIDTH_RERENDER_DELAY_MS = 150;

const createPDFStore = ({
  fieldId,
  startPage,
  scaleOffset,
  fitToWidth,
}: CreatePDFStoreArgs) => {
  const pageBuffer = new PageBuffer(DEFAULT_PAGE_BUFFER_SIZE);

  let renderAbort: AbortController = new AbortController();
  let originalPageWidth: number | null = null;
  let pendingScrollAnchor: ScrollAnchor | null = null;
  let fitToWidthRerender: ReturnType<typeof setTimeout> | undefined;

  const cancelFitToWidthRerender = () => {
    clearTimeout(fitToWidthRerender);
    fitToWidthRerender = undefined;
  };

  const remapPageViewports = (
    pages: Map<string, PageInfo>,
    scale: number,
  ): Map<string, PageInfo> => {
    const pagesAtScale = new Map<string, PageInfo>();
    for (const [pageId, page] of pages.entries()) {
      const viewport = page.proxy.getViewport({ scale });
      pagesAtScale.set(pageId, {
        ...page,
        viewport,
      });
    }
    return pagesAtScale;
  };

  const buildRenderPromises = ({
    pageIds,
    pages,
    signal,
  }: {
    pageIds: Iterable<string>;
    pages: Map<string, PageInfo>;
    signal: AbortSignal;
  }): Map<string, Promise<RenderPageResult>> => {
    const renderPromises = new Map<string, Promise<RenderPageResult>>();
    for (const pageId of pageIds) {
      const pageInfo = pages.get(pageId);
      if (pageInfo) {
        renderPromises.set(
          pageId,
          renderPage(pageInfo.proxy, pageInfo.viewport, signal),
        );
      }
    }
    return renderPromises;
  };

  const refreshRenderedPagesAtScale = ({
    effectiveScale,
    updates,
  }: {
    effectiveScale: number;
    updates?: Partial<Pick<PDFState, "scale" | "scaleOffset">>;
  }) => {
    cancelFitToWidthRerender();
    renderAbort.abort();
    renderAbort = new AbortController();

    const { pages, activePages } = store.getState();
    const pagesAtEffectiveScale = remapPageViewports(pages, effectiveScale);
    const nextRenderPromises = buildRenderPromises({
      pageIds: activePages,
      pages: pagesAtEffectiveScale,
      signal: renderAbort.signal,
    });

    store.setState({
      ...updates,
      pages: pagesAtEffectiveScale,
      renderPromises: nextRenderPromises,
    });
  };

  const initialAnon = getCachedAnonymization(fieldId) ?? null;

  const store = createStore<PDFStore>((set, get) => ({
    buffer: null,
    fieldId,
    fileAnonymization: initialAnon,
    document: null,
    pages: new Map(),
    attachmentLabels: new Map(),
    scale: 1,
    fitToWidth,
    scaleOffset,
    containerWidth: fitToWidth ?? 0,
    scrollTo: null,
    activePages: [],
    renderPromises: new Map(),

    setScrollTo: (scrollTo) => set({ scrollTo }),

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

      refreshRenderedPagesAtScale({
        effectiveScale: get().scale + nextScaleOffset,
        updates: { scaleOffset: nextScaleOffset },
      });
    },

    setDocument: (document) => {
      if (get().document === document) {
        return;
      }

      cancelFitToWidthRerender();
      renderAbort.abort();
      renderAbort = new AbortController();

      const firstPage = document.pages.values().next();
      const origPageWidth = firstPage.done
        ? null
        : firstPage.value.originalWidth;
      originalPageWidth = origPageWidth;

      const baseDocumentScale =
        fitToWidth !== undefined &&
        fitToWidth > 0 &&
        origPageWidth !== null &&
        origPageWidth > 0
          ? fittedPageWidth(fitToWidth) / origPageWidth
          : document.baseScale;

      const effectiveScale = baseDocumentScale + get().scaleOffset;
      const pagesAtEffectiveScale = remapPageViewports(
        document.pages,
        effectiveScale,
      );

      pageBuffer.clear();

      const orderedPageIds = [...document.pages.keys()];
      const pageCount = orderedPageIds.length;
      const startIndex = Math.min(
        Math.max(0, startPage - 1),
        Math.max(0, pageCount - 1),
      );

      const seedCount = Math.min(DEFAULT_PAGE_BUFFER_SIZE, pageCount);

      // Spiral outward from the start page: [start, +1, -1, +2, -2, ...]
      // Pages are inserted in spiral order, so the outermost pages
      // (farthest from start) are the most recent LRU entries and
      // the start page is the oldest. When scrolling in either
      // direction, the farthest pages on the opposite side are
      // evicted first.
      const spiralIds: string[] = [];
      for (let offset = 0; spiralIds.length < seedCount; offset++) {
        if (offset === 0) {
          const id = orderedPageIds.at(startIndex);
          if (id !== undefined) {
            spiralIds.push(id);
          }
          continue;
        }
        const rightIdx = startIndex + offset;
        if (rightIdx < pageCount) {
          const id = orderedPageIds.at(rightIdx);
          if (id !== undefined) {
            spiralIds.push(id);
          }
        }
        const leftIdx = startIndex - offset;
        if (leftIdx >= 0) {
          const id = orderedPageIds.at(leftIdx);
          if (id !== undefined) {
            spiralIds.push(id);
          }
        }
      }

      for (const id of spiralIds) {
        pageBuffer.markUsed(id);
      }

      const initialRenderPromises = buildRenderPromises({
        pageIds: spiralIds,
        pages: pagesAtEffectiveScale,
        signal: renderAbort.signal,
      });

      const startPageId = orderedPageIds.at(startIndex);

      set({
        document,
        pages: pagesAtEffectiveScale,
        attachmentLabels: document.attachmentLabels,
        scale: baseDocumentScale,
        activePages: pageBuffer.keys(),
        scrollTo:
          startPage > 1 && startPageId !== undefined
            ? { pageId: startPageId }
            : null,
        renderPromises: initialRenderPromises,
      });
    },

    updateVisiblePages: (visiblePageIds) => {
      const { pages } = get();
      const pageIds = Array.from(pages.keys());
      const pageIndexById = new Map(
        pageIds.map((pageId, index) => [pageId, index]),
      );

      const expandedSet = new Set(visiblePageIds);
      for (const pageId of visiblePageIds) {
        const idx = pageIndexById.get(pageId);
        if (idx === undefined) {
          continue;
        }

        const prev = pageIds[idx - 1];
        if (prev !== undefined) {
          expandedSet.add(prev);
        }

        const next = pageIds[idx + 1];
        if (next !== undefined) {
          expandedSet.add(next);
        }
      }

      for (const pageId of expandedSet) {
        pageBuffer.markUsed(pageId);
      }

      const newActivePages = pageBuffer.keys();
      const newActivePageSet = new Set(newActivePages);
      const previousRenderPromises = get().renderPromises;
      const nextRenderPromises = new Map(previousRenderPromises);
      let renderPromisesChanged = false;

      const pageIdsToRender: string[] = [];
      for (const pageId of expandedSet) {
        if (!previousRenderPromises.has(pageId)) {
          pageIdsToRender.push(pageId);
        }
      }

      const addedRenderPromises = buildRenderPromises({
        pageIds: pageIdsToRender,
        pages,
        signal: renderAbort.signal,
      });
      if (addedRenderPromises.size > 0) {
        renderPromisesChanged = true;
      }
      for (const [pageId, promise] of addedRenderPromises.entries()) {
        nextRenderPromises.set(pageId, promise);
      }

      for (const pageId of nextRenderPromises.keys()) {
        if (!newActivePageSet.has(pageId)) {
          nextRenderPromises.delete(pageId);
          renderPromisesChanged = true;
        }
      }

      if (!renderPromisesChanged) {
        set({ activePages: newActivePages });
        return;
      }

      set({
        activePages: newActivePages,
        renderPromises: nextRenderPromises,
      });
    },

    updateContainerWidth: (containerWidth, container) => {
      set({ containerWidth });

      if (originalPageWidth === null || originalPageWidth === 0) {
        return;
      }

      const { scale: currentBaseScale, pages: currentPages } = get();
      const fitToWidthScale =
        fittedPageWidth(containerWidth) / originalPageWidth;

      if (currentBaseScale === fitToWidthScale) {
        return;
      }

      const scrollViewport = container.closest<HTMLElement>(
        SCROLL_AREA_VIEWPORT_SELECTOR,
      );

      if (scrollViewport) {
        pendingScrollAnchor = captureScrollAnchor(scrollViewport);
      }

      const pagesAtFitToWidthScale = remapPageViewports(
        currentPages,
        fitToWidthScale,
      );

      set({
        scale: fitToWidthScale,
        pages: pagesAtFitToWidthScale,
      });

      // Drawing a page replaces its canvas and text layer, which collapses a
      // text selection in progress. Only a changed scale may redraw: an
      // observer that re-reports the same width must leave the pages alone.
      cancelFitToWidthRerender();
      fitToWidthRerender = setTimeout(() => {
        const { scale, scaleOffset: currentScaleOffset } = get();
        refreshRenderedPagesAtScale({
          effectiveScale: scale + currentScaleOffset,
        });
      }, FIT_TO_WIDTH_RERENDER_DELAY_MS);
    },

    consumePendingScrollAnchor: () => {
      const value = pendingScrollAnchor;
      pendingScrollAnchor = null;
      return value;
    },
  }));

  const destroy = () => {
    cancelFitToWidthRerender();
    renderAbort.abort();
    pageBuffer.clear();
    originalPageWidth = null;
    store.setState({
      document: null,
      attachmentLabels: new Map(),
      renderPromises: new Map(),
      pages: new Map(),
      activePages: [],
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

type PDFProviderProps = PropsWithChildren<{
  fieldId: string;
  startPage: number;
  /** Names the viewer in telemetry; see {@link RecoverableViewerBoundary}. */
  surface: ViewerSurface;
  initialScaleOffset?: number | undefined;
  /**
   * The width the pages first fit, measured from the viewer's box; the
   * pages then follow that box as it resizes. Only a viewer that sets its own
   * scale passes `null` (the full-screen page). Required so that no preview
   * draws its pages at the document's own size by leaving it out: preview
   * surfaces mount `MeasuredPdfProvider`, which measures it.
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
 * fresh store and loads the document on a fresh PDF.js worker.
 */
export const PDFProvider = ({
  fallback,
  onDownload,
  onError,
  surface,
  ...props
}: PDFProviderProps) => (
  <RecoverableViewerBoundary
    finalFallback={fallback?.error}
    onDownload={onDownload}
    onError={onError}
    pending={fallback?.suspense}
    surface={surface}
  >
    <PDFStoreProvider {...props} suspense={fallback?.suspense} />
  </RecoverableViewerBoundary>
);
