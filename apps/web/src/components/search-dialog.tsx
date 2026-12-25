import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import type {
  ComponentProps,
  CSSProperties,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  SetStateAction,
} from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import type { VirtualItem } from "@tanstack/react-virtual";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { GLOBAL_SEARCH_RESULT_TYPES } from "@stll/api-contract";
import { GLOBAL_SEARCH_CHAT_COVERAGE } from "@stll/api-contract/search";
import type { GlobalSearchChatCoverage } from "@stll/api-contract/search";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { Button } from "@stll/ui/button";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandList,
} from "@stll/ui/command";
import { DIALOG_MOBILE_LAYOUT } from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";
import {
  AiActionIcon,
  ChevronRightIcon,
  PanelRightIcon,
  XIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { MenuSection } from "@stll/ui/menu-section";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { contentDir } from "@stll/ui/use-content-dir";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { CompanyRegistryPreview } from "@/components/company-registry-preview";
import {
  isLegalCitationSearch,
  legalCitationSearchOptions,
} from "@/components/legal-citation-search";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { RenderStormRegion } from "@/components/render-storm-canary";
import { SavedSearches } from "@/components/saved-searches";
import {
  type SavedSearchCriteria,
  toSearchFilters,
} from "@/components/saved-searches.logic";
import {
  SearchCaseLawGroup,
  SearchCaseLawResults,
} from "@/components/search-case-law-group";
import {
  citationCommandHits,
  citationCommandRoute,
  SearchCitationResults,
} from "@/components/search-citation-results";
import {
  SearchCompanyResult,
  useCompanyRegistrySearch,
} from "@/components/search-company-result";
import {
  SearchColumnResizeHandle,
  SearchFooterHint,
  SearchFooterHintText,
} from "@/components/search-dialog-controls";
import {
  FacetGroup,
  SearchableFacetGroup,
  TimeFacetGroup,
} from "@/components/search-dialog-facets";
import {
  RecentFilePreviewPanel,
  SearchPreviewPanel,
} from "@/components/search-dialog-preview";
import {
  CommandActionItem,
  SearchRecents,
  SearchResultItem,
  SearchSummaryItem,
} from "@/components/search-dialog-results";
import {
  canUseAskAIShortcut,
  createDialogCloseActionQueue,
  getCompanySearchQuery,
  getEntityLocation,
  getRecentFileLocation,
  getRecentFileRoute,
  isLazySearchGroupActive,
  isSearchTypeInScope,
  resolveEagerSearchTypes,
  resolveEntityDocumentRoute,
  resolveRegistryResultsPane,
  resolveSearchScope,
  toAskAIMessageHtml,
} from "@/components/search-dialog.logic";
import {
  EMPTY_FACET_BUCKETS,
  EMPTY_SEARCH_HITS,
  EMPTY_SEARCH_PREVIEW_LOCATOR_CANDIDATES,
  formatMimeTypeLabel,
  initialSearchFilters,
  isAvailableSearchKind,
  isSearchKindOption,
  KIND_TRANSLATION_KEYS,
  mergeSelectedBuckets,
  SEARCH_PREVIEW_COLUMN_CLASS_NAME,
} from "@/components/search-dialog.shared";
import {
  canShowSearchSummary,
  clearTime,
  enforceDocumentPickFilters,
  hasUnavailableSearchType,
  resolveActiveSearchTypes,
  resolveUpdatedFrom,
  resolveUpdatedTo,
  setCustomTime,
  setPresetTime,
  toggleArrayMember,
} from "@/components/search-filters.logic";
import type { SearchFilters } from "@/components/search-filters.logic";
import { SearchScopeFilter, SearchScopeInput } from "@/components/search-scope";
import type { SearchScope } from "@/components/search-scope";
import {
  useOpenEntityLocation,
  useOpenSearchHit,
  useResolveRecentFileField,
} from "@/components/use-open-search-hit";
import { useCaseLawReadingLanguages } from "@/features/case-law/reading-languages";
import { useChatUserContext } from "@/features/chat/hooks/use-chat-user-context";
import { startNewThreadCommandHandoff } from "@/features/chat/lib/start-new-thread-command-handoff";
import { invalidateGroupedChatThreads } from "@/features/chat/queries";
import { useCommandActions } from "@/features/command-palette/hooks/use-command-actions";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { selectLoadedLang, useI18nStore } from "@/i18n/i18n-store";
import {
  useOwnerScopedState,
  useStorageOwner,
} from "@/lib/account/use-owner-scoped-state";
import { useAnalytics } from "@/lib/analytics/provider";
import {
  searchTiming,
  useSearchResultsTiming,
} from "@/lib/analytics/search-timing";
import { api } from "@/lib/api";
import type { GlobalSearchHit } from "@/lib/api-contract";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { defaultCaseLawCountryForLocale } from "@/lib/case-law-route";
import { getChatSendMode } from "@/lib/chat-anonymized-store";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { FILE_OPEN_TARGET, resolveFileOpenTarget } from "@/lib/file-open.logic";
import {
  CapabilityAction,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import {
  hasSearchQueryOrSelectiveFilter,
  recentFilePreviewFieldOptions,
  searchAggregationsOptions,
  searchInfiniteOptions,
} from "@/lib/search";
import type { SearchAISummaryParams } from "@/lib/search";
import {
  forgetRecentFilesOfMatters,
  isSearchRecentsScopeCurrent,
  readRecentFiles,
  readRecentSearches,
  recordRecentFile,
  recordRecentSearch,
} from "@/lib/search-recents";
import type {
  RecentFileWithIdentity,
  RecentSearch,
  SearchRecentsScope,
} from "@/lib/search-recents";
import {
  selectDisplayedSearchPreviewHit,
  selectSearchPreviewHit,
  shouldShowSearchPreview,
} from "@/lib/search.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useMatterAccess } from "@/lib/workspaces/use-matter-access";
import { useCurrentWorkspaceView } from "@/lib/workspaces/use-workspace-view-params";

type SearchSummaryCitation = {
  id: string;
  number: number;
  title: string;
  type: string;
  reason: string;
};

type CreateSearchSummaryChatVars = SearchAISummaryParams & {
  title: string;
  summary: string;
  citations: SearchSummaryCitation[];
};

const DEBOUNCE_MS = 300;
const PREVIEW_HIGHLIGHT_DEBOUNCE_MS = 180;
const VIRTUAL_HIT_ESTIMATE_PX = 76;
const VIRTUAL_HIT_OVERSCAN = 6;
// Draggable column bounds (px). The results column keeps a readable floor so
// neither divider can crush it.
const SEARCH_FACETS_DEFAULT_WIDTH = 224;
const SEARCH_FACETS_MIN_WIDTH = 176;
const SEARCH_FACETS_MAX_WIDTH = 400;
const SEARCH_PREVIEW_MIN_WIDTH = 288;
const SEARCH_PREVIEW_MAX_WIDTH = 800;
/** Nominal width of the preview column before the user drags it — the
 * 32rem arm of the CSS default `min(44%, 32rem)`; used for the
 * separator's reported value until a drag pins an explicit width. */
const SEARCH_PREVIEW_DEFAULT_WIDTH = 512;
const SEARCH_RESULTS_MIN_WIDTH = 320;

const observeSearchResultsRect: typeof observeElementRect = (
  instance,
  callback,
) => {
  const element = instance.scrollElement;
  return observeElementRect(instance, (rect) => {
    const offsetHeight =
      element instanceof HTMLElement ? element.offsetHeight : 0;
    const offsetWidth =
      element instanceof HTMLElement ? element.offsetWidth : 0;
    callback({
      height: rect.height === 0 ? offsetHeight : rect.height,
      width: rect.width === 0 ? offsetWidth : rect.width,
    });
  });
};

type SearchColumnsStyle = CSSProperties & {
  "--search-facets-w"?: string;
  "--search-preview-w"?: string;
};

type SearchColumnsStyleOptions = {
  facetsWidth: number | null;
  previewWidth: number | null;
};

const getSearchColumnsStyle = ({
  facetsWidth,
  previewWidth,
}: SearchColumnsStyleOptions): SearchColumnsStyle => {
  const style: SearchColumnsStyle = {};
  if (facetsWidth !== null) {
    style["--search-facets-w"] = `${String(facetsWidth)}px`;
  }
  if (previewWidth !== null) {
    style["--search-preview-w"] = `${String(previewWidth)}px`;
  }
  return style;
};

/** A document chosen in pick mode, resolved to the file field the caller can
 *  pin: the hit's own when it names one, else the entity's current file. */
type PickedSearchDocument = {
  workspaceId: string;
  /** `null` when the index carries no matter name for the hit. */
  workspaceName: string | null;
  entityId: string;
  fileFieldId: string;
  name: string;
};

/**
 * What activating a result does. `browse` navigates to it; `pick` hands a
 * document back to the caller instead, so another surface (a reference
 * picker) can reuse the whole search without navigating away.
 */
type SearchDialogMode =
  | { type: "browse" }
  | {
      type: "pick";
      /** Only documents of these MIME types are offered and accepted. */
      mimeTypes: readonly string[];
      /** Documents that must not appear at all: the one being reviewed and
       *  those already chosen. */
      excludeEntityIds: readonly string[];
      onPick: (document: PickedSearchDocument) => void;
    };

const BROWSE_MODE: SearchDialogMode = { type: "browse" };

// English until the picker copy settles; then it joins the catalog.
const PICK_HINT_LABEL = "add as reference";
const PICK_MODE_LABEL =
  "Click a document to select it as a reference. The reviewed document is not listed.";
const NO_EXCLUDED_ENTITY_IDS: readonly string[] = [];

const initialFiltersForMode = (
  mode: SearchDialogMode,
  initialWorkspaceId: string | undefined,
): SearchFilters => {
  const filters = initialSearchFilters(initialWorkspaceId);
  if (mode.type === "pick") {
    return enforceDocumentPickFilters(filters, mode.mimeTypes);
  }
  return filters;
};

const filtersForMode = (
  mode: SearchDialogMode,
  filters: SearchFilters,
): SearchFilters =>
  mode.type === "pick"
    ? enforceDocumentPickFilters(filters, mode.mimeTypes)
    : filters;

type SearchFiltersUpdate =
  SearchFilters | ((filters: SearchFilters) => SearchFilters);

type SearchResultsStatus =
  | { type: "hidden" }
  | { type: "unavailable" }
  | { type: "error" }
  | { type: "loading" }
  | { query: string | null; type: "empty" }
  | { type: "results" };

const getSearchScopeVisibility = ({
  open,
  scope,
  query,
  mode,
  companyQuery,
  hasSearchCriteria,
  hasUnavailableSelectedType,
  hasVisibleSearch,
  registryExpanded,
  activeTypeCount,
}: {
  open: boolean;
  scope: SearchScope;
  query: string;
  mode: SearchDialogMode["type"];
  companyQuery: string | null;
  hasSearchCriteria: boolean;
  hasUnavailableSelectedType: boolean;
  hasVisibleSearch: boolean;
  registryExpanded: boolean;
  activeTypeCount: number;
}) => {
  const registryGroupActive = isLazySearchGroupActive({
    open,
    mode,
    scope,
    query,
    expanded: registryExpanded,
  });
  const registryVisible = scope === "registries" && open && mode === "browse";
  // Recents and actions belong to matters; external scopes skip them.
  const matterScope = scope === "all" || scope === "matters";
  // External scopes are answered by their own searches, not the matter list.
  const externalScope = scope === "registries" || scope === "case-law";
  const caseLawScope = scope === "case-law" && open && mode === "browse";
  const hasTypedQuery = query.trim().length > 0;
  return {
    activeSearch:
      hasSearchCriteria &&
      !hasUnavailableSelectedType &&
      activeTypeCount > 0 &&
      !externalScope,
    visibleSearch: hasVisibleSearch && activeTypeCount > 0 && !externalScope,
    companyQuery: registryVisible || registryGroupActive ? companyQuery : null,
    registryVisible,
    companySearchVisible: registryVisible || registryGroupActive,
    recents: !hasVisibleSearch && matterScope,
    caseLawPrompt: caseLawScope && !hasTypedQuery,
    caseLawResults: caseLawScope && hasTypedQuery,
    showPrompt: query.length === 0 && mode === "browse",
    placeholder: mode === "pick" ? undefined : "",
    // Actions belong to the blank screen and never sit above results.
    actions: mode === "browse" && matterScope && !hasVisibleSearch,
    lazyGroups: isLazySearchGroupActive({
      open,
      mode,
      scope,
      query,
      expanded: true,
    }),
    registryGroupActive,
  };
};

type SupplementalPreview =
  | { type: "internal" }
  | { type: "registry" }
  | { type: "case-law"; query: string; hit: GlobalSearchHit };

const registryExpansionPreview = (expanded: boolean): SupplementalPreview =>
  expanded ? { type: "registry" } : { type: "internal" };

/** Matter filters do not apply to the Case law scope's corpus search. */
const responsiveFacetVisibility = (
  showPreview: boolean,
  scope: SearchScope,
) => {
  if (scope === "case-law") {
    return undefined;
  }
  return showPreview ? "xl:block" : "sm:block";
};

/** The Case law scope: a prompt until a query is typed, then its section. */
const SearchCaseLawScope = ({
  prompt,
  results,
  ...props
}: ComponentProps<typeof SearchCaseLawResults> & {
  prompt: boolean;
  results: boolean;
}) => {
  const t = useTranslations();
  if (prompt) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 py-8">
        <p className="text-muted-foreground text-sm">
          {t("search.caseLawEmptyState")}
        </p>
      </div>
    );
  }
  return results ? <SearchCaseLawResults {...props} /> : null;
};

