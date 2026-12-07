import { lazy, Suspense, useId, useRef, useState } from "react";
import type { ReactElement, RefObject } from "react";

import {
  getRouteApi,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { useTranslations } from "use-intl";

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
import {
  parseDocumentAst,
  resolveDocumentAnchor,
} from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { useMountEffect } from "@stll/ui/effects";
import { outlineEntryText, OutlineRail } from "@stll/ui/outline-rail";
import { Separator } from "@stll/ui/separator";
import { Skeleton } from "@stll/ui/skeleton";

import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import { DatePickerPopover } from "@/components/date-picker-popover";
import {
  InspectorFindBar,
  useInspectorFind,
} from "@/components/inspector/inspector-find";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { LegalReaderControls } from "@/components/legal-reader/legal-reader-controls";
import { ReaderScrollViewport } from "@/components/legal-reader/legal-reader-controls.pending";
import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { OutlineJumpField } from "@/components/legal-reader/outline-jump-field";
import {
  clampSelectedIndex,
  outlineMatchItems,
  rankOutlineMatches,
} from "@/components/legal-reader/outline-jump-field.logic";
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
import {
  NO_STATUTE_COMPARE,
  STATUTE_COMPARE_SHOW,
} from "@/features/statutes/statute-compare-search";
import type { StatuteCompareSearch } from "@/features/statutes/statute-compare-search";
import { prepareStatuteReader } from "@/features/statutes/statute-reader-blocks";
import { useOutlineRailLabels } from "@/hooks/use-outline-rail-labels";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { statuteVersionRouteParams } from "@/routes/law/-statute-detail.logic";
import type { PublicStatuteRouteData } from "@/routes/law/-statute-detail.logic";

import {
  StatuteDocumentColumn,
  StatuteReaderFrame,
  StatuteReaderLayout,
} from "./-statute-detail.pending";

// The comparison runs Folio's content diff over two whole consolidations;
// the reader loads neither the engine nor the view until one is asked for.
const LazyStatuteCompareView = lazy(async () => {
  const module =
    await import("@/features/statutes/components/statute-compare-view");
  return { default: module.StatuteCompareView };
});

type OutlineJumpState = {
  /** What the reader typed; empty is the outline as the act states it. */
  query: string;
  /** Which of the ranked matches the field's selection is on. */
  selectedIndex: number;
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

type PublicStatuteViewerProps = PublicStatuteRouteData & {
  /** The day the reader asked about, while it is still being resolved. */
  asOf: string | undefined;
  /** Another consolidation to set beside this one, from the URL. */
  comparison: StatuteCompareSearch;
  /** A provision designation the URL asked the reader to open at. */
  requestedJump: string | undefined;
  searchQuery: string | undefined;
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
}) =>
  activeLegal === null ? (
    children
  ) : (
    <LegalReaderAIChat
      activeLegal={activeLegal}
      aiMode="enabled"
      className="h-full"
    >
      {children}
    </LegalReaderAIChat>
  );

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
  work,
}: PublicStatuteViewerProps) => {
  const t = useTranslations();
  const asOfLabelId = useId();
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
  const panelRef = useRef<HTMLElement>(null);
  const header = statute ?? work;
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
  // An unparseable or absent AST is a real state: the reader then renders
  // the plain fulltext instead of blocks.
  const ast = statute ? parseDocumentAst(statute.documentAst) : null;
  const preparedReader = prepareStatuteReader({
    blocks: ast === null ? [] : ast.blocks,
    statuteTitle: header.title,
  });
  const blocks = preparedReader.blocks;
  const textScale = useReaderTextScale();
  const outline = statuteOutlineFromHeadings(blocks);
  const outlineMatches = rankOutlineMatches(outline, jump.query);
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
    country: header.country,
    exactJumpId: outlineMatches.exactId,
    readerRef,
    requestedJump,
    routeHash,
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
          {statute === null ? (
            <NoVersionOnDay windowGap={windowGap} />
          ) : (
            <>
              <StatuteIneligibleVersionNotice version={statute} />
              <PendingStatuteChanges changes={statute.pendingChanges} />
              <StatuteReaderBody
                blocks={blocks}
                masthead={preparedReader.masthead}
                scrollContainerRef={readerRef}
                statute={statute}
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
          <div className="flex min-w-0 items-center gap-1">
            <span
              className="text-muted-foreground sr-only text-xs xl:not-sr-only xl:shrink-0"
              id={asOfLabelId}
            >
              {t("statutes.asOf")}
            </span>
            <DatePickerPopover
              labelledBy={asOfLabelId}
              onChange={handleAsOfChange}
              placeholderLabel={t("common.today")}
              value={asOf ?? statute?.versionValidFrom ?? null}
            />
            {/* Two dates side by side read as one range without a rule
                between them: the date the reader asked for, then the
                version that answers it. */}
            <Separator className="mx-1 h-4" orientation="vertical" />
          </div>
        )}
        <StatuteVersionMenu
          currentVersionId={statute?.id ?? work.id}
          onCompare={handleCompare}
          onVersionChange={handleVersionChange}
          versions={versions}
        />
        <OpenOriginalButton href={sourceHref} />
      </ChromeHeaderActions>
      {comparison.compare !== undefined && statute !== null ? (
        <Suspense fallback={<Skeleton className="m-6 h-24" />}>
          <LazyStatuteCompareView
            compare={comparison.compare}
            onNavigate={navigateComparison}
            onOpenVersion={openComparedVersion}
            onScreen={statute}
            onScreenBlocks={ast === null ? null : ast.blocks}
            provision={comparison.provision}
            show={comparison.show ?? STATUTE_COMPARE_SHOW.changed}
            textScale={textScale}
            versions={versions}
          />
        </Suspense>
      ) : (
        <>
          <InspectorFindBar find={find} />
          <StatuteReaderLayout>
            {/* The rail hides itself when a document has no outline to show. */}
            <OutlineRail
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
            {statute !== null && (
              <LegalReaderControls
                textScale={textScale}
                blocks={blocks}
                content={contentElement}
                viewport={viewportElement}
                key={statute.id}
              />
            )}
          </StatuteReaderLayout>
        </>
      )}
    </StatuteReaderFrame>
  );
};

