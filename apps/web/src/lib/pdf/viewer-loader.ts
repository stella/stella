import { loadGatedFeature } from "@/lib/browser-support/gated-feature-loader";
import { PDF_RUNTIME_FEATURES } from "@/lib/browser-support/required-browser-features";

export const loadViewer = async () =>
  await loadGatedFeature(
    PDF_RUNTIME_FEATURES,
    async () => import("./darkline-viewer"),
  );
export type {
  PDFPageProxy,
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from "./darkline-viewer";
export type { PageViewport } from "./viewer-geometry";
