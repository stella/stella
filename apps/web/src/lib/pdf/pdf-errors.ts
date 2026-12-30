import { TaggedError } from "better-result";

import type { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";

export type PDFViewerCode =
  /** The browser lacks a built-in the viewer needs; it was not loaded. */
  | "BROWSER_UNSUPPORTED"
  | "LOAD_FAILED"
  | "NO_RENDERABLE_PAGES"
  | "PASSWORD_REQUIRED"
  | "INCORRECT_PASSWORD"
  | "CANCELLED";

// Only notices stay in the viewport. Load failures belong to the retry
// boundary and cancellation must not offer a chat for the previous file.
export const PDF_ERROR_PRESENTATION = {
  BROWSER_UNSUPPORTED: "browser",
  PASSWORD_REQUIRED: "password",
  INCORRECT_PASSWORD: "password",
  LOAD_FAILED: "retry",
  NO_RENDERABLE_PAGES: "retry",
  CANCELLED: "cancelled",
} as const satisfies Record<
  PDFViewerCode,
  "browser" | "password" | "retry" | "cancelled"
>;

export class PDFViewerError extends TaggedError("PDFViewerError")<{
  code: PDFViewerCode;
  message: string;
  cause?: unknown;
}> {}

/**
 * The viewer's in-place answer when loadViewer says the browser cannot run
 * the PDF viewer.
 */
export const browserUnsupportedViewerError = (
  error: BrowserFeatureUnsupportedError,
): PDFViewerError =>
  new PDFViewerError({
    code: "BROWSER_UNSUPPORTED",
    message: error.message,
    cause: error,
  });

export class ViewerWorkerError extends TaggedError("ViewerWorkerError")<{
  startup?: boolean;
  message: string;
}> {}
