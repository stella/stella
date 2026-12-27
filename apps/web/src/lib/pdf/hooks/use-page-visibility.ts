import { useRef } from "react";
import type { RefObject } from "react";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";

import {
  PAGE_ID_ATTRIBUTE,
  SCROLL_AREA_VIEWPORT_SELECTOR,
} from "@/lib/pdf/consts";
import { usePDFExternalPageSync } from "@/lib/pdf/hooks/use-pdf-external-page-sync";
import { usePDFStore, usePDFStoreApi } from "@/lib/pdf/pdf-context";
import type { PDFLayout } from "@/lib/pdf/pdf-layout.logic";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import {
  getPDFPageScrollTop,
  getTargetScrollTop,
} from "@/lib/pdf/pdf-page-scroll.logic";
import { readScrollPaddingBlockEnd } from "@/lib/search-match-navigation";

type UsePageVisibilityProps = {
  containerRef: RefObject<HTMLDivElement | null>;
  document: PDFDocument;
  page: number | undefined;
  scale: number;
  onPageChanged?: ((page: number) => void) | undefined;
};

type Geometry = ReturnType<PDFLayout["geometry"]>;

const parseCssPx = (value: string): number =>
  parseDecimalToken(value.trim().replace(/px$/u, "")).unwrapOr(0);

export const usePageVisibility = ({
  containerRef,
  document: pdf,
  page,
  scale,
  onPageChanged,
}: UsePageVisibilityProps) => {
  const store = usePDFStoreApi();
  const layout = usePDFStore((s) => (s.document === pdf ? s.layout : null));
  const scrollTo = usePDFStore((s) => s.scrollTo);
  const ready = usePDFStore(
    (s) =>
      s.scrollTo !== null &&
      s.activePages.includes(s.scrollTo.pageId) &&
      s.renderPromises.has(s.scrollTo.pageId),
  );
  const geometry = layout?.geometry(scale);
  const previous = useRef<{
    pdf: PDFDocument;
    layout: PDFLayout | null;
    geometry: Geometry;
    scale: number;
    scaleOffset: number;
    top: number;
  } | null>(null);
  const lastReportedPageRef = useRef<number | null>(null);
  const report = useLatestCallback((number: number) => {
    if (number !== lastReportedPageRef.current) {
      lastReportedPageRef.current = number;
      onPageChanged?.(number);
    }
  });
  usePDFExternalPageSync({ page, document: pdf, lastReportedPageRef });

  useLayoutSyncEffect(() => {
    const container = containerRef.current;
    const viewport = container?.closest<HTMLElement>(
      SCROLL_AREA_VIEWPORT_SELECTOR,
    );
    if (!container || !viewport || !geometry) {
      return undefined;
    }
    const { pageCount, getPageIdForNumber, getPageNumberForId } = pdf;
    const state = store.getState();
    const style = getComputedStyle(container);
    const inset = parseCssPx(style.paddingTop) + parseCssPx(style.marginTop);
    const target = state.scrollTo && getPageNumberForId(state.scrollTo.pageId);
    const old = previous.current;
    if (target !== undefined && target !== null) {
      const mounted = ready
        ? container
            .querySelector<HTMLElement>(
              `[${PAGE_ID_ATTRIBUTE}="${CSS.escape(getPageIdForNumber(target))}"]`,
            )
            ?.getBoundingClientRect()
        : undefined;
      const pageTop =
        mounted && mounted.height > 0
          ? getPDFPageScrollTop({
              currentScrollTop: viewport.scrollTop,
              pageTop: mounted.top,
              viewportTop: viewport.getBoundingClientRect().top,
            })
          : inset + geometry.top(target);
      const pageViewport = state.pages.get(
        getPageIdForNumber(target),
      )?.viewport;
      viewport.scrollTop = getTargetScrollTop({
        pageTop,
        target: state.scrollTo?.target,
        viewport: pageViewport,
        containerHeight: viewport.clientHeight,
        obscuredBlockEnd: readScrollPaddingBlockEnd(viewport),
      });
    } else if (
      old?.pdf === pdf &&
      (old.layout !== layout || old.scale !== scale) &&
      old.top > 0
    ) {
      // Zoom about the viewport centre (including resets back to offset 0).
      // Measurements and pane resizes preserve the first visible line even if
      // the browser clamped scrollTop.
      const pivot =
        old.scaleOffset !== state.scaleOffset ? viewport.clientHeight / 2 : 0;
      const offset = old.top + pivot - inset;
      const anchor = old.geometry.pageAt(offset);
      const fraction =
        (offset - old.geometry.top(anchor)) /
        (old.geometry.top(anchor + 1) - old.geometry.top(anchor));
      viewport.scrollTop =
        inset +
        geometry.top(anchor) +
        fraction * (geometry.top(anchor + 1) - geometry.top(anchor)) -
        pivot;
    }

    const update = () => {
      const current = store.getState();
      if (current.document !== pdf || current.layout !== layout) {
        return;
      }
      previous.current = {
        pdf,
        layout,
        geometry,
        scale,
        scaleOffset: current.scaleOffset,
        top: viewport.scrollTop,
      };
      const top = viewport.scrollTop - inset;
      const bottom = top + viewport.clientHeight;
      const first = geometry.pageAt(top);
      const last = geometry.pageAt(Math.max(top, bottom - 1));
      const numbers = new Set<number>();
      let leading = first;
      let mostVisible = 0;
      for (
        let i = Math.max(1, first - 1);
        i <= Math.min(pageCount, last + 1);
        i++
      ) {
        numbers.add(i);
        const start = geometry.top(i);
        const end = geometry.top(i + 1);
        const visible =
          (Math.min(bottom, end) - Math.max(top, start)) / (end - start);
        if (visible > mostVisible) {
          mostVisible = visible;
          leading = i;
        }
      }
      const selection = container.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        for (const element of container.querySelectorAll(
          `[${PAGE_ID_ATTRIBUTE}]`,
        )) {
          const number = getPageNumberForId(
            element.getAttribute(PAGE_ID_ATTRIBUTE) ?? "",
          );
          if (number !== undefined && range.intersectsNode(element)) {
            numbers.add(number);
          }
        }
      }
      const request = current.scrollTo;
      const destination = request && getPageNumberForId(request.pageId);
      if (destination !== undefined && destination !== null) {
        numbers.add(destination);
      }
      const ids = [...numbers]
        .toSorted((a, b) => a - b)
        .map(getPageIdForNumber);
      current.ensureWindowLoaded(ids);
      if (!request && mostVisible > 0) {
        const readingPageId = getPageIdForNumber(leading);
        if (current.readingPageId !== readingPageId) {
          store.setState({ readingPageId });
        }
        report(leading);
      }
    };
    update();
    if (
      ready &&
      state.scrollTo &&
      scrollTo === state.scrollTo &&
      (!state.scrollTo.target ||
        state.scrollTo.target.kind === "documentMark" ||
        state.scrollTo.target.kind === "displayedBox" ||
        !state.pages.has(state.scrollTo.pageId))
    ) {
      state.setScrollTo(null);
    }
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    viewport.addEventListener("scroll", update, { passive: true });
    container.ownerDocument.addEventListener("selectionchange", update);
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", update);
      container.ownerDocument.removeEventListener("selectionchange", update);
    };
  }, [
    containerRef,
    geometry,
    layout,
    pdf,
    ready,
    report,
    scale,
    scrollTo,
    store,
  ]);

  return geometry;
};
