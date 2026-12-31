import { useRef, useState } from "react";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { formatDecisionParagraphRange } from "@stll/api-contract/decision-paragraph-range";
import type { ReaderAnswerSpans } from "@stll/api-contract/reader-answers";
import type { DecisionDocumentState } from "@stll/decision-reader/decision-body-state.logic";
import { prepareDecisionProvisionCards } from "@stll/decision-reader/decision-text";
import type {
  AiHeadnotePlacement,
  DecisionProvisionCard,
} from "@stll/decision-reader/decision-text";
import { decisionCaseName } from "@stll/decision-reader/decision-text.logic";
import { DECISION_TITLE_SEPARATOR } from "@stll/decision-reader/decision-title";
import {
  flashReaderBlock,
  READER_BREADCRUMB_CLEARANCE,
} from "@stll/decision-reader/reader-landing";
import { decisionReaderTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import {
  readerSelectionMatches,
  visibleDecisionBlocks,
  visibleDecisionParts,
  visibleReaderAnchorPiecesOf,
} from "@stll/legal-ast/case-law-reader";
import {
  type DocumentAst,
  documentParts,
  parseDocumentAst,
} from "@stll/legal-ast/document-ast";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { useObservedValue } from "@stll/ui/effects-dom";
import { ScrollTextIcon, SparklesIcon, UserRoundIcon } from "@stll/ui/icons";
import { InspectorRailIconButton } from "@stll/ui/inspector";
import { Loader } from "@stll/ui/loader";
import { MatterIcon } from "@stll/ui/matter-icon";
import { Separator } from "@stll/ui/separator";
import { Skeleton } from "@stll/ui/skeleton";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { activeLegalFromReaderTarget } from "@/components/ai-suggestions/active-legal-document";
import type { DecisionReaderAIGate } from "@/components/authenticated-decision-tools";
import {
  createCaseDecisionViewTab,
  navigateToCaseDecisionMain,
} from "@/components/inspector/case-decision-view";
import { AnnotationToolbar } from "@/components/legal-reader/annotations/annotation-toolbar";
import { GuestAnnotationPrompt } from "@/components/legal-reader/annotations/guest-annotation-prompt";
import { OrphanedAnnotationsNotice } from "@/components/legal-reader/annotations/orphaned-annotations-notice";
import { courtParagraphNumbersByAnchor } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { DocumentRestStatus } from "@/components/legal-reader/document-rest-status";
import type { DocumentRest } from "@/components/legal-reader/document-rest-status";
import { HeaderCurrentSection } from "@/components/legal-reader/header-current-section";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { ReaderScrollViewport } from "@/components/legal-reader/legal-reader-controls.pending";
import { MarginNotes } from "@/components/legal-reader/margin-notes";
import type {
  AnalysisMarginItem,
  AnswerMarginItem,
  ProvisionMarginItem,
} from "@/components/legal-reader/margin-notes";
import { ReadingPositionHold } from "@/components/legal-reader/reader-position";
import {
  ReaderSectionProvider,
  ReaderSectionRail,
} from "@/components/legal-reader/reader-section-provider";
import { showReaderBlock } from "@/components/legal-reader/show-reader-block";
import { useReaderElement } from "@/components/legal-reader/use-reader-element";
import { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import { WebDecisionReader as DecisionText } from "@/components/legal-reader/web-decision-reader";
import { WebReaderProvider } from "@/components/legal-reader/web-reader-provider";
import Tooltip from "@/components/tooltip";
import { hasIncomingCitations } from "@/features/case-law/citation-treatment";
import {
  AiHeadnotes,
  hasAiHeadnotes,
} from "@/features/case-law/components/case-viewer/analysis/ai-headnotes";
import { AnalysisErrorNotice } from "@/features/case-law/components/case-viewer/analysis/analysis-error-notice";
import { AnalysisLayers } from "@/features/case-law/components/case-viewer/analysis/analysis-layers";
import { CurrentSection } from "@/features/case-law/components/case-viewer/analysis/current-section";
import {
  EXAMPLE_NOTES,
  exampleNoteAnchors,
} from "@/features/case-law/components/case-viewer/analysis/example-notes.logic";
import {
  buildSectionMap,
  flattenAnalysisHeadings,
  getCategoryVar,
} from "@/features/case-law/components/case-viewer/analysis/types";
import { useLazyDecisionAnalysis } from "@/features/case-law/components/case-viewer/analysis/use-lazy-decision-analysis";
import { DECISION_AI_MODE } from "@/features/case-law/components/case-viewer/decision-ai-mode";
import type { ReaderMarksFilter } from "@/features/case-law/components/case-viewer/decision-annotation-surface.logic";
import { annotationsForMarksFilter } from "@/features/case-law/components/case-viewer/decision-annotation-surface.logic";
import { judgePortraitSrc } from "@/features/case-law/components/case-viewer/decision-judges";
import { useDecisionParagraphLanding } from "@/features/case-law/components/case-viewer/decision-paragraph-landing";
import {
  decisionParagraphLanding,
  fragmentBlockAnchor,
} from "@/features/case-law/components/case-viewer/decision-paragraph-landing.logic";
import {
  clickOpensVisitorOffer,
  NOTES_FILTER_SHOWS_AI,
  resolveVisitorOffer,
} from "@/features/case-law/components/case-viewer/decision-workspace.logic";
import type { NotesFilter } from "@/features/case-law/components/case-viewer/decision-workspace.logic";
import {
  DECISION_NOTES_COLUMN_CLASS_NAME,
  DECISION_NOTES_COLUMN_DEFAULT_WIDTH,
  DECISION_PAPER_CLASS_NAME,
  DECISION_READER_GRID_CLASS_NAME,
  DECISION_READER_GRID_TEMPLATE,
  DECISION_READER_LAYOUT_CLASS_NAME,
} from "@/features/case-law/components/case-viewer/decision-workspace.pending";
import {
  MarginCitationFilterBar,
  useMarginCitationFilter,
} from "@/features/case-law/components/case-viewer/margin-citation-filter";
import { READER_ASIDE_RESIZE_SLOT } from "@/features/case-law/components/case-viewer/reader-aside-slots";
import { UnavailableMarksNotice } from "@/features/case-law/components/case-viewer/unavailable-marks-notice";
import { useDecisionAnnotationSurface } from "@/features/case-law/components/case-viewer/use-decision-annotation-surface";
import { useDecisionCitationAnchors } from "@/features/case-law/components/case-viewer/use-decision-citation-anchors";
import { useDecisionProvisionAnchors } from "@/features/case-law/components/case-viewer/use-decision-provision-anchors";
import { useDecisionStatuteCitationAnchors } from "@/features/case-law/components/case-viewer/use-decision-statute-citation-anchors";
import { ReaderProvisionModeToggle } from "@/features/case-law/components/reader-provision-mode-toggle";
import { textNamesCourt } from "@/features/case-law/court-line.logic";
import { heldAnchorTarget } from "@/features/case-law/decision-anchor-resolution.logic";
import {
  decisionOutline,
  primaryDecisionOutline,
  withSeparateOpinion,
} from "@/features/case-law/decision-outline.logic";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import { decisionCitationSummaryOptions } from "@/features/case-law/queries/citations";
import { decisionOptions } from "@/features/case-law/queries/decisions";
import { useHeldDecisionAnchors } from "@/features/case-law/use-held-decision-anchors";
import { useHydrated } from "@/hooks/use-hydrated";
import { useOutlineRailLabels } from "@/hooks/use-outline-rail-labels";
import { useReaderProvisionMode } from "@/hooks/use-reader-provision-mode";
import { useFormatter } from "@/i18n/formatting-context";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { APIError, isCancellation } from "@/lib/errors/api";
import { detachedUserAction, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import type { SafeId } from "@/lib/safe-id";

import { useUnresolvedCitationTelemetry } from "./paragraph-citation-telemetry";
import {
  citedDecisionRead,
  readerCitationView,
  resolveReaderAnswerCitation,
} from "./reader-answer-citation.logic";
import {
  ReaderAnswerLanguagePicker,
  useExplainLanguageOptions,
} from "./reader-answer-language-picker";
import {
  attachReaderAnswerMarkers,
  jumpReaderAnswerCitation,
  jumpToReaderRange,
  openReaderAnswerFromMark,
  readerAnswerAnchors,
} from "./reader-answer-navigation";
import {
  ReaderAnswerFailure,
  readerAnswerFailureKind,
} from "./reader-answers.logic";
import type { ReaderAnswerFailureNotice } from "./reader-answers.logic";
import { READER_NOTES_TOOLBAR_CLASS } from "./reader-notes-toolbar";
import { useReaderAnswers } from "./use-reader-answers";

type DecisionWorkspaceDecision = Pick<
  PublicCaseLawDecision,
  | keyof DecisionDocumentState
  | "aiUse"
  | "caseNumber"
  | "appealReviews"
  | "caseNumberType"
  | "country"
  | "court"
  | "courtAbbreviation"
  | "courtTier"
  | "decisionDate"
  | "decisionType"
  | "documentAst"
  | "ecli"
  | "fulltext"
  | "id"
  | "judges"
  | "language"
  | "metadata"
  | "source"
  | "sourceAttributionUrl"
  | "bodySource"
  | "textFields"
  | "updatedAt"
> &
  Partial<
    Pick<
      PublicCaseLawDecision,
      "courtLegalSentences" | "languageAlternates" | "sourceAttribution"
    >
  >;

type DecisionWorkspaceBaseProps = {
  decision: DecisionWorkspaceDecision;
  decisionId: SafeId<"caseLawDecision">;
  /** The block the URL names, which the reader arrived at from a result row. */
  initialAnchorId?: string | undefined;
  /** A repeated citation is a fresh landing on the same passage. */
  landingSessionId?: string | undefined;
  /**
   * How the rest of the decision is coming in. While only its head is on
   * screen, a paragraph past the head is not missing: it has not arrived.
   */
  rest: DocumentRest;
};

/**
 * A reader without an account. The layer is named and offered where it would
 * be drawn instead of being hidden, and the account is asked for on the run.
 *
 * Nothing is read here: the public decision payload deliberately carries no
 * persisted analysis (`case-law-public-route-invariants.test.ts`, "public
 * decision payload does not expose persisted AI analysis"), and the endpoint
 * that would return one is behind `validateAuth`. So a decision that already
 * holds an analysis still shows the offer, and taking it up returns the
 * stored analysis through the authenticated read rather than running again.
 * Serving it to a visitor is a corpus-exposure decision for the API, not a
 * thing this component can decide.
 */
type GatedDecisionWorkspaceProps = DecisionWorkspaceBaseProps & {
  aiMode: typeof DECISION_AI_MODE.gated;
  /** Opens the account gate. */
  onRequestAnalysis: () => void;
};

/** A member whose session or AI gate (in the member chunk) is still loading. */
type PendingDecisionWorkspaceProps = DecisionWorkspaceBaseProps & {
  aiMode: typeof DECISION_AI_MODE.pending;
};

type EnabledDecisionWorkspaceProps = DecisionWorkspaceBaseProps & {
  aiMode: typeof DECISION_AI_MODE.enabled;
  ensureAIAvailable: DecisionReaderAIGate["ensureAIAvailable"];
};

export type DecisionWorkspaceProps =
  | EnabledDecisionWorkspaceProps
  | GatedDecisionWorkspaceProps
  | PendingDecisionWorkspaceProps;

/** What the margin's source filter means for the reader's own marks. */
/** A decision without a parsed body has no blocks to range over. */
const NO_BLOCKS: DocumentAst["blocks"] = [];

/** What a landing settled on, for keying it: its block, or its state. */
const landingTargetKey = (
  landing: ReturnType<typeof decisionParagraphLanding>,
): string =>
  landing.type === "anchor" && landing.anchorId !== undefined
    ? landing.anchorId
    : landing.type;

type WorkspaceHeldAnchorsOptions = {
  decisionId: string;
  fragment: string | undefined;
  answerParagraphIds: readonly string[];
  /** False while only the decision's head is on screen. */
  wholeShown: boolean;
  ast: DocumentAst | null;
};

/**
 * Anchors this reader holds from before the document's last reparse: the
 * fragment it was opened at and the paragraphs its reader answers were made
 * on, each resolved against the blocks shown now.
 */
const useWorkspaceHeldAnchors = ({
  decisionId,
  fragment,
  answerParagraphIds,
  ast,
  wholeShown,
}: WorkspaceHeldAnchorsOptions) => {
  const fragmentAnchorId = fragmentBlockAnchor(fragment);
  const { primary, editions } = documentParts(ast ?? { blocks: NO_BLOCKS });
  const resolve = useHeldDecisionAnchors({
    decisionId,
    anchors: [
      ...(fragmentAnchorId === undefined ? [] : [fragmentAnchorId]),
      // A paragraph past the head has not moved: it has not arrived yet.
      ...(wholeShown ? answerParagraphIds : []),
    ],
    currentAnchors: new Set([
      ...primary.map(({ anchorId }) => anchorId),
      ...editions.flatMap(({ blocks }) =>
        blocks.map(({ anchorId }) => anchorId),
      ),
    ]),
  });
  return {
    resolve,
    fragmentAnchor:
      fragmentAnchorId === undefined ? undefined : resolve(fragmentAnchorId),
    // A paragraph a reparse moved sits under its new anchor; one it dropped
    // keeps its id, and the answer's mark still finds its words by quote.
    answerStartAnchor: (paragraphId: string) =>
      heldAnchorTarget(resolve(paragraphId)) ?? paragraphId,
  };
};

/**
 * The paragraphs of this decision its answers cite, checked against the text
 * once the whole decision is on screen: a paragraph past its head is not
 * missing, it has not arrived.
 */
const ownCitationRanges = ({
  answerCitations,
  decisionId,
  wholeShown,
}: {
  answerCitations: readonly { decisionId: string; paragraphId: string }[];
  decisionId: string;
  wholeShown: boolean;
}) =>
  wholeShown
    ? answerCitations
        .filter((citation) => citation.decisionId === decisionId)
        .map(({ paragraphId }) => ({
          startAnchorId: paragraphId,
          endAnchorId: paragraphId,
        }))
    : [];

/**
 * Marks whose words the text does not hold. A mark past the head of a
 * decision has not lost its words: they have not arrived yet.
 */
const shownOrphans = <TOrphan,>(
  orphaned: readonly TOrphan[],
  wholeShown: boolean,
): readonly TOrphan[] => (wholeShown ? orphaned : []);

/**
 * The AST a landing is keyed on. A new AST is a new landing, except the rest
 * of a decision arriving below the head the landing was made on: that is the
 * same document, so the landing stays made rather than pulling a reader who
 * has moved on back to it.
 */
const useLandingDocumentAst = ({
  documentAst,
  landingRoute,
  wholeShown,
}: {
  documentAst: unknown;
  landingRoute: string;
  wholeShown: boolean;
}) => {
  const [route, setRoute] = useState(landingRoute);
  const [shownAst, setShownAst] = useState(documentAst);
  const [shownWhole, setShownWhole] = useState(wholeShown);
  const [landingAst, setLandingAst] = useState(documentAst);
  if (route !== landingRoute) {
    setRoute(landingRoute);
    setLandingAst(documentAst);
  }
  if (shownAst !== documentAst) {
    setShownAst(documentAst);
    setShownWhole(wholeShown);
    const restArrived = !shownWhole && wholeShown;
    if (!restArrived || route !== landingRoute) {
      setLandingAst(documentAst);
    }
  }
  return landingAst;
};

const MARKS_FOR_NOTES_FILTER = {
  ai: "none",
  all: "all",
  mine: "mine",
} as const satisfies Record<NotesFilter, ReaderMarksFilter>;

const NotesFilterAllIcon = ({ className }: { className?: string }) => (
  <MatterIcon className={className} variant="all" />
);

type ReaderPanelToggleProps = {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  onPress: () => void;
  pressed: boolean;
};

/** One toggle of the margin's floating display panel. */
const ReaderPanelToggle = ({
  icon: Icon,
  label,
  onPress,
  pressed,
}: ReaderPanelToggleProps) => {
  const t = useTranslations();
  return (
    <Tooltip
      content={t("caseLaw.notesFilter.toggleState", {
        label,
        state: pressed ? "on" : "off",
      })}
      render={
        <InspectorRailIconButton
          aria-label={label}
          aria-pressed={pressed}
          className={cn("rounded-none", pressed && "bg-muted text-foreground")}
          onClick={onPress}
        />
      }
    >
      <Icon className="size-4" />
    </Tooltip>
  );
};

/**
 * Counts the members a mounted reader has been handed on from. A session that
 * answers after the text is on screen says who has been reading all along, so
 * the reader stays; only a member leaving (a sign-out, another organization)
 * starts a clean one.
 */
const useReaderTenure = () => {
  const user = useMaybeAuthenticatedUser();
  const member =
    user === null ? null : `${user.activeOrganizationId}:${user.id}`;
  const [prevMember, setPrevMember] = useState(member);
  const [tenure, setTenure] = useState(0);
  if (prevMember !== member) {
    setPrevMember(member);
    if (prevMember !== null) {
      setTenure(tenure + 1);
    }
  }
  return tenure;
};

export const DecisionWorkspace = (props: DecisionWorkspaceProps) => {
  const tenure = useReaderTenure();
  return (
    <WebReaderProvider>
      <DecisionWorkspaceContent
        {...props}
        key={`${tenure}:${props.decisionId}`}
      />
    </WebReaderProvider>
  );
};

type ParagraphLanding = ReturnType<typeof decisionParagraphLanding>;

export const ReaderStatusNotices = ({
  answerFailures,
  foreignDecisionError,
  isCreatingAnswer,
  paragraphLanding,
}: {
  answerFailures: readonly ReaderAnswerFailureNotice[];
  foreignDecisionError: unknown;
  isCreatingAnswer: boolean;
  paragraphLanding: ParagraphLanding;
}) => {
  const t = useTranslations();
  const reported = useRef(new Set<unknown>());
  useExternalSyncEffect(() => {
    for (const notice of answerFailures) {
      const identity =
        notice.type === "message" ? notice.messageId : notice.error;
      if (reported.current.has(identity)) {
        continue;
      }
      reported.current.add(identity);
      const { error } = notice;
      if (APIError.is(error) && error.status >= 400 && error.status < 500) {
        notifyUserError(error, t("errors.actionFailed"));
        continue;
      }
      const kind = readerAnswerFailureKind(error);
      let fallback = t("readerAnswers.modelError");
      if (kind === "budget") {
        fallback = t("readerAnswers.budgetError");
      } else if (kind === "network") {
        fallback = t("readerAnswers.networkError");
      } else if (kind === "timeout") {
        fallback = t("readerAnswers.timeoutError");
      }
      notifyUserError(
        kind === "network" && isCancellation(error)
          ? new ReaderAnswerFailure({
              kind: "request",
              message: "Reader answer request failed",
              cause: error,
            })
          : error,
        fallback,
      );
    }
    if (
      foreignDecisionError !== null &&
      foreignDecisionError !== undefined &&
      !reported.current.has(foreignDecisionError)
    ) {
      reported.current.add(foreignDecisionError);
      notifyUserError(foreignDecisionError, t("errors.actionFailed"));
    }
  }, [answerFailures, foreignDecisionError, t]);
  return (
    <>
      {isCreatingAnswer && (
        <p role="status" className="text-muted-foreground px-4 py-2 text-sm">
          {t("readerAnswers.loading")}
        </p>
      )}
      {(paragraphLanding.type === "range" ||
        paragraphLanding.type === "not-found") && (
        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={cn(
            paragraphLanding.type === "range"
              ? "sr-only"
              : "bg-muted text-muted-foreground px-4 py-2 text-sm",
          )}
        >
          {t(
            paragraphLanding.type === "range"
              ? "caseLaw.paragraphRangeSelected"
              : "caseLaw.paragraphRangeNotFound",
            {
              range: formatDecisionParagraphRange(paragraphLanding.range),
              count:
                paragraphLanding.range.to - paragraphLanding.range.from + 1,
            },
          )}
        </p>
      )}
      {paragraphLanding.type === "anchor-gone" && (
        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="bg-muted text-muted-foreground px-4 py-2 text-sm"
        >
          {t("caseLaw.linkedPassageGone")}
        </p>
      )}
    </>
  );
};

const decisionAnalysisView = (
  analysisState: ReturnType<typeof useLazyDecisionAnalysis>["state"],
) => {
  const hasAnalysis =
    analysisState.status === "done" ||
    (analysisState.status === "generating" && analysisState.tree.length > 0);
  // Streamed sections render as they arrive; the loader marks the remainder.
  const isAnalyzing = analysisState.status === "generating";
  const analysisTree = (() => {
    if (analysisState.status === "done") {
      return analysisState.analysis.tree;
    }
    if (analysisState.status === "generating") {
      return analysisState.tree;
    }
    return [];
  })();

  // The written layers come whole with the finished analysis; a run still
  // in flight streams only its tree, so there is nothing to show yet.
  const completeAnalysis =
    analysisState.status === "done" ? analysisState.analysis : null;

  return { hasAnalysis, isAnalyzing, analysisTree, completeAnalysis };
};

/** The cited-provision cards as margin notes, when the margin shows them. */
const provisionMarginItems = (
  shown: boolean,
  cards: readonly DecisionProvisionCard[],
): ProvisionMarginItem[] =>
  shown
    ? cards.map(({ citations, id, startAnchorId }): ProvisionMarginItem => ({
        citations,
        id: `provision:${id}`,
        kind: "provision",
        startAnchorId,
      }))
    : [];

type AnswerLanguageBlockerOptions = {
  mode: DecisionWorkspaceProps["aiMode"];
  savingLanguage: boolean;
  busy: boolean;
};

const answerLanguageBlockerKey = ({
  mode,
  savingLanguage,
  busy,
}: AnswerLanguageBlockerOptions) => {
  if (mode === DECISION_AI_MODE.pending) {
    return "common.loading";
  }
  if (mode === DECISION_AI_MODE.gated) {
    return "chat.toolCall.signInToContinue";
  }
  if (savingLanguage) {
    return "common.saving";
  }
  return busy ? "readerAnswers.waitForCurrentAction" : undefined;
};

const DecisionWorkspaceContent = (props: DecisionWorkspaceProps) => {
  const { decision, decisionId, initialAnchorId, landingSessionId } = props;
  // Paragraphs past a head are resolved and checked once the whole
  // decision is on screen, never against the head alone.
  const wholeShown = props.rest.type === "complete";
  // Only an arrived gate may run AI; the runs below know no third state.
  const generationMode =
    props.aiMode === DECISION_AI_MODE.enabled
      ? DECISION_AI_MODE.enabled
      : DECISION_AI_MODE.gated;
  // The citation strip's own summary, already cached for this decision: a
  // later-treatment note is drawn only once it shows a later citing decision.
  // The strip reports a failed read; here it only keeps the note hidden.
  const citationSummary = queryView(
    useQuery(decisionCitationSummaryOptions(decisionId)),
  );
  const citedLater =
    citationSummary.type === "items" &&
    hasIncomingCitations(citationSummary.items);
  const t = useTranslations();
  const format = useFormatter();
  const outlineLabels = useOutlineRailLabels();
  const ast = parseDocumentAst(decision.documentAst);
  const visible = visibleDecisionParts(ast);
  const { primary, visibleBlocks: marginBlocks } = visible;
  const citationView = readerCitationView(visible);
  // The case's citable name, for the legal copy modes.
  const caseName = decisionCaseName({
    ast,
    caseNumber: decision.caseNumber,
  });
  const annotationTarget = {
    type: "decision",
    caseNumber: decision.caseNumber,
    caseNumberType: decision.caseNumberType,
    country: decision.country,
    court: decision.court,
    decisionDate: decision.decisionDate,
    decisionType: decision.decisionType ?? null,
    ecli: decision.ecli ?? null,
    id: decisionId,
    name: caseName,
    paragraphNumberByAnchorId: courtParagraphNumbersByAnchor(marginBlocks),
  } as const satisfies ReaderAnnotationTarget;
  const { element: contentElement, attach: attachContent } =
    useReaderElement<HTMLElement>();
  const {
    readerRef: mainRef,
    element: viewportElement,
    attach: attachViewport,
  } = useReaderElement<HTMLDivElement>();
  const provisions = useReaderProvisionMode(mainRef);
  const [notesFilter, setNotesFilter] = useState<NotesFilter>("all");
  const showAiNotes = NOTES_FILTER_SHOWS_AI[notesFilter];
  const annotations = useDecisionAnnotationSurface({
    marks: MARKS_FOR_NOTES_FILTER[notesFilter],
    scrollContainerRef: mainRef,
    target: annotationTarget,
    text: decisionReaderTextPieces(decision),
  });
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const answers = useReaderAnswers({
    decisionId,
    generationMode,
    documentLanguage: decision.language,
  });
  const explainLanguageOptions = useExplainLanguageOptions({
    documentLanguage: decision.language,
    value: answers.languagePreference,
    disabled: answers.isLanguagePending,
    onChange: (language) =>
      detachedUserAction(answers.setAnswerLanguage(language), {
        context: "reader-answer.explain",
        failureMessage: t("errors.actionFailed"),
      }),
  });
  const visibleAnswers = annotationsForMarksFilter(
    answers.answers,
    MARKS_FOR_NOTES_FILTER[notesFilter],
  );
  const heldAnchors = useWorkspaceHeldAnchors({
    decisionId,
    fragment: initialAnchorId,
    answerParagraphIds: visibleAnswers.map(
      (answer) => answer.anchor.spans[0].paragraphId,
    ),
    wholeShown,
    ast,
  });
  // Answers sit in the notes column while it has room, and inline once the
  // layout collapses it to nothing.
  const answerPlacement = useObservedValue<HTMLDivElement, "gutter" | "inline">(
    viewportElement,
    (viewport, emit) => {
      const aside = viewport.querySelector<HTMLElement>(
        "[data-reader-notes-column]",
      );
      if (!aside) {
        return () => undefined;
      }
      const measure = () =>
        emit(aside.getBoundingClientRect().width > 0 ? "gutter" : "inline");
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(aside);
      return () => observer.disconnect();
    },
    [],
    "gutter",
  );
  const openAnswer = useLatestCallback((id: string) => {
    annotations.clearActive();
    answers.activateAnswer(id);
  });
  const activateMark = (id: string | null) => {
    if (
      openReaderAnswerFromMark({
        id,
        answers: answers.answers,
        onOpen: openAnswer,
      })
    ) {
      return;
    }
    annotations.setActiveAnnotationId(id);
  };
  useExternalSyncEffect(() => {
    const root = viewportElement;
    if (root === null) {
      return undefined;
    }
    return attachReaderAnswerMarkers({
      root,
      answers: visibleAnswers,
      label: t("readerAnswers.expand"),
      onOpen: openAnswer,
    });
  }, [viewportElement, visibleAnswers, openAnswer, t]);
  const answerCitations = visibleAnswers.flatMap((answer) =>
    answer.messages.flatMap((message) => message.citations),
  );
  // These observers only watch the cache. A cited decision is fetched by the
  // chip that shows it, and chips render only in an expanded card, which
  // minimises once scrolled away: one read per distinct decision cited by the
  // cards on screen, never one for every answer the filter keeps. The open
  // action reads the same cache entries.
  const foreignDecisionIds = [
    ...new Set(answerCitations.map((citation) => citation.decisionId)),
  ].filter((id) => id !== decisionId);
  const foreignDecisions = useQueries({
    queries: foreignDecisionIds.map((id) => ({
      ...decisionOptions(id),
      enabled: false,
    })),
  });
  const foreignDecisionError = foreignDecisions.find(
    (query) => query.error !== null,
  )?.error;
  const citedDecisionReads = new Map(
    foreignDecisionIds.map((id, index) => {
      const query = foreignDecisions.at(index);
      return [
        id,
        query === undefined
          ? panic("Every cited decision must have a read")
          : citedDecisionRead(queryView(query)),
      ] as const;
    }),
  );
  useUnresolvedCitationTelemetry({
    blocksForAnchor: citationView.blocksForAnchor,
    ranges: ownCitationRanges({ answerCitations, decisionId, wholeShown }),
    source: decisionId,
  });
  const answerNotes: AnswerMarginItem[] = visibleAnswers.map((answer) => {
    const busy = answers.busyAnswerIds.has(answer.id);
    const languageBlockerKey = answerLanguageBlockerKey({
      mode: props.aiMode,
      savingLanguage: answers.isSavingLanguage,
      busy,
    });
    return {
      kind: "answer",
      id: answer.id,
      startAnchorId: heldAnchors.answerStartAnchor(
        answer.anchor.spans[0].paragraphId,
      ),
      answer,
      languagePicker: answer.mine ? (
        <ReaderAnswerLanguagePicker
          documentLanguage={decision.language}
          value={answers.languagePreference}
          disabled={languageBlockerKey !== undefined}
          disabledReason={
            languageBlockerKey === undefined ? undefined : t(languageBlockerKey)
          }
          onChange={(language) =>
            detachedUserAction(answers.setAnswerLanguage(language, answer.id), {
              context: "reader-answer.regenerate",
              failureMessage: t("errors.actionFailed"),
            })
          }
        />
      ) : undefined,
      generationMode,
      active: answers.activeAnswerId === answer.id,
      openRevision: answers.openRevision,
      busy:
        busy ||
        answer.messages.some((message) => message.status === "streaming"),
      onOpen: () => openAnswer(answer.id),
      onFollowUp: (question) =>
        detached(
          answers.followUp(answer.id, question),
          "reader-answer.follow-up",
        ),
      onRegenerate: () =>
        detached(answers.regenerate(answer.id), "reader-answer.regenerate"),
      onDelete: async () => await answers.remove(answer.id),
      onVisibility: (visibility) =>
        detached(
          answers.setVisibility(answer.id, visibility),
          "reader-answer.visibility",
        ),
      citationTarget: (citation) =>
        resolveReaderAnswerCitation({
          citation,
          decisionId,
          view: citationView,
          formatNumber: format.number,
          readCitedDecision: (id) =>
            citedDecisionReads.get(id) ??
            panic("Every cited decision must have a read"),
        }),
      language: decision.language,
      paragraphNumbers: annotationTarget.paragraphNumberByAnchorId,
      onCitation: (citation) =>
        detachedUserAction(
          jumpReaderAnswerCitation({
            citation,
            decisionId,
            root: mainRef.current,
            openDecision: async (id, paragraphId) => {
              const cited = await queryClient.query({
                ...decisionOptions(id),
                staleTime: "static",
              });
              const tab = createCaseDecisionViewTab({
                ...cited,
                decisionId: id,
                anchorId: paragraphId,
              });
              await navigateToCaseDecisionMain(navigate, tab.payload);
            },
          }),
          {
            context: "reader-answer.citation",
            failureMessage: t("errors.actionFailed"),
          },
        ),
    };
  });
  // A selection over any number of paragraphs is explained as a whole. The
  // server checks it against the same visible pieces, so Explain is offered
  // exactly where the server accepts it.
  const explainableSpans = (
    spans: readonly SelectionAnchor[],
  ): ReaderAnswerSpans | undefined => {
    const [first, ...rest] = spans.map((span) => ({
      paragraphId: span.blockAnchorId,
      quote: span.quote,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    }));
    return first !== undefined &&
      readerSelectionMatches(
        visibleReaderAnchorPiecesOf(ast),
        spans.map((span) => ({ ...span, anchorId: span.blockAnchorId })),
      )
      ? [first, ...rest]
      : undefined;
  };
  const explain = async (spans: readonly SelectionAnchor[]) => {
    const selection = explainableSpans(spans);
    if (
      answers.isSavingLanguage ||
      selection === undefined ||
      props.aiMode !== "enabled" ||
      !(await props.ensureAIAvailable("chat.send"))
    ) {
      return;
    }
    setNotesFilter("all");
    await answers.createExplain({ spans: selection });
  };
  // Only an account may start a run, so only this branch polls. Everything
  // below reads `analysisState` alone: a gated reader never starts a run, so
  // its state stays `idle` (the offer rather than an empty analysis column)
  // unless this session already fetched the finished analysis.
  const ensureAIAvailable =
    props.aiMode === "enabled" ? props.ensureAIAvailable : null;

  const [panelWidth, setPanelWidth] = useState(
    DECISION_NOTES_COLUMN_DEFAULT_WIDTH,
  );
  // The same per-browser size the inspector's readers step, so a size chosen
  // in either place holds in both.
  const textScale = useWebReaderTextScale();
  const isDragging = useRef(false);
  // The text links every cited decision the first outgoing page resolves;
  // the panel below pages further, the links stop at what is already read.
  const { citationAnchors, unresolvedCitationAnchors } =
    useDecisionCitationAnchors(decisionId);
  const {
    anchors: provisionAnchors,
    externalAnchors: externalProvisionAnchors,
  } = useDecisionProvisionAnchors({
    court: decision.court,
    caseNumber: decision.caseNumber,
    surface: "full-reader",
    blocks: visibleDecisionBlocks(ast, decision.fulltext),
    country: decision.country,
    decisionId,
    decisionDate: decision.decisionDate,
  });
  const statuteCitationAnchors = useDecisionStatuteCitationAnchors(
    visibleDecisionBlocks(ast, decision.fulltext),
    decision.decisionDate,
  );

  const { state: analysisState, generate: generateDecisionAnalysis } =
    useLazyDecisionAnalysis({
      decisionId,
      decisionUpdatedAt: decision.updatedAt,
      documentReady: ast !== null,
      textAllowsDerivedAi: decision.aiUse.text,
      mode: generationMode,
    });
  const generate = async () => {
    if (!ensureAIAvailable) {
      return;
    }

    const available = await ensureAIAvailable("case-law.analysis");
    if (!available) {
      return;
    }

    generateDecisionAnalysis();
  };

  const {
    hasAnalysis,
    isAnalyzing,
    analysisTree: tree,
    completeAnalysis,
  } = decisionAnalysisView(analysisState);
  const { primary: outlineBlocks, tree: analysisTree } = primaryDecisionOutline(
    ast,
    tree,
  );

  // The passage the reader was sent to, marked for as long as they are on it.
  // A jump anywhere else in the document is them leaving it, so the marker
  // goes. A new decision starts the question over, and so does a new fragment
  // on the same one: stepping back to `#p-1` from `#p-2` keeps this component
  // mounted, so the decision alone cannot tell the two landings apart.
  // The resolved target is part of the key: a fragment whose redirect read
  // answers after the first render lands then, once.
  const paragraphLanding = decisionParagraphLanding(
    ast,
    initialAnchorId,
    heldAnchors.resolve,
  );
  const resolvedLandingAnchorId =
    paragraphLanding.type === "anchor" ? paragraphLanding.anchorId : undefined;
  const landingRoute = `${decisionId}#${initialAnchorId ?? ""}#${landingSessionId ?? ""}#${landingTargetKey(paragraphLanding)}`;
  const hydrated = useHydrated();
  const [landingAnchorId, setLandingAnchorId] = useState(
    resolvedLandingAnchorId,
  );
  const [landingFor, setLandingFor] = useState(landingRoute);
  if (landingFor !== landingRoute) {
    setLandingFor(landingRoute);
    setLandingAnchorId(resolvedLandingAnchorId);
  }

  useDecisionParagraphLanding({
    containerRef: mainRef,
    documentAst: useLandingDocumentAst({
      documentAst: decision.documentAst,
      landingRoute,
      wholeShown,
    }),
    fragment: initialAnchorId,
    fragmentAnchor: heldAnchors.fragmentAnchor,
    sessionId: landingSessionId,
  });

  const showsMarginProvisions =
    provisions.expandProvisions && answerPlacement === "gutter";
  const marginCitations = useMarginCitationFilter({
    blocks: marginBlocks,
    cards: prepareDecisionProvisionCards({
      blocks: marginBlocks,
      provisionAnchors,
    }),
    landingKey: landingRoute,
    landingParagraphId: resolvedLandingAnchorId,
  });

  const jumpToAnchor = (anchorId: string, endAnchorId = anchorId) => {
    setLandingAnchorId(undefined);
    jumpToReaderRange({
      container: mainRef.current,
      citationView,
      anchorId,
      endAnchorId,
    });
  };

  // The decision's text decides whether the model's sentence leads or folds
  // under the court's own; the workspace only says what the model wrote.
  const renderAiHeadnotes =
    completeAnalysis !== null && showAiNotes && hasAiHeadnotes(completeAnalysis)
      ? (placement: AiHeadnotePlacement) => (
          <AiHeadnotes
            analysis={completeAnalysis}
            blocks={outlineBlocks}
            language={decision.language}
            onAnchorClick={jumpToAnchor}
            placement={placement}
          />
        )
      : undefined;

  const sectionMap = (() => {
    if (analysisTree.length === 0 || !ast) {
      return undefined;
    }
    const anchorIds = outlineBlocks.map((b) => b.anchorId);
    return buildSectionMap(analysisTree, anchorIds);
  })();

  const flatAnalysisHeadings = flattenAnalysisHeadings(analysisTree);

  // Who wrote separately is the court's, not a note, so their entry stays
  // whatever the notes filter shows.
  const railOutline = withSeparateOpinion({
    blocks: primary,
    formatPortraitCredit: (source) =>
      t("caseLaw.viewer.portraitCredit", { source }),
    judges: decision.judges,
    opinionLabel: t("caseLaw.viewer.judgeRole.dissenting"),
    outline: decisionOutline({
      ai: { label: t("caseLaw.notesFilter.ai") },
      blocks: primary,
      tree: showAiNotes && hasAnalysis ? analysisTree : [],
    }),
    portraitSrc: judgePortraitSrc,
  });

  const marginItems = flatAnalysisHeadings.flatMap((heading) => {
    const items: AnalysisMarginItem[] = [];
    const first = heading.annotations.at(0);

    items.push({
      kind: "card",
      id: heading.id,
      heading: heading.label,
      ai: { label: t("caseLaw.notesFilter.ai") },
      text: first?.summary ?? "",
      accentVar: getCategoryVar(heading.category),
      depth: heading.depth,
      startAnchorId: first?.startAnchorId ?? heading.startAnchorId,
    });

    for (const annotation of heading.annotations.slice(first ? 1 : 0)) {
      items.push({
        kind: "annotation",
        id: annotation.id,
        text: annotation.summary,
        accentVar: getCategoryVar(heading.category),
        depth: heading.depth + 1,
        startAnchorId: annotation.startAnchorId,
      });
    }

    return items;
  });

  const visitorOffer = resolveVisitorOffer({
    analysisStatus: analysisState.status,
    notesFilter,
    onRequest: props.aiMode === "gated" ? props.onRequestAnalysis : undefined,
  });

  // A visitor sees the shape the notes would take, where they would sit,
  // until there is an analysis to show instead.
  const exampleMarginItems: AnalysisMarginItem[] =
    visitorOffer !== undefined
      ? exampleNoteAnchors({
          anchorIds: visibleDecisionBlocks(ast).map((block) => block.anchorId),
          seed: decisionId,
        }).flatMap((startAnchorId, index) => {
          const note = EXAMPLE_NOTES.at(index);
          return note === undefined
            ? []
            : [
                {
                  kind: "example",
                  id: `example:${note.category}`,
                  heading: t(`caseLaw.analysis.categories.${note.category}`),
                  accentVar: getCategoryVar(note.category),
                  depth: 0,
                  lines: note.lines,
                  startAnchorId,
                },
              ];
        })
      : [];

  const visibleMarginItems = [
    ...(answerPlacement === "gutter" ? answerNotes : []),
    ...(hasAnalysis && showAiNotes ? marginItems : []),
    ...provisionMarginItems(
      showsMarginProvisions,
      marginCitations.visibleCards,
    ),
    ...exampleMarginItems,
    ...annotations.notes,
  ];

  const notesFilterOptions = [
    { icon: NotesFilterAllIcon, label: t("common.all"), value: "all" },
    { icon: SparklesIcon, label: t("caseLaw.notesFilter.ai"), value: "ai" },
    {
      icon: UserRoundIcon,
      label: t("inbox.filter.mine"),
      value: "mine",
    },
  ] as const satisfies readonly {
    icon: React.ComponentType<{ className?: string }>;
    label: string;
    value: NotesFilter;
  }[];

  return (
    <ReaderSectionProvider
      content={contentElement}
      outline={railOutline}
      viewport={viewportElement}
    >
      {/* A member's reader is gated until its AI gate arrives, then enabled
        on the same mounted reader; the mode names which one it is now. */}
      <div
        className="flex h-full flex-col overflow-hidden"
        data-ai-mode={props.aiMode}
      >
        {/* The margin's panel holds the toggle. Below `lg` neither is drawn
          and the provisions open under their paragraphs, so the header holds
          it, as the inspector's pane does. */}
        {answerPlacement === "inline" && (
          <>
            <ChromeHeaderActions>
              <ReaderProvisionModeToggle mode={provisions} size="page" />
            </ChromeHeaderActions>
            <HeaderCurrentSection />
          </>
        )}
        <GuestAnnotationPrompt count={annotations.guestCount} />
        <UnavailableMarksNotice marks={annotations.unavailable} />
        <OrphanedAnnotationsNotice
          removal={{ type: "undoable", run: annotations.removeOrphaned }}
          orphaned={shownOrphans(annotations.orphaned, wholeShown)}
        />
        <h1 className="sr-only" data-slot="decision-title">
          {/* The top row drops the court when it is narrow; the title never. */}
          <BidiText as="span">{decision.caseNumber}</BidiText>{" "}
          {DECISION_TITLE_SEPARATOR}{" "}
          <BidiText as="span">{decision.court}</BidiText>
        </h1>
        {/* At `lg` the notes column stands at the text's inline start, so the
          layout's margin is that column's width and the docked composer
          starts past it; below `lg` the grid is one column
          and the margin is zero. */}
        <div
          className={DECISION_READER_LAYOUT_CLASS_NAME}
          style={{ "--reader-aside-width": `${panelWidth}px` }}
        >
          <div className={READER_NOTES_TOOLBAR_CLASS}>
            {notesFilterOptions.map((option) => (
              <ReaderPanelToggle
                icon={option.icon}
                key={option.value}
                label={option.label}
                onPress={() => {
                  annotations.clearActive();
                  setNotesFilter(option.value);
                }}
                pressed={notesFilter === option.value}
              />
            ))}
            {/* The filter picks one source; the provisions show beside any. */}
            <Separator orientation="vertical" />
            <ReaderPanelToggle
              icon={ScrollTextIcon}
              label={t("caseLaw.viewer.provisionsCited")}
              onPress={provisions.toggle}
              pressed={provisions.expandProvisions}
            />
          </div>
          {/* The composer floats over the text here as it does in the inspector's
            reader, bound to the same decision and so to the same conversation.
            The annotation toolbar stays outside it: it belongs to the marks on
            the text, not to the chat. */}
          {/* The composer centres on the text column, not on the pane. */}
          <div className="h-full [--docked-composer-inset-start:var(--reader-margin-width)]">
            <LegalReaderAIChat
              activeLegal={activeLegalFromReaderTarget(annotationTarget)}
              aiMode={props.aiMode}
              className="h-full"
            >
              {/* The outline shares the composer's positioned host so it inherits
                the published block-end inset as the composer grows. */}
              {railOutline.items.length > 0 && (
                <ReaderSectionRail
                  ariaLabel={t("statutes.outline")}
                  items={[...railOutline.items]}
                  labels={outlineLabels}
                  // The first tick keeps to the line a jump lands on.
                  topOffset={READER_BREADCRUMB_CLEARANCE}
                  onJump={(id, container) => {
                    const anchorId = railOutline.anchorById.get(id);
                    if (anchorId === undefined) {
                      return;
                    }
                    setLandingAnchorId(undefined);
                    const el = container.querySelector<HTMLElement>(
                      `#${CSS.escape(anchorId)}`,
                    );
                    if (!el) {
                      return;
                    }
                    showReaderBlock(el, container);
                    flashReaderBlock(el);
                  }}
                  resolvePct={(id, container) => {
                    const anchorId = railOutline.anchorById.get(id);
                    if (anchorId === undefined || container.scrollHeight <= 0) {
                      return null;
                    }
                    const el = container.querySelector<HTMLElement>(
                      `#${CSS.escape(anchorId)}`,
                    );
                    if (!el) {
                      return null;
                    }
                    const top =
                      el.getBoundingClientRect().top -
                      container.getBoundingClientRect().top +
                      container.scrollTop;
                    return Math.min(
                      99,
                      Math.max(1, (top / container.scrollHeight) * 100),
                    );
                  }}
                  scrollContainerRef={mainRef}
                />
              )}
              {/* Before the text, so the place is measured and corrected in the
                commit that draws the model's headnotes above it. */}
              <ReadingPositionHold
                key={`reading-position:${decisionId}`}
                scrollerRef={mainRef}
                shown={renderAiHeadnotes !== undefined}
              />
              <ReaderScrollViewport ref={attachViewport}>
                <ReaderStatusNotices
                  answerFailures={answers.failureNotices}
                  foreignDecisionError={foreignDecisionError}
                  isCreatingAnswer={answers.isCreating}
                  paragraphLanding={paragraphLanding}
                />
                <div
                  className={DECISION_READER_GRID_CLASS_NAME}
                  {...textScale.rootProps}
                  style={{
                    ...textScale.rootProps.style,
                    gridTemplateColumns: DECISION_READER_GRID_TEMPLATE,
                  }}
                >
                  {/* Before a visitor has an account, the notes column is the
                    offer: a click on its surface or an example note asks for
                    the account. The reader's own comments stay usable. The
                    prompt's own button is the keyboard path to the same gate. */}
                  {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- pointer shortcut only; the sticky prompt's button is the keyboard path */}
                  <aside
                    data-reader-notes-column=""
                    className={cn(
                      DECISION_NOTES_COLUMN_CLASS_NAME,
                      // Notes arrive and move after the text is on screen. A
                      // browser that anchored the scroll position to one of
                      // them would scroll the text along with it.
                      "[overflow-anchor:none]",
                      visitorOffer !== undefined && "cursor-pointer",
                    )}
                    onClick={
                      visitorOffer === undefined
                        ? undefined
                        : (event) => {
                            if (clickOpensVisitorOffer(event.target)) {
                              visitorOffer();
                            }
                          }
                    }
                  >
                    {completeAnalysis !== null && showAiNotes && (
                      <AnalysisLayers
                        analysis={completeAnalysis}
                        citedLater={citedLater}
                      />
                    )}
                    {/* Named in the top row where this column has no room. */}
                    {answerPlacement === "gutter" &&
                      railOutline.items.length > 0 && <CurrentSection />}
                    {showAiNotes && isAnalyzing && (
                      <div className="px-2 pt-8">
                        <AnalysisLoader />
                      </div>
                    )}
                    {showAiNotes &&
                      props.aiMode === "gated" &&
                      analysisState.status === "idle" && (
                        <GatedAnalysisInvitation
                          onRequest={props.onRequestAnalysis}
                        />
                      )}
                    {showAiNotes && analysisState.status === "error" && (
                      <AnalysisErrorNotice
                        error={analysisState.error}
                        languageVersions={decision.languageAlternates}
                        sourceUrl={decision.sourceAttributionUrl}
                        onRetry={() => {
                          detached(generate(), "decision-workspace.generate");
                        }}
                      />
                    )}

                    {/* The notes are painted absolutely inside this region, so they
                    are measured against the space the layers above them leave
                    free instead of against the whole column. */}
                    <div className="relative flex-1">
                      {showsMarginProvisions && (
                        <MarginCitationFilterBar
                          count={marginCitations.visibleCards.length}
                          filter={marginCitations.filter}
                          onShowAll={marginCitations.showAll}
                          paragraphNumber={marginCitations.paragraphNumber}
                        />
                      )}
                      {visibleMarginItems.length > 0 && (
                        <MarginNotes
                          items={visibleMarginItems}
                          placement="gutter"
                          scrollContainerRef={mainRef}
                        />
                      )}
                    </div>

                    <div
                      className="group hover:bg-border/50 active:bg-border absolute inset-y-0 -end-px z-10 flex w-2 cursor-col-resize items-center justify-center"
                      data-slot={READER_ASIDE_RESIZE_SLOT}
                      onPointerDown={(event) => {
                        event.preventDefault();
                        isDragging.current = true;
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        if (!isDragging.current) {
                          return;
                        }

                        const aside = event.currentTarget.parentElement;
                        if (!aside) {
                          return;
                        }

                        // The handle is on the column's inline end, which is
                        // its left edge in a right-to-left layout.
                        const bounds = aside.getBoundingClientRect();
                        const newWidth =
                          getComputedStyle(aside).direction === "rtl"
                            ? bounds.right - event.clientX
                            : event.clientX - bounds.left;
                        setPanelWidth(Math.min(400, Math.max(120, newWidth)));
                      }}
                      onPointerUp={() => {
                        isDragging.current = false;
                      }}
                    >
                      <div className="flex flex-col gap-[3px] opacity-0 transition-opacity group-hover:opacity-40">
                        <div className="bg-foreground h-[3px] w-[3px] rounded-full" />
                        <div className="bg-foreground h-[3px] w-[3px] rounded-full" />
                        <div className="bg-foreground h-[3px] w-[3px] rounded-full" />
                      </div>
                    </div>
                  </aside>

                  {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a click in a paragraph focuses it for the margin; the keyboard path is the paragraph's permalink, whose Enter click bubbles here */}
                  <div
                    className={DECISION_PAPER_CLASS_NAME}
                    onClick={containedEventHandler((event) =>
                      marginCitations.focusParagraphAt(event.target),
                    )}
                    ref={attachContent}
                    data-slot="reader-document-column"
                  >
                    {/* Below lg the analysis column, and the offer in it, is
                      not drawn; a visitor still has to learn the layer
                      exists and that signing in opens it. */}
                    {showAiNotes &&
                      props.aiMode === "gated" &&
                      analysisState.status === "idle" && (
                        <NarrowGatedAnalysisInvitation
                          onRequest={props.onRequestAnalysis}
                        />
                      )}
                    {!textNamesCourt({
                      blocks: primary,
                      court: decision.court,
                      fulltext: decision.fulltext,
                    }) && (
                      // A narrow top row has no room for the court, and this
                      // text would never say whose decision it is.
                      <p
                        className="reader-chrome text-muted-foreground mb-3 ps-3.5 text-xs lg:hidden"
                        data-reader-chrome=""
                        data-slot="decision-court-line"
                      >
                        <BidiText>{decision.court}</BidiText>
                      </p>
                    )}
                    <DecisionText
                      surface="full-reader"
                      renderAiHeadnotes={renderAiHeadnotes}
                      annotationAnchors={[
                        ...annotations.anchors,
                        ...readerAnswerAnchors(
                          visibleAnswers,
                          t("readerAnswers.expand"),
                        ),
                      ]}
                      citationAnchors={citationAnchors}
                      unresolvedCitationAnchors={unresolvedCitationAnchors}
                      decision={decision}
                      decisionId={decisionId}
                      expandProvisions={
                        provisions.expandProvisions &&
                        answerPlacement === "inline"
                      }
                      // The server never sees the fragment that names it.
                      landingAnchorId={hydrated ? landingAnchorId : undefined}
                      onAnnotationActivate={activateMark}
                      notesByAnchorId={
                        answerPlacement === "inline"
                          ? new Map(
                              answerNotes.map((note) => [
                                note.startAnchorId,
                                <MarginNotes
                                  key={note.startAnchorId}
                                  items={answerNotes.filter(
                                    (item) =>
                                      item.startAnchorId === note.startAnchorId,
                                  )}
                                  placement="inline"
                                />,
                              ]),
                            )
                          : undefined
                      }
                      landingSessionId={landingSessionId}
                      provisionAnchors={provisionAnchors}
                      externalProvisionAnchors={externalProvisionAnchors}
                      sectionMap={showAiNotes ? sectionMap : undefined}
                      statuteCitationAnchors={statuteCitationAnchors}
                    />
                    <DocumentRestStatus
                      failedMessage={t("caseLaw.restFailed")}
                      loadingMessage={t("caseLaw.restLoading")}
                      rest={props.rest}
                    />
                  </div>
                </div>
              </ReaderScrollViewport>
            </LegalReaderAIChat>
          </div>
          <AnnotationToolbar
            activeAnnotation={annotations.activeAnnotation}
            activeSpans={annotations.activeSpans}
            controller={annotations.controller}
            mode={annotations.mode}
            onActivateAnnotation={activateMark}
            onClearActive={annotations.clearActive}
            onCompose={annotations.startComposing}
            onExplain={(spans) =>
              detached(explain(spans), "reader-answer.explain")
            }
            explainOptions={explainLanguageOptions}
            explainRefusal={(spans) => {
              if (props.aiMode !== DECISION_AI_MODE.enabled) {
                return t("common.loading");
              }
              if (answers.isSavingLanguage) {
                return t("common.saving");
              }
              if (explainableSpans(spans) === undefined) {
                return t("readerAnswers.selectionError");
              }
              return undefined;
            }}
            onSelectedSpansChange={marginCitations.selectSpans}
            scrollContainerRef={mainRef}
            target={annotationTarget}
          />
        </div>
      </div>
    </ReaderSectionProvider>
  );
};

const AnalysisLoader = () => {
  const t = useTranslations();

  return (
    <div className="flex flex-col gap-4 px-2 pt-4">
      <div className="flex items-center gap-2">
        <Loader label={t("caseLaw.analyzing")} size="sm" />
        <span className="text-foreground-strong-muted text-xs font-medium">
          {t("caseLaw.analyzing")}
        </span>
      </div>
      {[0.6, 0.8, 0.5, 0.7, 0.45, 0.65].map((width, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- static skeleton-loader placeholder widths, never reorders
        <div className="flex flex-col gap-1.5" key={index}>
          <Skeleton
            className="h-2.5"
            style={{
              width: `${width * 100}%`,
              animationDelay: `${index * 150}ms`,
            }}
          />
          {index % 2 === 0 && (
            <Skeleton
              className="ms-3 h-2"
              style={{
                width: `${width * 70}%`,
                animationDelay: `${index * 150 + 75}ms`,
              }}
            />
          )}
        </div>
      ))}
    </div>
  );
};

/**
 * The analysis column's offer, above the text where that column is not drawn.
 */
const NarrowGatedAnalysisInvitation = ({
  onRequest,
}: {
  onRequest: () => void;
}) => {
  const t = useTranslations();

  return (
    <div
      aria-label={t("caseLaw.notesFilter.ai")}
      className="reader-chrome mx-auto mb-6 flex max-w-(--reader-measure) flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2.5 lg:hidden"
      data-slot="gated-analysis-invitation-narrow"
      role="region"
    >
      <SparklesIcon
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0"
      />
      <p className="text-foreground-strong-muted min-w-0 flex-1 text-sm leading-snug">
        {t("caseLaw.analysis.invitation")}
      </p>
      <Button onClick={onRequest} size="sm" variant="muted">
        {t("session.signIn")}
      </Button>
    </div>
  );
};

/**
 * The analysis column's offer before a run. A visitor also sees example
 * notes in the margin beside the text (`exampleNoteAnchors`); this box says
 * what a free account unlocks.
 */
const GatedAnalysisInvitation = ({ onRequest }: { onRequest: () => void }) => {
  const t = useTranslations();

  return (
    <div
      aria-label={t("caseLaw.notesFilter.ai")}
      // Pinned while the example notes scroll past beneath it.
      className="bg-background sticky top-14 z-20 mx-2 mt-8 flex flex-col items-center gap-2 rounded-lg border px-3 py-4 text-center shadow-sm"
      data-slot="gated-analysis-invitation"
      role="region"
    >
      <p className="text-foreground-strong-muted text-xs leading-snug">
        {t("caseLaw.analysis.invitation")}
      </p>
      <Button
        onClick={(event) => {
          // The column around it asks for the account too; ask once.
          event.stopPropagation();
          onRequest();
        }}
        size="sm"
        variant="muted"
      >
        <SparklesIcon className="size-3" />
        {t("caseLaw.analysis.generate")}
      </Button>
    </div>
  );
};
