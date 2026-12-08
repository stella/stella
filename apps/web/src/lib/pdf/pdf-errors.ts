import { TaggedError } from "better-result";

import { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";

export type PDFViewerCode =
  /** The browser lacks a built-in PDF.js needs; it was not loaded. */
  | "BROWSER_UNSUPPORTED"
  | "LOAD_FAILED"
  | "NO_RENDERABLE_PAGES"
  | "PASSWORD_REQUIRED"
  | "INCORRECT_PASSWORD"
  | "CANCELLED";

export class PDFViewerError extends TaggedError("PDFViewerError")<{
  code: PDFViewerCode;
  message: string;
  cause?: unknown;
}> {}

/**
 * The viewer's in-place answer when `error` says the browser cannot run
 * PDF.js; every catch around loadPdfjs maps it here before anything else.
 */
export const browserUnsupportedViewerError = (
  error: unknown,
): PDFViewerError | undefined =>
  BrowserFeatureUnsupportedError.is(error)
    ? new PDFViewerError({
        code: "BROWSER_UNSUPPORTED",
        message: error.message,
        cause: error,
      })
    : undefined;
