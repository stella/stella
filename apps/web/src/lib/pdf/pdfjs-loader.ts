import { Result } from "better-result";
import type * as PDFJS from "pdfjs-dist";

import type { BrowserFeatureUnsupportedError } from "@/lib/browser-support/gated-feature-loader";
import { loadGatedFeature } from "@/lib/browser-support/gated-feature-loader";
import { PDF_REQUIRED_BROWSER_FEATURES } from "@/lib/browser-support/required-browser-features";

// oxlint-disable-next-line import/default -- Vite ?url import returns the asset URL as default export
import pdfjsWorkerUrl from "./pdfjs-worker?worker&url";

let pdfjsInstance: typeof PDFJS | null = null;

/**
 * The one place the web app loads PDF.js (and, through workerSrc, its
 * worker). It returns BrowserFeatureUnsupportedError as an error result,
 * before loading anything, in a browser without PDF_REQUIRED_BROWSER_FEATURES.
 */
export const loadPdfjs = async (): Promise<
  Result<typeof PDFJS, BrowserFeatureUnsupportedError>
> => {
  if (pdfjsInstance) {
    return Result.ok(pdfjsInstance);
  }

  const loaded = await loadGatedFeature(
    PDF_REQUIRED_BROWSER_FEATURES,
    async () => import("pdfjs-dist"),
  );
  if (loaded.isOk()) {
    loaded.value.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;
    pdfjsInstance = loaded.value;
  }
  return loaded;
};

export type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
} from "pdfjs-dist";
