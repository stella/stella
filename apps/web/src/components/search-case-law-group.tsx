import { useId } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { SEARCH_HIT_DESCENDANT_MARK_CLASS } from "@stll/ui/text-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { SearchStoppedNotice } from "@/components/search-stopped-notice";
import type { GlobalSearchHit } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { caseLawSectionInfiniteOptions } from "@/lib/search";

type SearchCaseLawResultsProps = {
  query: string;
  debouncedQuery: string;
  organizationId: string;
  userId: string;
  selectedHitId?: string | undefined;
  onPreview: (hit: GlobalSearchHit) => void;
  onOpen: (hit: GlobalSearchHit) => void;
};

type SearchCaseLawGroupProps = SearchCaseLawResultsProps & {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
};

/** One page of the section, as the palette asks for it. */
const CASE_LAW_SECTION_PAGE_SIZE = 10;

export const SearchCaseLawGroup = ({
  expanded,
  onExpandedChange,
  ...resultsProps
}: SearchCaseLawGroupProps) => {
  const t = useTranslations();
  const contentId = useId();

  return (
    <section className="border-t px-2 py-1">
      <Button
        aria-controls={contentId}
        aria-expanded={expanded}
        onClick={() => onExpandedChange(!expanded)}
        size="row"
        variant="ghost"
      >
        <span className="flex size-5 items-center justify-center">
          <DirectionalIcon
            className={cn("size-4", expanded && "rotate-90")}
            flip={!expanded}
            icon={ChevronRightIcon}
          />
        </span>
        {t("search.kinds.caseLaw")}
      </Button>
      <div id={contentId}>
        {expanded && <SearchCaseLawResults {...resultsProps} />}
      </div>
    </section>
  );
};

/**
 * Case-law hits for the typed query, from the corpus search engine. The
 * collapsible group in the All scope and the Case law scope both render it.
 */
export const SearchCaseLawResults = ({
  query,
  debouncedQuery,
  organizationId,
  userId,
  selectedHitId,
  onPreview,
  onOpen,
}: SearchCaseLawResultsProps) => {
  const t = useTranslations();
  const ready = query.trim().length > 0 && query === debouncedQuery;
  const result = useInfiniteQuery(
    caseLawSectionInfiniteOptions({
      enabled: ready,
      organizationId,
      userId,
      query: debouncedQuery,
      limit: CASE_LAW_SECTION_PAGE_SIZE,
    }),
  );
  const hits =
    ready && !result.isPlaceholderData && result.data
      ? result.data.pages.flatMap((page) => page.hits)
      : [];
  // The latest page carries settled stops and drops countries that recovered.
  const lastPage =
    ready && result.isSuccess && !result.isPlaceholderData
      ? result.data.pages.at(-1)
      : undefined;
  const stopped =
    lastPage !== undefined && lastPage.stoppedCountries.length > 0;
  const ended = lastPage !== undefined && !result.hasNextPage;

  return (
    <div className="space-y-1 px-2 pb-2">
      {(!ready || result.isLoading || result.isPlaceholderData) && (
        <Loader label={t("common.loading")} size="sm" />
      )}
      {ready && result.isError && (
        <div className="space-y-2 py-2" role="alert">
          <p className="text-muted-foreground text-sm">
            {userErrorFromThrown(result.error, t("common.somethingWentWrong"))}
          </p>
          <Button
            className="min-h-11"
            onClick={() =>
              detached(
                result.isFetchNextPageError
                  ? result.fetchNextPage()
                  : result.refetch(),
                "search-case-law.retry",
              )
            }
            variant="ghost"
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {ended && !stopped && hits.length === 0 && (
        <p className="text-muted-foreground py-2 text-sm">
          {t("common.noResults")}
        </p>
      )}
      {hits.map((hit) => (
        <div className="flex min-w-0 items-start gap-1" key={hit.id}>
          <Button
            aria-pressed={selectedHitId === hit.id}
            className="min-w-0 flex-1"
            onClick={() => onPreview(hit)}
            onFocus={() => onPreview(hit)}
            variant="plain"
          >
            <span
              className={cn(
                "hover:bg-muted block min-h-11 rounded-md px-2 py-2",
                selectedHitId === hit.id && "bg-muted",
              )}
            >
              <TruncatedText className="text-sm font-medium" dir="auto">
                {hit.title || hit.id}
              </TruncatedText>
              {hit.headline && (
                <TruncatedText
                  dangerouslySetInnerHTML={{
                    // safe-html: server-escaped + <mark>-highlighted by the case-law search response
                    __html: hit.headline,
                  }}
                  dir="auto"
                  hint={false}
                  lines={2}
                  render={
                    <span
                      className={cn(
                        "text-muted-foreground mt-0.5 text-xs",
                        SEARCH_HIT_DESCENDANT_MARK_CLASS,
                      )}
                    />
                  }
                />
              )}
            </span>
          </Button>
          <Button
            aria-label={t("common.open")}
            className="min-h-11 min-w-11 shrink-0"
            onClick={() => onOpen(hit)}
            tooltip={t("common.open")}
            variant="ghost"
          >
            <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
          </Button>
        </div>
      ))}
      {stopped && <SearchStoppedNotice />}
      {ready &&
        !result.isPlaceholderData &&
        result.hasNextPage &&
        !result.isFetchNextPageError && (
          <Button
            className="min-h-11"
            disabled={result.isFetchingNextPage}
            disabledReason={t("caseLaw.loadingMore")}
            onClick={() =>
              detached(result.fetchNextPage(), "search-case-law.load-more")
            }
            variant="ghost"
          >
            {t(
              result.isFetchingNextPage ? "common.loading" : "common.loadMore",
            )}
          </Button>
        )}
    </div>
  );
};
