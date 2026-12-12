import { TaggedError } from "better-result";
import type * as PDFJS from "pdfjs-dist";

import type { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";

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
 * The viewer's in-place answer when loadPdfjs says the browser cannot run
 * PDF.js.
 */
export const browserUnsupportedViewerError = (
  error: BrowserFeatureUnsupportedError,
): PDFViewerError =>
  new PDFViewerError({
    code: "BROWSER_UNSUPPORTED",
    message: error.message,
    cause: error,
  });

export type PasswordResponses = typeof PDFJS.PasswordResponses;

/**
 * PDF.js throws `PasswordException` internally, but `pdfjs-dist` does not
 * export that class from `build/pdf.mjs`
 */
const isPasswordException = (
  error: unknown,
): error is Error & { code: number } => {
  if (!(error instanceof Error) || error.name !== "PasswordException") {
    return false;
  }
  return "code" in error && typeof error.code === "number";
};

export const parsePasswordException = (
  error: unknown,
  passwordResponses: PasswordResponses | null,
): { code: PDFViewerCode; message: string } | null => {
  if (!isPasswordException(error) || passwordResponses === null) {
    return null;
  }

  return {
    code:
      error.code === passwordResponses.INCORRECT_PASSWORD
        ? "INCORRECT_PASSWORD"
        : "PASSWORD_REQUIRED",
    message: error.message,
  };
};
