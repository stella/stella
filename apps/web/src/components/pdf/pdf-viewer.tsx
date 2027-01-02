import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { framePart } from "@/components/frame-part";
import { PdfSignPlacementLayer } from "@/components/inspector/pdf-sign-placement-viewer";
import { DocumentMarkPageLayer } from "@/components/pdf/annotations/document-marks-layer";
import { CreatingBBoxes } from "@/components/pdf/creating-citations";
import { HiddenTextPageLayer } from "@/components/pdf/hidden-text/hidden-text-page-layer";
import { PageAnonymization } from "@/components/pdf/page-anonymization";
import { PageCitation } from "@/components/pdf/page-citation";
import { PdfSelectionActions } from "@/components/pdf/pdf-selection-actions";
import {
  PDF_VIEWPORT_CLASS,
  PDF_VIEWPORT_CONTENT_CLASS,
} from "@/components/pdf/pdf-viewer.pending";
import { DefaultPendingComponent } from "@/components/route-components";
import { detached } from "@/lib/detached";
import { fileOptions } from "@/lib/files/queries";
import { resolvePDFInvertColors } from "@/lib/pdf/pdf-color-mode";
import { usePDFStore } from "@/lib/pdf/pdf-context";
import { PDFPage } from "@/lib/pdf/pdf-page";
import { PDFViewport } from "@/lib/pdf/pdf-viewport";
import { getPDFWheelZoomScaleOffset } from "@/lib/pdf/pdf-zoom.logic";
import { entityOptions } from "@/lib/workspaces/queries/entities";

import { type InlinePdfBindings, InlinePdfViewer } from "./inline-pdf-viewer";
import type { ReadingStyle } from "./reading-style";
import "@/components/pdf/peek/peek-docx.css";
import { useWorkspaceStore } from "@/lib/workspaces/store";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/$viewId/document",
);

const ReadingView = framePart(
  async () => await import("./reading-view"),
  "inline",
  () => <DefaultPendingComponent />,
);

