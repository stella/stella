import { getPDFPageIdByNumber } from "@/lib/pdf/utils";

type PendingPdfPageScroll = {
  tabId: string;
  pageNumber: number;
} | null;

/** Resolve a queued citation only after the exact viewer knows its logical
 * page count. Returning undefined keeps the command pending across lazy mount and
 * prevents another mounted file from consuming it. */
export const resolvePendingPdfCitationPageId = ({
  fieldId,
  pageCount,
  request,
}: {
  fieldId: string;
  pageCount: number;
  request: PendingPdfPageScroll;
}): string | undefined => {
  if (request?.tabId !== fieldId) {
    return undefined;
  }
  return getPDFPageIdByNumber({
    fieldId,
    pageCount,
    pageNumber: request.pageNumber,
  });
};
