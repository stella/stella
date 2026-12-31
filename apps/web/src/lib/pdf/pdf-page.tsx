import { Suspense, use, useDeferredValue, useRef } from "react";
import type { CSSProperties, ReactNode } from "react";

import { Result } from "better-result";
import { useShallow } from "zustand/react/shallow";

import { useLayoutSyncEffect } from "@stll/ui/effects";
import { Skeleton } from "@stll/ui/skeleton";
import { SEARCH_HIT_MARK, textMarkClass } from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import { documentOpenTiming } from "@/lib/analytics/document-open-timing";
import type { DocumentTimingSurface } from "@/lib/analytics/types";
import {
  PAGE_ID_ATTRIBUTE,
  SCROLL_AREA_VIEWPORT_SELECTOR,
  TEXT_LAYER_ATTRIBUTE,
} from "@/lib/pdf/consts";
import { PDFBrowserUnsupported } from "@/lib/pdf/pdf-browser-unsupported";
import { usePDFStore, usePDFStoreApi } from "@/lib/pdf/pdf-context";
import type {
  PDFScrollTo,
  RenderedPage,
  RenderPageResult,
} from "@/lib/pdf/pdf-context";
import { PDFErrorBoundary } from "@/lib/pdf/pdf-error-boundary";
import type { PDFErrorFallback } from "@/lib/pdf/pdf-error-boundary";
import { isPDFSearchMatchScrollRequest } from "@/lib/pdf/pdf-page-scroll.logic";
import type { PDFSearchBox } from "@/lib/pdf/pdf-search";
import { toPDFSearchViewportBox } from "@/lib/pdf/pdf-search";
import {
  getCenteredSearchMatchScrollTop,
  readScrollPaddingBlockEnd,
} from "@/lib/search-match-navigation";

import { InlinePageContext } from "./page-editor/inline-page-context";

type PDFPageSearchMatch = {
  boxes: readonly PDFSearchBox[];
  matchIndex: number;
};

export type PDFPageFallback = {
  suspense?: ReactNode | undefined;
  error?: PDFErrorFallback | undefined;
};

export type PDFPageProps = {
  pageId: string;
  activeSearchMatchIndex?: number | undefined;
  searchMatches?: readonly PDFPageSearchMatch[] | undefined;
  /** Render function instead of ReactNode so the
   *  reference stays stable across parent re-renders,
   *  letting PDFPage skip unnecessary renders. */
  renderOverlay?: ((pageId: string) => ReactNode) | undefined;
  fallback?: PDFPageFallback | undefined;
  /** When set, ends a pending `pdf-open` key-action timing once the first
   *  visible page canvas mounts into the DOM. */
  timingSurface?: DocumentTimingSurface | undefined;
};

const EMPTY_SEARCH_MATCHES: readonly PDFPageSearchMatch[] = [];

