import { useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useFormStatus } from "react-dom";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLayoutSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { SecretInput } from "@/components/secret-input";
import { useTheme } from "@/components/theme-provider";
import { usePageVisibility } from "@/lib/pdf/hooks/use-page-visibility";
import { usePDFControlledScaleOffset } from "@/lib/pdf/hooks/use-pdf-controlled-scale-offset";
import { usePDFDocument } from "@/lib/pdf/hooks/use-pdf-document";
import { usePDFFitToWidth } from "@/lib/pdf/hooks/use-pdf-fit-to-width";
import { usePDFWheelZoom } from "@/lib/pdf/hooks/use-pdf-wheel-zoom";
import { useTextSelection } from "@/lib/pdf/hooks/use-text-selection";
import { PDFBrowserUnsupported } from "@/lib/pdf/pdf-browser-unsupported";
import { usePDFRecovery, usePDFStore } from "@/lib/pdf/pdf-context";
import { PDF_ERROR_PRESENTATION } from "@/lib/pdf/pdf-errors";
import { PDF_PAGE_INLINE_INSET_PX } from "@/lib/pdf/pdf-fit-width.logic";
import { PDF_BANNER_HEIGHT } from "@/lib/pdf/pdf-layout.logic";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import type { PDFPageProps } from "@/lib/pdf/pdf-page";
import type { PDFPageSource } from "@/lib/pdf/pdf-page-source";
import { hasPDFSearchQuery } from "@/lib/pdf/pdf-search-query";
import type { PDFSearchQuery } from "@/lib/pdf/pdf-search-query";
import {
  getSettledSearchMatchSummary,
  type SearchMatchSummary,
} from "@/lib/search-match-navigation";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const EMPTY_SEARCH_MATCHES: NonNullable<PDFPageProps["searchMatches"]> = [];

type PDFViewportProps = {
  fileId: string;
  pageSource: PDFPageSource;
  buffer: ArrayBuffer;
  page?: number | undefined;
  onPageChanged?: ((page: number) => void) | undefined;
  onWheelZoom?: ((deltaY: number) => void) | undefined;
  password?: string | undefined;
  scaleOffset?: number | undefined;
  invertColors?: boolean | undefined;
  className?: string | undefined;
  contentClassName?: string | undefined;
  searchText?: PDFSearchQuery | undefined;
  activeSearchMatchIndex?: number | undefined;
  /**
   * Changes when the active match must be scrolled into view again though it
   * is the same match: a repeated click on one passage citation.
   */
  searchRevealKey?: number | undefined;
  onSearchMatchSummaryChange?:
    ((summary: SearchMatchSummary) => void) | undefined;
  renderReading?: ((pdf: PDFDocument) => ReactNode) | undefined;
  renderPage: (props: PDFPageProps) => ReactNode;
};

type PDFViewerContentProps = Omit<
  PDFViewportProps,
  "fileId" | "password" | "buffer" | "pageSource"
> & {
  buffer: ArrayBuffer;
  document: PDFDocument;
  password?: string | undefined;
};

type PDFViewportStyle = CSSProperties & {
  "--pdf-page-filter": string;
  "--scale-factor": number;
};

export const PDFViewport = ({
  fileId,
  pageSource,
  buffer,
  password: initialPassword,
  renderReading,
  ...contentProps
}: PDFViewportProps) => {
  const recovery = usePDFRecovery();
  const [password, setPassword] = useState(initialPassword);

  // Re-sync local password to the initialPassword prop using React's
  // adjust-state-during-render pattern instead of a reset effect. setPassword is
  // also driven by the password prompt below, so this is not pure derived state;
  // tracking the previous prop value resets only when the prop actually changes.
  const [prevInitialPassword, setPrevInitialPassword] =
    useState(initialPassword);
  if (initialPassword !== prevInitialPassword) {
    setPrevInitialPassword(initialPassword);
    setPassword(initialPassword);
  }

  const { data: result, refetch } = usePDFDocument({
    key: { fileId, pageSource },
    context: { buffer, password },
  });

  if (Result.isOk(result)) {
    if (renderReading) {
      return <>{renderReading(result.value)}</>;
    }
    return (
      <PDFViewerContent
        {...contentProps}
        buffer={buffer}
        document={result.value}
        password={password}
      />
    );
  }

  const mode = PDF_ERROR_PRESENTATION[result.error.code];
  if (mode === "browser") {
    return (
      <PDFBrowserUnsupported>{recovery?.noticeActions}</PDFBrowserUnsupported>
    );
  }

  if (mode === "password") {
    return (
      <PDFPasswordPrompt
        onSubmit={(value) => {
          setPassword(value);
          refetch();
        }}
        incorrectPassword={result.error.code === "INCORRECT_PASSWORD"}
      />
    );
  }

  throw result.error;
};

