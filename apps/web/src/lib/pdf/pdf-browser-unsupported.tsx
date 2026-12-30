import type { PropsWithChildren } from "react";

import { BrowserUpdateNotice } from "@/components/browser-update-notice";
import {
  missingBrowserFeatures,
  PDF_RUNTIME_FEATURES,
} from "@/lib/browser-support/required-browser-features";

/**
 * Shown where a PDF would render when the browser lacks a built-in Darkline
 * needs (loadViewer did not load it): what is wrong and how to fix it. The
 * rest of the app keeps working.
 */
export const PDFBrowserUnsupported = ({ children }: PropsWithChildren) => (
  <div className="flex h-full w-full flex-col items-center justify-center gap-3">
    <BrowserUpdateNotice
      missing={missingBrowserFeatures(PDF_RUNTIME_FEATURES)}
      scope="pdf"
    />
    {children}
  </div>
);
