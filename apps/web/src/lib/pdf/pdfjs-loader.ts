import type * as PDFJS from "pdfjs-dist";

import { loadGatedFeature } from "@/lib/browser-support/gated-feature-loader";
import { PDF_REQUIRED_BROWSER_FEATURES } from "@/lib/browser-support/required-browser-features";

// oxlint-disable-next-line import/default -- Vite ?url import returns the asset URL as default export
import pdfjsWorkerUrl from "./pdfjs-worker?worker&url";

let pdfjsInstance: typeof PDFJS | null = null;

/**
 * The one place the web app loads PDF.js (and, through workerSrc, its
 * worker). It rejects with BrowserFeatureUnsupportedError, before loading
 * anything, in a browser without PDF_REQUIRED_BROWSER_FEATURES.
 */
export const loadPdfjs = async (): Promise<typeof PDFJS> => {
  if (pdfjsInstance) {
    return pdfjsInstance;
  }

  const pdfjs = await loadGatedFeature(
    PDF_REQUIRED_BROWSER_FEATURES,
    async () => import("pdfjs-dist"),
  );
  pdfjs.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;
  pdfjsInstance = pdfjs;
  return pdfjs;
};

export type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
} from "pdfjs-dist";
