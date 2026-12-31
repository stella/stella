import { useId, useRef, useState } from "react";
import type { ComponentProps, ReactElement, RefObject } from "react";

import {
  getRouteApi,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteEliParts } from "@stll/api-contract/statute-act-number";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import {
  createStatuteRouteParams,
  normalizeStatuteStoredSlug,
  type StatuteRouteParams,
} from "@stll/api-contract/statute-route";
import { READER_BREADCRUMB_CLEARANCE } from "@stll/decision-reader/reader-landing";
import {
  jumpToAnchor,
  resolveAnchorPct,
  STATUTE_OUTLINE_COLLAPSE_LEVEL,
  statuteOutlineFromHeadings,
} from "@stll/decision-reader/reader-outline";
import type { Block } from "@stll/legal-ast/document-ast";
import type { ProvisionNumbering } from "@stll/legal-ast/provision-numbering";
import { provisionNumberingOf } from "@stll/legal-ast/statute-anchor-scheme";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { outlineEntryText } from "@stll/ui/outline-rail";
import { Separator } from "@stll/ui/separator";
import { Skeleton } from "@stll/ui/skeleton";

import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { framePart } from "@/components/frame-part";
import {
  InspectorFindBar,
  useInspectorFind,
} from "@/components/inspector/inspector-find";
import { DocumentRestStatus } from "@/components/legal-reader/document-rest-status";
import type { DocumentRest } from "@/components/legal-reader/document-rest-status";
import { HeaderCurrentSection } from "@/components/legal-reader/header-current-section";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { ReaderScrollViewport } from "@/components/legal-reader/legal-reader-controls.pending";
import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { OutlineJumpField } from "@/components/legal-reader/outline-jump-field";
import {
  clampSelectedIndex,
  outlineMatchItems,
  rankOutlineMatches,
} from "@/components/legal-reader/outline-jump-field.logic";
import { selfAnchoredOutline } from "@/components/legal-reader/reader-outline.logic";
import {
  ReaderSectionProvider,
  ReaderSectionRail,
} from "@/components/legal-reader/reader-section-provider";
import { ReaderTextMenu } from "@/components/legal-reader/reader-text-menu";
import { useReaderElement } from "@/components/legal-reader/use-reader-element";
import { useWebReaderTextScale as useReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import { useRecordOpenedLawDocument } from "@/features/law-search-history/law-search-history-query";
import { PendingStatuteChanges } from "@/features/statutes/components/pending-statute-changes";
import {
  StatuteIneligibleVersionNotice,
  StatuteWindowGapNotice,
} from "@/features/statutes/components/statute-expression-notice";
import { StatuteReaderBody } from "@/features/statutes/components/statute-reader-body";
import { StatuteVersionMenu } from "@/features/statutes/components/statute-version-menu";
import type { StatuteTextVersion } from "@/features/statutes/provision-reading";
import type {
  PublicStatute,
  StatutePageSource,
} from "@/features/statutes/queries/statutes";
import {
  NO_STATUTE_COMPARE,
  STATUTE_COMPARE_SHOW,
} from "@/features/statutes/statute-compare-search";
import type { StatuteCompareSearch } from "@/features/statutes/statute-compare-search";
import {
  usePublicStatutePage,
  useStatuteDocument,
} from "@/features/statutes/statute-document";
import { statuteLanding } from "@/features/statutes/statute-landing";
import { prepareStatuteReader } from "@/features/statutes/statute-reader-blocks";
import { useOutlineRailLabels } from "@/hooks/use-outline-rail-labels";
import { usePublicAudience } from "@/hooks/use-public-audience";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { ReaderContentsSlot } from "@/routes/law/-components/reader-contents-slot";
import { statuteVersionRouteParams } from "@/routes/law/-statute-detail.logic";
import type { PublicStatuteRouteData } from "@/routes/law/-statute-detail.logic";

import {
  StatuteDocumentColumn,
  StatuteReaderFrame,
  StatuteReaderLayout,
} from "./-statute-detail.pending";

// The comparison runs Folio's content diff over two whole consolidations;
// the reader loads neither the engine nor the view until one is asked for.
const LazyStatuteCompareView = framePart(
  async () => {
    const module =
      await import("@/features/statutes/components/statute-compare-view");
    return { default: module.StatuteCompareView };
  },
  "inline",
  () => <Skeleton className="m-6 h-24" />,
);

type OutlineJumpState = {
  /** What the reader typed; empty is the outline as the act states it. */
  query: string;
  /** Which of the ranked matches the field's selection is on. */
  selectedIndex: number;
};

type StatuteDayPickerProps = Pick<
  ComponentProps<typeof DatePickerPopover>,
  "onChange"
> & {
  /** The day the reader asked for; without one, the version on screen's. */
  asOf: string | undefined;
  statute: PublicStatuteRouteData["statute"];
};

/** The day the text is read on; the version answering it stands beside. */
const StatuteDayPicker = ({
  asOf,
  onChange,
  statute,
}: StatuteDayPickerProps) => {
  const t = useTranslations();
  const labelId = useId();

  return (
    <div className="flex min-w-0 items-center gap-1">
      <span
        className="text-muted-foreground sr-only text-xs xl:not-sr-only xl:shrink-0"
        id={labelId}
      >
        {t(
          statute !== null &&
            legislationWindowEnd(statute).type === "stated-until"
            ? "common.date"
            : "statutes.asOf",
        )}
      </span>
      <DatePickerPopover
        day="personal"
        labelledBy={labelId}
        onChange={onChange}
        placeholderLabel={t("common.today")}
        value={asOf ?? statute?.versionValidFrom ?? null}
        variant="toolbar"
      />
      {/* Two dates side by side read as one range without a rule between
          them: the date the reader asked for, then the version that answers
          it. A phone names the version by this date alone. */}
      <Separator className="mx-1 h-4 max-md:hidden" orientation="vertical" />
    </div>
  );
};

/**
 * The reader's answer for a day no version was in force on: why, when the
 * publisher's own inconsistent dates are the reason.
 */
const NoVersionOnDay = ({
  windowGap,
}: Pick<PublicStatuteRouteData, "windowGap">) => {
  const t = useTranslations();

  return windowGap === null ? (
    <p className="text-muted-foreground py-16 text-center text-sm">
      {t("statutes.noVersionInForce")}
    </p>
  ) : (
    <div className="py-16">
      <StatuteWindowGapNotice versions={windowGap} />
    </div>
  );
};

type PublicStatuteViewerProps = Omit<
  PublicStatuteRouteData,
  "document" | "statute"
> & {
  /**
   * The consolidation on screen, as its page read answered: its head when
   * the act is longer than a page read carries (`useStatuteDocument` reads
   * the rest), the whole act otherwise.
   */
  statute: PublicStatute | null;
  /** The day the reader asked about, while it is still being resolved. */
  asOf: string | undefined;
  /** Another consolidation to set beside this one, from the URL. */
  comparison: StatuteCompareSearch;
  /** A provision designation the URL asked the reader to open at. */
  requestedJump: string | undefined;
  searchQuery: string | undefined;
  /** The day the provision in the URL's fragment is read for. */
  wordingDay: string | undefined;
};

/**
 * The chat over the wording. Without a version in force there is nothing to
 * bind it to. Otherwise a visitor and a member get the one reader: the chat
 * asks a visitor for an account and binds a member's conversation itself, and
 * its overlay loads beside the text and brings its own composer providers, so
 * nothing the member's chat needs is mounted around the text after it.
 */
const StatuteReaderChat = ({
  activeLegal,
  children,
}: {
  activeLegal: ActiveLegalDocument | null;
  children: ReactElement;
}) => {
  const audience = usePublicAudience();
  return activeLegal === null ? (
    children
  ) : (
    <LegalReaderAIChat
      activeLegal={activeLegal}
      aiMode={audience.type === "member-loading" ? "pending" : "enabled"}
      className="h-full"
    >
      {children}
    </LegalReaderAIChat>
  );
};

/** Records the same act identity and subject used by the list and reader. */
const useRecordStatuteOpen = (
  statute: Parameters<typeof statuteDisplayLabel>[0],
) => {
  const label = statuteDisplayLabel(statute);
  const { year, number } = statuteEliParts(statute.eli);
  useRecordOpenedLawDocument({
    kind: "statute",
    documentId: statute.eli,
    documentIdentity:
      number === null || year === null
        ? { kind: "unknown" }
        : { kind: "statute", number, year },
    title: {
      identifier: label.identity ?? "",
      description: label.subject ?? "",
    },
  });
};

/**
 * The act as far as it has been read, prepared for the reader: its head
 * first when it is long, then all of it, swapped in below the head already
 * on screen. The outline covers the whole act from the first paint: the
 * headings after the head stand in for the text they open until it arrives.
 * An unparseable or absent AST is a real state: the reader then renders the
 * plain fulltext instead of blocks.
 */
const usePreparedStatuteDocument = (
  statute: PublicStatute | null,
  statuteTitle: string,
  numbering: ProvisionNumbering,
) => {
  const document = useStatuteDocument(statute);
  const shownBlocks = document === null ? null : document.blocks;
  const laterHeadings = document === null ? [] : document.laterHeadings;
  // No parsed blocks is a real state: the reader shows the plain text.
  const preparedReader = prepareStatuteReader(
    shownBlocks === null
      ? { blocks: [], statuteTitle }
      : { blocks: shownBlocks, laterHeadings, statuteTitle },
  );
  const complete = document === null || document.rest.type === "complete";
  return {
    // A head with nothing to show (its first block alone is over the
    // budget) waits for the rest rather than calling the act empty.
    bodyShown:
      complete ||
      preparedReader.blocks.length > 0 ||
      Boolean(document.statute.fulltext),
    complete,
    document,
    outline: statuteOutlineFromHeadings(
      [...preparedReader.blocks, ...laterHeadings],
      numbering,
    ),
    preparedReader,
    shownBlocks,
  };
};

type StatuteDocumentBodyProps = ComponentProps<typeof StatuteReaderBody> & {
  /** False while a head with nothing to show waits for the rest. */
  bodyShown: boolean;
  rest: DocumentRest;
};

/** The act as read so far, then how the read of the rest is going. */
const StatuteDocumentBody = ({
  bodyShown,
  rest,
  ...reader
}: StatuteDocumentBodyProps) => {
  const t = useTranslations();
  return (
    <>
      {bodyShown && (
        <>
          <StatuteReaderBody {...reader} />
          {/* No notes column stands beside an act, so its section is named
              in the top row, beside the title. */}
          <HeaderCurrentSection />
        </>
      )}
      <DocumentRestStatus
        failedMessage={t("statutes.restFailed")}
        loadingMessage={t("statutes.restLoading")}
        rest={rest}
      />
    </>
  );
};

type StatuteComparePaneProps = ComponentProps<typeof LazyStatuteCompareView> & {
  /** Whether the act on screen is whole rather than its head. */
  complete: boolean;
};

/**
 * A comparison runs over the whole act, so it waits for the rest of it when
 * only the head has been read.
 */
const StatuteComparePane = ({
  complete,
  ...compare
}: StatuteComparePaneProps) =>
  complete ? (
    <LazyStatuteCompareView {...compare} />
  ) : (
    <Skeleton className="m-6 h-24" />
  );

/**
 * The public statute reader. It renders whichever consolidation the route
 * resolved; picking another version or another day is a navigation, because
 * every consolidation has its own address.
 */
export const PublicStatuteViewer = ({
  asOf,
  comparison,
  requestedJump,
  searchQuery,
  statute,
  versions,
  windowGap,
  wordingDay,
  work,
}: PublicStatuteViewerProps) => {
  const t = useTranslations();
  const outlineLabels = useOutlineRailLabels();
  const routeHash = useRouterState({ select: (state) => state.location.hash });
  const {
    readerRef: contentRef,
    element: contentElement,
    attach: attachContent,
  } = useReaderElement<HTMLDivElement>();
  const {
    readerRef,
    element: viewportElement,
    attach: attachViewport,
  } = useReaderElement<HTMLDivElement>();
  const panelRef = useRef<HTMLDivElement>(null);
  const header = statute ?? work;
  const numbering = provisionNumberingOf(
    statuteAnchorSchemeFor(header.country),
  );
  useRecordStatuteOpen(header);
  const find = useInspectorFind({
    contentRef,
    enabled: statute !== null && comparison.compare === undefined,
    highlightKey: `statute-page-${header.id}`,
    initialQuery: searchQuery,
    panelRef,
  });

  // Picking a day means going to that day's consolidation, and only the
  // readable segment can address one. A document the corpus holds no segment
  // for keeps the version menu, which switches by id.
  const canPickDate = normalizeStatuteStoredSlug(work.slug) !== null;

  const {
    goTo,
    handleCompare,
    handleVersionChange,
    navigateComparison,
    openComparedVersion,
  } = useStatuteNavigation({ findQuery: find.findQuery, versions });

  const handleAsOfChange = (value: string | null) => {
    // A day is a lookup, not an address: it is asked on the act's own page
    // and the loader forwards to the consolidation that applied.
    goTo(
      createStatuteRouteParams({
        country: header.country,
        documentId: work.id,
        eli: work.eli,
        slug: work.slug,
        version: null,
      }),
      value === null || value === "" ? undefined : value,
    );
  };

  // The query and its selection move together: typing puts the selection
  // back on the best match, which is what Enter is expected to go to.
  const [jump, setJump] = useState<OutlineJumpState>({
    query: requestedJump ?? "",
    selectedIndex: 0,
  });
  const {
    bodyShown,
    complete,
    document,
    outline,
    preparedReader,
    shownBlocks,
  } = usePreparedStatuteDocument(statute, header.title, numbering);
  const shown = document?.statute ?? null;
  const blocks = preparedReader.blocks;
  const textScale = useReaderTextScale();
  const sectionOutline = selfAnchoredOutline(outline);
  const outlineMatches = rankOutlineMatches(outline, jump.query, numbering);
  // Clamped where it is read, not where it is set: the list changes under the
  // selection whenever the reader edits the query or moves to another
  // consolidation with the field still filled.
  const selectedIndex = clampSelectedIndex({
    count: outlineMatches.matches.length,
    index: jump.selectedIndex,
  });
  const selectedMatch = outlineMatches.matches.at(selectedIndex) ?? null;
  // A query turns the panel into a ranked result list; an empty field leaves
  // the act's own structure, folded to its top tier.
  const isSearching = jump.query.trim().length > 0;
  const visibleOutline = isSearching
    ? outlineMatchItems(outlineMatches)
    : outline;

  useStatuteRouteLanding({
    blocks,
    complete,
    exactJumpId: outlineMatches.exactId,
    readerRef,
    requestedJump,
    routeHash,
    version: header,
    wordingDay,
  });

  const sourceHref = statute
    ? (statute.documentUrl ?? statute.sourceUrl)
    : null;

  // The consolidation the chat is bound to, so a question typed over the
  // wording carries the act the send endpoint selects provisions from. Null
  // while no version was in force on the day asked for: there is no document
  // to bind, and nothing to ask about.
  const activeLegal: ActiveLegalDocument | null =
    statute === null
      ? null
      : {
          type: "statute",
          documentId: statute.id,
          title: statuteDisplayLabel(statute).text,
        };

  const readerWithChat = (
    <StatuteReaderChat activeLegal={activeLegal}>
      <ReaderScrollViewport ref={attachViewport} {...textScale.rootProps}>
        <StatuteDocumentColumn columnRef={attachContent}>
          {shown === null || document === null ? (
            <NoVersionOnDay windowGap={windowGap} />
          ) : (
            <>
              <StatuteIneligibleVersionNotice version={shown} />
              <PendingStatuteChanges changes={shown.pendingChanges} />
              <StatuteDocumentBody
                blocks={blocks}
                bodyShown={bodyShown}
                masthead={preparedReader.masthead}
                rest={document.rest}
                scrollContainerRef={readerRef}
                statute={shown}
                versionCount={versions.length}
              />
            </>
          )}
        </StatuteDocumentColumn>
      </ReaderScrollViewport>
    </StatuteReaderChat>
  );

  return (
    <StatuteReaderFrame panelRef={panelRef}>
      <ChromeHeaderActions>
        {canPickDate && (versions.length > 1 || asOf !== undefined) && (
          <StatuteDayPicker
            asOf={asOf}
            onChange={handleAsOfChange}
            statute={statute}
          />
        )}
        <StatuteVersionMenu
          currentVersionId={statute?.id ?? work.id}
          onCompare={handleCompare}
          onVersionChange={handleVersionChange}
          phoneName={canPickDate ? "day-picker" : "trigger"}
          versions={versions}
        />
        {statute !== null && (
          <>
            <ReaderContentsSlot />
            <ReaderTextMenu />
          </>
        )}
        <OpenOriginalButton href={sourceHref} />
      </ChromeHeaderActions>
      {comparison.compare !== undefined && shown !== null ? (
        <StatuteComparePane
          compare={comparison.compare}
          complete={complete}
          onNavigate={navigateComparison}
          onOpenVersion={openComparedVersion}
          onScreen={shown}
          onScreenBlocks={shownBlocks}
          provision={comparison.provision}
          show={comparison.show ?? STATUTE_COMPARE_SHOW.changed}
          textScale={textScale}
          versions={versions}
        />
      ) : (
        <ReaderSectionProvider
          content={contentElement}
          outline={sectionOutline}
          viewport={viewportElement}
        >
          <InspectorFindBar find={find} />
          <StatuteReaderLayout>
            {/* The rail hides itself when a document has no outline to show. */}
            <ReaderSectionRail
              topOffset={READER_BREADCRUMB_CLEARANCE}
              ariaLabel={t("statutes.outline")}
              labels={outlineLabels}
              // While the field has a query, the panel points at the selected match
              // rather than at the scroll position, and the ranked list it shows is
              // flat, so there is nothing left to fold.
              {...(isSearching
                ? { activeId: selectedMatch?.item.id ?? null }
                : { collapsedFromLevel: STATUTE_OUTLINE_COLLAPSE_LEVEL })}
              header={
                outline.length < 2 ? undefined : (
                  <OutlineJumpField
                    matchCount={outlineMatches.matches.length}
                    onJump={() => {
                      const container = readerRef.current;

                      if (selectedMatch === null || container === null) {
                        return;
                      }

                      jumpToAnchor(selectedMatch.item.id, container);
                    }}
                    onSelectedIndexChange={(nextIndex) =>
                      setJump((previous) => ({
                        ...previous,
                        selectedIndex: nextIndex,
                      }))
                    }
                    onValueChange={(query) =>
                      setJump({ query, selectedIndex: 0 })
                    }
                    selectedIndex={selectedIndex}
                    selectedText={
                      selectedMatch === null
                        ? undefined
                        : outlineEntryText(selectedMatch.item)
                    }
                    value={jump.query}
                  />
                )
              }
              items={visibleOutline}
              onJump={(anchorId, container) => {
                // A result clicked in the panel becomes the selection: while the
                // field has a query the highlight is controlled from here, so
                // without this the clicked row scrolls the reader while the old one
                // stays marked and Enter goes back to it.
                const clicked = outlineMatches.matches.findIndex(
                  (match) => match.item.id === anchorId,
                );

                if (clicked !== -1) {
                  setJump((previous) => ({
                    ...previous,
                    selectedIndex: clicked,
                  }));
                }

                jumpToAnchor(anchorId, container);
              }}
              resolvePct={resolveAnchorPct}
              scrollContainerRef={readerRef}
            />
            {/* The composer floats over the wording here as it does over a
          decision, bound to this consolidation and so to its one
          conversation. A page with no version in force has no document to
          bind, so it keeps its text alone. */}
            {readerWithChat}
          </StatuteReaderLayout>
        </ReaderSectionProvider>
      )}
    </StatuteReaderFrame>
  );
};

const statuteRouteApi = getRouteApi("/law/$country/statutes/$slug/");
const statuteVersionRouteApi = getRouteApi(
  "/law/$country/statutes/$slug/v/$version",
);

type PublicStatuteRoutePageProps = Omit<PublicStatuteViewerProps, "statute"> & {
  document: StatutePageSource;
};

/**
 * The viewer over the consolidation the route resolved, read back from the
 * query cache entry its loader filled.
 */
const PublicStatuteRoutePage = ({
  document,
  ...viewer
}: PublicStatuteRoutePageProps) => {
  const statute = usePublicStatutePage(document);
  return <PublicStatuteViewer {...viewer} statute={statute} />;
};

/** The viewer for a route's loader data and search. */
const PublicStatuteRouteView = ({
  data: { document, statute, versions, windowGap, work },
  ...search
}: Pick<
  PublicStatuteViewerProps,
  "asOf" | "comparison" | "requestedJump" | "searchQuery" | "wordingDay"
> & {
  data: PublicStatuteRouteData;
}) => {
  const key = `${statute?.id ?? work.id}:${search.searchQuery ?? ""}`;
  return document === null ? (
    <PublicStatuteViewer
      {...search}
      key={key}
      statute={null}
      versions={versions}
      windowGap={windowGap}
      work={work}
    />
  ) : (
    <PublicStatuteRoutePage
      {...search}
      document={document}
      key={key}
      versions={versions}
      windowGap={windowGap}
      work={work}
    />
  );
};

/**
 * A statute at its canonical address: the version in force on the day the
 * search asks about, today when it asks about none.
 */
export function PublicStatutePage() {
  const data = statuteRouteApi.useLoaderData();
  const asOf = statuteRouteApi.useSearch({ select: (search) => search.asOf });
  const searchQuery = statuteRouteApi.useSearch({
    select: (search) => search.q,
  });
  const requestedJump = statuteRouteApi.useSearch({
    select: (search) => search.jump,
  });
  const compare = statuteRouteApi.useSearch({
    select: (search) => search.compare,
  });
  const provision = statuteRouteApi.useSearch({
    select: (search) => search.provision,
  });
  const show = statuteRouteApi.useSearch({ select: (search) => search.show });
  const wordingDay = statuteRouteApi.useSearch({
    select: (search) => search.wordingDay,
  });

  return (
    <PublicStatuteRouteView
      asOf={asOf}
      comparison={{ compare, provision, show }}
      data={data}
      requestedJump={requestedJump}
      searchQuery={searchQuery}
      wordingDay={wordingDay}
    />
  );
}

/** One consolidation, addressed by the day its validity window opened. */
export function PublicStatuteVersionPage() {
  const data = statuteVersionRouteApi.useLoaderData();
  const searchQuery = statuteVersionRouteApi.useSearch({
    select: (search) => search.q,
  });
  const requestedJump = statuteVersionRouteApi.useSearch({
    select: (search) => search.jump,
  });
  const compare = statuteVersionRouteApi.useSearch({
    select: (search) => search.compare,
  });
  const provision = statuteVersionRouteApi.useSearch({
    select: (search) => search.provision,
  });
  const show = statuteVersionRouteApi.useSearch({
    select: (search) => search.show,
  });
  const wordingDay = statuteVersionRouteApi.useSearch({
    select: (search) => search.wordingDay,
  });

  return (
    <PublicStatuteRouteView
      asOf={undefined}
      comparison={{ compare, provision, show }}
      data={data}
      requestedJump={requestedJump}
      searchQuery={searchQuery}
      wordingDay={wordingDay}
    />
  );
}

type StatuteNavigationOptions = {
  /** The find bar's query, which a move to another consolidation keeps. */
  findQuery: string;
  versions: PublicStatuteRouteData["versions"];
};

/**
 * Moves between consolidations and in and out of a comparison. Every
 * consolidation has its own address; a comparison lives in the search
 * params beside it.
 */
function useStatuteNavigation({
  findQuery,
  versions,
}: StatuteNavigationOptions) {
  const navigate = useNavigate();

  const goTo = (
    params: StatuteRouteParams,
    nextAsOf: string | undefined,
    compareSearch: StatuteCompareSearch = NO_STATUTE_COMPARE,
  ) => {
    const search = {
      asOf: nextAsOf,
      q: findQuery || undefined,
      ...compareSearch,
    };

    detached(
      params.version === undefined
        ? navigate({
            params: { country: params.country, slug: params.slug },
            search,
            to: "/law/$country/statutes/$slug",
          })
        : navigate({
            params: {
              country: params.country,
              slug: params.slug,
              version: params.version,
            },
            search,
            to: "/law/$country/statutes/$slug/v/$version",
          }),
      "statutes.reader-navigate",
    );
  };

  // A version that cannot apply opens at its id: no day names it. The
  // comparison, when one is passed, comes along.
  const openVersion = (
    documentId: string,
    compareSearch: StatuteCompareSearch = NO_STATUTE_COMPARE,
  ) => {
    const next = versions.find((version) => version.id === documentId);

    if (next === undefined) {
      return;
    }

    goTo(
      statuteVersionRouteParams({ isDefault: next.isDefault, version: next }),
      undefined,
      compareSearch,
    );
  };

  // A comparison is a view of the text on screen, not another address: it
  // lives in the search params, beside the path that names the text.
  const navigateComparison = (next: StatuteCompareSearch) => {
    detached(
      navigate({
        search: (previous) => ({
          ...previous,
          compare: next.compare,
          provision: next.provision,
          show: next.show,
        }),
        to: ".",
      }),
      "statutes.reader-compare",
    );
  };

  return {
    goTo,
    handleCompare: (versionValidFrom: string) =>
      navigateComparison({ ...NO_STATUTE_COMPARE, compare: versionValidFrom }),
    handleVersionChange: (documentId: string) => openVersion(documentId),
    navigateComparison,
    // A comparison whose on-screen side the reader swapped: the other
    // version goes on screen, and the comparison comes along.
    openComparedVersion: openVersion,
  };
}

type StatuteRouteLandingOptions = {
  blocks: readonly Block[];
  /** Whether `blocks` is the whole act rather than its head. */
  complete: boolean;
  /** The consolidation, whose publisher's grammar its anchors are in. */
  version: StatuteTextVersion;
  exactJumpId: string | null;
  readerRef: RefObject<HTMLElement | null>;
  requestedJump: string | undefined;
  routeHash: string;
  /** The day the provision in the hash is read for; today when absent. */
  wordingDay: string | undefined;
};

/**
 * Land where the URL names, once: when the reader mounts with the text it
 * names, or when the rest of a long act arrives with it. After that the
 * reader's position is the reader's own.
 */
function useStatuteRouteLanding({
  blocks,
  complete,
  exactJumpId,
  readerRef,
  requestedJump,
  routeHash,
  version,
  wordingDay,
}: StatuteRouteLandingOptions) {
  const landedRef = useRef(false);
  const firstRunRef = useRef(true);
  const land = useLatestCallback(() => {
    const browserLands = firstRunRef.current;
    firstRunRef.current = false;
    const container = readerRef.current;
    if (landedRef.current || container === null) {
      return;
    }
    const landing = statuteLanding({
      blocks,
      browserLands,
      complete,
      exactJumpId,
      requestedAnchorId: routeHash.startsWith("#")
        ? routeHash.slice(1)
        : routeHash,
      requestedJump,
      version,
      wordingDay: wordingDay ?? legalToday(version.country),
    });
    if (landing.type === "wait") {
      return;
    }
    landedRef.current = true;
    for (const anchorId of landing.jumps) {
      jumpToAnchor(anchorId, container);
    }
  });
  // The scroll position is the external system: it is set once the text the
  // URL names is on screen, at mount or when the rest of the act arrives.
  useExternalSyncEffect(() => {
    land();
  }, [complete, land]);
}
