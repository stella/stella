import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  use,
  useRef,
} from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useDebounce } from "use-debounce";
import { useTranslations } from "use-intl";

import {
  GLOBAL_SEARCH_RESULT_TYPES,
  type GlobalSearchResultType,
} from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  List,
  ListGroup,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { SEARCH_HIT_DESCENDANT_MARK_CLASS } from "@stll/ui/text-mark";

import type { SearchQuery } from "@/components/collection-empty.logic";
import { SearchHitIcon } from "@/components/search-dialog-results";
import { useSearchDialogStore } from "@/components/search-dialog-store";
import {
  useOpenEntityLocation,
  useOpenSearchHit,
  useResolveRecentFileField,
} from "@/components/use-open-search-hit";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useStorageOwner } from "@/lib/account/use-owner-scoped-state";
import type { GlobalSearchHit } from "@/lib/api-contract";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { detachedUserAction } from "@/lib/errors/user-toast";
import { searchInfiniteOptions } from "@/lib/search";

const SEARCH_DEBOUNCE_MS = 300;
const ELSEWHERE_LIMIT = 30;
export const SEARCH_MISS_PER_GROUP = 3;

/** Whether the page's own rows (its `lead`) are known yet. */
export type SearchMissLeadStatus =
  | { readonly type: "pending" }
  | { readonly type: "failed" }
  | { readonly type: "ready"; readonly rows: number };

type SearchMissElsewhereProps = {
  query: SearchQuery;
  own: OwnKind;
  /** The page's search field: Down moves from it into the results. */
  field: RefObject<HTMLInputElement | null> | null;
  /**
   * Rows only the page can list (matters in its other status view), shown
   * first; the matters among them are left out of the global hits.
   */
  lead: {
    groups: ReactNode;
    status: SearchMissLeadStatus;
    shownMatterIds: ReadonlySet<string>;
  } | null;
};

/**
 * What a collection's search finds elsewhere in stella when the collection
 * itself has no match: grouped hits by kind, then the way into the full
 * search with the same query.
 */
export const SearchMissElsewhere = ({
  query,
  own,
  field,
  lead,
}: SearchMissElsewhereProps): ReactNode => {
  const user = useAuthenticatedUser();
  const openSearch = useSearchDialogStore((store) => store.openWithQuery);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [settledQuery] = useDebounce(query, SEARCH_DEBOUNCE_MS);
  const specs = elsewhereGroups(own);
  const search = useInfiniteQuery(
    searchInfiniteOptions({
      enabled: settledQuery !== "",
      organizationId: user.activeOrganizationId,
      userId: user.id,
      query: settledQuery,
      workspaceIds: [],
      kinds: [],
      types: specs.map((spec) => spec.kind),
      editedByUserIds: [],
      mimeTypes: [],
      limit: ELSEWHERE_LIMIT,
    }),
  );
  const firstPage = search.data?.pages.at(0);
  const hits =
    firstPage === undefined
      ? []
      : firstPage.hits.filter(
          (hit) =>
            hit.type !== "matter" || !lead?.shownMatterIds.has(hit.workspaceId),
        );
  const groups = specs
    .map((spec) => ({
      ...spec,
      hits: hits.filter((hit) => hit.type === spec.kind),
    }))
    .filter((group) => group.hits.length > 0);
  const leadStatus = lead?.status ?? { type: "ready", rows: 0 };

  useExternalSyncEffect(() => {
    const input = field?.current;
    if (!input) {
      return undefined;
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const first = resultRows(resultsRef.current).at(0);
      if (event.key === "ArrowDown" && first) {
        event.preventDefault();
        first.focus();
      }
    };
    input.addEventListener("keydown", onKeyDown);
    return () => input.removeEventListener("keydown", onKeyDown);
  }, [field]);

  const onRowKeyDown: RowKeyDown = (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    const rows = resultRows(resultsRef.current);
    const at = rows.indexOf(event.currentTarget);
    if (at === -1) {
      return;
    }
    event.preventDefault();
    if (event.key === "ArrowUp" && at === 0) {
      field?.current?.focus();
      return;
    }
    const next = event.key === "ArrowDown" ? at + 1 : at - 1;
    rows.at(Math.min(next, rows.length - 1))?.focus();
  };

  return (
    <SearchMissRowKeys value={onRowKeyDown}>
      <div className="flex flex-col gap-6" ref={resultsRef}>
        {lead?.groups}
        {groups.map((group) => (
          <SearchMissGroup id={group.kind} key={group.kind} title={group.title}>
            {group.hits.slice(0, SEARCH_MISS_PER_GROUP).map((hit) => (
              <HitRow hit={hit} key={hit.id} />
            ))}
          </SearchMissGroup>
        ))}
        <MissFooter
          found={groups.length > 0 || rowsOf(leadStatus) > 0}
          leadStatus={leadStatus}
          onRetry={() => detached(search.refetch(), "search-miss.retry")}
          onShowAll={() => openSearch(query)}
          searchStatus={searchStatusOf({
            failed: search.isError,
            pending: search.isPending || settledQuery !== query,
          })}
        />
      </div>
    </SearchMissRowKeys>
  );
};