const PDFViewerContent = ({
  buffer,
  document,
  password,
  page,
  onPageChanged,
  onWheelZoom,
  scaleOffset = 0,
  invertColors,
  className,
  contentClassName,
  searchText = "",
  activeSearchMatchIndex = 0,
  searchRevealKey,
  onSearchMatchSummaryChange,
  renderPage,
}: PDFViewerContentProps) => {
  const { resolvedTheme } = useTheme();
  const shouldInvert = invertColors ?? resolvedTheme === "dark";
  const [attachmentLabels, effectiveScale, pageIds, setDocument, setScrollTo] =
    usePDFStore(
      useShallow((s) => [
        s.attachmentLabels,
        s.effectiveScale,
        s.activePages,
        s.setDocument,
        s.setScrollTo,
      ]),
    );
  const hasSearchText = hasPDFSearchQuery(searchText);
  const searchPageQuery = useQuery(
    resourceQueryOptions(
      queryOptions({
        enabled: hasSearchText,
        queryFn: async ({ signal }) => {
          const { findPDFSearchResultsInWorker } =
            await import("@/lib/pdf/pdf-search-worker-client");
          signal.throwIfAborted();
          return await findPDFSearchResultsInWorker({
            bytes: buffer.slice(0),
            password,
            pageSource: document.pageSource,
            searchText,
            signal,
          });
        },
        queryKey: [
          "pdf-search-page",
          document.document.fingerprints,
          document.pageSource,
          searchText,
          password === undefined ? "unprotected" : "password-protected",
        ],
        staleTime: Number.POSITIVE_INFINITY,
      }),
      // Searches the bytes the viewer already holds.
      { type: "independent" },
    ),
  );

  const activeSearchMatch = searchPageQuery.data?.matches.at(
    activeSearchMatchIndex,
  );
  const searchPageId =
    activeSearchMatch &&
    activeSearchMatch.pageIndex >= 0 &&
    activeSearchMatch.pageIndex < document.pageCount
      ? document.getPageIdForNumber(activeSearchMatch.pageIndex + 1)
      : undefined;
  const matchPage = searchPageId ? activeSearchMatch?.pageIndex : undefined;
  const settledSearchMatchSummary = getSettledSearchMatchSummary({
    isSettled: searchPageQuery.isSuccess,
    result: searchPageQuery.data,
  });
  const settledSearchMatchCount = settledSearchMatchSummary?.count;
  const settledSearchMatchTruncated = settledSearchMatchSummary?.truncated;
  const viewportStyle: PDFViewportStyle = {
    "--pdf-page-filter": shouldInvert ? "invert(1) hue-rotate(180deg)" : "none",
    "--scale-factor": effectiveScale,
    paddingInline: PDF_PAGE_INLINE_INSET_PX,
    overflowAnchor: "none",
  };

  const containerRef = useRef<HTMLDivElement>(null);
  const wheelZoomRef = usePDFWheelZoom(onWheelZoom);

  useLayoutSyncEffect(() => {
    setDocument(document);
  }, [document, setDocument]);

  // `searchRevealKey` is a dependency only: a new key re-runs the scroll for
  // the match already on screen.
  useExternalSyncEffect(() => {
    if (searchPageId) {
      setScrollTo({
        pageId: searchPageId,
        target: { kind: "searchMatch", matchIndex: activeSearchMatchIndex },
      });
    }
  }, [activeSearchMatchIndex, searchPageId, searchRevealKey, setScrollTo]);

  useExternalSyncEffect(() => {
    if (
      settledSearchMatchCount === undefined ||
      settledSearchMatchTruncated === undefined
    ) {
      return;
    }

    onSearchMatchSummaryChange?.({
      count: settledSearchMatchCount,
      truncated: settledSearchMatchTruncated,
      ...(matchPage === undefined
        ? {}
        : { page: { number: matchPage + 1, count: document.pageCount } }),
    });
  }, [
    onSearchMatchSummaryChange,
    matchPage,
    document.pageCount,
    settledSearchMatchCount,
    settledSearchMatchTruncated,
  ]);

  useTextSelection(containerRef);
  const fitToWidthRef = usePDFFitToWidth();
  usePDFControlledScaleOffset(scaleOffset);
  const geometry = usePageVisibility({
    containerRef,
    document,
    page,
    scale: effectiveScale,
    onPageChanged,
  });
  const pdfContentRef = useComposedRefs(containerRef, fitToWidthRef);

  if (searchPageQuery.error && !searchPageQuery.isFetching) {
    throw searchPageQuery.error;
  }

  let searchMatchesByPage:
    | Map<number, NonNullable<PDFPageProps["searchMatches"]>[number][]>
    | undefined;
  const searchData = searchPageQuery.data;
  if (searchData !== undefined && searchData !== null) {
    searchMatchesByPage = new Map();
    for (const [matchIndex, match] of searchData.matches.entries()) {
      const bucket = searchMatchesByPage.get(match.pageIndex);
      if (bucket === undefined) {
        searchMatchesByPage.set(match.pageIndex, [
          { boxes: match.boxes, matchIndex },
        ]);
      } else {
        bucket.push({ boxes: match.boxes, matchIndex });
      }
    }
  }

  return (
    // The surround background lives on the (non-scrolling) ScrollArea
    // root, not on an inner `h-full` wrapper. A wrapper sized to the
    // viewport only paints the first viewport-rect of the scroll
    // content, so any taller/wider page (or zoom/scroll offset) let the
    // parent's lighter background bleed through past it — a two-tone
    // surround. Painting on the root fills the whole visible area
    // uniformly at every scroll position and page size.
    //
    // `scrollbarClassName` lifts the scrollbars over the pages. The docked
    // AI composer still paints above them (overlay chrome band), so the
    // horizontal bar is moved up to rest on the composer stack instead of
    // under its veil: see `data-pdf-viewport` in file-viewer-with-ai.css.
    <ScrollArea
      className={className}
      data-pdf-viewport=""
      onMouseDownCapture={({ currentTarget, button }) => {
        // Chromium retains :focus-visible on a second click in the same
        // scroller. Let the mouse down focus it again in pointer mode.
        const active = currentTarget.ownerDocument.activeElement;
        if (
          button === 0 &&
          active instanceof HTMLElement &&
          active.parentElement === currentTarget &&
          active.matches('[data-slot="scroll-area-viewport"]:focus-visible')
        ) {
          active.blur();
        }
      }}
      scrollbarClassName="z-[60]"
      viewportRef={wheelZoomRef}
    >
      <div
        ref={pdfContentRef}
        {...DOCKED_COMPOSER_CLEARANCE}
        className={contentClassName}
        style={viewportStyle}
      >
        <div
          className="relative"
          style={{ height: geometry?.height, minWidth: geometry?.width }}
        >
          {geometry &&
            pageIds.map((pageId) => {
              const number = document.getPageNumberForId(pageId);
              if (number === undefined) {
                return null;
              }
              const pageIndex = number - 1;
              const label = attachmentLabels.get(pageId);
              const searchMatches =
                searchMatchesByPage === undefined
                  ? undefined
                  : (searchMatchesByPage.get(pageIndex) ??
                    EMPTY_SEARCH_MATCHES);

              return (
                <div
                  className="absolute inset-x-0"
                  key={pageId}
                  style={{ top: geometry.top(number) }}
                >
                  {label && <PDFBanner label={label} />}
                  {renderPage({
                    activeSearchMatchIndex,
                    pageId,
                    searchMatches,
                  })}
                </div>
              );
            })}
        </div>
      </div>
    </ScrollArea>
  );
};

