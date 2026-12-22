import { Result } from "better-result";

import { NEUTRAL_COLORS } from "@stll/brand";

import { ClientOperationError } from "@/lib/errors/client";
import {
  AnonymizedExportPagesChangedError,
  type BlockedExportPages,
  UnsupportedAnonymizedExportError,
} from "@/lib/pdf/anonymized-export-errors";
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
import { createRasterWriter } from "@/lib/pdf/raster-pdf";
import { loadViewer } from "@/lib/pdf/viewer-loader";

const EXPORT_SCALE = 2;
const MASK_PADDING_PT = 1;
const MAX_PAGE_PIXELS = 16_000_000;
// Embedded page images remain in memory until the output PDF is saved.
const MAX_DOCUMENT_PIXELS = 64_000_000;
const NO_MASKS: readonly PDFSearchBox[] = [];
const NO_AREAS: readonly ManualRedactionArea[] = [];

type RasterizeAnonymizedPdfOptions = {
  buffer: ArrayBuffer;
  confirmedBlackout?: BlockedExportPages | undefined;
  masks: ReadonlyMap<number, readonly PDFSearchBox[]>;
  /** Areas drawn in the reader; honoured only on the PDF they were drawn on. */
  manualRedaction: ManualRedactionExport | null;
};

const confirmsSamePages = (
  shown: BlockedExportPages,
  scanned: BlockedExportPages,
) =>
  shown.pageCount === scanned.pageCount &&
  scanned.pageNumbers.length > 0 &&
  scanned.pageNumbers.length === shown.pageNumbers.length &&
  scanned.pageNumbers.every((page, index) => shown.pageNumbers[index] === page);

const manualRedactionMismatch = () =>
  new ClientOperationError({
    action: "anonymized-export",
    message: "The marked areas were drawn on a different version of the file",
  });

export const rasterizeAnonymizedPdf = async ({
  buffer,
  confirmedBlackout,
  masks,
  manualRedaction,
}: RasterizeAnonymizedPdfOptions) =>
  await Result.tryPromise({
    try: async () => {
      const loaded = await loadViewer();
      if (loaded.isErr()) {
        return Result.err(loaded.error);
      }
      const getDocument = loaded.value.createReader();
      const loadingTask = getDocument({ data: buffer.slice(0) });
      let output: ReturnType<typeof createRasterWriter> | undefined;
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
        const unsupportedPages: number[] = [];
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
          if (!(await page.canMask())) {
            unsupportedPages.push(pageNumber);
          }
        }
        // Confirmation belongs to the exact pages shown in the previous scan.
        // Never use the caller's list to decide which pages may be rendered.
        const scanned = {
          pageNumbers: unsupportedPages,
          pageCount: pdfDocument.numPages,
        };
        if (
          confirmedBlackout !== undefined &&
          !confirmsSamePages(confirmedBlackout, scanned)
        ) {
          return Result.err(
            new AnonymizedExportPagesChangedError({
              message: "The pages requiring a blackout have changed",
            }),
          );
        }
        if (
          unsupportedPages.length > 0 &&
          (confirmedBlackout === undefined ||
            unsupportedPages.length === pdfDocument.numPages)
        ) {
          return Result.err(
            new UnsupportedAnonymizedExportError({
              message:
                "The file contains visual content that cannot be checked for sensitive text",
              ...scanned,
            }),
          );
        }
        const blackouts = new Set(unsupportedPages);
        output = createRasterWriter();
        // Rebuild from masked pixels only: copying source pages would preserve
        // covered text, annotations, attachments, and hidden document metadata.
        for (
          let pageNumber = 1;
          pageNumber <= pdfDocument.numPages;
          pageNumber += 1
        ) {
          const page = await pdfDocument.getPage(pageNumber);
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
          if (blackouts.has(pageNumber)) {
            context.fillStyle = NEUTRAL_COLORS.black;
            context.fillRect(0, 0, canvas.width, canvas.height);
          } else {
            await page.render({
              canvas,
              viewport,
              annotations: false,
            }).promise;
          }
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
          await output.append({
            pixels: context.getImageData(0, 0, canvas.width, canvas.height),
            width: viewport.width / EXPORT_SCALE,
            height: viewport.height / EXPORT_SCALE,
          });
          canvas.width = 0;
          canvas.height = 0;
        }
        return Result.ok(await output.finish());
      } finally {
        output?.close();
        await loadingTask.destroy();
      }
    },
    catch: (cause) =>
      new ClientOperationError({
        action: "anonymized-export",
        message: "The anonymized PDF could not be rendered",
        cause,
      }),
  }).then((result) => (result.isErr() ? result : result.value));