const statuteRouteApi = getRouteApi("/law/$country/statutes/$slug/");
const statuteVersionRouteApi = getRouteApi(
  "/law/$country/statutes/$slug/v/$version",
);

/**
 * A statute at its canonical address: the version in force on the day the
 * search asks about, today when it asks about none.
 */
export function PublicStatutePage() {
  const { statute, versions, windowGap, work } =
    statuteRouteApi.useLoaderData();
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

  return (
    <PublicStatuteViewer
      comparison={{ compare, provision, show }}
      asOf={asOf}
      key={`${statute?.id ?? work.id}:${searchQuery ?? ""}`}
      searchQuery={searchQuery}
      requestedJump={requestedJump}
      statute={statute}
      versions={versions}
      windowGap={windowGap}
      work={work}
    />
  );
}

/** One consolidation, addressed by the day its validity window opened. */
export function PublicStatuteVersionPage() {
  const { statute, versions, windowGap, work } =
    statuteVersionRouteApi.useLoaderData();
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

  return (
    <PublicStatuteViewer
      comparison={{ compare, provision, show }}
      asOf={undefined}
      key={`${statute?.id ?? work.id}:${searchQuery ?? ""}`}
      searchQuery={searchQuery}
      requestedJump={requestedJump}
      statute={statute}
      versions={versions}
      windowGap={windowGap}
      work={work}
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
  /** The statute's country, whose publisher's grammar its anchors are in. */
  country: string;
  exactJumpId: string | null;
  readerRef: RefObject<HTMLElement | null>;
  requestedJump: string | undefined;
  routeHash: string;
};

function useStatuteRouteLanding({
  blocks,
  country,
  exactJumpId,
  readerRef,
  requestedJump,
  routeHash,
}: StatuteRouteLandingOptions) {
  // A jump named in the URL is honoured once, when the reader mounts with
  // the text already loaded; after that the field is the reader's own.
  useMountEffect(() => {
    const container = readerRef.current;

    if (
      requestedJump === undefined ||
      exactJumpId === null ||
      container === null
    ) {
      return;
    }

    jumpToAnchor(exactJumpId, container);
  });

  // Citation extractors state the local provision id (`cl_7`), while a
  // publisher may namespace it under a structural container
  // (`prilohy-cl_7`). Resolve that unambiguous suffix once the AST is present.
  useMountEffect(() => {
    const container = readerRef.current;
    const requestedAnchorId = routeHash.startsWith("#")
      ? routeHash.slice(1)
      : routeHash;
    if (container === null || requestedAnchorId === "") {
      return;
    }
    const resolved = resolveDocumentAnchor(
      { blocks, scheme: statuteAnchorSchemeFor(country) },
      requestedAnchorId,
    );
    if (resolved === null || resolved.anchorId === requestedAnchorId) {
      return;
    }
    jumpToAnchor(resolved.anchorId, container);
  });
}
