import { type ReactNode, useState } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import type {
  DocumentCitationsRetry,
  DocumentCitationsStatus,
  EntityDocumentCitation,
} from "@/lib/workspaces/queries/entities";

type DocumentCitationsPage = {
  items: readonly EntityDocumentCitation[];
  hasMore: boolean;
  nextCursor: string | null;
};

type DocumentCitationsProps = {
  citations: readonly EntityDocumentCitation[] | undefined;
  citationsStatus: DocumentCitationsStatus;
  /** Whether a failed lookup is going to be repeated by itself. */
  citationsRetry?: DocumentCitationsRetry;
  hasMore: boolean;
  nextCursor: string | null;
  heading: (children: ReactNode) => ReactNode;
  isLoading?: boolean;
  onLoadMore?: (cursor: string) => Promise<DocumentCitationsPage>;
  /** Reads the document again; settles once the new answer is in. */
  onRetry?: () => Promise<void>;
};

/**
 * The pages loaded after one preview. The preview's cursor names the
 * extraction it was read from, so pages stored under another cursor continue
 * a text the document no longer has.
 */
type LoadedPages = DocumentCitationsPage & {
  continues: string | null;
  status: "idle" | "loading" | "failed";
};

const INVALID_CURSOR_CODE = "invalid_cursor" satisfies ApiRefusalCode;

const isCursorRefused = (error: unknown): boolean =>
  APIError.is(error) && error.code === INVALID_CURSOR_CODE;

const citationStateKey = (
  resolution: EntityDocumentCitation["resolution"],
): TranslationKey => {
  switch (resolution) {
    case "ambiguous":
      return "inspector.metadata.citations.itemStates.ambiguous";
    case "not_checked":
      return "inspector.metadata.citations.itemStates.notChecked";
    case "unresolved":
    case "resolved":
      return "inspector.metadata.citations.itemStates.unresolved";
    default: {
      resolution satisfies never;
      return panic(`Unhandled citation resolution: ${String(resolution)}`);
    }
  }
};

const CitationRow = ({
  occurrence,
}: {
  occurrence: EntityDocumentCitation;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { rawText, page, resolution, readerPath } = occurrence;
  const isLinked =
    resolution === "resolved" && readerPath?.startsWith("/law/") === true;

  return (
    <li className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 py-2 text-sm">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {isLinked ? (
          <a
            className="focus-visible:ring-ring min-w-0 rounded-xs wrap-break-word underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
            href={sanitizeHref(readerPath)}
            rel="noopener noreferrer"
            target="_blank"
          >
            <bdi>{rawText}</bdi>
          </a>
        ) : (
          <>
            <bdi className="min-w-0 wrap-break-word">{rawText}</bdi>
            <span className="text-muted-foreground text-xs">
              {t(citationStateKey(resolution))}
            </span>
          </>
        )}
      </div>
      {page !== null && (
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {t("common.page", { page: format.number(page) })}
        </span>
      )}
    </li>
  );
};