const resolveSupplementalPreview = ({
  searchScope,
  registryGroupActive,
  showLazySearchGroups,
  caseLawExpanded,
  supplementalPreview,
  companyHit,
  internalHit,
  query,
}: {
  searchScope: SearchScope;
  registryGroupActive: boolean;
  showLazySearchGroups: boolean;
  caseLawExpanded: boolean;
  supplementalPreview: SupplementalPreview;
  companyHit: ReturnType<typeof useCompanyRegistrySearch>["selectedHit"];
  internalHit: GlobalSearchHit | null;
  query: string;
}) => ({
  companyHit:
    searchScope === "registries" ||
    (registryGroupActive && supplementalPreview.type === "registry")
      ? companyHit
      : null,
  displayedHit:
    (searchScope === "case-law" || (showLazySearchGroups && caseLawExpanded)) &&
    supplementalPreview.type === "case-law" &&
    supplementalPreview.query === query
      ? supplementalPreview.hit
      : internalHit,
  registryKeyboard:
    searchScope === "registries" ||
    (registryGroupActive && supplementalPreview.type === "registry"),
  caseLawSelectedHitId:
    supplementalPreview.type === "case-law"
      ? supplementalPreview.hit.id
      : undefined,
});

const SearchSupplementalGroups = ({
  visible,
  scope,
  companySearch,
  registryExpanded,
  onRegistryExpandedChange,
  onRegistryBack,
  onRegistrySelect,
  caseLawEnabled,
  caseLawProps,
}: {
  visible: boolean;
  scope: SearchScope;
  companySearch: ReturnType<typeof useCompanyRegistrySearch>;
  registryExpanded: boolean;
  onRegistryExpandedChange: (expanded: boolean) => void;
  onRegistryBack: () => void;
  onRegistrySelect: () => void;
  caseLawEnabled: boolean;
  caseLawProps: ComponentProps<typeof SearchCaseLawGroup>;
}) => {
  const t = useTranslations();
  if (!visible && scope !== "registries") {
    return null;
  }
  if (scope === "registries" || registryExpanded) {
    return (
      <section>
        <Breadcrumb
          aria-label={t("navigation.search")}
          className="bg-background sticky top-0 z-10 border-b px-4"
        >
          <BreadcrumbList>
            <BreadcrumbItem>
              <Button
                variant="ghost"
                className="text-muted-foreground min-h-11 px-0"
                onClick={onRegistryBack}
              >
                {t("navigation.search")}
              </Button>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>{t("search.scopeRegistries")}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <SearchCompanyResult
          search={companySearch}
          onSelect={onRegistrySelect}
        />
      </section>
    );
  }
  return (
    <>
      <section className="border-t px-2 py-1">
        <Button
          className="bg-background sticky top-0 z-10"
          size="row"
          variant="ghost"
          onClick={() => onRegistryExpandedChange(true)}
        >
          <DirectionalIcon icon={ChevronRightIcon} className="size-4" />
          {t("search.searchRegistries")}
        </Button>
      </section>
      {caseLawEnabled && <SearchCaseLawGroup {...caseLawProps} />}
    </>
  );
};

const resolveSearchResultsStatus = ({
  hasActiveSearch,
  hasQuery,
  hasResults,
  hasUnavailableSelectedType,
  hasVisibleSearch,
  isBlockingSearchError,
  isLoading,
  searchQuery,
}: {
  hasActiveSearch: boolean;
  hasQuery: boolean;
  hasResults: boolean;
  hasUnavailableSelectedType: boolean;
  hasVisibleSearch: boolean;
  isBlockingSearchError: boolean;
  isLoading: boolean;
  searchQuery: string;
}): SearchResultsStatus => {
  if (!hasVisibleSearch) {
    return { type: "hidden" };
  }
  if (hasUnavailableSelectedType) {
    return { type: "unavailable" };
  }
  if (hasActiveSearch && isBlockingSearchError) {
    return { type: "error" };
  }
  if (
    !isBlockingSearchError &&
    !hasResults &&
    (!hasActiveSearch || isLoading)
  ) {
    return { type: "loading" };
  }
  if (hasActiveSearch && !isBlockingSearchError && !isLoading && !hasResults) {
    return { query: hasQuery ? searchQuery : null, type: "empty" };
  }
  return !isBlockingSearchError && hasResults
    ? { type: "results" }
    : { type: "hidden" };
};

const UploadDocumentDialog = lazy(async () => {
  const [{ UploadDocumentDialog: Dialog }, { DeliveryUploadOptions }] =
    await Promise.all([
      import("@/features/command-palette/components/upload-document-dialog"),
      import("@/features/correspondence/delivery-upload-options"),
    ]);
  return {
    default: (props: Omit<ComponentProps<typeof Dialog>, "UploadOptions">) => (
      <Dialog {...props} UploadOptions={DeliveryUploadOptions} />
    ),
  };
});

type SearchDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialWorkspaceId?: string | undefined;
  mode?: SearchDialogMode;
  /**
   * The query the dialog opens with: empty, or one another surface handed
   * over (a page's search miss). The caller keys the dialog per hand-off.
   */
  initialQuery: string;
};

const emptyRecentSearches = (): RecentSearch[] => [];
const emptyRecentFiles = (): RecentFileWithIdentity[] => [];

const getRecentsSnapshotKey = (open: boolean, scope: SearchRecentsScope) =>
  open && isSearchRecentsScopeCurrent(scope)
    ? `${scope.organizationId}:${scope.userId}`
    : null;

type CitationSearchOptions = {
  open: boolean;
  mode: SearchDialogMode;
  publicLawEnabled: boolean;
  searchScope: SearchScope;
  query: string;
  debouncedQuery: string;
  locale: Parameters<typeof defaultCaseLawCountryForLocale>[0];
};

const useCitationSearch = ({
  open,
  mode,
  publicLawEnabled,
  searchScope,
  query,
  debouncedQuery,
  locale,
}: CitationSearchOptions) => {
  const citationCountry = defaultCaseLawCountryForLocale(locale);
  const citationShaped =
    mode.type === "browse" &&
    publicLawEnabled &&
    searchScope === "all" &&
    citationCountry !== null &&
    isLegalCitationSearch({ country: citationCountry, query: debouncedQuery });
  const citationEnabled = open && query === debouncedQuery && citationShaped;
  const citationQuery = useQuery({
    ...legalCitationSearchOptions({
      country: citationCountry ?? "",
      query: debouncedQuery,
    }),
    enabled: citationEnabled,
  });
  useQueryViewError(queryView(citationQuery), "SearchDialog:legalCitation");
  const hits = citationCommandHits(
    citationEnabled ? citationQuery.data : undefined,
  );

  return {
    hits,
    query: citationQuery,
    enabled: citationEnabled,
    citationShaped,
    // Use the existing advanced-search phrase grammar, so individual docket
    // tokens cannot activate the ordinary keyword/prefix recall fallbacks.
    matterQuery: citationShaped
      ? `"${debouncedQuery.trim().replaceAll('"', " ")}"`
      : debouncedQuery.trim(),
  };
};

type CaseLawExpansion = {
  query: string | null;
  expanded: boolean;
};

type CitationSearchDisplayOptions = {
  citationShaped: boolean;
  debouncedQuery: string;
  expansion: CaseLawExpansion | null;
  isPlaceholderData: boolean;
  isLoading: boolean;
};

const resolveCitationSearchDisplay = ({
  citationShaped,
  debouncedQuery,
  expansion,
  isPlaceholderData,
  isLoading,
}: CitationSearchDisplayOptions) => {
  const expansionQuery = citationShaped ? debouncedQuery : null;
  const hasStaleHits = citationShaped && isPlaceholderData;
  return {
    expansionQuery,
    expanded:
      expansion?.query === expansionQuery ? expansion.expanded : citationShaped,
    hasStaleHits,
    isLoading: isLoading || hasStaleHits,
  };
};

/** `shown` gates the pages the same way the first page's counts are gated. */
const isChatCoveragePartial = (
  shown: boolean,
  data: { pages: { chatCoverage: GlobalSearchChatCoverage }[] } | undefined,
) =>
  shown &&
  data?.pages.some(
    ({ chatCoverage }) => chatCoverage === GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL,
  ) === true;

type SearchDialogFacetBucket = ComponentProps<
  typeof SearchableFacetGroup
>["defaultBuckets"][number];

type SearchDialogAggregationsData = {
  facets: {
    type: readonly SearchDialogFacetBucket[];
    mimeType: readonly SearchDialogFacetBucket[];
    editor: readonly SearchDialogFacetBucket[];
    workspace: readonly SearchDialogFacetBucket[];
  };
  totalCount: number;
};

const resolveGlobalSearchAggregationsState = ({
  hasActiveSearch,
  isBlockingSearchError,
  hasStaleCitationHits,
  isPlaceholderData,
  aggregationsData,
  isAggregationsError,
}: {
  hasActiveSearch: boolean;
  isBlockingSearchError: boolean;
  hasStaleCitationHits: boolean;
  isPlaceholderData: boolean;
  aggregationsData: SearchDialogAggregationsData | undefined;
  isAggregationsError: boolean;
}) => {
  const active =
    hasActiveSearch && !isBlockingSearchError && !hasStaleCitationHits;
  const aggregations =
    active && !isPlaceholderData ? aggregationsData : undefined;
  const facets = aggregations?.facets;
  return {
    aggregationsPending:
      active && aggregations === undefined && !isAggregationsError,
    typeBuckets: facets ? facets.type : EMPTY_FACET_BUCKETS,
    mimeTypeBuckets: facets ? facets.mimeType : EMPTY_FACET_BUCKETS,
    editorBuckets: facets ? facets.editor : EMPTY_FACET_BUCKETS,
    workspaceBuckets: facets ? facets.workspace : EMPTY_FACET_BUCKETS,
    totalCount: aggregations?.totalCount ?? null,
  };
};

