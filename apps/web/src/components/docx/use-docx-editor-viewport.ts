import type { RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import {
  useDocxFitZoom,
  useDocxWheelZoom,
} from "@/components/docx-preview-zoom";
import { useDocxFind } from "@/components/docx/use-docx-find";
import type { DocumentTimingSurface } from "@/lib/analytics/types";
import { useFindSurface } from "@/lib/find-owner";

/** The inspector docks the editor beside the page; full view owns the page. */
export type DocxEditorSurface = "fullView" | "inspector";

export const DOCX_TIMING_SURFACE = {
  fullView: "full-view",
  inspector: "inspector",
} as const satisfies Record<DocxEditorSurface, DocumentTimingSurface>;

type UseDocxEditorViewportOptions = {
  containerRef: RefObject<HTMLDivElement | null>;
  editorRef: RefObject<DocxEditorRef | null>;
  onWheelZoom?: ((deltaY: number, fitZoom: number) => void) | undefined;
  scaleOffset: number;
  surface: DocxEditorSurface;
};

/** Fits the page to the container and routes Cmd/Ctrl+F for the surface. */
export const useDocxEditorViewport = ({
  containerRef,
  editorRef,
  onWheelZoom,
  scaleOffset,
  surface,
}: UseDocxEditorViewportOptions) => {
  // A nudge from the fit starts at the zoom the editor's own fit-width shows.
  const {
    containerRef: fitZoomRef,
    baseZoom,
    fitZoom: targetZoom,
  } = useDocxFitZoom({
    fit: { type: "editor" },
    scaleOffset,
  });
  const zoomMode = scaleOffset === 0 ? "fit-width" : "manual-offset";
  // Switching initialZoom back to fit-width reattaches Folio's inner-viewport
  // observer; a numeric setZoom here would override that first fit measurement.
  useExternalSyncEffect(() => {
    if (zoomMode === "manual-offset") {
      editorRef.current?.setZoom(targetZoom);
    }
  }, [editorRef, zoomMode, targetZoom]);
  // Stable ref callback so React doesn't detach/re-attach the fit-zoom
  // ResizeObserver every render.
  const wheelRef = useDocxWheelZoom(
    editorRef,
    onWheelZoom ? (deltaY) => onWheelZoom(deltaY, baseZoom) : undefined,
  );
  const composedContainerRef = useComposedRefs<HTMLDivElement>(
    containerRef,
    fitZoomRef,
    wheelRef,
  );
  // Full view leaves Cmd+F to Folio's own dialog, which has the whole
  // viewport to sit in; only the docked inspector needs its own bar.
  const find = useDocxFind({
    containerRef,
    editorRef,
    enabled: surface === "inspector",
  });
  // The full view is a surface of the registry too, or the inspector docked
  // beside it (a reference preview, a DOCX tab) would take a press with the
  // caret in this editor and open its bar over Folio's dialog. Folio answers a
  // press inside its own root itself (`keyboardShortcuts="editor"` on the
  // editor, which also keeps print, replace and delete-table); the registry
  // sends it the presses outside, which is what Folio's page-wide binding used
  // to give the reader.
  useFindSurface({
    enabled: surface === "fullView",
    onFind: () => editorRef.current?.openFind(),
    owner: "document",
    root: containerRef,
    scope: "app",
  });

  // Only the host consumes wheel events, so each pinch applies once.
  const zoomProps = {
    enableWheelZoom: false,
    initialZoom: zoomMode === "fit-width" ? "fit-width" : targetZoom,
  } as const;
  return { composedContainerRef, find, targetZoom, zoomProps };
};
