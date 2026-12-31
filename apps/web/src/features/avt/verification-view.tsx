/**
 * AVT verification screen: the document's text in the shared legal reader
 * with its claims underlined by verdict, the filter and triage toolbar, and
 * the claim detail panel. Sentence granularity and one two-column layout
 * (stacked below `md`).
 */

import * as React from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { LiteralTextProvider } from "@stll/decision-reader/display-elision-policy";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
} from "@stll/decision-reader/document-ast-text";
import { Button, ButtonTextRun } from "@stll/ui/button";
import {
  CheckIcon,
  CircleAlertIcon,
  EyeIcon,
  FileSearchIcon,
  FilterIcon,
  FlagIcon,
  HistoryIcon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { textMarkClass } from "@stll/ui/text-mark";
import type { TextMarkState } from "@stll/ui/text-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { framePart } from "@/components/frame-part";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { ClaimDetailPanel } from "@/features/avt/claim-detail-panel";
import {
  isRecordSilent,
  useQualifierAnnouncement,
} from "@/features/avt/claim-qualifiers";
import type { OriginalClaimMark } from "@/features/avt/original-claims";
import type { OriginalScrollTarget } from "@/features/avt/original-docx-view";
import { isPdfClaimBoxDrawn } from "@/features/avt/original-pdf-claim-box";
import { outsideSpansForBlock } from "@/features/avt/paragraph-scope.logic";
import { RunHistorySheet } from "@/features/avt/review-history";
import { RunStalenessLine } from "@/features/avt/run-staleness";
import { isOutOfDate, outOfDateIdsIn } from "@/features/avt/staleness.logic";
import type { MatchStepperState } from "@/features/avt/state-chip";
import {
  MatchStepper,
  STATE_COLOR,
  StateChip,
  StateSwatch,
} from "@/features/avt/state-chip";
import type {
  ClaimState,
  VerificationClaim,
  VerificationRun,
} from "@/features/avt/types";
import { REVIEW_STATUS_META, STATE_META } from "@/features/avt/types";
import { useBulkRecheck } from "@/features/avt/use-bulk-recheck";
import { useClaimReviewActions } from "@/features/avt/use-claim-review-actions";
import {
  claimFactsById,
  contestedFactIds,
  countClaims,
  effectiveState,
  isConflictState,
  isContested,
  isSettled,
  resolveClaimView,
  routineUnsettledClaimIds,
} from "@/features/avt/verdict";
import {
  claimMark,
  originalKind,
  selectClaimPresentation,
  spanPresentation,
} from "@/features/avt/verification-view.logic";
import type { ClaimPresentation } from "@/features/avt/verification-view.logic";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";

// Folio and the file viewer load only when someone opens the original.
const OriginalDocxView = framePart(
  async () => {
    const m = await import("@/features/avt/original-docx-view");
    return { default: m.OriginalDocxView };
  },
  "inline",
  () => <Skeleton className="h-full w-full" />,
);
const OriginalPdfView = framePart(
  async () => {
    const m = await import("@/features/avt/original-pdf-view");
    return { default: m.OriginalPdfView };
  },
  "inline",
  () => <Skeleton className="h-full w-full" />,
);

/** The reader's text of the stored blocks, or the file as it is laid out. */
type DocumentView = "reading" | "original";

type VerdictFilter =
  | "all"
  | "conflicts"
  | "needsreview"
  | "needsevidence"
  | "reviewed"
  | "outdated"
  | ClaimState;

/** What the run's header can ask of the view: select a claim and bring it
 *  into view, as stepping through a filter does. */
export type VerificationViewHandle = {
  showClaim: (claimId: VerificationClaim["id"]) => void;
};

type VerificationViewProps = {
  workspaceId: string;
  run: VerificationRun;
  ref?: React.Ref<VerificationViewHandle>;
};

type OriginalDocumentProps = React.ComponentProps<typeof OriginalDocxView> & {
  kind: "docx" | "pdf";
};

/** The file as it is laid out, with the claims drawn over it. */
const OriginalDocument = ({
  kind,
  scrollTarget,
  ...props
}: OriginalDocumentProps) => (
  <div className="min-h-0 flex-1">
    {kind === "pdf" ? (
      <OriginalPdfView {...props} />
    ) : (
      <OriginalDocxView {...props} scrollTarget={scrollTarget} />
    )}
  </div>
);

export const VerificationView = ({
  workspaceId,
  run,
  ref,
}: VerificationViewProps) => {
  const format = useFormatter();
  const t = useTranslations();
  const canReview = usePermissions({ entity: ["update"] });
  const { recordEvent, acceptRoutine } = useClaimReviewActions({
    workspaceId,
    runId: run.id,
  });

  // Resolve every claim once, so the document, the stat tiles, the filters
  // and the detail panel agree about what each claim currently is.
  const claims = run.claims.map(resolveClaimView);
  const claimById = new Map(claims.map((claim) => [claim.id, claim]));
  // The run's pinned reading; a re-checked claim reads its own re-check's
  // facts instead (`isContested`).
  const contested = contestedFactIds(run.evidence.facts);
  const presentation = selectClaimPresentation(run.blocks, claims);
  const readingOrder = presentation.readingOrder;
  const counts = countClaims(run.claims);
  const routineIds = routineUnsettledClaimIds(run.claims);
  const bulkRecheck = useBulkRecheck({ workspaceId, runId: run.id });

  const [selected, setSelected] = React.useState(readingOrder.at(0) ?? null);
  const [filter, setFilter] = React.useState<VerdictFilter>("all");
  const [documentView, setDocumentView] =
    React.useState<DocumentView>("reading");
  // Where the DOCX original should bring the reader next. It is held, not
  // fired, so a step taken while the original is still loading lands once
  // the viewer has the document.
  const [originalScroll, setOriginalScroll] =
    React.useState<OriginalScrollTarget | null>(null);
  const original = originalKind(run.blocks);
  const hasOriginal = original !== null;
  const view = hasOriginal ? documentView : "reading";

  const matches = (claim: VerificationClaim, value: VerdictFilter) =>
    claimMatchesFilter(claim, value);

  const selectedClaim = selected === null ? undefined : claimById.get(selected);

  // A filter that no longer matches the selection jumps to its first match in
  // reading order, so the detail pane stays relevant.
  const applyFilter = (next: VerdictFilter) => {
    setFilter(next);
    if (selectedClaim !== undefined && matches(selectedClaim, next)) {
      return;
    }
    const firstMatch = readingOrder.find((id) => {
      const claim = claimById.get(id);
      return claim !== undefined && matches(claim, next);
    });
    if (firstMatch !== undefined) {
      setSelected(firstMatch);
    }
  };

  const outOfDateIds = outOfDateIdsIn(readingOrder, claimById);

  const orderedMatches =
    filter === "all"
      ? []
      : readingOrder.filter((id) => {
          const claim = claimById.get(id);
          return claim !== undefined && matches(claim, filter);
        });

  const goToMatch = (id: VerificationClaim["id"]) => {
    setSelected(id);
    if (view === "original") {
      const claim = claimById.get(id);
      if (claim !== undefined) {
        scrollOriginalToClaim(claim);
      }
      return;
    }
    document
      .querySelector(`#${claimDomId(id)}`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  // Bring the original to a claim's block or page. Both requests are held
  // while the document is still loading: the block as state the DOCX view
  // applies once Folio has the document, the page in the inspector store the
  // PDF viewer reads. On a PDF the claim's box brings itself into view once
  // its page is drawn; when the box is already drawn it alone scrolls, since
  // a page request would realign the page top over it.
  const scrollOriginalToClaim = (claim: VerificationClaim) => {
    if (claim.anchor.type === "pdf-page") {
      if (isPdfClaimBoxDrawn(claim.id)) {
        return;
      }
      useInspectorCommandStore.getState().requestPdfPageScroll({
        tabId: run.fileFieldId,
        pageNumber: claim.anchor.pageNumber,
      });
      return;
    }
    // A new target for every request, so stepping back onto the same block
    // scrolls again.
    setOriginalScroll({ blockId: claim.anchor.blockId });
  };

  // The original opens on the selected claim, as the reading view shows it;
  // a step taken in an earlier visit is not replayed.
  const openDocumentView = (next: DocumentView) => {
    setDocumentView(next);
    setOriginalScroll(null);
    if (next === "original" && selectedClaim !== undefined) {
      scrollOriginalToClaim(selectedClaim);
    }
  };

  React.useImperativeHandle(ref, () => ({
    showClaim: (id) => {
      if (claimById.has(id)) {
        goToMatch(id);
      }
    },
  }));

  const stepper = matchStepper({
    orderedMatches,
    selected,
    goTo: goToMatch,
  });

  // One claim mark, wherever the pane draws it: over the reader's text, or
  // on its own in a passage.
  const renderClaim = (claim: VerificationClaim, children: React.ReactNode) => {
    const { dim, highlight } = spanPresentation({
      filterActive: filter !== "all",
      matches: matches(claim, filter),
    });
    return (
      <ClaimSpan
        claim={claim}
        contested={isContested(claim, contested)}
        dim={dim}
        highlight={highlight}
        onSelect={setSelected}
        selected={claim.id === selected}
        state={effectiveState(claim, claim.review)}
      >
        {children}
      </ClaimSpan>
    );
  };

  // The same claim mark over the original's painted pages.
  const originalMark = (claim: VerificationClaim): OriginalClaimMark => {
    const { dim, highlight } = spanPresentation({
      filterActive: filter !== "all",
      matches: matches(claim, filter),
    });
    return {
      state: effectiveState(claim, claim.review),
      mark: claimMark({ selected: claim.id === selected, dim, highlight }),
    };
  };

  const stats: {
    key: string;
    label: string;
    value: string;
    filter: VerdictFilter;
    state?: ClaimState;
  }[] = [
    {
      key: "total",
      label: t("avt.verification.stats.claims"),
      value: format.number(counts.total),
      filter: "all",
    },
    ...STAT_STATES.map(({ state, chipKey }) => ({
      key: state,
      label: t(chipKey),
      value: format.number(counts.byState[state]),
      filter: state,
      state,
    })),
    // Progress through the claims that need a human, which is what the
    // triage model is for: the routine tail is deliberately left out, and
    // the tile filters to the outstanding claims it counts down.
    {
      key: "needsjudgement",
      label: t("avt.verification.stats.needsJudgement"),
      value: t("avt.verification.stats.progress", {
        settled: format.number(counts.attnSettled),
        total: format.number(counts.attnTotal),
      }),
      filter: "needsreview",
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="grid grid-cols-4 overflow-hidden rounded-xl border md:grid-cols-8">
        {stats.map((stat) => (
          <div
            className="flex border-e border-b md:border-b-0 md:last:border-e-0"
            key={stat.key}
          >
            <Button
              aria-pressed={filter === stat.filter}
              className="group/plain flex flex-1"
              onClick={() =>
                applyFilter(filter === stat.filter ? "all" : stat.filter)
              }
              variant="plain"
            >
              <div
                className={cn(
                  "group-hover/plain:bg-muted flex w-full min-w-0 flex-col p-2.5",
                  filter === stat.filter && "bg-muted",
                )}
              >
                <div
                  className={cn(
                    "text-lg font-semibold tabular-nums",
                    stat.state !== undefined &&
                      STATE_COLOR[stat.state].textClass,
                  )}
                  style={
                    stat.state === undefined
                      ? undefined
                      : STATE_COLOR[stat.state].textStyle
                  }
                >
                  {stat.value}
                </div>
                <div className="text-muted-foreground text-2xs flex items-center gap-1.5">
                  {stat.state !== undefined && (
                    <StateSwatch state={stat.state} />
                  )}
                  {stat.label}
                </div>
              </div>
            </Button>
          </div>
        ))}
      </div>

      <AttentionBar
        canReview={canReview}
        counts={counts}
        filter={filter}
        onAcceptRoutine={() => acceptRoutine(routineIds)}
        onFilter={applyFilter}
        routineCount={routineIds.length}
      >
        <RunHistorySheet
          claims={claims}
          onShowClaim={goToMatch}
          runId={run.id}
          workspaceId={workspaceId}
        />
      </AttentionBar>
      <RunStalenessLine
        canReview={canReview}
        filtered={filter === "outdated"}
        onFilter={(on) => applyFilter(on ? "outdated" : "all")}
        outOfDateIds={outOfDateIds}
        recheck={bulkRecheck}
      />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-5">
        <div className="flex h-96 flex-col overflow-hidden rounded-xl border md:col-span-3 md:h-auto md:min-h-0">
          {(hasOriginal || stepper.total > 0) && (
            <div
              className={cn(
                "flex flex-wrap items-center gap-2 border-b px-3 py-2",
                hasOriginal ? "justify-between" : "justify-end",
              )}
            >
              {hasOriginal && (
                <Tabs onValueChange={openDocumentView} value={view}>
                  <TabsList
                    aria-label={t("avt.verification.documentView.label")}
                  >
                    <TabsTab value="reading">
                      {t("avt.verification.documentView.reading")}
                    </TabsTab>
                    <TabsTab value="original">
                      {t("avt.verification.documentView.original")}
                    </TabsTab>
                  </TabsList>
                </Tabs>
              )}
              {stepper.total > 0 && <MatchStepper stepper={stepper} />}
            </div>
          )}
          {view === "original" && original !== null ? (
            <OriginalDocument
              claims={claims}
              kind={original}
              markOf={originalMark}
              onSelect={setSelected}
              run={run}
              scrollTarget={originalScroll}
              selected={selected}
              workspaceId={workspaceId}
            />
          ) : (
            <ReadingDocument
              presentation={presentation}
              renderClaim={renderClaim}
              scope={run.scope}
            />
          )}
        </div>

        <div className="flex flex-col overflow-hidden rounded-xl border md:col-span-2 md:min-h-0">
          {selectedClaim === undefined ? (
            <p className="text-muted-foreground p-4 text-sm">
              {t("avt.verification.selectClaim")}
            </p>
          ) : (
            <ClaimDetailPanel
              claim={selectedClaim}
              contested={contested}
              factsById={claimFactsById(run, selectedClaim)}
              key={selectedClaim.id}
              onReviewEvent={recordEvent(selectedClaim.id)}
              recheckRun={bulkRecheck.forClaim(selectedClaim.id)}
              run={run}
              workspaceId={workspaceId}
            />
          )}
        </div>
      </div>
    </div>
  );
};

type AttentionBarProps = {
  counts: ReturnType<typeof countClaims>;
  filter: VerdictFilter;
  routineCount: number;
  canReview: boolean;
  onFilter: (next: VerdictFilter) => void;
  onAcceptRoutine: () => void;
  /** The run's review history, opened from the same bar. */
  children: React.ReactNode;
};

/** Where the triage stands, the queue filters, the run's history, and the
 *  bulk acceptance of routine claims. */
const AttentionBar = ({
  counts,
  filter,
  routineCount,
  canReview,
  onFilter,
  onAcceptRoutine,
  children,
}: AttentionBarProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const toggle = (next: VerdictFilter) => {
    onFilter(filter === next ? "all" : next);
  };
  const sentence =
    counts.attnOpen > 0
      ? t.rich("avt.verification.attentionOpen", {
          count: counts.attnOpen,
          routineCount: counts.routineTotal,
          strong: (chunks) => <b>{chunks}</b>,
        })
      : t.rich("avt.verification.attentionComplete", {
          count: counts.routineTotal,
          strong: (chunks) => <b>{chunks}</b>,
        });
  return (
    <div className="bg-muted flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg border px-3 py-2 text-xs">
      <FilterIcon aria-hidden="true" className="size-3.5 shrink-0" />
      {/* One line, whatever the width: a cut sentence shows whole on hover,
          focus or tap, and stays in the text a screen reader reads. */}
      <TruncatedText className="min-w-0 flex-1 basis-48">
        {sentence}
      </TruncatedText>
      {/* The queue's views are quiet; accepting routine claims is the bar's
          one accent. */}
      <div className="flex flex-wrap items-center gap-1">
        {counts.attnOpen > 0 && (
          <Button
            onClick={() => toggle("needsreview")}
            size="sm"
            variant="ghost"
          >
            {filter === "needsreview"
              ? t("common.showAll")
              : t("avt.verification.showQueue")}
          </Button>
        )}
        {(counts.needsEvidence > 0 || filter === "needsevidence") && (
          <Button
            aria-pressed={filter === "needsevidence"}
            onClick={() => toggle("needsevidence")}
            selected={filter === "needsevidence"}
            size="sm"
            variant="ghost"
          >
            <FileSearchIcon />
            {t(REVIEW_STATUS_META["needs-evidence"].labelKey)}
            <span className="tabular-nums">
              {format.number(counts.needsEvidence)}
            </span>
          </Button>
        )}
        {children}
      </div>
      {routineCount > 0 && (
        <Button
          disabled={!canReview}
          disabledReason={t("avt.review.permissionRequired")}
          onClick={onAcceptRoutine}
          size="sm"
          variant="outline"
        >
          <CheckIcon />
          {t("avt.verification.acceptRoutine", { count: routineCount })}
        </Button>
      )}
    </div>
  );
};

const STAT_STATES = [
  STATE_META.contradicted,
  STATE_META.tension,
  STATE_META.supported,
  STATE_META.recordconflict,
  STATE_META.nocover,
  STATE_META.notverifiable,
] as const;

true satisfies Exclude<
  ClaimState,
  (typeof STAT_STATES)[number]["state"]
> extends never
  ? true
  : never;

// The pane has no find bar: the reader draws no search marks.
const NO_RANGES = {};
const NO_ACTIVE_MATCH = -1;

/** The reader's body typography, as the statute reader sets it. */
const READER_STYLE = {
  fontFamily: "var(--reader-body-font)",
  fontSize: "var(--reader-body-size)",
  lineHeight: "var(--reader-body-line-height)",
} as const;

const claimDomId = (claimId: string): string => `avt-claim-${claimId}`;

type ReadingDocumentProps = {
  presentation: ClaimPresentation;
  /** A paragraph range stores only the blocks it spans; the text of its
   *  first and last block outside the range is dimmed. */
  scope: VerificationRun["scope"];
  renderClaim: (
    claim: VerificationClaim,
    children: React.ReactNode,
  ) => React.ReactElement;
};

// The reader colours its own text, so the outside is faded as a whole.
const renderOutsideScope = (children: React.ReactNode) => (
  <span className="opacity-45" data-outside-scope="">
    {children}
  </span>
);

/** The text a range starts after, folded to one quiet control so the
 *  range is what the reader opens on; unfolded, it reads faded. */
const OutsideScopeLead = ({
  from,
  children,
}: {
  from: number;
  children: React.ReactNode;
}) => {
  const t = useTranslations();
  const [shown, setShown] = React.useState(false);
  if (shown) {
    return renderOutsideScope(children);
  }
  // Its own `dir` keeps the label out of the document text's direction:
  // `dir="auto"` on the block skips an element that states one.
  return (
    <span className="block" dir="auto">
      <Button
        aria-expanded={false}
        onClick={() => setShown(true)}
        size="inline"
        variant="ghost"
      >
        <span className="text-muted-foreground font-sans text-xs">
          {t("avt.scope.showBefore", { from: String(from) })}
        </span>
      </Button>
    </span>
  );
};

/** The stored text in the shared reader, or the claims' own passages. */
const ReadingDocument = ({
  presentation,
  scope,
  renderClaim,
}: ReadingDocumentProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-4 p-5">
        {presentation.type === "prose" ? (
          // The shared reader draws the stored text; each claim is a
          // text anchor over its block, so the marks sit on the same
          // offsets the server stored.
          <ReaderDocumentTargets
            value={documentTargets(
              presentation.blocks.map((block) => block.paragraph),
            )}
          >
            <LiteralTextProvider>
              <div className="space-y-4" style={READER_STYLE}>
                {presentation.blocks.map((block) => (
                  <div
                    className="space-y-1 whitespace-pre-wrap"
                    key={block.ordinal}
                  >
                    {block.pageNumber !== null && (
                      <div className="text-muted-foreground text-2xs font-sans font-medium">
                        {t("common.page", {
                          page: format.number(block.pageNumber),
                        })}
                      </div>
                    )}
                    <div dir="auto">
                      <BlockRenderer
                        activeMatchIndex={NO_ACTIVE_MATCH}
                        anchorPresentation="embedded"
                        anchorsByPieceId={{
                          [block.paragraph.id]: [
                            ...outsideSpansForBlock(scope, {
                              blockId: block.paragraph.id,
                              text: block.paragraph.plainText,
                            }).map(({ start, end }) => ({
                              start,
                              end,
                              key: `outside-${String(start)}`,
                              render:
                                start === 0 && scope.kind === "paragraphs"
                                  ? (children: React.ReactNode) => (
                                      <OutsideScopeLead from={scope.from}>
                                        {children}
                                      </OutsideScopeLead>
                                    )
                                  : renderOutsideScope,
                            })),
                            ...block.claimSpans.map(
                              ({ claim, start, end }) => ({
                                start,
                                end,
                                key: claim.id,
                                render: (children: React.ReactNode) =>
                                  renderClaim(claim, children),
                              }),
                            ),
                          ].toSorted((a, b) => a.start - b.start),
                        }}
                        block={block.paragraph}
                        rangesByPieceId={NO_RANGES}
                        variant="case-law"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </LiteralTextProvider>
          </ReaderDocumentTargets>
        ) : (
          presentation.passages.map((passage) => (
            <div className="space-y-1" key={passage.key}>
              {passage.pageNumber !== null && (
                <div className="text-muted-foreground text-2xs font-medium">
                  {t("common.page", {
                    page: format.number(passage.pageNumber),
                  })}
                </div>
              )}
              <p className="font-serif text-base leading-relaxed" dir="auto">
                {passage.claims.map((claim, index) => (
                  <React.Fragment key={claim.id}>
                    {index > 0 && (
                      <span
                        aria-hidden="true"
                        className="text-muted-foreground"
                      >
                        {" … "}
                      </span>
                    )}
                    {renderClaim(claim, claim.text)}
                  </React.Fragment>
                ))}
              </p>
            </div>
          ))
        )}
        <div className="flex flex-wrap gap-2 border-t pt-3">
          {STAT_STATES.map(({ state }) => (
            <StateChip key={state} state={state} />
          ))}
        </div>
      </div>
    </ScrollArea>
  );
};

const claimMatchesFilter = (
  claim: VerificationClaim,
  filter: VerdictFilter,
): boolean => {
  const state = effectiveState(claim, claim.review);
  switch (filter) {
    case "all": {
      return true;
    }
    case "conflicts": {
      return isConflictState(state);
    }
    case "needsreview": {
      return claim.needsAttention && !isSettled(claim.review);
    }
    case "reviewed": {
      return isSettled(claim.review);
    }
    case "needsevidence": {
      return claim.review?.status === "needs-evidence";
    }
    case "outdated": {
      return isOutOfDate(claim);
    }
    case "supported":
    case "tension":
    case "contradicted":
    case "nocover":
    case "notverifiable":
    case "recordconflict": {
      return state === filter;
    }
    default: {
      filter satisfies never;
      return panic(`Unhandled verdict filter: ${String(filter)}`);
    }
  }
};

type MatchStepperArgs = {
  orderedMatches: readonly VerificationClaim["id"][];
  selected: VerificationClaim["id"] | null;
  goTo: (id: VerificationClaim["id"]) => void;
};

/** Stepper position and prev/next among the active filter's matches. */
const matchStepper = ({
  orderedMatches,
  selected,
  goTo,
}: MatchStepperArgs): MatchStepperState => {
  if (orderedMatches.length === 0) {
    return { current: null, total: 0, onPrev: null, onNext: null };
  }
  const stepTo = (index: number): (() => void) | null => {
    const id = orderedMatches.at(index);
    return id === undefined ? null : () => goTo(id);
  };
  const index = selected === null ? -1 : orderedMatches.indexOf(selected);
  if (index === -1) {
    // The selection is not among the matches (a dimmed claim was clicked):
    // both directions stay usable, without a position to show.
    return {
      current: null,
      total: orderedMatches.length,
      onPrev: stepTo(-1),
      onNext: stepTo(0),
    };
  }
  return {
    current: index + 1,
    total: orderedMatches.length,
    onPrev: index > 0 ? stepTo(index - 1) : null,
    onNext: index < orderedMatches.length - 1 ? stepTo(index + 1) : null,
  };
};

type ClaimMarkStateArgs = {
  selected: boolean;
  highlight: boolean;
};

/** The selected claim is the one being pointed at; a claim the active
 *  filter matches is picked out with a wash of its verdict's hue. */
const claimMarkState = ({
  selected,
  highlight,
}: ClaimMarkStateArgs): TextMarkState => {
  if (selected) {
    return "active";
  }
  return highlight ? "matched" : "rest";
};

type ClaimSpanProps = {
  claim: VerificationClaim;
  state: ClaimState;
  selected: boolean;
  dim: boolean;
  highlight: boolean;
  contested: boolean;
  onSelect: (id: VerificationClaim["id"]) => void;
  /** The claim's words, as the reader or the passage drew them. */
  children: React.ReactNode;
};

const ClaimSpan = ({
  claim,
  state,
  selected,
  dim,
  highlight,
  contested,
  onSelect,
  children,
}: ClaimSpanProps) => {
  const t = useTranslations();
  const announceQualifiers = useQualifierAnnouncement();
  const reviewStatus = claim.review?.status ?? null;
  const { mark, markTextClass } = STATE_COLOR[state];
  const qualifierAnnouncement = announceQualifiers(claim);
  const outOfDate = isOutOfDate(claim);
  return (
    // The claim's look is the review text mark, drawn by the span. A claim is
    // a run of the document's prose and wraps with it, so it is a text run,
    // never a <button> (one atomic box that would lift a claim crossing a
    // line out of the paragraph's reading order).
    <ButtonTextRun
      aria-pressed={selected}
      id={claimDomId(claim.id)}
      onClick={() => onSelect(claim.id)}
      variant="plain"
    >
      <span
        className={cn(
          "whitespace-pre-wrap hover:decoration-4",
          textMarkClass({
            ...mark,
            state: claimMarkState({ selected, highlight }),
          }),
          isRecordSilent(state, claim)
            ? "text-muted-foreground"
            : markTextClass,
          dim && "opacity-40",
        )}
      >
        {children}
        {contested && (
          <CircleAlertIcon
            aria-hidden="true"
            className="text-warning ms-0.5 inline-block size-3 align-middle"
          />
        )}
        {reviewStatus === "reviewed" && (
          <EyeIcon
            aria-hidden="true"
            className="text-muted-foreground ms-0.5 inline-block size-3 align-middle"
          />
        )}
        {reviewStatus === "disputed" && (
          <FlagIcon
            aria-hidden="true"
            className="text-destructive-foreground ms-0.5 inline-block size-3 align-middle"
          />
        )}
        {reviewStatus === "needs-evidence" && (
          <FileSearchIcon
            aria-hidden="true"
            className="text-warning ms-0.5 inline-block size-3 align-middle"
          />
        )}
        {outOfDate && (
          <HistoryIcon
            aria-hidden="true"
            className="text-muted-foreground ms-0.5 inline-block size-3 align-middle"
          />
        )}
        {/* The verdict colour, the underline and each marker are visual only;
            a screen-reader user hears the verdict and markers here. */}
        <span className="sr-only">
          {t("avt.verification.claimAnnouncement", {
            state: t(STATE_META[state].chipKey),
            contested: String(contested),
            reviewStatus:
              reviewStatus === null
                ? "none"
                : REVIEW_STATUS_META[reviewStatus].selectKey,
          })}
          {qualifierAnnouncement !== null && ` ${qualifierAnnouncement}`}
          {outOfDate && ` ${t("common.outOfDate")}`}
        </span>
      </span>
    </ButtonTextRun>
  );
};
