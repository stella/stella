import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { pdfPageLocator } from "@/components/pdf/pdf-selection.logic";
import type { PdfPageSpan } from "@/components/pdf/pdf-selection.logic";
import type { BlockedExportPages } from "@/lib/pdf/anonymized-export-errors";

/** The export checks each page once in reading order. Keep gaps visible. */
const pageSpans = (pageNumbers: readonly number[]) => {
  const spans: PdfPageSpan[] = [];
  for (const page of pageNumbers) {
    const previous = spans.at(-1);
    if (previous && page === previous.end + 1) {
      previous.end = page;
    } else {
      spans.push({ start: page, end: page });
    }
  }
  return spans;
};

export const AnonymizedExportNotice = ({
  blockedPages,
  disabledReason,
  onBlackout,
  pdfTabId,
}: {
  blockedPages: BlockedExportPages | null;
  disabledReason: string | undefined;
  onBlackout: (pages: BlockedExportPages) => void;
  pdfTabId: string | null | undefined;
}) => {
  const t = useTranslations();
  if (blockedPages === null) {
    return (
      <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
        {t("inspector.anonymization.downloadHint")}
      </p>
    );
  }
  const { pageNumbers, pageCount } = blockedPages;
  const mixed = pageNumbers.length < pageCount;
  return (
    <div
      role="alert"
      className="bg-muted-subtle text-foreground rounded-md px-3 py-2 text-xs"
    >
      <p>
        {mixed
          ? t("inspector.anonymization.blackoutHint")
          : t("inspector.anonymization.unsupportedVisualContent")}
      </p>
      <ScrollArea axis="vertical" className="h-auto max-h-32">
        <ul className="flex flex-wrap items-center gap-1 p-1">
          {pageSpans(pageNumbers).map((span) => {
            const label = pdfPageLocator(span, {
              page: (page) =>
                t("workspaces.pdf.selection.pageLocator", { page }),
              pageRange: (start, end) =>
                t("workspaces.pdf.selection.pageRangeLocator", { start, end }),
            });
            return (
              <li key={span.start}>
                {pdfTabId === null || pdfTabId === undefined ? (
                  <span className="inline-block px-1 py-0.5">{label}</span>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      useInspectorCommandStore.getState().requestPdfPageScroll({
                        tabId: pdfTabId,
                        pageNumber: span.start,
                      })
                    }
                  >
                    {label}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </ScrollArea>
      {mixed && (
        <Button
          className="mt-1 w-full"
          disabled={disabledReason !== undefined}
          disabledReason={disabledReason}
          layout="wrap"
          onClick={() => onBlackout(blockedPages)}
          size="sm"
          variant="outline"
        >
          {t("inspector.anonymization.blackoutAction")}
        </Button>
      )}
    </div>
  );
};
