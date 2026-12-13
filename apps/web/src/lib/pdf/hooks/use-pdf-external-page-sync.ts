import type { RefObject } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { usePDFStoreApi } from "@/lib/pdf/pdf-context";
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
  const store = usePDFStoreApi();

  useLayoutSyncEffect(() => {
    if (
      page === undefined ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > document.pageCount
    ) {
      return;
    }
    const targetPageId = document.getPageIdForNumber(page);
    const { scrollTo, setScrollTo } = store.getState();
    const replacesPendingPlainJump =
      scrollTo !== null &&
      scrollTo.target === undefined &&
      scrollTo.pageId !== targetPageId;
    if (page !== lastReportedPageRef.current || replacesPendingPlainJump) {
      setScrollTo({ pageId: targetPageId });
    }
  }, [page, document, store, lastReportedPageRef]);
};
