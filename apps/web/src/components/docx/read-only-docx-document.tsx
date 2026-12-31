import { type Ref, useRef } from "react";

import type { DocxEditorRef } from "@stll/folio-react";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { framePart } from "@/components/frame-part";
import "@stll/folio-react/editor.css";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import {
  useDocxFitZoom,
  useDocxWheelZoom,
} from "@/components/docx-preview-zoom";
import { DocxLoadingShell } from "@/components/docx/docx-loading-shell";

const ReadOnlyDocxViewer = framePart(
  async () => {
    const m = await import("@/components/docx/app-docx-editor");
    return { default: m.DocxEditor };
  },
  "inline",
  () => <DocxLoadingShell />,
);

/**
 * A Word document drawn read-only from its bytes, fitted to its container
 * and zoomed by `scaleOffset` and the wheel. A stored document opened full
 * screen and a document inside a file (an attachment, a container's member)
 * both draw through it. The editor loads on first use.
 */
export const ReadOnlyDocxDocument = ({
  documentBuffer,
  fileName,
  scaleOffset,
}: {
  documentBuffer: ArrayBuffer;
  fileName: string;
  scaleOffset: number;
}) => {
  const { containerRef: fitZoomRef, fitZoom: targetZoom } = useDocxFitZoom({
    fit: { type: "editor" },
    scaleOffset,
  });
  return (
    <ReadOnlyDocxViewport
      documentBuffer={documentBuffer}
      fileName={fileName}
      targetZoom={targetZoom}
      fitZoomRef={fitZoomRef}
    />
  );
};

export const ReadOnlyDocxViewport = ({
  documentBuffer,
  fileName,
  targetZoom,
  fitZoomRef,
  onWheelZoom,
}: {
  documentBuffer: ArrayBuffer;
  fileName: string;
  targetZoom: number;
  fitZoomRef?: Ref<HTMLDivElement>;
  onWheelZoom?: (delta: number) => void;
}) => {
  const editorRef = useRef<DocxEditorRef>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // A stable ref callback, so React does not detach and re-attach the
  // fit-zoom observer every render.
  const composedContainerRef = useComposedRefs(containerRef, fitZoomRef);

  useLayoutSyncEffect(() => {
    const editor = editorRef.current;
    if (!editor || editor.getZoom() === targetZoom) {
      return undefined;
    }
    const root = editor.getScrollRoot();
    const atStart = root?.scrollTop === 0;
    editor.setZoom(targetZoom);
    // Folio anchors zoom at the viewport center. Keep the first lines of a
    // short design visible until the reader has scrolled into the document.
    if (!onWheelZoom || !root || !atStart) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => {
      root.scrollTop = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [targetZoom, onWheelZoom]);
  // The host handles each pinch once, including the scale shown by its controls.
  useDocxWheelZoom(containerRef, editorRef, onWheelZoom);

  return (
    <div ref={composedContainerRef} className="h-full overflow-auto">
      <ReadOnlyDocxViewer
        ref={editorRef}
        accessibleName={fileName}
        className="folio-docx-preview h-full"
        autoOpenReviewSidebar={false}
        documentBuffer={documentBuffer}
        enableWheelZoom={false}
        initialZoom={targetZoom}
        mode="viewing"
        preserveDocumentWhileLoading
        readOnly
        showToolbar={false}
        showZoomControl={false}
      />
    </div>
  );
};