const isGlobalHitsReadyForTiming = ({
  open,
  hasActiveSearch,
  searchScope,
  matterSearchQuery,
  hasFirstPage,
  isPlaceholderData,
  query,
}: {
  open: boolean;
  hasActiveSearch: boolean;
  searchScope: SearchScope;
  matterSearchQuery: string;
  hasFirstPage: boolean;
  isPlaceholderData: boolean;
  query: string;
}) =>
  open &&
  hasActiveSearch &&
  searchScope !== "registries" &&
  matterSearchQuery.length > 0 &&
  hasFirstPage &&
  !isPlaceholderData &&
  query.trim() === matterSearchQuery;

/**
 * Whether a key types into a field. Space stays with the focused row, which it
 * presses. AltGr reports as Ctrl+Alt on Windows and Option as Alt on a Mac;
 * both type.
 */
const typesText = (event: ReactKeyboardEvent): boolean => {
  if (event.key === "Dead") {
    return true;
  }
  return (
    [...event.key].length === 1 &&
    event.key !== " " &&
    !event.metaKey &&
    (event.getModifierState("AltGraph") || !event.ctrlKey)
  );
};

export const SearchDialog = ({
  open,
  onOpenChange,
  initialWorkspaceId,
  mode = BROWSE_MODE,
  initialQuery,
}: SearchDialogProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  // The AI search API caps locale at 16 chars; send the base language, not the
  // formatting locale (which may carry a region and -u- extensions).
  const apiLocale = useI18nStore(selectLoadedLang);
  const readingLanguages = useCaseLawReadingLanguages();
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const isMobile = useIsMobile();
  const publicLawEnabled = isPublicLawEnabled();
  const [closeActionQueue] = useState(createDialogCloseActionQueue);
  const owner = useStorageOwner();
  const searchRecentsScope = useMemo(
    (): SearchRecentsScope => ({
      owner,
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
    [owner, user.activeOrganizationId, user.id],
  );
  const [resultsElement, setResultsElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [hitsScrollMargin, setHitsScrollMargin] = useState(0);
  // Draggable column widths. `null` keeps the default responsive classes;
  // a drag pins the column to a px width via the CSS variables below
  // (session-only, like the inspector pane resize).
  const contentAreaRef = useRef<HTMLDivElement>(null);
  const [facetsWidth, setFacetsWidth] = useState<number | null>(null);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  // Cmd/Ctrl held while activating a result switches "open the hit" to
  // "open its matter location". Tracked at the window (state, not a ref, so
  // the preview's Open button can relabel itself while the modifier is
  // down) and additionally read off the activating click itself, which
  // covers a modifier already held before the dialog opened.
  // Keyed by `open`, so it starts released every time the dialog opens or
  // closes.
  const [locationModifierHeld, setLocationModifierHeld] = useKeyedState(
    open,
    false,
  );
  useExternalSyncEffect(() => {
    if (!open) {
      return undefined;
    }
    const syncModifier = (event: KeyboardEvent) => {
      setLocationModifierHeld(event.metaKey || event.ctrlKey);
    };
    const resetModifier = () => {
      setLocationModifierHeld(false);
    };
    window.addEventListener("keydown", syncModifier, true);
    window.addEventListener("keyup", syncModifier, true);
    window.addEventListener("blur", resetModifier);
    return () => {
      window.removeEventListener("keydown", syncModifier, true);
      window.removeEventListener("keyup", syncModifier, true);
      window.removeEventListener("blur", resetModifier);
    };
  }, [open, setLocationModifierHeld]);
  const [query, setQuery] = useState(initialQuery);
  const [selectedSearchScope, setSearchScope] = useState<SearchScope>("all");
  const searchScope = resolveSearchScope(selectedSearchScope, publicLawEnabled);
  const [scopeFilterOpen, setScopeFilterOpen] = useState(false);
  const [registryExpanded, setRegistryExpanded] = useState(false);
  const [caseLawExpansion, setCaseLawExpansion] =
    useState<CaseLawExpansion | null>(null);
  const [supplementalPreview, setSupplementalPreview] =
    useState<SupplementalPreview>({ type: "internal" });
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery);
  const [highlightedHitId, setHighlightedHitId] = useState<string | null>(null);
  const [previewEnabled, setPreviewEnabled] = useState(true);
  const readSearches = useCallback(
    () => (open ? readRecentSearches(searchRecentsScope) : []),
    [open, searchRecentsScope],
  );
  const readFiles = useCallback(
    () => (open ? readRecentFiles(searchRecentsScope) : []),
    [open, searchRecentsScope],
  );
  const { value: recentSearches, setValue: setRecentSearches } =
    useOwnerScopedState({
      read: readSearches,
      getDefaultValue: emptyRecentSearches,
    });
  const { value: storedRecentFiles, setValue: setRecentFiles } =
    useOwnerScopedState({
      read: readFiles,
      getDefaultValue: emptyRecentFiles,
    });
  const openMatterNames = useMatterAccess({
    caller: {
      organizationId: searchRecentsScope.organizationId,
      userId: searchRecentsScope.userId,
    },
    workspaceIds: storedRecentFiles.map(({ workspaceId }) => workspaceId),
    onEnded: (workspaceIds) => {
      setRecentFiles(
        forgetRecentFilesOfMatters(workspaceIds, searchRecentsScope),
      );
    },
  });
  const recentFiles = storedRecentFiles.flatMap((file) => {
    const workspaceName = openMatterNames.get(file.workspaceId);
    return workspaceName === undefined ? [] : [{ ...file, workspaceName }];
  });
  const [recentPreviewFile, setRecentPreviewFile] =
    useState<RecentFileWithIdentity | null>(null);
  const [filters, setFilterState] = useState<SearchFilters>(() =>
    initialFiltersForMode(mode, initialWorkspaceId),
  );
  const setFilters = (update: SearchFiltersUpdate) => {
    setFilterState((current) =>
      filtersForMode(
        mode,
        typeof update === "function" ? update(current) : update,
      ),
    );
  };
  const searchInputRef = useRef<HTMLInputElement>(null);

  const debouncedSetQuery = useDebouncedCallback((value: string) => {
    setDebouncedQuery(value);
  }, DEBOUNCE_MS);
  const debouncedSetHighlightedHitId = useDebouncedCallback(
    setHighlightedHitId,
    PREVIEW_HIGHLIGHT_DEBOUNCE_MS,
  );

  const searchQuery = debouncedQuery.trim();
  const companyQuery = getCompanySearchQuery({
    open,
    mode: mode.type,
    query,
    debouncedQuery,
  });
  // Resolve preset → ISO once per logical search. Memoising on
  // [filters.time, searchQuery] gives us a fresh `now() - duration`
  // whenever the user picks a new preset or runs a new query, while
  // staying stable across pagination so `fetchNextPage` keeps using
  // the same cutoff as page 1.
  const { updatedFrom } = useMemo(
    () => ({
      searchQuery,
      updatedFrom: resolveUpdatedFrom(filters.time),
    }),
    [filters.time, searchQuery],
  );
  const updatedTo = resolveUpdatedTo(filters.time);
  const availableSearchTypes = GLOBAL_SEARCH_RESULT_TYPES.filter(
    (type) =>
      isAvailableSearchKind(type, publicLawEnabled) &&
      isSearchTypeInScope(type, searchScope),
  );
  const selectedSearchTypes = filters.types.filter(isSearchKindOption);
  const hasUnavailableSelectedType = hasUnavailableSearchType({
    availableTypes: availableSearchTypes,
    kinds: filters.kinds,
    selectedTypes: selectedSearchTypes,
  });
  const resolvedSearchTypes = resolveActiveSearchTypes({
    availableTypes: availableSearchTypes,
    kinds: filters.kinds,
    selectedTypes: selectedSearchTypes,
  });
  const activeSearchTypes = resolveEagerSearchTypes({
    mode: mode.type,
    scope: searchScope,
    types: resolvedSearchTypes,
  });
  const hasQuery = searchQuery.trim().length > 0;
  const hasSearchCriteria = hasSearchQueryOrSelectiveFilter({
    query: searchQuery,
    types: filters.types,
    kinds: filters.kinds,
    editedByUserIds: filters.editedByUserIds,
    mimeTypes: filters.mimeTypes,
    updatedFrom,
    updatedTo,
  });
  const hasExplicitSearchFilters = hasSearchQueryOrSelectiveFilter({
    query: "",
    types: filters.types,
    kinds: filters.kinds,
    editedByUserIds: filters.editedByUserIds,
    mimeTypes: filters.mimeTypes,
    updatedFrom,
    updatedTo,
  });
  const hasTypedQuery = query.trim().length > 0;
  const hasVisibleSearch = hasTypedQuery || hasExplicitSearchFilters;
  const scopeVisibility = getSearchScopeVisibility({
    open,
    scope: searchScope,
    query,
    mode: mode.type,
    companyQuery,
    hasSearchCriteria,
    hasUnavailableSelectedType,
    hasVisibleSearch,
    registryExpanded,
    activeTypeCount: activeSearchTypes.length,
  });
  const hasActiveSearch = scopeVisibility.activeSearch;
  const showLazySearchGroups = scopeVisibility.lazyGroups;
  const registryGroupActive = scopeVisibility.registryGroupActive;
  const registryResultsPane = resolveRegistryResultsPane({
    scope: searchScope,
    expanded: registryExpanded,
    visible: showLazySearchGroups,
    registryVisible: scopeVisibility.registryVisible,
    caseLawEnabled: publicLawEnabled,
  });
  const companySearch = useCompanyRegistrySearch(
    scopeVisibility.companyQuery,
    scopeVisibility.companySearchVisible,
  );

  const {
    hits: citationHits,
    query: citationQuery,
    enabled: citationEnabled,
    citationShaped,
    matterQuery: matterSearchQuery,
  } = useCitationSearch({
    open,
    mode,
    publicLawEnabled,
    searchScope,
    query,
    debouncedQuery,
    locale: apiLocale,
  });
  const sharedSearchParams = {
    enabled: hasActiveSearch,
    organizationId: searchRecentsScope.organizationId,
    userId: searchRecentsScope.userId,
    query: matterSearchQuery,
    workspaceIds: filters.workspaceIds,
    kinds: filters.kinds,
    types: activeSearchTypes,
    editedByUserIds: filters.editedByUserIds,
    mimeTypes: filters.mimeTypes,
    updatedFrom,
    updatedTo,
  };
  const {
    data,
    error: searchError,
    isError: isSearchError,
    isLoading,
    isFetching,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    isPlaceholderData,
    refetch: refetchSearch,
  } = useInfiniteQuery(searchInfiniteOptions(sharedSearchParams));
  const aggregationsQuery = useQuery(
    searchAggregationsOptions(sharedSearchParams),
  );
  const aggregationsView = queryView(aggregationsQuery);
  useQueryViewError(aggregationsView, "SearchDialog:aggregations");

  const isBlockingSearchError = isSearchError && !isFetchNextPageError;
  const {
    expansionQuery: caseLawExpansionQuery,
    expanded: caseLawExpanded,
    hasStaleHits: hasStaleCitationHits,
    isLoading: isLoadingSearchResults,
  } = resolveCitationSearchDisplay({
    citationShaped,
    debouncedQuery,
    expansion: caseLawExpansion,
    isPlaceholderData,
    isLoading,
  });

  // Keyed by value: the caller rebuilds the mode object every render, and the
  // exclusion only needs to invalidate when the excluded set itself changes.
  const excludedEntityIds =
    mode.type === "pick" ? mode.excludeEntityIds : NO_EXCLUDED_ENTITY_IDS;
  const excludedEntityIdsKey = excludedEntityIds.join("|");
  const allHits = useMemo(() => {
    if (
      !data ||
      searchScope === "registries" ||
      !hasActiveSearch ||
      hasStaleCitationHits
    ) {
      return EMPTY_SEARCH_HITS;
    }
    const hits = data.pages.flatMap((page) => page.hits);
    if (excludedEntityIdsKey.length === 0) {
      return hits;
    }
    const excluded = new Set(excludedEntityIdsKey.split("|"));
    return hits.filter(
      (hit) => !("entityId" in hit) || !excluded.has(hit.entityId),
    );
  }, [
    data,
    excludedEntityIdsKey,
    searchScope,
    hasActiveSearch,
    hasStaleCitationHits,
  ]);
  const previewLocatorCandidates =
    data?.pages.at(0)?.previewLocatorCandidates ??
    EMPTY_SEARCH_PREVIEW_LOCATOR_CANDIDATES;
  const getHitVirtualKey = (index: number) => allHits.at(index)?.id ?? index;
  const previewHit = selectSearchPreviewHit({
    highlightedHitId,
    hits: allHits,
    isPlaceholderData,
  });
  const showPreview = shouldShowSearchPreview({ isMobile, previewEnabled });
  const displayedPreviewHit = selectDisplayedSearchPreviewHit({
    hit: citationHits.some((hit) => hit.id === highlightedHitId)
      ? null
      : previewHit,
    showPreview,
  });
  const supplementalDisplay = resolveSupplementalPreview({
    searchScope,
    registryGroupActive,
    showLazySearchGroups,
    caseLawExpanded,
    supplementalPreview,
    companyHit: companySearch.selectedHit,
    internalHit: displayedPreviewHit,
    query,
  });
  const displayedRecentFile =
    showPreview &&
    !hasVisibleSearch &&
    recentPreviewFile !== null &&
    openMatterNames.has(recentPreviewFile.workspaceId)
      ? recentPreviewFile
      : null;

  // Facets and total count arrive from the parallel aggregations request so
  // ranked hits paint immediately; ignore them while the query is empty or
  // blocked so a cleared input doesn't leave stale numbers in the sidebar.
  const firstPage =
    hasActiveSearch && !isBlockingSearchError && !hasStaleCitationHits
      ? data?.pages.at(0)
      : undefined;
  const {
    aggregationsPending,
    typeBuckets,
    mimeTypeBuckets,
    editorBuckets,
    workspaceBuckets,
    totalCount,
  } = resolveGlobalSearchAggregationsState({
    hasActiveSearch,
    isBlockingSearchError,
    hasStaleCitationHits,
    isPlaceholderData,
    aggregationsData: aggregationsQuery.data,
    isAggregationsError: aggregationsQuery.isError,
  });
  const chatCoveragePartial = isChatCoveragePartial(
    firstPage !== undefined,
    data,
  );
  useSearchResultsTiming(
    "global",
    matterSearchQuery,
    isGlobalHitsReadyForTiming({
      open,
      hasActiveSearch,
      searchScope,
      matterSearchQuery,
      hasFirstPage: firstPage !== undefined,
      isPlaceholderData,
      query,
    }),
  );
  const filterTypesKey = filters.types.join("|");
  const filterKindsKey = filters.kinds.join("|");
  const filterMimeTypesKey = filters.mimeTypes.join("|");
  const filterWorkspaceIdsKey = filters.workspaceIds.join("|");

  const hitVirtualizer = useVirtualizer({
    count: allHits.length,
    enabled: open && resultsElement !== null,
    estimateSize: () => VIRTUAL_HIT_ESTIMATE_PX,
    getItemKey: getHitVirtualKey,
    getScrollElement: () => resultsElement,
    observeElementRect: observeSearchResultsRect,
    overscan: VIRTUAL_HIT_OVERSCAN,
    scrollMargin: hitsScrollMargin,
  });
  const virtualHits = hitVirtualizer.getVirtualItems();

  // Refresh recents on an open, auth scope, or storage owner transition. The recents are also locally mutated by
  // the result/search handlers below, so this is guarded against the last-seen
  // key rather than read unconditionally: an unguarded render-time read would
  // re-run on every render and clobber those in-session mutations. SearchDialog
  // stays mounted between opens (visibility follows `open`; only a page's
  // query hand-off remounts it, and a fresh mount starts from a null key and
  // reads afresh), so there is no mount to hang this off of.
  const recentsSnapshotKey = getRecentsSnapshotKey(open, searchRecentsScope);
  const [lastRecentsSnapshotKey, setLastRecentsSnapshotKey] = useState<
    string | null
  >(null);
  const [lastRecentsOwner, setLastRecentsOwner] = useState(owner);
  if (recentsSnapshotKey !== lastRecentsSnapshotKey) {
    setLastRecentsSnapshotKey(recentsSnapshotKey);
    setLastRecentsOwner(owner);
    setRegistryExpanded(false);
    setCaseLawExpansion(null);
    setSupplementalPreview({ type: "internal" });
    setRecentPreviewFile(null);
  }
  if (owner !== lastRecentsOwner) {
    setLastRecentsOwner(owner);
    setRegistryExpanded(false);
    setCaseLawExpansion(null);
    setSupplementalPreview({ type: "internal" });
    setRecentPreviewFile(null);
  }

  const searchFilterParams = {
    workspaceIds: filters.workspaceIds,
    types: activeSearchTypes,
    editedByUserIds: filters.editedByUserIds,
    mimeTypes: filters.mimeTypes,
    updatedFrom,
    updatedTo,
  };

  const facetSearchParams = {
    enabled: hasActiveSearch,
    organizationId: searchRecentsScope.organizationId,
    userId: searchRecentsScope.userId,
    query: matterSearchQuery,
    kinds: filters.kinds,
    ...searchFilterParams,
  };

  const analytics = useAnalytics();
  useExternalSyncEffect(() => {
    if (searchError) {
      analytics.captureError(searchError, {
        fingerprintKey: "SearchDialog:searchError",
        scope: { type: "handler", handlerId: "SearchDialog:searchError" },
      });
    }
  }, [analytics, searchError]);

  // summarizeSearchEndpoint (POST /search/summary) and the follow-up
  // "Ask about these results" chat (POST /search/summary/chat) both
  // require chat:create; hide the AI summary control for roles that
  // lack it instead of surfacing a 403 on click.
  const { ai: askCapability } = useActionCapabilities({
    capability: "ai",
    actionKind: "chat.send",
  }).capabilities;
  const canSummarizeSearch = usePermissions({ chat: ["create"] });
  const showSearchSummary = canShowSearchSummary({
    canSummarizeSearch,
    query: searchQuery,
  });

  const userContext = useChatUserContext();
  const getUserContext = useLatestCallback(() => userContext);
  const canAskAI = canSummarizeSearch && askCapability.type === "available";

  const { resolvedActions, executeAction, uploadRequest, closeUpload } =
    useCommandActions(open);

  const handleActionSelect = (actionId: string) => {
    closeActionQueue.schedule(() => executeAction(actionId));
    onOpenChange(false);
  };

  const summarizeSearchMutation = useMutation({
    mutationFn: async (params: SearchAISummaryParams) => {
      const response = await api.search.summary.post({
        query: params.query,
        locale: params.locale,
        ...(params.originalQuery !== undefined && {
          originalQuery: params.originalQuery,
        }),
        workspaceIds: params.workspaceIds.map((id) =>
          toSafeId<"workspace">(id),
        ),
        types: params.types,
        editedByUserIds: params.editedByUserIds,
        mimeTypes: params.mimeTypes,
        ...(params.updatedFrom ? { updatedFrom: params.updatedFrom } : {}),
        ...(params.updatedTo ? { updatedTo: params.updatedTo } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SearchDialog:failure",
        scope: { type: "handler", handlerId: "SearchDialog:failure" },
      });
    },
  });

  const refineSearchMutation = useMutation({
    mutationFn: async (vars: { query: string; locale: string }) => {
      const response = await api.search.refine.post({
        query: vars.query,
        locale: vars.locale,
      });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SearchDialog:failure-2",
        scope: { type: "handler", handlerId: "SearchDialog:failure-2" },
      });
    },
  });

  const createSummaryChatMutation = useMutation({
    mutationFn: async (vars: CreateSearchSummaryChatVars) => {
      const response = await api.search.summary.chat.post({
        query: vars.query,
        title: vars.title,
        summary: vars.summary,
        citations: vars.citations.map((citation) => ({
          number: citation.number,
        })),
        ...(vars.originalQuery !== undefined && {
          originalQuery: vars.originalQuery,
        }),
        workspaceIds: vars.workspaceIds.map((id) => toSafeId<"workspace">(id)),
        types: vars.types,
        editedByUserIds: vars.editedByUserIds,
        mimeTypes: vars.mimeTypes,
        ...(vars.updatedFrom ? { updatedFrom: vars.updatedFrom } : {}),
        ...(vars.updatedTo ? { updatedTo: vars.updatedTo } : {}),
        ...(vars.limit !== undefined ? { limit: vars.limit } : {}),
      });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SearchDialog:failure-3",
        scope: { type: "handler", handlerId: "SearchDialog:failure-3" },
      });
    },
  });

  // Mirrors the `/new <message>` handoff from the chat landing: start the
  // stream on a fresh global thread before navigating so the thread page
  // mounts onto the already-busy runtime.
  const askAIMutation = useMutation({
    mutationFn: async (queryText: string) => {
      const threadRef: ChatThreadRef = {
        scope: "global",
        threadId: createChatThreadId(),
      };
      readQueryResult(
        await startNewThreadCommandHandoff({
          activeOrganizationId: searchRecentsScope.organizationId,
          context: {
            allowMissingThread: true,
            getUserContext,
            getContextMatterIds: () => [],
            // No composer here offers a Run on choice; the question runs on
            // stella.
            getRunTarget: undefined,
            getSendMode: () => getChatSendMode(threadRef),
          },
          files: [],
          html: toAskAIMessageHtml(queryText),
          queryClient,
          threadRef,
        }),
      );
      return threadRef.threadId;
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SearchDialog:failure-4",
        scope: { type: "handler", handlerId: "SearchDialog:failure-4" },
      });
      notifyUserError(error, t("common.somethingWentWrong"));
    },
  });

  const clearSearchQuery = () => {
    debouncedSetQuery.cancel();
    setQuery("");
    setDebouncedQuery("");
    setRecentPreviewFile(null);
    summarizeSearchMutation.reset();
  };

  const clearSearch = () => {
    clearSearchQuery();
    setRegistryExpanded(false);
    setCaseLawExpansion(null);
    setSupplementalPreview({ type: "internal" });
    setSearchScope("all");
    setFilters(initialFiltersForMode(mode, initialWorkspaceId));
  };

  const escapeAction = hasVisibleSearch ? "clear" : "close";
  const handleEscape = (event: ReactKeyboardEvent<HTMLElement>) => {
    handleSearchDialogEscape({
      action: escapeAction,
      clearSearch,
      event,
      focusInput: () => searchInputRef.current?.focus(),
    });
  };

  const handleSummarizeResults = () => {
    const trimmedQuery = matterSearchQuery.trim();
    if (!trimmedQuery || summarizeSearchMutation.isPending) {
      return;
    }

    summarizeSearchMutation.mutate({
      query: trimmedQuery,
      locale: apiLocale,
      ...searchFilterParams,
      limit: 5,
    });
  };

  const navigateAfterClose = (navigateToTarget: () => Promise<unknown>) => {
    if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
      return;
    }
    closeActionQueue.schedule(() => {
      if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
        return;
      }
      detached(
        navigateToTarget().catch((error: unknown) => {
          analytics.captureError(error, {
            fingerprintKey: "SearchDialog.navigateAfterClose:failure",
            scope: {
              type: "handler",
              handlerId: "SearchDialog.navigateAfterClose:failure",
            },
          });
          notifyUserError(error, t("common.somethingWentWrong"));
        }),
        "search-dialog.navigate-to-target",
      );
    });
    onOpenChange(false);
  };

  const handleOpenSummaryChat = () => {
    const trimmedQuery = matterSearchQuery.trim();
    const summaryData = summarizeSearchMutation.data;
    if (
      askCapability.type !== "available" ||
      !summarizeSearchMutation.isSuccess ||
      summaryData === undefined ||
      !trimmedQuery ||
      createSummaryChatMutation.isPending
    ) {
      return;
    }

    createSummaryChatMutation.mutate(
      {
        query: trimmedQuery,
        locale: apiLocale,
        title: summaryData.title,
        summary: summaryData.summary,
        citations: summaryData.citations,
        ...searchFilterParams,
        limit: 5,
      },
      {
        onSuccess: (thread) => {
          navigateAfterClose(async () => {
            await navigate({
              to: "/chat/$threadId",
              params: { threadId: thread.threadId },
            });
          });
        },
        onError: (error) => {
          notifyUserError(error, t("common.somethingWentWrong"));
        },
      },
    );
  };

  const handleRefineQuery = () => {
    const trimmedQuery = query.trim();
    if (
      !isSearchRecentsScopeCurrent(searchRecentsScope) ||
      !trimmedQuery ||
      refineSearchMutation.isPending
    ) {
      return;
    }

    refineSearchMutation.mutate(
      { query: trimmedQuery, locale: apiLocale },
      {
        onSuccess: (refined, variables) => {
          if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
            return;
          }
          debouncedSetQuery.cancel();
          setQuery(refined.query);
          setDebouncedQuery(refined.query);
          summarizeSearchMutation.reset();
          setRecentSearches(
            recordRecentSearch(variables.query, searchRecentsScope),
          );
        },
        onError: (error) => {
          notifyUserError(error, t("common.somethingWentWrong"));
        },
      },
    );
  };

  const handleAskAI = () => {
    const trimmedQuery = query.trim();
    if (
      !isSearchRecentsScopeCurrent(searchRecentsScope) ||
      !canAskAI ||
      !trimmedQuery ||
      askAIMutation.isPending
    ) {
      return;
    }
    setRecentSearches(recordRecentSearch(trimmedQuery, searchRecentsScope));
    askAIMutation.mutate(trimmedQuery, {
      onSuccess: (threadId) => {
        if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
          return;
        }
        detached(
          invalidateGroupedChatThreads(queryClient),
          "search-dialog.invalidate-grouped-chat-threads",
        );
        navigateAfterClose(async () => {
          await navigate({ to: "/chat/$threadId", params: { threadId } });
        });
      },
    });
  };

  const applyRecentSearch = (recent: RecentSearch) => {
    if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
      return;
    }
    setRecentPreviewFile(null);
    setQuery(recent.query);
    setDebouncedQuery(recent.query);
    summarizeSearchMutation.reset();
    setRecentSearches(recordRecentSearch(recent.query, searchRecentsScope));
  };

  // Opens the matter's file tree with the entity's row revealed, or the
  // matter itself for entities the tree does not list.
  const openEntityLocation = useOpenEntityLocation(searchRecentsScope);
  const resolveCurrentFileFieldId =
    useResolveRecentFileField(searchRecentsScope);
  const { openHit, openFileInWorkspaceInspector } = useOpenSearchHit({
    scope: searchRecentsScope,
    onRecentFiles: setRecentFiles,
    openEntityLocation,
    resolveCurrentFileFieldId,
  });

  const openRecentFile = (file: RecentFileWithIdentity) => {
    const location = getRecentFileLocation(file);
    if (locationModifierHeld) {
      navigateAfterClose(async () => {
        await openEntityLocation(location);
      });
      return;
    }
    navigateAfterClose(async () => {
      if (
        resolveFileOpenTarget(file.mimeType ?? null) ===
        FILE_OPEN_TARGET.workspaceInspector
      ) {
        setRecentFiles(recordRecentFile(file, searchRecentsScope));
        await openFileInWorkspaceInspector({
          entityId: file.entityId,
          label: file.title,
          location,
          workspaceId: file.workspaceId,
        });
        return;
      }
      const fileFieldId = await queryClient.query(
        recentFilePreviewFieldOptions({
          entityId: file.entityId,
          fileFieldId: file.fileFieldId,
          filePropertyId: file.filePropertyId,
          mimeType: file.mimeType ?? null,
          organizationId: searchRecentsScope.organizationId,
          userId: searchRecentsScope.userId,
          workspaceId: file.workspaceId,
        }),
      );
      if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
        return;
      }
      setRecentFiles(
        recordRecentFile({ ...file, fileFieldId }, searchRecentsScope),
      );
      if (fileFieldId === null) {
        await openEntityLocation(location);
        return;
      }
      await navigate(getRecentFileRoute({ ...file, currentView, fileFieldId }));
    });
  };

  const handleResultClick = (
    hit: GlobalSearchHit,
    options?: { locationModifier?: boolean },
  ) => {
    if (!isSearchRecentsScopeCurrent(searchRecentsScope)) {
      return;
    }
    if (query.trim()) {
      setRecentSearches(recordRecentSearch(query, searchRecentsScope));
    }

    if (mode.type === "pick") {
      // Pick mode never navigates: only an accepted document hit does
      // anything, and it goes back to the caller with a pinnable file field.
      if (hit.type !== "document") {
        return;
      }
      const { mimeType } = hit;
      if (mimeType === null || !mode.mimeTypes.includes(mimeType)) {
        return;
      }
      navigateAfterClose(async () => {
        const { fileFieldId } = await resolveEntityDocumentRoute({
          currentView,
          hit,
          resolveCurrentFileFieldId: async () =>
            await queryClient.query(
              recentFilePreviewFieldOptions({
                entityId: hit.entityId,
                fileFieldId: hit.fileFieldId,
                filePropertyId: hit.filePropertyId,
                mimeType,
                organizationId: searchRecentsScope.organizationId,
                userId: searchRecentsScope.userId,
                workspaceId: hit.workspaceId,
              }),
            ),
        });
        // A hit whose current file cannot be resolved has nothing to pin.
        if (
          fileFieldId === null ||
          !isSearchRecentsScopeCurrent(searchRecentsScope)
        ) {
          return;
        }
        mode.onPick({
          workspaceId: hit.workspaceId,
          workspaceName: hit.workspaceName,
          entityId: hit.entityId,
          fileFieldId,
          name: hit.title || hit.id,
        });
      });
      return;
    }

    const location = getEntityLocation(hit);
    if (
      location &&
      (locationModifierHeld || options?.locationModifier === true)
    ) {
      navigateAfterClose(async () => {
        await openEntityLocation(location);
      });
      return;
    }

    navigateAfterClose(async () => {
      await openHit(hit);
    });
  };

  const openSearchResult = (
    hit: GlobalSearchHit,
    options?: { locationModifier?: boolean },
  ): void => {
    handleResultClick(hit, options);
  };

  const hasResults = allHits.length > 0;
  const shouldShowResults =
    hasVisibleSearch &&
    !hasUnavailableSelectedType &&
    !isBlockingSearchError &&
    hasResults;
  const commandHits = [...citationHits, ...(shouldShowResults ? allHits : [])];
  const caseLawResultsProps = {
    debouncedQuery,
    organizationId: searchRecentsScope.organizationId,
    userId: searchRecentsScope.userId,
    selectedHitId: supplementalDisplay.caseLawSelectedHitId,
    onPreview: (hit: GlobalSearchHit) =>
      setSupplementalPreview({ type: "case-law", query, hit }),
    onOpen: openSearchResult,
  };
  const resultsStatus = resolveSearchResultsStatus({
    hasActiveSearch,
    hasQuery,
    // An empty page with another behind it is loaded on, not answered.
    hasResults: hasResults || (hasActiveSearch && hasNextPage),
    hasUnavailableSelectedType,
    hasVisibleSearch: scopeVisibility.visibleSearch,
    isBlockingSearchError,
    isLoading: isLoadingSearchResults,
    searchQuery,
  });
  const filterEditorIdsKey = filters.editedByUserIds.join("|");

  // Clear any prior AI summary whenever the effective search changes. The
  // debounced `searchQuery` updates asynchronously (no handler to co-locate
  // with) and the filter setters fan out across ~7 handlers, so there is no
  // single trigger site to relay the reset into.
  // The mutation observer is an external system, not render state, so
  // resetting it belongs in a committed effect keyed on those values
  // rather than during render (which can re-run for renders React discards
  // and would double-fire under strict mode). `reset` is a stable
  // function reference from the mutation observer, so listing it alongside
  // `resetKey` still only fires this once per real search change.
  const resetSummarizeSearch = summarizeSearchMutation.reset;
  useExternalSyncEffect(() => {
    resetSummarizeSearch();
  }, [
    filterEditorIdsKey,
    filterKindsKey,
    filterMimeTypesKey,
    filterTypesKey,
    filterWorkspaceIdsKey,
    filters.time,
    resetSummarizeSearch,
    searchQuery,
  ]);

  const loadMoreRef = useCallback(
    (target: HTMLDivElement | null) => {
      const root = resultsElement;
      if (!hasActiveSearch || !hasNextPage || !root || !target) {
        return undefined;
      }

      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries.at(-1);
          if (!entry?.isIntersecting || isFetchingNextPage) {
            return;
          }
          detached(fetchNextPage(), "search-dialog.fetch-next-page");
        },
        { root, rootMargin: "160px 0px" },
      );

      observer.observe(target);
      return () => observer.disconnect();
    },
    [
      fetchNextPage,
      hasActiveSearch,
      hasNextPage,
      isFetchingNextPage,
      resultsElement,
    ],
  );

  // Roving focus for the zero-query screen: the saved-search and recents
  // rows are ordinary buttons, not command items, so the listbox highlight
  // never reaches them. ArrowDown from the input walks them in DOM order
  // (saved searches, recent searches, recent files, actions); ArrowUp from
  // the first row returns to the input.
  const getEmptyScreenRows = (): HTMLElement[] =>
    resultsElement === null
      ? []
      : [
          ...resultsElement.querySelectorAll<HTMLElement>(
            "[data-search-empty-row]",
          ),
        ];

  const handleEmptyScreenListKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (hasVisibleSearch) {
      return;
    }
    if (typesText(event) || event.key === "Backspace") {
      // The browser types into whatever holds the focus once this returns.
      searchInputRef.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    const rows = getEmptyScreenRows();
    const { target } = event;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const index = rows.findIndex(
      (row) => row === target || row.contains(target),
    );
    if (index === -1) {
      return;
    }
    event.preventDefault();
    if (event.key === "ArrowDown") {
      rows.at(index + 1)?.focus();
      return;
    }
    if (index === 0) {
      searchInputRef.current?.focus();
      return;
    }
    rows.at(index - 1)?.focus();
  };

  // Divider drags report the pointer's clientX; widths are measured from the
  // start edge of the columns row, so the math flips under RTL.
  const resizeFacetsColumn = (clientX: number) => {
    const container = contentAreaRef.current;
    if (!container) {
      return;
    }
    const rect = container.getBoundingClientRect();
    const isRtl = getComputedStyle(container).direction === "rtl";
    const next = isRtl ? rect.right - clientX : clientX - rect.left;
    // The results column absorbs what the facets take, so its current slack
    // over the floor bounds the growth — whatever width the preview column
    // holds right now (dragged or CSS default), the results never drop
    // below their minimum whichever divider moves second.
    const resultsWidth = resultsElement?.getBoundingClientRect().width;
    const maxBesideResults =
      resultsWidth === undefined
        ? SEARCH_FACETS_MAX_WIDTH
        : (facetsWidth ?? SEARCH_FACETS_DEFAULT_WIDTH) +
          resultsWidth -
          SEARCH_RESULTS_MIN_WIDTH;
    setFacetsWidth(
      Math.max(
        SEARCH_FACETS_MIN_WIDTH,
        Math.min(SEARCH_FACETS_MAX_WIDTH, maxBesideResults, next),
      ),
    );
  };

  const resizePreviewColumn = (clientX: number) => {
    const container = contentAreaRef.current;
    if (!container) {
      return;
    }
    const rect = container.getBoundingClientRect();
    const isRtl = getComputedStyle(container).direction === "rtl";
    const next = isRtl ? clientX - rect.left : rect.right - clientX;
    const maxBesideResults =
      rect.width -
      (facetsWidth ?? SEARCH_FACETS_DEFAULT_WIDTH) -
      SEARCH_RESULTS_MIN_WIDTH;
    setPreviewWidth(
      Math.max(
        SEARCH_PREVIEW_MIN_WIDTH,
        Math.min(SEARCH_PREVIEW_MAX_WIDTH, maxBesideResults, next),
      ),
    );
  };

  const columnsStyle = getSearchColumnsStyle({ facetsWidth, previewWidth });

  const applySavedSearch = (criteria: SavedSearchCriteria) => {
    setSearchScope("all");
    const savedFilters = toSearchFilters(criteria);
    debouncedSetQuery.cancel();
    setRecentPreviewFile(null);
    setQuery(criteria.query);
    setDebouncedQuery(criteria.query);
    setFilters({
      workspaceIds: savedFilters.workspaceIds,
      types: savedFilters.types,
      kinds: savedFilters.kinds,
      editedByUserIds: savedFilters.editedByUserIds,
      mimeTypes: savedFilters.mimeTypes,
      ...(savedFilters.time !== undefined && { time: savedFilters.time }),
    });
    summarizeSearchMutation.reset();
    searchInputRef.current?.focus();
  };

  return (
    <>
      <CommandDialog
        onOpenChangeComplete={(nextOpen) => {
          closeActionQueue.complete(nextOpen);
        }}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            closeActionQueue.cancel();
          }
          onOpenChange(nextOpen);
        }}
        open={open}
      >
        {/* A phone gets the whole screen rather than the bottom sheet: search
            needs the height for results, and a sheet starting below the top
            edge left the page (and an open sidebar) showing above it while
            its last rows ran under the browser toolbar. */}
        <CommandDialogPopup
          aria-label={t("common.search")}
          mobileLayout={DIALOG_MOBILE_LAYOUT.fullscreen}
          className={cn(
            "flex h-full w-full max-w-none flex-col overflow-clip sm:h-[min(720px,calc(100dvh-96px))]",
            showPreview
              ? "sm:w-[min(1120px,calc(100vw-32px))] xl:w-[min(1280px,calc(100vw-48px))]"
              : "sm:w-[min(960px,calc(100vw-32px))]",
          )}
          layer="search"
          onKeyDownCapture={handleEscape}
          showCloseButton={false}
        >
          <RenderStormRegion name="search-dialog">
            <Command
              itemToStringValue={(hit) => hit.title}
              items={commandHits}
              keepHighlight
              mode="none"
              onItemHighlighted={(_, eventDetails) => {
                if (eventDetails.index < 0) {
                  debouncedSetHighlightedHitId.cancel();
                  return;
                }
                const highlightedHit = commandHits.at(eventDetails.index);
                if (highlightedHit?.type === "legal-citation") {
                  if (eventDetails.reason !== "none") {
                    setSupplementalPreview((preview) =>
                      preview.type === "internal"
                        ? preview
                        : { type: "internal" },
                    );
                  }
                  debouncedSetHighlightedHitId.cancel();
                  setHighlightedHitId(highlightedHit.id);
                  if (eventDetails.reason === "keyboard" && resultsElement) {
                    resultsElement.scrollTop = 0;
                  }
                  return;
                }
                if (highlightedHit) {
                  setSupplementalPreview({ type: "internal" });
                  if (eventDetails.reason === "keyboard") {
                    debouncedSetHighlightedHitId.cancel();
                    setHighlightedHitId(highlightedHit.id);
                  } else {
                    debouncedSetHighlightedHitId(highlightedHit.id);
                  }
                }
                if (eventDetails.reason === "keyboard") {
                  hitVirtualizer.scrollToIndex(
                    eventDetails.index - citationHits.length,
                    {
                      align: "auto",
                    },
                  );
                }
              }}
              onValueChange={(value, eventDetails) => {
                if (eventDetails.reason === "item-press") {
                  return;
                }
                setQuery(value);
                setRecentPreviewFile(null);
                if (searchScope !== "registries") {
                  searchTiming.requested("global", value);
                }
                debouncedSetQuery(value);
                summarizeSearchMutation.reset();
              }}
              value={query}
              virtualized
            >
              {mode.type === "pick" && (
                <p className="bg-muted/50 text-muted-foreground shrink-0 border-b px-4 py-2 text-xs italic">
                  {PICK_MODE_LABEL}
                </p>
              )}
              {/* Search input */}
              <div className="flex shrink-0 items-center gap-3 border-b px-4 py-3">
                <SearchScopeInput
                  scope={searchScope}
                  showPrompt={scopeVisibility.showPrompt}
                  onOpenFilter={() => setScopeFilterOpen(true)}
                >
                  <CommandInput
                    autoFocus
                    className="text-sm"
                    dir={contentDir(query)}
                    onKeyDown={(event) => {
                      if (
                        supplementalDisplay.registryKeyboard &&
                        companySearch.onSearchKeyDown(event)
                      ) {
                        return;
                      }
                      if (event.key === "ArrowDown" && !hasVisibleSearch) {
                        const firstRow = getEmptyScreenRows().at(0);
                        if (firstRow) {
                          event.preventDefault();
                          firstRow.focus();
                        }
                        return;
                      }
                      if (
                        event.key !== "Tab" ||
                        event.shiftKey ||
                        companySearch.visible
                      ) {
                        return;
                      }
                      if (
                        !canUseAskAIShortcut({
                          canAskAI,
                          mode: mode.type,
                          query,
                        })
                      ) {
                        return;
                      }
                      event.preventDefault();
                      handleAskAI();
                    }}
                    aria-label={t("common.search")}
                    placeholder={
                      scopeVisibility.placeholder ?? t("search.placeholder")
                    }
                    ref={searchInputRef}
                  />
                </SearchScopeInput>
                {isFetching && !isFetchingNextPage && (
                  <Loader
                    className="size-4 shrink-0"
                    label={t("common.loading")}
                    size="sm"
                  />
                )}
                <Button
                  aria-busy={refineSearchMutation.isPending || undefined}
                  aria-label={t("search.aiRefine")}
                  className="size-8 shrink-0"
                  disabled={!query.trim() || refineSearchMutation.isPending}
                  disabledReason={
                    refineSearchMutation.isPending
                      ? t("search.refiningQuery")
                      : t("search.enterQueryToRefine")
                  }
                  onClick={() => {
                    handleRefineQuery();
                  }}
                  size="icon-sm"
                  title={t("search.aiRefine")}
                  variant="ghost"
                >
                  {refineSearchMutation.isPending ? (
                    <Loader className="size-4" size="sm" variant="decorative" />
                  ) : (
                    <AiActionIcon className="size-4" />
                  )}
                </Button>
                <SearchScopeFilter
                  scope={searchScope}
                  open={scopeFilterOpen}
                  onOpenChange={setScopeFilterOpen}
                  visible={mode.type === "browse"}
                  caseLawEnabled={publicLawEnabled}
                  onChange={(scope) => {
                    setSearchScope(scope);
                    setFilters(initialFiltersForMode(mode, initialWorkspaceId));
                    setHighlightedHitId(null);
                    setRecentPreviewFile(null);
                    setRegistryExpanded(false);
                    setSupplementalPreview({ type: "internal" });
                  }}
                />
                <SavedSearches
                  filters={filters}
                  showTrigger={
                    searchScope === "all" || searchScope === "matters"
                  }
                  isOpen={open}
                  onApply={applySavedSearch}
                  overlayLayer="search-child"
                  query={query}
                  showList={false}
                />
                {hasVisibleSearch && (
                  <Button
                    className="min-h-11 shrink-0 sm:hidden"
                    onClick={clearSearch}
                    size="sm"
                    variant="ghost"
                  >
                    {t("common.reset")}
                  </Button>
                )}
                {/* Full screen on a phone leaves no backdrop to tap. */}
                <Button
                  aria-label={t("common.close")}
                  className="shrink-0 sm:hidden"
                  onClick={() => onOpenChange(false)}
                  size="icon-lg"
                  title={t("common.close")}
                  variant="ghost"
                >
                  <XIcon className="size-4" />
                </Button>
              </div>

              {/* Content area */}
              <div
                className="group/search-content flex min-h-0 flex-1 overflow-hidden"
                data-registry-search={registryResultsPane.hideMatterChrome}
                ref={contentAreaRef}
                style={columnsStyle}
              >
                {/* Matter filters do not apply to external registry or case-law searches. */}
                <div
                  className={cn(
                    "hidden min-h-0 w-[var(--search-facets-w,14rem)] shrink-0 border-e group-data-[registry-search=true]/search-content:hidden",
                    responsiveFacetVisibility(showPreview, searchScope),
                  )}
                >
                  <ScrollArea axis="vertical">
                    {hasActiveSearch && (
                      <QueryViewFeedback view={aggregationsView} />
                    )}
                    <SearchFacetsBody
                      aggregationsPending={aggregationsPending}
                      editorBuckets={editorBuckets}
                      facetSearchParams={facetSearchParams}
                      filters={filters}
                      hasSearchCriteria={hasSearchCriteria}
                      locale={locale}
                      mimeTypeBuckets={mimeTypeBuckets}
                      publicLawEnabled={publicLawEnabled}
                      setFilters={setFilters}
                      typeBuckets={typeBuckets}
                      workspaceBuckets={workspaceBuckets}
                    />
                  </ScrollArea>
                </div>

                <SearchColumnResizeHandle
                  className={cn(
                    "hidden group-data-[registry-search=true]/search-content:hidden",
                    responsiveFacetVisibility(showPreview, searchScope),
                  )}
                  label={t("search.resizeFilters")}
                  max={SEARCH_FACETS_MAX_WIDTH}
                  min={SEARCH_FACETS_MIN_WIDTH}
                  onResize={resizeFacetsColumn}
                  value={facetsWidth ?? SEARCH_FACETS_DEFAULT_WIDTH}
                />

                {/* Results */}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  {!registryResultsPane.hideMatterChrome && (
                    <CommandList
                      className={cn(
                        "max-h-none min-w-0 flex-1 group-data-[registry-search=true]/search-content:hidden",
                        hasVisibleSearch
                          ? "overflow-y-auto"
                          : "flex min-h-0 flex-col overflow-hidden",
                      )}
                      onKeyDown={handleEmptyScreenListKeyDown}
                      ref={setResultsElement}
                    >
                      <div
                        className="min-h-0 flex-1"
                        hidden={!scopeVisibility.recents}
                      >
                        <ScrollArea axis="vertical">
                          <SearchRecentsScreen
                            filters={filters}
                            onApplySavedSearch={applySavedSearch}
                            onFileClick={openRecentFile}
                            onFilePreview={setRecentPreviewFile}
                            onSearchClick={applyRecentSearch}
                            open={open}
                            previewedFileId={
                              displayedRecentFile?.entityId ?? null
                            }
                            query={query}
                            recentFiles={recentFiles}
                            recentSearches={recentSearches}
                            visible={scopeVisibility.recents}
                          />
                        </ScrollArea>
                      </div>
                      <SearchCaseLawScope
                        {...caseLawResultsProps}
                        prompt={scopeVisibility.caseLawPrompt}
                        query={query}
                        results={scopeVisibility.caseLawResults}
                      />
                      {scopeVisibility.actions &&
                        resolvedActions.length > 0 && (
                          <MenuSection title={t("common.actions")}>
                            {resolvedActions.map((action) => (
                              <CommandActionItem
                                action={action}
                                key={action.id}
                                onSelect={handleActionSelect}
                              />
                            ))}
                          </MenuSection>
                        )}
                      <SearchCitationResults
                        enabled={citationEnabled}
                        query={citationQuery}
                        hits={citationHits}
                        onOpen={(hit) => {
                          onOpenChange(false);
                          detached(
                            navigate(
                              citationCommandRoute(hit, readingLanguages),
                            ),
                            "search-citation.open",
                          );
                        }}
                      />
                      <SearchResultsContent
                        chatCoveragePartial={chatCoveragePartial}
                        onRetry={() => {
                          detached(
                            refetchSearch(),
                            "search-dialog.refetch-search",
                          );
                        }}
                        status={resultsStatus}
                      >
                        <SearchHitResults
                          measureContainer={(element) => {
                            if (element && resultsElement) {
                              // The result heading precedes the virtual rows.
                              setHitsScrollMargin(
                                element.getBoundingClientRect().top -
                                  resultsElement.getBoundingClientRect().top +
                                  resultsElement.scrollTop,
                              );
                            }
                          }}
                          hits={allHits}
                          indexOffset={citationHits.length}
                          onOpenResult={openSearchResult}
                          pagination={{
                            fetchNextPage,
                            hasNextPage,
                            isFetchNextPageError,
                            isFetchingNextPage,
                            loadMoreRef,
                          }}
                          summary={{
                            isOpeningChat: createSummaryChatMutation.isPending,
                            onOpenChat: handleOpenSummaryChat,
                            onSummarize: handleSummarizeResults,
                            summarizeMutation: summarizeSearchMutation,
                            visible: showSearchSummary,
                          }}
                          chatCoveragePartial={chatCoveragePartial}
                          totalCount={totalCount}
                          virtual={{
                            items: virtualHits,
                            measureElement: hitVirtualizer.measureElement,
                            totalSize: hitVirtualizer.getTotalSize(),
                            scrollMargin: hitsScrollMargin,
                          }}
                        />
                      </SearchResultsContent>
                    </CommandList>
                  )}
                  <div className="bg-background max-h-[60%] min-h-0 shrink-0 overflow-y-auto overscroll-contain group-data-[registry-search=true]/search-content:max-h-none group-data-[registry-search=true]/search-content:flex-1">
                    <SearchSupplementalGroups
                      visible={showLazySearchGroups}
                      scope={searchScope}
                      companySearch={companySearch}
                      registryExpanded={registryExpanded}
                      onRegistryBack={() => {
                        setSearchScope("all");
                        setRegistryExpanded(false);
                        setSupplementalPreview({ type: "internal" });
                        searchInputRef.current?.focus();
                      }}
                      onRegistryExpandedChange={(expanded) => {
                        setRegistryExpanded(expanded);
                        setSupplementalPreview(
                          registryExpansionPreview(expanded),
                        );
                      }}
                      onRegistrySelect={() =>
                        setSupplementalPreview({ type: "registry" })
                      }
                      caseLawEnabled={registryResultsPane.caseLawEnabled}
                      caseLawProps={{
                        ...caseLawResultsProps,
                        query,
                        expanded: caseLawExpanded,
                        onExpandedChange: (expanded) => {
                          setCaseLawExpansion({
                            query: caseLawExpansionQuery,
                            expanded,
                          });
                          setSupplementalPreview({ type: "internal" });
                        },
                      }}
                    />
                  </div>
                </div>
                <SearchPreviewColumn
                  companyHit={supplementalDisplay.companyHit}
                  displayedHit={supplementalDisplay.displayedHit}
                  displayedRecentFile={displayedRecentFile}
                  locationModifierHeld={locationModifierHeld}
                  onOpenRecentFile={openRecentFile}
                  onOpenSearchResult={openSearchResult}
                  onResize={resizePreviewColumn}
                  previewLocatorCandidates={previewLocatorCandidates}
                  previewWidth={previewWidth}
                  query={matterSearchQuery}
                  scope={searchRecentsScope}
                  visible={showPreview}
                />
              </div>

              {/* Footer: keyboard hints on the left, dialog-level controls on
                the right — everything that is not the query itself lives
                here so the input row stays a plain input. */}
              <SearchDialogFooter
                scope={searchScope}
                escapeAction={escapeAction}
                canAskAI={canSummarizeSearch}
                isAskingAI={askAIMutation.isPending}
                mode={mode.type}
                onAskAI={handleAskAI}
                previewEnabled={previewEnabled}
                setPreviewEnabled={setPreviewEnabled}
              />
            </Command>
          </RenderStormRegion>
        </CommandDialogPopup>
      </CommandDialog>
      {uploadRequest.type === "open" && (
        <Suspense fallback={null}>
          <UploadDocumentDialog
            workspaceId={uploadRequest.workspaceId}
            onClose={closeUpload}
          />
        </Suspense>
      )}
    </>
  );
};