/**
 * Each hit kind's group under a search miss, in reading order (`rank`).
 * Case law has pages of its own, and a link is matter bookkeeping rather
 * than something a reader looks for.
 */
const ELSEWHERE_GROUPS = {
  matter: { rank: 0, title: "common.matters" },
  document: { rank: 1, title: "common.files" },
  chat: { rank: 2, title: "search.miss.groups.chats" },
  contact: { rank: 3, title: "navigation.contacts" },
  task: { rank: 4, title: "tasks.title" },
  message: { rank: 5, title: "inspector.mailbox.messages" },
  folder: { rank: 6, title: "search.miss.groups.folders" },
  "case-law": null,
  link: null,
} as const satisfies Record<
  GlobalSearchResultType,
  { rank: number; title: TranslationKey } | null
>;

type ElsewhereGroup = { kind: GlobalSearchResultType; title: TranslationKey };

const ELSEWHERE_ORDER: readonly ElsewhereGroup[] =
  GLOBAL_SEARCH_RESULT_TYPES.flatMap((kind) => {
    const group = ELSEWHERE_GROUPS[kind];
    return group === null ? [] : [{ kind, ...group }];
  })
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ kind, title }) => ({ kind, title }));

type ElsewhereKind = {
  [K in GlobalSearchResultType]: (typeof ELSEWHERE_GROUPS)[K] extends null
    ? never
    : K;
}[GlobalSearchResultType];

/**
 * How the page's own kind joins the fallback: `first`, under a title of its
 * own, when the global search finds it by more than the page searched (a
 * matter by its parties); `omitted` when the page already searched it the
 * same way.
 */
type OwnKind =
  | {
      readonly placement: "first";
      readonly kind: ElsewhereKind;
      readonly title: TranslationKey;
    }
  | { readonly placement: "omitted"; readonly kind: ElsewhereKind };

const elsewhereGroups = (own: OwnKind): readonly ElsewhereGroup[] => {
  const others = ELSEWHERE_ORDER.filter((group) => group.kind !== own.kind);
  switch (own.placement) {
    case "first":
      return [{ kind: own.kind, title: own.title }, ...others];
    case "omitted":
      return others;
    default:
      own satisfies never;
      return panic("Unhandled search miss placement");
  }
};

type SearchStatus = "pending" | "failed" | "ready";

const searchStatusOf = ({
  failed,
  pending,
}: {
  failed: boolean;
  pending: boolean;
}): SearchStatus => {
  if (failed) {
    return "failed";
  }
  return pending ? "pending" : "ready";
};

const rowsOf = (status: SearchMissLeadStatus): number =>
  status.type === "ready" ? status.rows : 0;

type RowKeyDown = (event: KeyboardEvent<HTMLElement>) => void;

const SearchMissRowKeys = createContext<RowKeyDown | null>(null);

const SEARCH_MISS_ROW_ATTRIBUTE = "data-search-miss-row";

/** The rows a reader moves through with the arrow keys, in reading order. */
const resultRows = (root: HTMLElement | null): HTMLElement[] =>
  root
    ? [...root.querySelectorAll<HTMLElement>(`[${SEARCH_MISS_ROW_ATTRIBUTE}]`)]
    : [];

/** One titled group of rows under a search miss. */
export const SearchMissGroup = ({
  id,
  title,
  children,
}: {
  id: string;
  title: TranslationKey;
  children: ReactNode;
}): ReactNode => {
  const t = useTranslations();
  return (
    <ListGroup aria-labelledby={`search-miss-${id}`}>
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle id={`search-miss-${id}`}>{t(title)}</ListGroupTitle>
        </ListGroupHeading>
      </ListGroupHeader>
      <List>{children}</List>
    </ListGroup>
  );
};

type SearchMissRowProps = {
  media: ReactNode;
  title: string;
  description: ReactNode;
  meta: ReactNode;
  onOpen: () => void;
};