export const PDFPage = ({
  pageId,
  activeSearchMatchIndex,
  searchMatches = EMPTY_SEARCH_MATCHES,
  renderOverlay,
  fallback,
  timingSurface,
}: PDFPageProps) => {
  const [page, renderPromise] = usePDFStore(
    useShallow((s) => [
      s.pages.get(pageId) ?? s.firstPageDimensions,
      s.renderPromises.get(pageId),
    ]),
  );
  const editor = use(InlinePageContext);
  const number = usePDFStore((s) =>
    editor && s.document?.pageSource === "document"
      ? s.document.getPageNumberForId(pageId)
      : undefined,
  );
  const deferredPromise = useDeferredValue(renderPromise);
  const store = usePDFStoreApi();

  if (!page) {
    return null;
  }

  return (
    <div
      {...{ [PAGE_ID_ATTRIBUTE]: pageId }}
      onPointerUp={(event) => {
        if (
          !editor ||
          number === undefined ||
          !event.isPrimary ||
          event.button !== 0 ||
          event.defaultPrevented ||
          event.detail > 1 ||
          event.shiftKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          !(event.target instanceof Element) ||
          !event.target.closest("[data-pdf-content]")
        ) {
          return;
        }
        const selection = window.getSelection();
        if (
          selection &&
          !selection.isCollapsed &&
          (!event.currentTarget.contains(selection.anchorNode) ||
            !event.currentTarget.contains(selection.focusNode))
        ) {
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const selected =
          selection && !selection.isCollapsed && selection.rangeCount === 1
            ? selection.getRangeAt(0).getBoundingClientRect()
            : null;
        const x = selected ? selected.left + selected.width / 2 : event.clientX;
        const y = selected ? selected.top + selected.height / 2 : event.clientY;
        editor.activate(
          {
            page: number,
            x: (x - rect.left) / rect.width,
            y: (y - rect.top) / rect.height,
            selection: selection?.toString() ?? "",
            caret:
              selection?.anchorNode?.parentElement === event.target
                ? selection.anchorOffset
                : undefined,
          },
          event,
        );
      }}
      className="relative mx-auto border-transparent"
      style={{
        "--total-scale-factor": "var(--scale-factor)",
        backgroundColor: "var(--document-preview-page, var(--background))",
        width: `calc(var(--total-scale-factor) * ${page.originalWidth}px)`,
        height: `calc(var(--total-scale-factor) * ${page.originalHeight}px)`,
      }}
    >
      <PDFErrorBoundary
        fallback={fallback?.error}
        onError={() => {
          const state = store.getState();
          if (state.scrollTo?.pageId === pageId) {
            state.setScrollTo(null);
          }
        }}
      >
        <Suspense fallback={fallback?.suspense ?? <PDFPageSkeleton />}>
          {deferredPromise ? (
            <>
              <PDFPageContent
                pageId={pageId}
                renderPromise={deferredPromise}
                timingSurface={timingSurface}
              />
              <PDFSearchHighlights
                activeMatchIndex={activeSearchMatchIndex}
                matches={searchMatches}
                pageId={pageId}
              />
              {renderOverlay?.(pageId)}
              {number !== undefined ? editor?.overlay(number) : null}
            </>
          ) : (
            (fallback?.suspense ?? <PDFPageSkeleton />)
          )}
        </Suspense>
      </PDFErrorBoundary>
    </div>
  );
};

const PDFPageSkeleton = () => (
  <Skeleton className="absolute inset-0 h-full w-full rounded-none" />
);

type PDFPageContentProps = {
  pageId: string;
  renderPromise: Promise<RenderPageResult>;
  timingSurface?: DocumentTimingSurface | undefined;
};

const PDFPageContent = ({
  pageId,
  renderPromise,
  timingSurface,
}: PDFPageContentProps) => {
  const result = use(renderPromise);

  if (Result.isError(result)) {
    if (result.error.code === "CANCELLED") {
      return null;
    }
    if (result.error.code === "BROWSER_UNSUPPORTED") {
      return <PDFBrowserUnsupported />;
    }
    throw result.error;
  }

  return (
    <PDFPageLayers
      pageId={pageId}
      renderPromise={renderPromise}
      rendered={result.value}
      timingSurface={timingSurface}
    />
  );
};

const PDFPageLayers = ({
  pageId,
  renderPromise,
  rendered,
  timingSurface,
}: PDFPageContentProps & { rendered: RenderedPage }) => {
  const fieldId = usePDFStore((s) => s.fieldId);
  const isRenderPromiseStale = usePDFStore((s) => s.isRenderPromiseStale);
  const canvasRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const { textLayerDiv } = rendered;
  // Moving an existing text layer in the DOM collapses the native selection,
  // so it is mounted apart from the canvas, which every redraw replaces.
  useLayoutSyncEffect(() => {
    textLayerDiv.setAttribute(TEXT_LAYER_ATTRIBUTE, pageId);
    textRef.current?.append(textLayerDiv);
    return () => {
      textLayerDiv.remove();
    };
  }, [pageId, textLayerDiv]);
  useLayoutSyncEffect(() => {
    canvasRef.current?.append(rendered.canvas);
    if (timingSurface !== undefined && canvasRef.current !== null) {
      const viewportEl = canvasRef.current.closest(
        SCROLL_AREA_VIEWPORT_SELECTOR,
      );
      if (viewportEl === null) {
        documentOpenTiming.pdfReady(fieldId, timingSurface);
      } else {
        const pageRect = canvasRef.current.getBoundingClientRect();
        const viewportRect = viewportEl.getBoundingClientRect();
        const intersectsViewport =
          pageRect.bottom > viewportRect.top &&
          pageRect.top < viewportRect.bottom &&
          pageRect.right > viewportRect.left &&
          pageRect.left < viewportRect.right;
        if (intersectsViewport) {
          documentOpenTiming.pdfReady(fieldId, timingSurface);
        }
      }
    }
    return () => {
      rendered.canvas.remove();
      if (isRenderPromiseStale(pageId, renderPromise)) {
        rendered.canvas.width = 0;
        rendered.canvas.height = 0;
      }
    };
  }, [
    fieldId,
    isRenderPromiseStale,
    pageId,
    renderPromise,
    rendered,
    timingSurface,
  ]);

  return (
    <>
      <div
        data-pdf-content=""
        ref={canvasRef}
        className="size-full overflow-hidden"
        style={{ filter: "var(--pdf-page-filter, none)" }}
      />
      <div
        data-pdf-content=""
        ref={textRef}
        className="[&_span::selection]:bg-foreground/25 [&_br]:absolute [&_br]:z-1 [&_br]:origin-top-left [&_br]:cursor-text [&_br]:whitespace-pre [&_br]:text-transparent [&_br::selection]:bg-transparent [&_span]:absolute [&_span]:z-1 [&_span]:origin-top-left [&_span]:cursor-text [&_span]:whitespace-pre [&_span]:text-transparent"
      />
    </>
  );
};

type PDFSearchHighlightsProps = {
  activeMatchIndex?: number | undefined;
  matches: readonly PDFPageSearchMatch[];
  pageId: string;
};

const PDFSearchHighlights = ({
  activeMatchIndex,
  matches,
  pageId,
}: PDFSearchHighlightsProps) => {
  const viewport = usePDFStore((state) => state.pages.get(pageId)?.viewport);
  const scrollTo = usePDFStore((state) => state.scrollTo);

  if (!viewport || matches.length === 0) {
    return null;
  }

  return (
    <div
      aria-hidden={true}
      className="pointer-events-none absolute inset-0 z-2"
      data-search-highlight-layer={true}
    >
      {matches.flatMap((match) =>
        match.boxes.map((box, boxIndex) => {
          const viewportBox = toPDFSearchViewportBox(box, viewport);
          if (
            !viewportBox ||
            viewportBox.width <= 0 ||
            viewportBox.height <= 0
          ) {
            return null;
          }
          const isActive = match.matchIndex === activeMatchIndex;

          return (
            <PDFSearchHighlightBox
              boxIndex={boxIndex}
              isActive={isActive}
              key={`${match.matchIndex}:${box.x}:${box.y}:${box.width}:${box.height}`}
              matchIndex={match.matchIndex}
              pageId={pageId}
              scrollTo={scrollTo}
              style={viewportBox}
            />
          );
        }),
      )}
    </div>
  );
};

type PDFSearchHighlightBoxProps = {
  boxIndex: number;
  isActive: boolean;
  matchIndex: number;
  pageId: string;
  scrollTo: PDFScrollTo | null;
  style: CSSProperties;
};

const PDFSearchHighlightBox = ({
  boxIndex,
  isActive,
  matchIndex,
  pageId,
  scrollTo,
  style,
}: PDFSearchHighlightBoxProps) => {
  const store = usePDFStoreApi();
  const shouldCenter =
    boxIndex === 0 &&
    isActive &&
    isPDFSearchMatchScrollRequest({ matchIndex, pageId, scrollTo });
  const highlightRef = (element: HTMLDivElement | null) => {
    if (!element || !shouldCenter) {
      return;
    }

    // The page ref first aligns the requested page. Centre the match in the
    // following frame, using post-alignment geometry, and consume only the
    // same request so a newer citation/anonymization jump cannot be cleared.
    requestAnimationFrame(() => {
      if (
        !element.isConnected ||
        element.dataset["active"] !== "true" ||
        !isPDFSearchMatchScrollRequest({
          matchIndex,
          pageId,
          scrollTo: store.getState().scrollTo,
        })
      ) {
        return;
      }
      const scrollViewport = element.closest<HTMLElement>(
        SCROLL_AREA_VIEWPORT_SELECTOR,
      );
      if (!scrollViewport) {
        return;
      }
      const containerRect = scrollViewport.getBoundingClientRect();
      const matchRect = element.getBoundingClientRect();
      scrollViewport.scrollTo({
        top: getCenteredSearchMatchScrollTop({
          containerHeight: containerRect.height,
          containerTop: containerRect.top,
          currentScrollTop: scrollViewport.scrollTop,
          matchHeight: matchRect.height,
          matchTop: matchRect.top,
          obscuredBlockEnd: readScrollPaddingBlockEnd(scrollViewport),
        }),
      });
      store.getState().setScrollTo(null);
    });
  };

  return (
    <div
      ref={highlightRef}
      className={cn(
        "search-document-highlight absolute",
        textMarkClass({
          ...SEARCH_HIT_MARK,
          state: isActive ? "active" : "rest",
        }),
      )}
      data-active={isActive ? "true" : undefined}
      data-search-highlight={true}
      data-search-match-index={matchIndex}
      style={style}
    />
  );
};
