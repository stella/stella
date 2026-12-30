import { cutTexts } from "@/api/lib/chat/text-head";
import type { PdfEngineError } from "@/api/lib/files/darkline-document";
import {
  scanVisiblePdf,
  visiblePdfCopy,
} from "@/api/lib/files/pdf-visible-text";
import {
  PDF_PAGE_TEXTS_MAX_CHARS,
  VISIBLE_PDF_REFUSAL,
  VISIBLE_PDF_WANTED,
  type VisiblePdfReport,
  type VisiblePdfWanted,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { writeWorkerStdout } from "@/api/lib/subprocess";

// The report has to fit `VISIBLE_PDF_REPORT_MAX_BYTES` whatever the file holds:
// an answer that is cut off would pass for a check that never finished.
const HIDDEN_LIST_MAX = 5000;
const HIDDEN_TEXT_MAX_CHARS = 200_000;

const refusalOf = ({ code }: PdfEngineError): VisiblePdfReport => ({
  status: "refused",
  reason:
    Object.values(VISIBLE_PDF_REFUSAL).find((reason) => reason === code) ??
    VISIBLE_PDF_REFUSAL.unreadable,
});

const writeReport = async (report: VisiblePdfReport) => {
  await writeWorkerStdout(`${JSON.stringify(report)}\n`);
};

/** The PDF worker's `visible` operation. Runs in the worker only. */
export const writeVisiblePdf = async (
  source: Uint8Array,
  wanted: VisiblePdfWanted | null,
): Promise<void> => {
  const scan = await scanVisiblePdf(source, {
    unsettledPage: wanted === VISIBLE_PDF_WANTED.copy ? "picture" : "refuse",
  });
  if (scan.isErr()) {
    await writeReport(refusalOf(scan.error));
    return;
  }
  const { hidden, pageCount, pages, texts, unreadPages } = scan.value;
  const listed = cutTexts(
    hidden.slice(0, HIDDEN_LIST_MAX).map(({ text }) => text),
    HIDDEN_TEXT_MAX_CHARS,
  );
  await writeReport({
    status: "read",
    pageCount,
    hiddenTotal: hidden.length,
    hidden: hidden.slice(0, HIDDEN_LIST_MAX).flatMap((run, at) => {
      const text = listed[at] ?? "";
      return text === "" ? [] : [{ ...run, text }];
    }),
    shown:
      pages.size > 0 || wanted === VISIBLE_PDF_WANTED.pages
        ? {
            pages: cutTexts(texts, PDF_PAGE_TEXTS_MAX_CHARS),
            hidingPages: Array.from(pages.keys(), (index) => index + 1),
            unreadPages,
          }
        : null,
  });
  if (wanted !== VISIBLE_PDF_WANTED.copy || pages.size === 0) {
    return;
  }
  // No bytes after a report with `shown`: the copy could not be made.
  const copy = await visiblePdfCopy(source, scan.value);
  if (
    copy.isOk() &&
    copy.value.byteLength <= LIMITS.fileDerivativePdfMaxBytes
  ) {
    await writeWorkerStdout(copy.value);
  }
};