/** One result under a search miss; the arrow keys move between rows. */
export const SearchMissRow = ({
  media,
  title,
  description,
  meta,
  onOpen,
}: SearchMissRowProps): ReactNode => {
  const onKeyDown =
    use(SearchMissRowKeys) ??
    panic("SearchMissRow renders only inside SearchMissElsewhere");
  return (
    <ListItem
      render={
        <Button
          {...{ [SEARCH_MISS_ROW_ATTRIBUTE]: true }}
          onClick={onOpen}
          onKeyDown={onKeyDown}
          variant="plain"
        />
      }
    >
      <ListItemMedia>{media}</ListItemMedia>
      <ListItemContent>
        <ListItemTitle>
          <BidiText>{title}</BidiText>
        </ListItemTitle>
        {description}
      </ListItemContent>
      {meta === null ? null : <ListItemActions>{meta}</ListItemActions>}
    </ListItem>
  );
};

type MissFooterProps = {
  searchStatus: SearchStatus;
  leadStatus: SearchMissLeadStatus;
  found: boolean;
  onRetry: () => void;
  onShowAll: () => void;
};

const MissFooter = ({
  searchStatus,
  leadStatus,
  found,
  onRetry,
  onShowAll,
}: MissFooterProps): ReactNode => {
  const t = useTranslations();
  const state = footerState({ searchStatus, leadStatus, found });
  // One live region that stays mounted, so each change of state is announced.
  return (
    <div className="flex items-center gap-3">
      <p className="text-muted-foreground text-sm" role="status">
        {FOOTER_LINES[state] === null ? null : t(FOOTER_LINES[state])}
      </p>
      {state === "failed" && (
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("common.retry")}
        </Button>
      )}
      {state === "found" && (
        <Button onClick={onShowAll} size="sm" variant="outline">
          {t("search.miss.showAll")}
        </Button>
      )}
    </div>
  );
};

type FooterState = "searching" | "failed" | "found" | "nothing" | "lead-failed";

const footerState = ({
  searchStatus,
  leadStatus,
  found,
}: Pick<
  MissFooterProps,
  "searchStatus" | "leadStatus" | "found"
>): FooterState => {
  if (searchStatus === "pending" || leadStatus.type === "pending") {
    return "searching";
  }
  if (searchStatus === "failed") {
    return "failed";
  }
  if (found) {
    return "found";
  }
  // A page whose own rows failed to load says so itself; "nothing matches"
  // would contradict it.
  return leadStatus.type === "failed" ? "lead-failed" : "nothing";
};

/** The footer's line for each state; null when the buttons say it all. */
const FOOTER_LINES = {
  searching: "search.miss.searching",
  failed: "search.miss.failed",
  nothing: "search.miss.nothingElsewhere",
  found: null,
  "lead-failed": null,
} as const satisfies Record<FooterState, TranslationKey | null>;

const HitRow = ({ hit }: { hit: GlobalSearchHit }): ReactNode => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const owner = useStorageOwner();
  const scope = {
    owner,
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  const openEntityLocation = useOpenEntityLocation(scope);
  const resolveCurrentFileFieldId = useResolveRecentFileField(scope);
  const { openHit } = useOpenSearchHit({
    scope,
    // The dialog reads recents from storage each time it opens.
    onRecentFiles: () => undefined,
    openEntityLocation,
    resolveCurrentFileFieldId,
  });
  const date = format.dateTime(new Date(hit.updatedAt), {
    day: "numeric",
    month: "short",
  });
  const where =
    hit.type === "contact" || hit.type === "case-law" || hit.type === "matter"
      ? null
      : hit.workspaceName;
  return (
    <SearchMissRow
      description={
        hit.headline ? (
          <ListItemDescription>
            <span
              className={SEARCH_HIT_DESCENDANT_MARK_CLASS}
              dangerouslySetInnerHTML={{
                // safe-html: server-escaped + <mark>-highlighted by escapeAndHighlight() in the global search mappers
                __html: hit.headline,
              }}
            />
          </ListItemDescription>
        ) : null
      }
      media={<SearchHitIcon hit={hit} />}
      meta={
        <span className="text-muted-foreground text-xs tabular-nums">
          {where
            ? t.rich("search.miss.hitMeta", {
                bdi: (chunks) => <BidiText>{chunks}</BidiText>,
                matter: where,
                date,
              })
            : date}
        </span>
      }
      onOpen={() =>
        detachedUserAction(openHit(hit), {
          context: "search-miss.open-hit",
          failureMessage: t("common.somethingWentWrong"),
        })
      }
      title={hit.title || hit.id}
    />
  );
};