const PDFBanner = ({ label }: { label: string }) => (
  <div
    className="bg-muted text-muted-foreground mx-auto rounded-md px-4 py-2 text-center text-sm"
    style={{ height: PDF_BANNER_HEIGHT }}
  >
    <TruncatedText>{label}</TruncatedText>
  </div>
);

type PDFPasswordPromptProps = {
  onSubmit: (password: string) => void;
  incorrectPassword: boolean;
};

const PDFPasswordPrompt = ({
  onSubmit,
  incorrectPassword,
}: PDFPasswordPromptProps) => {
  const download = usePDFRecovery()?.noticeActions;
  const id = useId();
  const t = useTranslations();
  const [value, setValue] = useState("");

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-4 py-6">
      <Form
        action={() => {
          onSubmit(value);
        }}
        className="max-w-sm"
        density="snug"
      >
        {/* Not `invalid`: inside Form, an invalid Field blocks the next
            submit (Form focuses it instead), so a wrong password could never
            be retried. The input carries aria-invalid and the error renders
            through `match`. */}
        <Field>
          <FieldLabel htmlFor={id}>
            {t("workspaces.pdf.passwordLabel")}
          </FieldLabel>
          <SecretInput
            aria-invalid={incorrectPassword}
            autoComplete="off"
            id={id}
            onChange={(e) => {
              setValue(e.target.value);
            }}
            value={value}
          />
          {incorrectPassword && (
            <FieldError match>
              {t("workspaces.pdf.incorrectPassword")}
            </FieldError>
          )}
        </Field>
        <PDFPasswordSubmitButton
          label={t("workspaces.pdf.unlock")}
          pendingLabel={t("common.loading")}
        />
      </Form>
      {download}
    </div>
  );
};

const PDFPasswordSubmitButton = ({
  label,
  pendingLabel,
}: {
  label: string;
  pendingLabel: string;
}) => {
  const { pending } = useFormStatus();
  return (
    <Button
      className="w-full"
      disabled={pending}
      disabledReason={pendingLabel}
      type="submit"
    >
      <TruncatedText>{label}</TruncatedText>
    </Button>
  );
};
