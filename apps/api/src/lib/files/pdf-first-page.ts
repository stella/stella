import { Result, TaggedError } from "better-result";

import { encodeRgbPng } from "@stll/png-encode";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import type { PdfEngineError } from "@/api/lib/files/darkline-document";
import { THUMBNAIL_MAX_EDGE } from "@/api/lib/files/image-derivative";
import { rgbaToRgb } from "@/api/lib/ocr-local/rgb-image";

export class PdfFirstPageError extends TaggedError("PdfFirstPageError")<{
  message: string;
}> {}

/**
 * The PDF's first page as a PNG whose longest edge is the thumbnail's, on
 * white, after the page's `/Rotate`. Only page 0 is loaded, so the work is
 * bounded by that page, not by the document's length. Runs inside the PDF
 * worker: Darkline parses untrusted bytes there, never in the API process.
 */
export const renderPdfFirstPagePng = async (
  bytes: Uint8Array,
): Promise<Result<Uint8Array, PdfEngineError | PdfFirstPageError>> => {
  const opened = await openDarklineDocument(bytes);
  if (opened.isErr()) {
    return Result.err(opened.error);
  }
  const document = opened.value;
  try {
    if (document.pageCount < 1) {
      return Result.err(
        new PdfFirstPageError({ message: "The PDF has no pages" }),
      );
    }
    const size = document.pageSize(0);
    if (size.isErr()) {
      return Result.err(size.error);
    }
    const { pointWidth, pointHeight } = size.value;
    if (
      !Number.isFinite(pointWidth) ||
      !Number.isFinite(pointHeight) ||
      pointWidth <= 0 ||
      pointHeight <= 0
    ) {
      return Result.err(
        new PdfFirstPageError({
          message: `The first page has no area (${pointWidth}x${pointHeight} pt)`,
        }),
      );
    }
    const scale = THUMBNAIL_MAX_EDGE / Math.max(pointWidth, pointHeight);
    const rendered = document.renderPage({
      index: 0,
      width: Math.max(1, Math.round(pointWidth * scale)),
      height: Math.max(1, Math.round(pointHeight * scale)),
    });
    if (rendered.isErr()) {
      return Result.err(rendered.error);
    }
    const { rgba, width, height } = rendered.value;
    return Result.ok(
      encodeRgbPng({
        width,
        height,
        rgb: rgbaToRgb({ data: rgba, width, height }),
      }),
    );
  } finally {
    document.close();
  }
};
