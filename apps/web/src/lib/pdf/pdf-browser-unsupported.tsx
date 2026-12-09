import { BrowserUpdateNotice } from "@/components/browser-update-notice";
import {
  missingBrowserFeatures,
  PDF_REQUIRED_BROWSER_FEATURES,
} from "@/lib/browser-support/required-browser-features";

/**
 * Shown where a PDF would render when the browser lacks a built-in PDF.js
 * needs (loadPdfjs did not load it): what is wrong and how to fix it. The
 * rest of the app keeps working.
 */
export const PDFBrowserUnsupported = () => (
  <div className="flex h-full w-full items-center justify-center">
    <BrowserUpdateNotice
      missing={missingBrowserFeatures(PDF_REQUIRED_BROWSER_FEATURES)}
      scope="pdf"
    />
  </div>
);