type SearchFacetsBodyProps = {
  aggregationsPending: boolean;
  editorBuckets: ComponentProps<typeof SearchableFacetGroup>["defaultBuckets"];
  facetSearchParams: ComponentProps<
    typeof SearchableFacetGroup
  >["searchParams"];
  filters: SearchFilters;
  hasSearchCriteria: boolean;
  locale: string;
  mimeTypeBuckets: ComponentProps<
    typeof SearchableFacetGroup
  >["defaultBuckets"];
  publicLawEnabled: boolean;
  setFilters: (update: SearchFiltersUpdate) => void;
  typeBuckets: readonly ComponentProps<typeof FacetGroup>["buckets"][number][];
  workspaceBuckets: ComponentProps<
    typeof SearchableFacetGroup
  >["defaultBuckets"];
};

const SearchFacetsBody = ({
  aggregationsPending,
  editorBuckets,
  facetSearchParams,
  filters,
  hasSearchCriteria,
  locale,
  mimeTypeBuckets,
  publicLawEnabled,
  setFilters,
  typeBuckets,
  workspaceBuckets,
}: SearchFacetsBodyProps) => {
  const t = useTranslations();
  const toggleFilter = (
    key: "editedByUserIds" | "mimeTypes" | "types" | "workspaceIds",
    value: string,
  ) => {
    setFilters((current) => ({
      ...current,
      [key]: toggleArrayMember(current[key], value),
    }));
  };
  const selectedTypeBuckets = mergeSelectedBuckets(
    typeBuckets.flatMap((bucket) => {
      if (!isSearchKindOption(bucket.value)) {
        return [];
      }
      // Case law has its own section, answered by the corpus search engine;
      // the matter search never counts it.
      if (
        bucket.value === "case-law" ||
        !isAvailableSearchKind(bucket.value, publicLawEnabled)
      ) {
        return [];
      }
      return [
        {
          value: bucket.value,
          count: bucket.count,
          label: t(KIND_TRANSLATION_KEYS[bucket.value]),
        },
      ];
    }),
    filters.types,
    (value) =>
      isSearchKindOption(value) ? t(KIND_TRANSLATION_KEYS[value]) : value,
  );
  return (
    <>
      <TimeFacetGroup
        locale={locale}
        onClearCustom={() => setFilters(clearTime)}
        onCustomChange={(range) =>
          setFilters((current) => setCustomTime(current, range))
        }
        onPresetChange={(preset) =>
          setFilters((current) =>
            setPresetTime(
              current,
              current.time?.mode === "preset" && current.time.preset === preset
                ? undefined
                : preset,
            ),
          )
        }
        time={filters.time}
      />
      {hasSearchCriteria && (
        <>
          {typeBuckets.length + filters.types.length > 0 && (
            <FacetGroup
              buckets={
                aggregationsPending
                  ? selectedTypeBuckets.map((bucket) =>
                      typeBuckets.some((item) => item.value === bucket.value)
                        ? bucket
                        : { ...bucket, countLabel: "" },
                    )
                  : selectedTypeBuckets
              }
              onChange={(value) => {
                if (isSearchKindOption(value)) {
                  toggleFilter("types", value);
                }
              }}
              selected={filters.types}
              title={t("common.kind")}
            />
          )}
          <SearchableFacetGroup
            aggregationsPending={aggregationsPending}
            defaultBuckets={mimeTypeBuckets}
            facet="mimeType"
            formatLabel={(bucket) => formatMimeTypeLabel(bucket.value)}
            onChange={(value) => toggleFilter("mimeTypes", value)}
            searchParams={facetSearchParams}
            selected={filters.mimeTypes}
            title={t("search.mimeType")}
          />
          <SearchableFacetGroup
            aggregationsPending={aggregationsPending}
            defaultBuckets={editorBuckets}
            facet="editor"
            onChange={(value) => toggleFilter("editedByUserIds", value)}
            searchParams={facetSearchParams}
            selected={filters.editedByUserIds}
            title={t("search.editedBy")}
          />
          <SearchableFacetGroup
            aggregationsPending={aggregationsPending}
            defaultBuckets={workspaceBuckets}
            facet="workspace"
            onChange={(value) => toggleFilter("workspaceIds", value)}
            searchParams={facetSearchParams}
            selected={filters.workspaceIds}
            title={t("common.matter")}
          />
        </>
      )}
    </>
  );
};

