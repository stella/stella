import { useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";

import { panic } from "better-result";

import { fitWidthZoom } from "@stll/folio-core/paged-layout/fitWidthZoom";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { useObservedValue } from "@stll/ui/effects-dom";

import { DOCX_PAGE_WIDTH } from "@/components/docx/docx-page.logic";
import type { ZoomDirection } from "@/components/inspector/zoom-controls";

// Target the typical Word text area (page minus ~1-inch margins on
// each side at 96 DPI). Fitting to this rather than the full 816px
// page keeps the body text full-width in the inspector instead of
// leaving the page margins as dead whitespace. The page edges then
// overflow horizontally and the user can scroll to inspect margins.
const DOCX_TEXT_AREA_WIDTH = 624;

// Fit target for whole-page surfaces: inflating the page width by a per-side
// gutter reserves ~7.5% of the container width as symmetric breathing space,
// so the fitted page never touches the panel edges.
const DOCX_PAGE_SIDE_GUTTER = 0.075;
export const DOCX_PAGE_FIT_WIDTH =
  DOCX_PAGE_WIDTH / (1 - 2 * DOCX_PAGE_SIDE_GUTTER);
const DOCX_FIT_PADDING = 4;
const DOCX_DEFAULT_ZOOM = 1;
const DOCX_MIN_ZOOM = 0.25;
const DOCX_MAX_ZOOM = 2;
const DOCX_PINCH_SENSITIVITY = 0.005;

type ZoomableDocxEditor = {
  getZoom: () => number;
  setZoom: (zoom: number) => void;
};

const clampDocxZoom = (zoom: number) =>
  Math.max(DOCX_MIN_ZOOM, Math.min(DOCX_MAX_ZOOM, zoom));

type DocxFitZoomResult = {
  containerRef: Dispatch<SetStateAction<HTMLElement | null>>;
  fitZoom: number;
  baseZoom: number;
};

/**
 * How a view fits a DOCX page to its container:
 * - `editor`: the whole page, by the rule Folio's editor fits with
 *   (`fitWidthZoom`), for the editor and every view that stands in for it
 *   (its loading sheet, a zoom nudged from the fit, the read-only viewer), so
 *   the page keeps its box when the editor replaces them;
 * - `width`: `fitWidth` px fitted to the container, up to `maxAutoZoom`. The
 *   Word text area (the default) fills the panel with body text and lets the
 *   page margins overflow; the full page plus a gutter allowance fits the
 *   whole page with the spare width as symmetric side padding.
 */
type DocxFit =
  | { type: "editor" }
  | { type: "width"; fitWidth?: number; maxAutoZoom?: number };

type DocxFitZoomOptions = {
  fit: DocxFit;
  /** Added to the auto-fit zoom after clamping (a manual zoom nudge). */
  scaleOffset?: number;
};

export const useDocxFitZoom = ({
  fit,
  scaleOffset = 0,
}: DocxFitZoomOptions): DocxFitZoomResult => {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  // The fit as primitives, so a caller's fresh `fit` object does not
  // re-subscribe the observer.
  const fitType = fit.type;
  const fitWidth =
    fit.type === "width" ? (fit.fitWidth ?? DOCX_TEXT_AREA_WIDTH) : null;
  const maxAutoZoom =
    fit.type === "width" ? (fit.maxAutoZoom ?? DOCX_MAX_ZOOM) : null;

  // The container is held in state (`ref={containerRef}`): the real container
  // only appears after a loading fallback unmounts, and the observer follows
  // whichever node is attached, once per node lifetime.
  const fitZoom = useObservedValue<HTMLElement, number>(
    container,
    (node, emit) => {
      // The widest scrollbar edge seen so far, which the editor's fit keeps.
      let reservedEdge = 0;
      const updateZoom = () => {
        const { clientWidth, offsetWidth } = node;
        if (clientWidth <= 0) {
          return;
        }
        switch (fitType) {
          case "editor": {
            const editorFit = fitWidthZoom({
              clientWidth,
              offsetWidth,
              pageWidth: DOCX_PAGE_WIDTH,
              reservedEdge,
            });
            reservedEdge = editorFit.reservedEdge;
            if (editorFit.zoom !== null) {
              emit(clampDocxZoom(editorFit.zoom));
            }
            return;
          }
          case "width": {
            const availableWidth = Math.max(
              1,
              clientWidth - DOCX_FIT_PADDING * 2,
            );
            const cappedFitZoom = Math.min(
              maxAutoZoom ?? DOCX_MAX_ZOOM,
              availableWidth / (fitWidth ?? DOCX_TEXT_AREA_WIDTH),
            );
            emit(clampDocxZoom(Math.round(cappedFitZoom * 100) / 100));
            return;
          }
          default: {
            fitType satisfies never;
            panic("Unhandled DOCX fit");
          }
        }
      };

      updateZoom();
      // Belt-and-braces retry on the next frame for surfaces
      // where the parent finishes sizing after our first measure
      // (e.g., inspector pane expanding on the same commit as
      // the docx tab opening).
      const rafId = requestAnimationFrame(updateZoom);
      const observer = new ResizeObserver(updateZoom);
      observer.observe(node);

      return () => {
        cancelAnimationFrame(rafId);
        observer.disconnect();
      };
    },
    [fitType, fitWidth, maxAutoZoom],
    DOCX_DEFAULT_ZOOM,
  );

  return {
    containerRef: setContainer,
    baseZoom: fitZoom,
    fitZoom: clampDocxZoom(fitZoom + scaleOffset),
  };
};

const DOCX_ZOOM_STEP = 0.2;
const stepZoom = (current: number, delta: number) =>
  Math.round(clampDocxZoom(current + delta) * 100) / 100;

// Limit the stored offset as well as the rendered zoom. A reverse pinch
// should move immediately, even after a long gesture against the limit.
export const getDocxWheelZoomScaleOffset = (
  offset: number,
  deltaY: number,
  fit: number,
) => {
  const current = clampDocxZoom(fit + offset);
  const next = stepZoom(current, -deltaY * DOCX_PINCH_SENSITIVITY);
  return Math.round((next - fit) * 100) / 100;
};

/** Keep manual zoom across document regeneration. Reset follows the current width. */
export const useDocxPreviewZoom = () => {
  const { containerRef, fitZoom } = useDocxFitZoom({ fit: { type: "editor" } });
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  const targetZoom = manualZoom ?? fitZoom;
  const adjust = (delta: number) => {
    setManualZoom((current) => {
      const next = stepZoom(current ?? fitZoom, delta);
      return next === fitZoom ? null : next;
    });
  };
  return {
    containerRef,
    targetZoom,
    onWheelZoom: (deltaY: number) => adjust(-deltaY * DOCX_PINCH_SENSITIVITY),
    controls: {
      level: targetZoom / fitZoom,
      atMin: targetZoom <= DOCX_MIN_ZOOM,
      atMax: targetZoom >= DOCX_MAX_ZOOM,
      onReset: () => setManualZoom(null),
      onZoom: (direction: ZoomDirection) =>
        adjust(direction === "in" ? DOCX_ZOOM_STEP : -DOCX_ZOOM_STEP),
    },
  };
};

export const useDocxWheelZoom = (
  editorRef: RefObject<ZoomableDocxEditor | null>,
  onWheelZoom?: (deltaY: number) => void,
) => {
  const applyWheel = useLatestCallback((deltaY: number) => {
    if (onWheelZoom) {
      onWheelZoom(deltaY);
    } else {
      const editor = editorRef.current;
      editor?.setZoom(
        stepZoom(editor.getZoom(), -deltaY * DOCX_PINCH_SENSITIVITY),
      );
    }
  });
  // The actual viewport can mount after a loading shell. Follow its node.
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useExternalSyncEffect(() => {
    if (!container) {
      return undefined;
    }
    // Mac trackpads send fractional deltas. Keep the remainder so rounding
    // each zoom level to a percentage cannot swallow a slow pinch.
    let remainder = 0;

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) {
        return;
      }
      event.preventDefault();

      const total = remainder + event.deltaY;
      const quantum = 0.01 / DOCX_PINCH_SENSITIVITY;
      const deltaY = Math.trunc(total / quantum) * quantum;
      remainder = total - deltaY;
      if (deltaY === 0) {
        return;
      }
      applyWheel(deltaY);
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      container.removeEventListener("wheel", handleWheel);
    };
  }, [container, applyWheel]);
  return setContainer;
};
