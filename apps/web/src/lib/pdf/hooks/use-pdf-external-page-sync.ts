import type { RefObject } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { usePDFStore } from "@/lib/pdf/pdf-context";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";

type UsePDFExternalPageSyncArgs = {
  page: number | undefined;
  document: PDFDocument;
  lastReportedPageRef: RefObject<number | null>;
};

export const usePDFExternalPageSync = ({
  page,
  document,
  lastReportedPageRef,
}: UsePDFExternalPageSyncArgs) => {
  const setScrollTo = usePDFStore((s) => s.setScrollTo);

  useLayoutSyncEffect(() => {
    if (
      page !== undefined &&
      Number.isInteger(page) &&
      page >= 1 &&
      page <= document.pageCount &&
      page !== lastReportedPageRef.current
    ) {
      setScrollTo({ pageId: document.getPageIdForNumber(page) });
    }
  }, [page, document, setScrollTo, lastReportedPageRef]);
};