type SearchPreviewColumnProps = {
  companyHit: ReturnType<typeof useCompanyRegistrySearch>["selectedHit"];
  displayedHit: ComponentProps<typeof SearchPreviewPanel>["hit"] | null;
  displayedRecentFile: RecentFileWithIdentity | null;
  locationModifierHeld: boolean;
  onOpenRecentFile: (file: RecentFileWithIdentity) => void;
  onOpenSearchResult: ComponentProps<typeof SearchPreviewPanel>["onOpen"];
  onResize: (clientX: number) => void;
  previewLocatorCandidates: ComponentProps<
    typeof SearchPreviewPanel
  >["previewLocatorCandidates"];
  previewWidth: number | null;
  query: string;
  scope: SearchRecentsScope;
  visible: boolean;
};

const SearchPreviewColumn = ({
  companyHit,
  displayedHit,
  displayedRecentFile,
  locationModifierHeld,
  onOpenRecentFile,
  onOpenSearchResult,
  onResize,
  previewLocatorCandidates,
  previewWidth,
  query,
  scope,
  visible,
}: SearchPreviewColumnProps) => {
  const t = useTranslations();
  if (!visible) {
    return null;
  }
  let content;
  if (companyHit !== null) {
    content = (
      <aside className={SEARCH_PREVIEW_COLUMN_CLASS_NAME}>
        <CompanyRegistryPreview
          key={`${companyHit.registry}:${companyHit.id}`}
          registry={companyHit.registry}
          companyId={companyHit.id}
        />
      </aside>
    );
  } else if (displayedHit !== null) {
    content = (
      <SearchPreviewPanel
        hit={displayedHit}
        locationModifierHeld={locationModifierHeld}
        onOpen={onOpenSearchResult}
        organizationId={scope.organizationId}
        previewLocatorCandidates={previewLocatorCandidates}
        query={query}
        userId={scope.userId}
      />
    );
  } else if (displayedRecentFile !== null) {
    content = (
      <RecentFilePreviewPanel
        file={displayedRecentFile}
        locationModifierHeld={locationModifierHeld}
        organizationId={scope.organizationId}
        onOpen={() => onOpenRecentFile(displayedRecentFile)}
        userId={scope.userId}
      />
    );
  } else {
    content = (
      <div
        aria-hidden="true"
        className={SEARCH_PREVIEW_COLUMN_CLASS_NAME}
        data-slot="search-preview-placeholder"
      />
    );
  }
  return (
    <>
      <SearchColumnResizeHandle
        className="hidden md:block"
        label={t("search.resizePreview")}
        max={SEARCH_PREVIEW_MAX_WIDTH}
        min={SEARCH_PREVIEW_MIN_WIDTH}
        onResize={onResize}
        value={previewWidth ?? SEARCH_PREVIEW_DEFAULT_WIDTH}
      />
      {content}
    </>
  );
};

