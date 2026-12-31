import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ComposerPicker } from "@stll/ui/composer";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import { ListFilterIcon, SearchIcon, Trash2Icon, XIcon } from "@stll/ui/icons";
import { LANDING_ROW_CLASS, LandingEmpty } from "@stll/ui/landing";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CappedItems } from "@/components/capped-items";
import {
  type LawHistoryCountry,
  useLawHistory,
} from "@/features/law-search-history/law-search-history-query";
import { useRelativeTime } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import type { LawRecentFilter } from "@/lib/law-search-history/law-search-history.logic";

import { LawHomeColumnSection } from "./law-home.pending";

const RECENT_VISIBLE_COUNT = 5;

const FILTER_OPTIONS = {
  all: { value: "all", labelKey: "common.all" },
  search: { value: "search", labelKey: "lawHome.recentSearchFilter" },
  decision: { value: "decision", labelKey: "lawHome.recentCasesFilter" },
  statute: { value: "statute", labelKey: "statutes.title" },
} as const satisfies {
  [Kind in LawRecentFilter]: { value: Kind; labelKey: TranslationKey };
};

type HistoryEntry = Extract<
  ReturnType<typeof useLawHistory>["list"],
  { status: "ready" }
>["entries"][number];
const recentEntryMark = (entry: HistoryEntry) => {
  switch (entry.kind) {
    case "search":
      return <SearchIcon className="text-muted-foreground mt-0.5 size-4" />;
    case "statute":
    case "decision":
      return <DocumentIdentityBadge identity={entry.documentIdentity} />;
    default:
      entry satisfies never;
      return panic("Unhandled law history kind");
  }
};

/** Every row's mark sits in one fixed-width column, so all titles start at
 * the same edge whether the mark is the search icon, a court chip or a
 * statute number. The column fits a four-letter court chip and a short
 * statute number; a statute number wider than it shows its short form
 * (`262/06`), which the badge picks by container query. A list of searches
 * alone has no chip to make room for, so its column is the icon's width. */
const recentEntryIcon = (entry: HistoryEntry, column: "chips" | "icons") => (
  <span
    className={cn(
      "flex shrink-0 justify-start",
      column === "chips" ? "w-11" : "w-4",
    )}
    data-slot="recent-mark"
  >
    {recentEntryMark(entry)}
  </span>
);

type LawRecentProps = {
  onSearch: (query: string) => void;
};

/** The selected jurisdiction's history: what was searched and opened there. */
export const LawRecent = ({
  country,
  onEdit,
  onSearch,
}: LawRecentProps & {
  country: LawHistoryCountry;
  /** The reader removes an entry or clears the list. */
  onEdit: () => void;
}) => {
  const [filter, setFilter] = useState<LawRecentFilter>("all");
  const history = useLawHistory({ filter, country });
  return (
    <LawRecentList
      key={country}
      onSearch={onSearch}
      history={{
        ...history,
        clear: {
          ...history.clear,
          mutate: (owner, options) => {
            onEdit();
            history.clear.mutate(owner, options);
          },
        },
        remove: {
          ...history.remove,
          mutate: (entry) => {
            onEdit();
            history.remove.mutate(entry);
          },
        },
      }}
      filter={filter}
      onFilterChange={setFilter}
    />
  );
};

type LawRecentListProps = LawRecentProps & {
  filter: LawRecentFilter;
  onFilterChange: (filter: LawRecentFilter) => void;
  history: Pick<
    ReturnType<typeof useLawHistory>,
    "list" | "importStatus" | "scope" | "remove" | "clear"
  >;
};

export const LawRecentList = (props: LawRecentListProps) => {
  const scopeKey =
    props.history.scope === null
      ? "visitor"
      : JSON.stringify([
          props.history.scope.userId,
          props.history.scope.organizationId,
        ]);
  return <ScopedLawRecentList key={scopeKey} {...props} />;
};