export const DocumentCitations = ({
  citations,
  citationsStatus,
  citationsRetry,
  hasMore,
  nextCursor,
  heading,
  isLoading = false,
  onLoadMore,
  onRetry,
}: DocumentCitationsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [isOpen, setIsOpen] = useState(false);
  const [storedPages, setStoredPages] = useState<LoadedPages | null>(null);
  const pages: LoadedPages =
    storedPages !== null && storedPages.continues === nextCursor
      ? storedPages
      : {
          continues: nextCursor,
          items: [],
          hasMore,
          nextCursor,
          status: "idle",
        };

  const allCitations =
    citations === undefined ? pages.items : [...citations, ...pages.items];
  const isLoadingMore = pages.status === "loading";

  const handleLoadMore = async () => {
    const cursor = pages.nextCursor;
    if (onLoadMore === undefined || cursor === null || isLoadingMore) {
      return;
    }
    setStoredPages({ ...pages, status: "loading" });
    const loaded = await Result.tryPromise({
      try: async () => await onLoadMore(cursor),
      catch: (cause) => cause,
    });
    // The same cursor is refused for good, so only a new preview helps. When
    // that arrives, what is stored here no longer continues it; when it cannot
    // be read, the page has failed as well.
    const result =
      loaded.isErr() && isCursorRefused(loaded.error)
        ? (
            await Result.tryPromise({
              try: async () => await onRetry?.(),
              catch: (cause) => cause,
            })
          ).andThen(() => loaded)
        : loaded;
    setStoredPages((stored) => {
      if (
        stored?.continues !== pages.continues ||
        stored.nextCursor !== cursor
      ) {
        return stored;
      }
      return result.isOk()
        ? {
            continues: stored.continues,
            items: [...stored.items, ...result.value.items],
            hasMore: result.value.hasMore,
            nextCursor: result.value.nextCursor,
            status: "idle",
          }
        : { ...stored, status: "failed" };
    });
  };

  return (
    <Collapsible onOpenChange={setIsOpen} open={isOpen}>
      {heading(
        <CollapsibleTrigger
          render={<Button className="w-full" size="sm" variant="muted" />}
        >
          <span className="flex w-full min-w-0 items-center gap-1.5 text-start">
            <DirectionalIcon
              className={cn(
                "size-3 shrink-0 transition-transform",
                isOpen && "rotate-90",
              )}
              flip={!isOpen}
              icon={ChevronRightIcon}
            />
            <span className="min-w-0 flex-1">{t("common.citations")}</span>
            {allCitations.length > 0 && (
              <span className="text-muted-foreground shrink-0 text-xs font-normal tabular-nums">
                {format.number(allCitations.length)}
                {pages.hasMore ? "+" : ""}
              </span>
            )}
          </span>
        </CollapsibleTrigger>,
      )}
      <CollapsiblePanel>
        {isLoading ? (
          <div className="flex flex-col gap-2 px-4 py-3">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : (
          <div className="border-b px-4 py-2">
            {citationsStatus === "not_indexed" && allCitations.length === 0 && (
              <p className="text-muted-foreground py-1 text-xs">
                {t("inspector.metadata.citations.notIndexed")}
              </p>
            )}
            {citationsStatus === "none_found" && allCitations.length === 0 && (
              <p className="text-muted-foreground py-1 text-xs">
                {t("inspector.metadata.citations.noneFound")}
              </p>
            )}
            {citationsStatus === "failed" && (
              <div className="flex flex-wrap items-center justify-between gap-2 py-1">
                <p className="text-muted-foreground min-w-0 text-xs">
                  {t("inspector.metadata.citations.failed")}
                </p>
                {citationsRetry === "pending" && onRetry !== undefined && (
                  <Button
                    onClick={() => {
                      detached(onRetry(), "document-citations.retry");
                    }}
                    size="xs"
                    variant="ghost"
                  >
                    {t("common.tryAgain")}
                  </Button>
                )}
              </div>
            )}
            {citationsStatus === "maximum_reached" && (
              <p className="text-muted-foreground py-1 text-xs">
                {t("inspector.metadata.citations.maximumReached", {
                  count: allCitations.length,
                })}
              </p>
            )}
            {allCitations.length > 0 && (
              <ol className="divide-y">
                {allCitations.map((occurrence) => (
                  <CitationRow
                    key={occurrence.ordinal}
                    occurrence={occurrence}
                  />
                ))}
              </ol>
            )}
            {pages.status === "failed" && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <p className="text-muted-foreground min-w-0 text-xs">
                  {t("inspector.metadata.citations.loadMoreFailed")}
                </p>
                <Button
                  onClick={() => {
                    detached(handleLoadMore(), "document-citations.load-more");
                  }}
                  size="xs"
                  variant="ghost"
                >
                  {t("common.tryAgain")}
                </Button>
              </div>
            )}
            {pages.hasMore &&
              pages.nextCursor !== null &&
              onLoadMore !== undefined && (
                <div className="pt-2">
                  <Button
                    className="w-full"
                    disabled={isLoadingMore}
                    disabledReason={t(
                      "inspector.metadata.citations.loadingMore",
                    )}
                    onClick={() => {
                      detached(
                        handleLoadMore(),
                        "document-citations.load-more",
                      );
                    }}
                    size="sm"
                    variant="ghost"
                  >
                    {isLoadingMore
                      ? t("inspector.metadata.citations.loadingMore")
                      : t("common.showMore")}
                  </Button>
                </div>
              )}
          </div>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
};