const FullscreenPdfViewer = ({
  reading,
  inlineEditor,
}: {
  reading?: { style: ReadingStyle; close: () => void } | undefined;
  inlineEditor?: InlinePdfBindings | undefined;
}) => {
  const workspaceId = routeApi.useParams({
    select: (p) => p.workspaceId,
  });
  const fieldId = usePDFStore((s) => s.fieldId);
  const entityId = routeApi.useSearch({ select: (s) => s.entity ?? "" });
  const pageNumber = routeApi.useSearch({ select: (s) => s.pdfPage ?? 1 });
  const pdfColorMode = routeApi.useSearch({
    select: (s) => s.pdfColorMode ?? "system",
  });
  const setPdfPageCount = useWorkspaceStore((s) => s.setPdfPageCount);
  const setPdfScaleOffset = useWorkspaceStore((s) => s.setPdfScaleOffset);
  const scaleOffset = useWorkspaceStore((s) => s.pdfViewer.scaleOffset);
  const pageCount = usePDFStore((s) => s.pageCount);

  // The page count lives in the PDF store (scoped to this document), but the
  // toolbar that displays it (PdfViewerControls) can render outside the
  // PDFProvider tree, so it reads from the workspace store instead. Push the
  // count across on change, and clear it on unmount so the next viewer
  // never shows this document's count.
  useExternalSyncEffect(() => {
    setPdfPageCount(pageCount);
    return () => {
      setPdfPageCount(0);
    };
  }, [pageCount, setPdfPageCount]);

  const { data: file } = useSuspenseQuery(
    fileOptions({
      purpose: inlineEditor ? "download" : "display",
      workspaceId,
      fieldId,
    }),
  );

  // Entity query is cached from route beforeLoad;
  // won't actually suspend.
  const { data: isImageOrigin } = useSuspenseQuery({
    ...entityOptions(workspaceId, entityId),
    select: (entity) => {
      const field = entity.fields.find((f) => f.id === fieldId);
      if (!field || field.content.type !== "file") {
        return false;
      }
      return field.content.mimeType.startsWith("image/");
    },
  });

  const navigate = useNavigate({
    from: "/workspaces/$workspaceId/$viewId/document",
  });

  const handlePageChanged = (page: number) => {
    detached(
      navigate({
        replace: true,
        resetScroll: false,
        search: (prev) => ({
          ...prev,
          pdfPage: page,
        }),
      }),
      "pdf-viewer.navigate",
    );
  };

  const handleWheelZoom = (deltaY: number) => {
    const currentScaleOffset =
      useWorkspaceStore.getState().pdfViewer.scaleOffset;
    const nextScaleOffset = getPDFWheelZoomScaleOffset(
      currentScaleOffset,
      deltaY,
    );

    if (nextScaleOffset !== currentScaleOffset) {
      setPdfScaleOffset(nextScaleOffset);
    }
  };

  const renderViewer = ({ buffer }: { buffer: ArrayBuffer }) => (
    <PDFViewport
      pageSource="portfolio"
      buffer={buffer}
      className={PDF_VIEWPORT_CLASS}
      contentClassName={PDF_VIEWPORT_CONTENT_CLASS}
      fileId={fieldId}
      invertColors={resolvePDFInvertColors({
        colorMode: pdfColorMode,
        isImageOrigin,
      })}
      onPageChanged={handlePageChanged}
      onWheelZoom={handleWheelZoom}
      page={pageNumber}
      scaleOffset={scaleOffset}
      renderReading={
        reading
          ? (pdf) => (
              <ReadingView
                key={fieldId}
                pdf={pdf}
                style={reading.style}
                page={Math.min(pageNumber, pdf.pageCount)}
                onPageChanged={handlePageChanged}
                onOriginal={(page) => {
                  if (page !== pageNumber) {
                    handlePageChanged(page);
                  }
                  reading.close();
                }}
              />
            )
          : undefined
      }
      renderPage={(props) => (
        <PDFPage
          {...props}
          renderOverlay={renderPageOverlay}
          timingSurface="full-view"
        />
      )}
    />
  );
  return (
    <PdfSelectionActions
      entityId={entityId}
      file={file}
      fileFieldId={fieldId}
      fileName={file.fileName}
      underOverlayBar={false}
      workspaceId={workspaceId}
    >
      <CreatingBBoxes />
      {inlineEditor ? (
        <InlinePdfViewer
          {...inlineEditor}
          buffer={file.buffer}
          fileId={fieldId}
          renderViewer={renderViewer}
        />
      ) : (
        renderViewer(file)
      )}
    </PdfSelectionActions>
  );
};

export default FullscreenPdfViewer;

const renderPageOverlay = (pageId: string) => <PageOverlays pageId={pageId} />;

const PageOverlays = ({ pageId }: { pageId: string }) => {
  const page = usePDFStore((s) => s.pages.get(pageId));
  const logicalNumber = usePDFStore((s) =>
    s.document?.getPageNumberForId(pageId),
  );
  const showAnonymizeOverlays = useWorkspaceStore(
    (s) => s.pdfViewer.sidebar === "anonymize",
  );

  if (!page || logicalNumber === undefined) {
    return null;
  }

  return (
    <>
      {showAnonymizeOverlays ? (
        <PageAnonymization
          pageId={pageId}
          pageIndex={logicalNumber - 1}
          variant="fullscreen"
        />
      ) : null}
      <PageCitation
        originalHeight={page.originalHeight}
        originalWidth={page.originalWidth}
        pageId={pageId}
        pageNumber={logicalNumber}
        scale={page.viewport.scale}
      />
      <DocumentMarkPageLayer pageId={pageId} />
      <HiddenTextPageLayer pageId={pageId} />
      <PdfSignPlacementLayer pageId={pageId} />
    </>
  );
};

export const PDFSuspenseFallback = DefaultPendingComponent;