const ScopedLawRecentList = ({
  onSearch,
  history,
  filter,
  onFilterChange,
}: LawRecentListProps) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  const entries = history.list.status === "ready" ? history.list.entries : [];
  const markColumn = entries.every((entry) => entry.kind === "search")
    ? "icons"
    : "chips";
  // A filter that finds nothing keeps the filters; an unused page has none.
  const isUnused =
    history.list.status === "ready" &&
    filter === FILTER_OPTIONS.all.value &&
    entries.length === 0;
  const [clearScope, setClearScope] = useState<NonNullable<
    ReturnType<typeof useLawHistory>["scope"]
  > | null>(null);
  const emptyLabel = (() => {
    switch (history.list.status) {
      case "error":
        return "lawHome.recentLoadFailed" as const;
      case "pending":
        return undefined;
      case "ready":
        return entries.length === 0 ? ("lawHome.noRecent" as const) : undefined;
      default:
        history.list satisfies never;
        return panic("Unhandled law history list status");
    }
  })();

  return (
    <>
      <LawHomeColumnSection
        heading={t("lawHome.recent")}
        actions={
          <>
            {!isUnused && (
              <ComposerPicker
                ariaLabel={t("common.filter")}
                icon={<ListFilterIcon />}
                onChange={onFilterChange}
                options={Object.values(FILTER_OPTIONS).map(
                  ({ value, labelKey }) => ({ label: t(labelKey), value }),
                )}
                value={filter}
              />
            )}
            {entries.length > 0 && (
              <Button
                aria-label={t("lawHome.clearRecent")}
                onClick={() => setClearScope(history.scope)}
                size="icon-xs"
                variant="ghost"
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            )}
          </>
        }
        rows={
          <>
            {history.importStatus.type === "error" && (
              <div
                className="text-muted-foreground mb-2 flex items-center gap-2 text-xs"
                role="status"
              >
                <span>{t("lawHome.importFailed")}</span>
                <Button
                  onClick={() => {
                    if (history.importStatus.type === "error") {
                      detached(
                        history.importStatus.retry(),
                        "law-history.import-retry",
                      );
                    }
                  }}
                  size="xs"
                  variant="ghost"
                >
                  {t("common.retry")}
                </Button>
              </div>
            )}
            {history.list.status === "pending" && (
              // The rows' own shape, so the list fills in place rather than
              // swapping a status line for entries.
              <div
                aria-busy="true"
                aria-label={t("common.loading")}
                className="-mx-2 flex flex-col"
                role="status"
              >
                {Array.from({ length: 3 }, (_, index) => (
                  <div
                    aria-hidden="true"
                    className="flex items-start gap-2 px-2 py-1.5"
                    key={index}
                  >
                    <span className="flex w-11 shrink-0">
                      <Skeleton className="mt-0.5 size-4 rounded-sm" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <Skeleton className="h-4 w-3/5" />
                      <Skeleton className="h-3 w-2/5" />
                    </div>
                  </div>
                ))}
              </div>
            )}
            {emptyLabel !== undefined ? (
              <LandingEmpty>{t(emptyLabel)}</LandingEmpty>
            ) : (
              entries.length > 0 && (
                <ul className="-mx-2 flex flex-col gap-1">
                  {/* Another filter is another list: it starts folded. */}
                  <CappedItems
                    items={entries}
                    key={filter}
                    limit={RECENT_VISIBLE_COUNT}
                    placement="compact"
                  >
                    {(entry) => {
                      const title =
                        entry.kind === "search" ? entry.query : entry.title;
                      const text = (
                        <span className="flex min-w-0 items-start gap-2">
                          {recentEntryIcon(entry, markColumn)}
                          <span className="min-w-0 flex-1">
                            {/* What identifies the entry leads its title, so two
                          lines always show it whole; only a long subject is
                          cut after it. */}
                            <TruncatedText
                              className="text-foreground text-sm wrap-anywhere"
                              lines={2}
                              render={<BidiText as="span" />}
                            >
                              {title}
                            </TruncatedText>
                            <TruncatedText className="text-muted-foreground text-xs">
                              {relativeTime(entry.lastUsedAt)}
                            </TruncatedText>
                          </span>
                        </span>
                      );
                      return (
                        <li
                          className="group flex min-w-0 items-center gap-1"
                          key={entry.id}
                        >
                          {entry.kind === "search" ? (
                            <Button
                              className="group/row group flex min-w-0 flex-1"
                              onClick={() => onSearch(entry.query)}
                              variant="plain"
                            >
                              {/* The landing row's inset and hover tint, so a
                            search row lines up and lights like the page
                            links beside it. */}
                              <span className="group-hover/row:bg-muted-subtle min-w-0 flex-1 rounded-md px-2 py-1.5">
                                {text}
                              </span>
                            </Button>
                          ) : (
                            <a
                              className={cn(
                                LANDING_ROW_CLASS,
                                "min-w-0 flex-1",
                              )}
                              href={sanitizeHref(entry.path)}
                            >
                              {text}
                            </a>
                          )}
                          <Button
                            aria-label={t("common.remove")}
                            className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                            disabled={history.remove.isPending}
                            disabledReason={t("common.deleting")}
                            onClick={() => history.remove.mutate(entry)}
                            size="icon-xs"
                            variant="ghost"
                          >
                            <XIcon className="size-3.5" />
                          </Button>
                        </li>
                      );
                    }}
                  </CappedItems>
                </ul>
              )
            )}
          </>
        }
      />
      <AlertDialog
        open={clearScope !== null}
        onOpenChange={(open) => setClearScope(open ? history.scope : null)}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("lawHome.clearRecent")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("lawHome.clearRecentConfirmation")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  variant="destructive"
                  loading={history.clear.isPending}
                  onClick={() => {
                    if (clearScope === null) {
                      return;
                    }
                    history.clear.mutate(clearScope, {
                      onSuccess: () => setClearScope(null),
                    });
                  }}
                >
                  {t("common.delete")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
};
