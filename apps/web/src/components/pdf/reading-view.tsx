import { useRef } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import { readQueryResult } from "@/lib/errors/query-result";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { readingFlow } from "./reading-flow";
import { readingSize, type ReadingStyle } from "./reading-style";

type ReadingProps = {
  pdf: PDFDocument;
  page: number;
  onOriginal: (page: number) => void;
};

const ReadingPage = ({ pdf, page, onOriginal }: ReadingProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const pageId = pdf.getPageIdForNumber(page);
  const content = useQuery(
    resourceQueryOptions(
      queryOptions({
        queryKey: [
          "pdf-reading",
          pdf.document.fingerprints,
          pdf.pageSource,
          pageId,
        ],
        queryFn: async ({ signal }) => {
          const result = await pdf.loadPage(pageId);
          signal.throwIfAborted();
          const lines = await readQueryResult(result).proxy.lines();
          signal.throwIfAborted();
          return readingFlow(lines);
        },
        staleTime: Number.POSITIVE_INFINITY,
        gcTime: 0,
        retry: false,
      }),
      { type: "independent" },
    ),
  );
  const label = t("workspaces.pdf.pageEditor.pageNumber", {
    number: format.number(page),
  });
  return (
    <article
      aria-label={label}
      className="mx-auto flex flex-col gap-3 py-5"
      style={{ maxWidth: "min(36em, 680px)" }}
    >
      <Button
        size="sm"
        variant="link"
        className="self-start"
        onClick={() => onOriginal(page)}
        tooltip={t("workspaces.pdf.reader.originalPage")}
      >
        {label}
      </Button>
      {content.isPending && <p role="status">{t("common.loading")}</p>}
      {(content.isError || content.data?.length === 0) && (
        <div className="flex flex-col items-start gap-3 font-sans text-sm">
          <p role="status">
            {content.isError
              ? t("common.loadFailed")
              : t("workspaces.pdf.reader.noReadableText")}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onOriginal(page)}
          >
            {t("workspaces.pdf.reader.originalPage")}
          </Button>
        </div>
      )}
      {content.data?.map(({ line, heading, text }) =>
        heading ? (
          <Heading
            level={2}
            variant="section"
            key={line}
            dir="auto"
            style={{ fontSize: "1.25em", color: "inherit" }}
          >
            {text}
          </Heading>
        ) : (
          <p key={line} dir="auto">
            {text}
          </p>
        ),
      )}
    </article>
  );
};

const palette = {
  system: {},
  light: {
    background: "var(--color-white)",
    color: "var(--color-neutral-900)",
  },
  sepia: {
    background: "var(--color-amber-50)",
    color: "var(--color-amber-950)",
  },
  dark: {
    background: "var(--color-neutral-900)",
    color: "var(--color-neutral-100)",
  },
} as const;

// Keep the surrounding pages mounted so a selection can cross a page break.
// Only the page number goes into history. The offset belongs to this view.
const NEIGHBORS = 3;

const ReadingView = ({
  pdf,
  page,
  style,
  onOriginal,
  onPageChanged,
}: ReadingProps & {
  style: ReadingStyle;
  onPageChanged: (page: number) => void;
}) => {
  const t = useTranslations();
  const viewport = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const anchor = useRef({ page, offset: 0 });
  const first = Math.max(1, page - NEIGHBORS);
  const last = Math.min(pdf.pageCount, page + NEIGHBORS);
  const report = useLatestCallback(onPageChanged);
  useLayoutSyncEffect(() => {
    const scroller = viewport.current;
    const pages = column.current;
    if (!scroller || !pages) {
      return undefined;
    }
    const rows = Array.from(pages.children);
    const current = rows.at(page - first);
    if (!(current instanceof HTMLElement)) {
      return undefined;
    }
    if (anchor.current.page !== page) {
      anchor.current = { page, offset: 0 };
    }
    // A previous page can finish extracting after this one. Hold the same
    // line in view even in browsers without native scroll anchoring.
    let top = current.offsetTop;
    const align = () => {
      if (anchor.current.page === page) {
        top = current.offsetTop;
        scroller.scrollTop = top + anchor.current.offset;
      }
    };
    const resize = new ResizeObserver(align);
    for (const row of rows) {
      resize.observe(row);
    }
    align();
    const scroll = () => {
      // Layout may have changed before the observer runs. Apply only the
      // user's scroll delta to the new position of the same source page.
      if (anchor.current.page === page && current.offsetTop !== top) {
        scroller.scrollTop += current.offsetTop - top;
        top = current.offsetTop;
      }
      const index = rows.findLastIndex(
        (row) =>
          row instanceof HTMLElement && row.offsetTop <= scroller.scrollTop + 1,
      );
      const row = rows.at(index);
      if (index === -1 || !(row instanceof HTMLElement)) {
        return;
      }
      const next = first + index;
      const changed = anchor.current.page !== next;
      anchor.current = {
        page: next,
        offset: Math.max(0, scroller.scrollTop - row.offsetTop),
      };
      if (changed) {
        report(next);
      }
    };
    scroller.addEventListener("scroll", scroll);
    return () => {
      resize.disconnect();
      scroller.removeEventListener("scroll", scroll);
    };
  }, [first, last, page, report]);
  return (
    <div
      className={cn(
        "bg-background text-foreground h-full leading-relaxed wrap-anywhere",
        style.face === "serif" ? "font-serif" : "font-sans",
      )}
      style={{ fontSize: readingSize(style.step), ...palette[style.theme] }}
    >
      <ScrollArea
        viewportRef={viewport}
        axis="vertical"
        role="region"
        aria-label={t("workspaces.pdf.reader.readingMode")}
      >
        <div
          ref={column}
          className="relative px-5 [overflow-anchor:none]"
          style={{ paddingBottom: "85dvh" }}
        >
          {Array.from({ length: last - first + 1 }, (_, index) => (
            <ReadingPage
              key={first + index}
              pdf={pdf}
              page={first + index}
              onOriginal={onOriginal}
            />
          ))}
        </div>
      </ScrollArea>
    </div>
  );
};
export default ReadingView;