const ESCAPE_HINT_KEYS = {
  clear: "search.hintClear",
  close: "search.hintClose",
} as const;

type SearchDialogEscapeAction = keyof typeof ESCAPE_HINT_KEYS;

type HandleSearchDialogEscapeOptions = {
  action: SearchDialogEscapeAction;
  clearSearch: () => void;
  event: ReactKeyboardEvent<HTMLElement>;
  focusInput: () => void;
};

const handleSearchDialogEscape = ({
  action,
  clearSearch,
  event,
  focusInput,
}: HandleSearchDialogEscapeOptions) => {
  if (event.key !== "Escape" || action !== "clear") {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  clearSearch();
  focusInput();
};

type SearchDialogFooterProps = {
  scope: SearchScope;
  /** What the next Esc does: it clears an active search before it closes. */
  escapeAction: SearchDialogEscapeAction;
  canAskAI: boolean;
  isAskingAI: boolean;
  mode: SearchDialogMode["type"];
  onAskAI: () => void;
  previewEnabled: boolean;
  setPreviewEnabled: Dispatch<SetStateAction<boolean>>;
};

const SearchDialogFooter = ({
  scope,
  escapeAction,
  canAskAI,
  isAskingAI,
  mode,
  onAskAI,
  previewEnabled,
  setPreviewEnabled,
}: SearchDialogFooterProps) => {
  const t = useTranslations();
  return (
    <div className="flex shrink-0 items-center gap-4 border-t px-4 py-1.5">
      <div className="text-muted-foreground flex items-center gap-4 text-xs">
        <SearchFooterHint translationKey="search.hintNavigate" />
        {mode === "pick" ? (
          <span className="hidden items-center gap-1 sm:inline-flex">
            <kbd className="border-border bg-muted text-3xs rounded-sm border px-1 py-0.5 leading-none">
              ↵
            </kbd>
            {PICK_HINT_LABEL}
          </span>
        ) : (
          <SearchFooterHint translationKey="search.hintOpen" />
        )}
        {canAskAI && mode === "browse" && scope !== "registries" && (
          <CapabilityAction
            action={{ capability: "ai", actionKind: "chat.send" }}
            surface="control"
          >
            {(capabilityProps) => (
              <Button
                aria-busy={isAskingAI || undefined}
                aria-keyshortcuts="Tab"
                className="h-auto gap-1.5"
                disabled={isAskingAI}
                disabledReason={t("chat.forkingThread")}
                onClick={onAskAI}
                size="xs"
                variant="muted"
                {...capabilityProps}
              >
                {isAskingAI && (
                  <Loader className="size-3" size="sm" variant="decorative" />
                )}
                <span className="sm:hidden">{t("common.askAI")}</span>
                <span className="hidden sm:inline">
                  <SearchFooterHintText translationKey="search.hintAskAI" />
                </span>
              </Button>
            )}
          </CapabilityAction>
        )}
        <SearchFooterHint translationKey={ESCAPE_HINT_KEYS[escapeAction]} />
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1">
        <Button
          aria-label={t("common.preview")}
          aria-pressed={previewEnabled}
          className="hidden size-8 shrink-0 md:inline-flex"
          onClick={() => setPreviewEnabled((enabled) => !enabled)}
          size="icon-sm"
          title={t("common.preview")}
          variant={previewEnabled ? "secondary" : "ghost"}
        >
          <DirectionalIcon className="size-4" icon={PanelRightIcon} />
        </Button>
      </div>
    </div>
  );
};

type SearchRecentsScreenProps = {
  filters: SearchFilters;
  onApplySavedSearch: (criteria: SavedSearchCriteria) => void;
  onFileClick: (file: RecentFileWithIdentity) => void;
  onFilePreview: (file: RecentFileWithIdentity) => void;
  onSearchClick: (search: RecentSearch) => void;
  open: boolean;
  previewedFileId: string | null;
  query: string;
  recentFiles: RecentFileWithIdentity[];
  recentSearches: RecentSearch[];
  visible: boolean;
};

const SearchRecentsScreen = ({
  filters,
  onApplySavedSearch,
  onFileClick,
  onFilePreview,
  onSearchClick,
  open,
  previewedFileId,
  query,
  recentFiles,
  recentSearches,
  visible,
}: SearchRecentsScreenProps) => {
  if (!visible) {
    return null;
  }
  return (
    <>
      <SavedSearches
        filters={filters}
        isOpen={open}
        onApply={onApplySavedSearch}
        overlayLayer="search-child"
        query={query}
        showTrigger={false}
      />
      <SearchRecents
        onFileClick={onFileClick}
        onFilePreview={onFilePreview}
        onSearchClick={onSearchClick}
        previewedFileId={previewedFileId}
        recentFiles={recentFiles}
        recentSearches={recentSearches}
      />
    </>
  );
};

const SearchResultsContent = ({
  chatCoveragePartial,
  children,
  onRetry,
  status,
}: {
  chatCoveragePartial: boolean;
  children: ReactElement;
  onRetry: () => void;
  status: SearchResultsStatus;
}): ReactElement | null => {
  const t = useTranslations();
  switch (status.type) {
    case "hidden":
      return null;
    case "unavailable":
      return (
        <div className="flex h-full items-center justify-center px-4 py-8">
          <p className="text-muted-foreground text-sm">
            {t("common.comingSoon")}
          </p>
        </div>
      );
    case "error":
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-4 py-8">
          <p className="text-muted-foreground text-sm">
            {t("common.somethingWentWrong")}
          </p>
          <Button onClick={onRetry} size="sm" variant="outline">
            {t("common.retry")}
          </Button>
        </div>
      );
    case "loading":
      return (
        <div className="space-y-3 px-4 py-3">
          {Array.from({ length: 4 }).map((_, index) => (
            <div className="space-y-2" key={`skeleton-${String(index)}`}>
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          ))}
        </div>
      );
    case "empty":
      return (
        <div className="flex h-full items-center justify-center px-4 py-8">
          <p className="text-muted-foreground text-sm">
            {status.query === null
              ? t("common.noResults")
              : t("search.noResults", { query: status.query })}
            {chatCoveragePartial ? ` ${t("search.chatCoveragePartial")}` : null}
          </p>
        </div>
      );
    case "results":
      return children;
    default: {
      status satisfies never;
      return panic(`Unhandled status: ${String(status)}`);
    }
  }
};

