import { Result } from "better-result";

import { NEUTRAL_COLORS } from "@stll/brand";

import { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";
import { ClientOperationError } from "@/lib/errors/client";
import { hasUnsupportedAnonymizationContent } from "@/lib/pdf/anonymized-export-content.logic";
import { UnsupportedAnonymizedExportError } from "@/lib/pdf/anonymized-export-errors";
import {
  manualRedactionAreaToPdfBox,
  manualRedactionPageMatches,
  pdfDocumentKey,
} from "@/lib/pdf/manual-redaction.logic";
import type {
  ManualRedactionArea,
  ManualRedactionExport,
} from "@/lib/pdf/manual-redaction.logic";
import type { PDFSearchBox } from "@/lib/pdf/pdf-search";
import { toPDFSearchViewportBox } from "@/lib/pdf/pdf-search";
import { loadPdfjs } from "@/lib/pdf/pdfjs-loader";

const EXPORT_SCALE = 2;
const MASK_PADDING_PT = 1;
const MAX_PAGE_PIXELS = 16_000_000;
// Embedded page images remain in memory until the output PDF is saved.
const MAX_DOCUMENT_PIXELS = 64_000_000;
const NO_MASKS: readonly PDFSearchBox[] = [];
const NO_AREAS: readonly ManualRedactionArea[] = [];

type RasterizeAnonymizedPdfOptions = {
  buffer: ArrayBuffer;
  masks: ReadonlyMap<number, readonly PDFSearchBox[]>;
  /** Areas drawn in the reader; honoured only on the PDF they were drawn on. */
  manualRedaction: ManualRedactionExport | null;
};

const manualRedactionMismatch = () =>
  new ClientOperationError({
    action: "anonymized-export",
    message: "The marked areas were drawn on a different version of the file",
  });

export const rasterizeAnonymizedPdf = async ({
  buffer,
  masks,
  manualRedaction,
}: RasterizeAnonymizedPdfOptions) =>
  await Result.tryPromise({
    try: async () => {
      const [{ PDF }, pdfjs] = await Promise.all([
        import("@libpdf/core"),
        loadPdfjs(),
      ]);
      const loadingTask = pdfjs.getDocument({ data: buffer.slice(0) });
      try {
        const pdfDocument = await loadingTask.promise;
        const areas = manualRedaction?.areas ?? NO_AREAS;
        // Fail closed: an area placed on other bytes would cover the wrong text.
        if (
          manualRedaction !== null &&
          areas.length > 0 &&
          (manualRedaction.documentKey !==
            pdfDocumentKey(pdfDocument.fingerprints) ||
            areas.some(({ pageIndex }) => pageIndex >= pdfDocument.numPages))
        ) {
          return Result.err(manualRedactionMismatch());
        }
        let documentPixels = 0;
        // Check the complete document before allocating any raster canvases.
        for (
          let pageNumber = 1;
          pageNumber <= pdfDocument.numPages;
          pageNumber += 1
        ) {
          const page = await pdfDocument.getPage(pageNumber);
          const viewport = page.getViewport({ scale: EXPORT_SCALE });
          const pagePixels =
            Math.ceil(viewport.width) * Math.ceil(viewport.height);
          if (pagePixels > MAX_PAGE_PIXELS) {
            return Result.err(
              new ClientOperationError({
                action: "anonymized-export",
                message: "A page exceeds the anonymized export size limit",
              }),
            );
          }
          const displayedPage = {
            width: viewport.width / EXPORT_SCALE,
            height: viewport.height / EXPORT_SCALE,
          };
          if (
            areas.some(
              (area) =>
                area.pageIndex === pageNumber - 1 &&
                !manualRedactionPageMatches(area, displayedPage),
            )
          ) {
            return Result.err(manualRedactionMismatch());
          }
          documentPixels += pagePixels;
          if (documentPixels > MAX_DOCUMENT_PIXELS) {
            return Result.err(
              new ClientOperationError({
                action: "anonymized-export",
                message:
                  "The document exceeds the anonymized export size limit",
              }),
            );
          }
        }
        const output = PDF.create();
        // Rebuild from masked pixels only: copying source pages would preserve
        // covered text, annotations, attachments, and hidden document metadata.
        for (
          let pageNumber = 1;
          pageNumber <= pdfDocument.numPages;
          pageNumber += 1
        ) {
          const page = await pdfDocument.getPage(pageNumber);
          const operators = await page.getOperatorList({
            annotationMode: pdfjs.AnnotationMode.DISABLE,
          });
          if (
            hasUnsupportedAnonymizationContent(operators.fnArray, pdfjs.OPS)
          ) {
            return Result.err(
              new UnsupportedAnonymizedExportError({
                message:
                  "The file contains visual content that cannot be checked for sensitive text",
              }),
            );
          }
          const viewport = page.getViewport({ scale: EXPORT_SCALE });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) {
            return Result.err(
              new ClientOperationError({
                action: "anonymized-export",
                message: "The browser could not create an export canvas",
              }),
            );
          }
          await page.render({
            canvas,
            canvasContext: context,
            viewport,
            annotationMode: pdfjs.AnnotationMode.DISABLE,
          }).promise;
          const pageMasks = [...(masks.get(pageNumber - 1) ?? NO_MASKS)];
          for (const area of areas) {
            if (area.pageIndex !== pageNumber - 1) {
              continue;
            }
            const box = manualRedactionAreaToPdfBox(area, viewport);
            if (box === null) {
              return Result.err(
                new ClientOperationError({
                  action: "anonymized-export",
                  message: "A marked area could not be positioned",
                }),
              );
            }
            pageMasks.push(box);
          }
          // Redaction masks are solid ink.
          context.fillStyle = NEUTRAL_COLORS.black;
          for (const box of pageMasks) {
            const rect = toPDFSearchViewportBox(
              {
                x: box.x - MASK_PADDING_PT,
                y: box.y - MASK_PADDING_PT,
                width: box.width + MASK_PADDING_PT * 2,
                height: box.height + MASK_PADDING_PT * 2,
              },
              viewport,
            );
            if (rect === null) {
              return Result.err(
                new ClientOperationError({
                  action: "anonymized-export",
                  message: "A redaction mask could not be positioned",
                }),
              );
            }
            context.fillRect(rect.left, rect.top, rect.width, rect.height);
          }
          const pixels = await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob((blob) => {
              if (blob) {
                resolve(blob);
              } else {
                reject(
                  new ClientOperationError({
                    action: "anonymized-export",
                    message: "The browser could not encode an export page",
                  }),
                );
              }
            }, "image/png");
          });
          const image = output.embedPng(
            new Uint8Array(await pixels.arrayBuffer()),
          );
          const width = viewport.width / EXPORT_SCALE;
          const height = viewport.height / EXPORT_SCALE;
          output
            .addPage({ width, height })
            .drawImage(image, { x: 0, y: 0, width, height });
          canvas.width = 0;
          canvas.height = 0;
          page.cleanup();
        }
        return Result.ok(await output.save());
      } finally {
        await loadingTask.destroy();
      }
    },
    catch: (cause) =>
      BrowserFeatureUnsupportedError.is(cause)
        ? cause
        : new ClientOperationError({
            action: "anonymized-export",
            message: "The anonymized PDF could not be rendered",
            cause,
          }),
  }).then((result) => (result.isErr() ? result : result.value));
