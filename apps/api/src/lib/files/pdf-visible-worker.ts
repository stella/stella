import { headOf } from "@/api/lib/chat/text-head";
import type { PdfEngineError } from "@/api/lib/files/darkline-document";
import {
  scanVisiblePdf,
  visiblePdfCopy,
} from "@/api/lib/files/pdf-visible-text";
import {
  VISIBLE_PDF_REFUSAL,
  type VisiblePdfReport,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { writeWorkerStdout } from "@/api/lib/subprocess";

// The report has to fit `VISIBLE_PDF_REPORT_MAX_BYTES` whatever the file holds:
// an answer that is cut off would pass for a check that never finished.
const HIDDEN_LIST_MAX = 5000;
const HIDDEN_TEXT_MAX_CHARS = 200_000;
/** Over the longest document any reader takes, so a cut is never read. */
const SHOWN_TEXT_MAX_CHARS = 2_500_000;

const refusalOf = ({ code }: PdfEngineError): VisiblePdfReport => ({
  status: "refused",
  reason:
    Object.values(VISIBLE_PDF_REFUSAL).find((reason) => reason === code) ??
    VISIBLE_PDF_REFUSAL.unreadable,
});

const writeReport = async (report: VisiblePdfReport) => {
  await writeWorkerStdout(`${JSON.stringify(report)}\n`);
};

/** The texts in order, cut where they pass the limit together. */
const cutTexts = (texts: readonly string[], maxChars: number): string[] => {
  let left = maxChars;
  return texts.map((text) => {
    const cut = headOf(text, left);
    left -= cut.length;
    return cut;
  });
};

/** The PDF worker's `visible` operation. Runs in the worker only. */
export const writeVisiblePdf = async (
  source: Uint8Array,
  withCopy: boolean,
): Promise<void> => {
  const scan = await scanVisiblePdf(source);
  if (scan.isErr()) {
    await writeReport(refusalOf(scan.error));
    return;
  }
  const { hidden, pageCount, pages, texts, scannedPages } = scan.value;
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
      pages.size > 0
        ? {
            pages: cutTexts(texts, SHOWN_TEXT_MAX_CHARS),
            hidingPages: Array.from(pages.keys(), (index) => index + 1),
            scannedPages,
          }
        : null,
  });
  if (!withCopy || pages.size === 0) {
    return;
  }
  // No bytes after a report of hidden text: the copy could not be made.
  const copy = await visiblePdfCopy(source, scan.value);
  if (
    copy.isOk() &&
    copy.value.byteLength <= LIMITS.fileDerivativePdfMaxBytes
  ) {
    await writeWorkerStdout(copy.value);
  }
};