type SearchHitResultsProps = {
  measureContainer: (element: HTMLDivElement | null) => void;
  hits: readonly GlobalSearchHit[];
  indexOffset: number;
  onOpenResult: ComponentProps<typeof SearchResultItem>["onClick"];
  pagination: {
    fetchNextPage: () => Promise<unknown>;
    hasNextPage: boolean;
    isFetchNextPageError: boolean;
    isFetchingNextPage: boolean;
    loadMoreRef: (target: HTMLDivElement | null) => (() => void) | undefined;
  };
  summary: {
    isOpeningChat: boolean;
    onOpenChat: () => void;
    onSummarize: () => void;
    summarizeMutation: ComponentProps<
      typeof SearchSummaryItem
    >["summarizeMutation"];
    visible: boolean;
  };
  chatCoveragePartial: boolean;
  totalCount: number | null;
  virtual: {
    items: VirtualItem[];
    measureElement: (element: Element | null) => void;
    totalSize: number;
    scrollMargin: number;
  };
};

const SearchHitResults = ({
  chatCoveragePartial,
  measureContainer,
  hits,
  indexOffset,
  onOpenResult,
  pagination,
  summary,
  totalCount,
  virtual,
}: SearchHitResultsProps) => {
  const t = useTranslations();
  return (
    <div className="px-2 py-2">
      <p className="text-muted-foreground min-h-6 px-2 pb-2 text-xs">
        {totalCount !== null
          ? t("search.resultCount", { count: totalCount })
          : "\u00A0"}
        {chatCoveragePartial ? ` · ${t("search.chatCoveragePartial")}` : null}
      </p>
      {summary.visible && (
        <SearchSummaryItem
          isOpeningChat={summary.isOpeningChat}
          onCitationClick={(citationId) => {
            const hit = hits.find((item) => item.id === citationId);
            if (hit) {
              onOpenResult(hit);
            }
          }}
          onClick={summary.onSummarize}
          onOpenChat={summary.onOpenChat}
          summarizeMutation={summary.summarizeMutation}
        />
      )}
      <div
        className="relative"
        ref={measureContainer}
        style={{ height: `${virtual.totalSize}px` }}
      >
        {virtual.items.map((virtualHit) => {
          const hit = hits.at(virtualHit.index);
          if (!hit) {
            return null;
          }
          return (
            <div
              className="absolute inset-x-0 top-0"
              data-index={virtualHit.index}
              key={hit.id}
              ref={virtual.measureElement}
              style={{
                transform: `translateY(${virtualHit.start - virtual.scrollMargin}px)`,
              }}
            >
              <SearchResultItem
                hit={hit}
                index={indexOffset + virtualHit.index}
                onClick={onOpenResult}
                resultNumber={virtualHit.index + 1}
              />
            </div>
          );
        })}
      </div>
      {(pagination.hasNextPage || pagination.isFetchNextPageError) && (
        <div
          className="flex h-10 items-center justify-center px-2 pt-2"
          ref={
            pagination.isFetchNextPageError ? undefined : pagination.loadMoreRef
          }
        >
          {pagination.isFetchNextPageError && (
            <Button
              onClick={() => {
                detached(
                  pagination.fetchNextPage(),
                  "search-dialog.fetch-next-page",
                );
              }}
              size="sm"
              variant="outline"
            >
              {t("common.retry")}
            </Button>
          )}
          {!pagination.isFetchNextPageError &&
            pagination.isFetchingNextPage && (
              <Loader
                className="size-4"
                label={t("common.loading")}
                size="sm"
              />
            )}
          {!pagination.isFetchNextPageError &&
            !pagination.isFetchingNextPage && (
              <span className="sr-only">{t("common.loadMore")}</span>
            )}
        </div>
      )}
    </div>
  );
};
