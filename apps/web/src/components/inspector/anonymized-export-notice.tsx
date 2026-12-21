import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { pdfPageLocator } from "@/components/pdf/pdf-selection.logic";
import type { PdfPageSpan } from "@/components/pdf/pdf-selection.logic";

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
  pageNumbers,
  pdfTabId,
}: {
  pageNumbers: readonly number[];
  pdfTabId: string | null | undefined;
}) => {
  const t = useTranslations();
  if (pageNumbers.length === 0) {
    return (
      <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
        {t("inspector.anonymization.downloadHint")}
      </p>
    );
  }
  return (
    <div
      role="alert"
      className="bg-muted/40 text-foreground rounded-md px-3 py-2 text-xs"
    >
      <p>{t("inspector.anonymization.unsupportedVisualContent")}</p>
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
    </div>
  );
};
