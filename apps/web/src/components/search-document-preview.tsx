import { useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { createPortal } from "react-dom";

import { useTranslations } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";

import { MeasuredPdfProvider } from "@/components/inspector/measured-pdf-provider";
import { usePdfTabZoom } from "@/components/inspector/use-pdf-tab-zoom";
import {
  PeekPdfControls,
  PeekPdfViewer,
} from "@/components/pdf/peek/peek-pdf-viewer";
import { SearchMatchControls } from "@/components/search-match-controls";
import { useFormatter } from "@/i18n/formatting-context";
import {
  getAdjacentSearchMatchIndex,
  type SearchMatchSummary,
} from "@/lib/search-match-navigation";
import type { SearchTextQuery } from "@/lib/search-text";
import type {
  NativeSearchDocumentPreviewTarget,
  NativeSearchStatus,
} from "@/lib/search.logic";
import { shouldShowNativeSearchFallback } from "@/lib/search.logic";
import { useWorkspaceViewParams } from "@/lib/workspaces/use-workspace-view-params";

type SearchDocumentPreviewProps = {
  controls: HTMLDivElement | null;
  fallback: ReactElement;
  noMatchFallback: ReactNode;
  searchText: SearchTextQuery;
  target: NativeSearchDocumentPreviewTarget;
};

export const SearchDocumentPreview = ({
  controls,
  fallback,
  noMatchFallback,
  searchText,
  target,
}: SearchDocumentPreviewProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [activeSearchMatchIndex, setActiveSearchMatchIndex] = useState(0);
  const [searchMatchSummary, setSearchMatchSummary] =
    useState<SearchMatchSummary>({ count: 0, truncated: false });
  const [nativeSearchStatus, setNativeSearchStatus] =
    useState<NativeSearchStatus>("pending");
  const { handleResetZoom, handleWheelZoom, handleZoom, scaleOffsets } =
    usePdfTabZoom();
  const scaleOffset = scaleOffsets.get(target.fieldId) ?? 0;
  const { viewId } = useWorkspaceViewParams(target.workspaceId);
  const handleSearchMatchSummaryChange = useLatestCallback(
    (summary: SearchMatchSummary) => {
      setSearchMatchSummary(summary);
      setNativeSearchStatus(summary.count > 0 ? "matched" : "unmatched");
      setActiveSearchMatchIndex((current) =>
        summary.count === 0 ? 0 : Math.min(current, summary.count - 1),
      );
    },
  );
  const navigateSearchMatches = (direction: "next" | "previous") => {
    setActiveSearchMatchIndex((current) =>
      getAdjacentSearchMatchIndex({
        activeIndex: current,
        direction,
        matchCount: searchMatchSummary.count,
      }),
    );
  };
  const handlePreviewError = () => {
    setActiveSearchMatchIndex(0);
    setSearchMatchSummary({ count: 0, truncated: false });
    setNativeSearchStatus("unmatched");
  };
  const viewer = (
    <PeekPdfViewer
      pdfPageSource="portfolio"
      filePending={fallback}
      underOverlayBar={false}
      activeSearchMatchIndex={activeSearchMatchIndex}
      activePropertyId=""
      docxFitMode="page"
      entityId={target.entityId}
      fieldId={target.fieldId}
      filePurpose={target.filePurpose}
      interactionMode="preview-only"
      mimeType={target.mimeType}
      onError={handlePreviewError}
      onSearchMatchSummaryChange={handleSearchMatchSummaryChange}
      onWheelZoom={(deltaY) => handleWheelZoom(target.fieldId, deltaY)}
      scaleOffset={scaleOffset}
      searchText={searchText}
      viewId={viewId}
      workspaceId={target.workspaceId}
    />
  );

  const content =
    target.filePurpose === "native-display" ? (
      viewer
    ) : (
      <MeasuredPdfProvider
        active
        surface="search-preview-pdf"
        fallback={{ suspense: fallback }}
        fieldId={target.fieldId}
        initialScaleOffset={scaleOffset}
      >
        {viewer}
      </MeasuredPdfProvider>
    );
  const showNoMatchFallback = shouldShowNativeSearchFallback({
    searchText,
    status: nativeSearchStatus,
  });

  return (
    <div className="relative h-full min-h-0">
      {content}
      {showNoMatchFallback && (
        <div className="bg-background absolute inset-0 z-10 flex min-h-0 flex-col">
          {noMatchFallback}
        </div>
      )}
      {!showNoMatchFallback &&
        controls &&
        createPortal(
          <>
            {searchMatchSummary.page && (
              <span className="text-muted-foreground text-xs whitespace-nowrap tabular-nums">
                {t("caseLaw.pagination.pageOfCount", {
                  page: format.number(searchMatchSummary.page.number),
                  pageCount: format.number(searchMatchSummary.page.count),
                })}
              </span>
            )}
            {searchMatchSummary.count > 0 && (
              <SearchMatchControls
                activeIndex={activeSearchMatchIndex}
                matchCount={searchMatchSummary.count}
                onNext={() => navigateSearchMatches("next")}
                onPrevious={() => navigateSearchMatches("previous")}
                truncated={searchMatchSummary.truncated}
              />
            )}
            <div className="hidden items-center @2xl:flex">
              <PeekPdfControls
                onReset={() => handleResetZoom(target.fieldId)}
                onZoom={(direction) => handleZoom(target.fieldId, direction)}
                scaleOffset={scaleOffset}
              />
            </div>
          </>,
          controls,
        )}
    </div>
  );
};
