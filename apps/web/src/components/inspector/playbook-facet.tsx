import { useRef, useState } from "react";
/** Composable document review: playbook, reference documents, or both. */
import type { ComponentType, ReactNode, RefObject } from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import {
  DOCUMENT_REVIEW_LIMITS,
  DOCUMENT_TOO_LARGE_ERROR_CODE,
  REVIEW_FLAGS,
} from "@stll/api-contract";
import type { ReviewFlag } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { DocxEditorRef } from "@stll/folio-react";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { CONTROL_SIZE } from "@stll/ui/control-size";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect, useNow } from "@stll/ui/effects";
import {
  CheckIcon,
  ChevronRightIcon,
  ClipboardCheckIcon,
  EyeIcon,
  FlagIcon,
  HideIcon,
  InfoIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PlusIcon,
  RotateCcwIcon,
  ScanSearchIcon,
  SearchIcon,
  StickyNoteIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  InspectorHeader,
  InspectorHeaderText,
  InspectorTitle,
} from "@stll/ui/inspector";
import { Label } from "@stll/ui/label";
import { Loader, LoaderState } from "@stll/ui/loader";
import { Menu, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TextSeparator } from "@stll/ui/separator";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { AcceptAllButton } from "@/components/ai-suggestions/accept-all-button";
import {
  activeDocxKey,
  useActiveDocxStore,
} from "@/components/ai-suggestions/active-docx-store";
import {
  customPerspectiveInput,
  emptyReviewSetup,
  isReviewSetupRunnable,
  isSamePerspective,
  NEUTRAL_PERSPECTIVE,
  REVIEW_START_MODE,
} from "@/components/ai-suggestions/document-review-basis.logic";
import type {
  ReferenceFile,
  ReviewParty,
  ReviewPerspective,
  ReviewSetup,
  ReviewSkippedTerm,
  ReviewStartMode,
} from "@/components/ai-suggestions/document-review-basis.logic";
import type { ReferencePassageTexts } from "@/components/ai-suggestions/document-review-passage-texts";
import {
  quotedPassages,
  useReferencePassageTexts,
} from "@/components/ai-suggestions/document-review-passage-texts";
import {
  decideReviewFinding,
  documentReviewPartiesDetectOptions,
  documentReviewRunOptions,
  documentReviewRunsOptions,
  documentReviewSourcesOptions,
  REVIEW_DECISION,
  saveRunAsPlaybook,
} from "@/components/ai-suggestions/document-review-queries";
import type {
  DocumentReviewDecision,
  DocumentReviewFindingRow,
  DocumentReviewRunStatus,
  DocumentReviewRunSummary,
  ReviewFinding,
  ReviewVerdict,
} from "@/components/ai-suggestions/document-review-queries";
import {
  applyFindingDecision,
  resolveReviewRunFreshness,
  resolveReviewRunRestore,
  resolveTableRunNotice,
  restoredRunId,
  restoreReviewRun,
  reviewDecisionProgress,
  reviewHistoryPresentation,
  reviewRunView,
  reviewSkeletonCardCount,
  withheldTextShare,
} from "@/components/ai-suggestions/document-review-run.logic";
import type {
  PinnedPosition,
  RestoredReviewBasis,
  RestoredReviewFinding,
  ReviewPlaybookFreshness,
  ReviewRunFreshness,
  ReviewRunWithheldSource,
  TableRunNotice,
} from "@/components/ai-suggestions/document-review-run.logic";
import {
  reviewSessionKey,
  TRACKED_RUN_SELECTION,
  usePlaybookReviewStore,
} from "@/components/ai-suggestions/playbook-review-store";
import type {
  DocumentReviewSession,
  ReviewProposal,
  StartReviewResult,
} from "@/components/ai-suggestions/playbook-review-store";
import {
  describeReviewChangeSummary,
  filterReviewChanges,
  groupReviewChanges,
  orderSuggestionsByDocumentPosition,
  reviewChangeHasMember,
  reviewChangeOf,
  reviewChangeStatus,
} from "@/components/ai-suggestions/review-bar.logic";
import type { ReviewChange } from "@/components/ai-suggestions/review-bar.logic";
import type { DeltaCitation } from "@/components/ai-suggestions/review-delta";
import { ReviewDeltaView } from "@/components/ai-suggestions/review-delta-view";
import {
  isDirectedImpact,
  useReviewLabels,
} from "@/components/ai-suggestions/review-finding-label";
import { ReviewMarginNotes } from "@/components/ai-suggestions/review-margin-notes";
import type { ReviewMarginNote } from "@/components/ai-suggestions/review-margin-notes";
import { REVIEW_SECTION_LABEL_CLASS } from "@/components/ai-suggestions/review-passage-side";
import {
  POSITION_HEADER_META_CLASS,
  PositionHeader,
} from "@/components/ai-suggestions/review-position-header";
import {
  PositionQuickRow,
  type ReferenceNameLookup,
} from "@/components/ai-suggestions/review-position-row";
import { RedlinePreview } from "@/components/ai-suggestions/review-redline-preview";
import {
  getReviewFocusedId,
  isAcceptedInDraft,
  REVIEW_SUGGESTION_ORIGIN,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type {
  ReviewSeverityKey,
  ReviewSuggestion,
} from "@/components/ai-suggestions/review-store";
import { summarizeOperation } from "@/components/ai-suggestions/review-suggestion-builder";
import {
  isDealBreakingSeverity,
  isNegotiableVerdict,
} from "@/components/ai-suggestions/review-verdict";
import { useFolioDocumentBlocks } from "@/components/ai-suggestions/use-folio-document-blocks";
import { useReviewActions } from "@/components/ai-suggestions/use-review-actions";
import type { ReviewActions } from "@/components/ai-suggestions/use-review-actions";
import { useReviewChangeSummary } from "@/components/ai-suggestions/use-review-change-summary";
import { useReviewStartMode } from "@/components/ai-suggestions/use-review-start-mode";
import {
  composerMarkdown,
  composerText,
} from "@/components/chat-editor-source";
import type { ComposerSource } from "@/components/chat-editor-source";
import { DocumentIcon } from "@/components/document-icon";
import { captureDocxEditor } from "@/components/docx/capture-docx-editor";
import { reportCounterpartyNote } from "@/components/inspector/counterparty-note.logic";
import type { CounterpartyNoteOutcome } from "@/components/inspector/counterparty-note.logic";
import { DOCUMENT_PANE } from "@/components/inspector/document-pane";
import type {
  DocumentPane,
  ReviewPaneSwap,
} from "@/components/inspector/document-pane";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { FILE_CHAT_DRAFT_DELIVERY } from "@/components/inspector/inspector-store-types";
import type { FileFacet } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { counterpartyNoteInput } from "@/components/inspector/inspector-text-input.logic";
import { filterPlaybooksByName } from "@/components/inspector/playbook-facet.logic";
import {
  buildReviewResultItems,
  buildRunHistoryBasisSentence,
  buildRunSummarySentence,
  decisionLabel,
  firstSentence,
  isReviewDeviation,
  isUndecidedDeviation,
  sortReviewResultItems,
  SUMMARY_SEPARATOR,
  tallyReviewFlags,
} from "@/components/inspector/playbook-review-results.logic";
import type {
  ReviewFlagTally,
  ReviewResultItem,
} from "@/components/inspector/playbook-review-results.logic";
import { ReviewExportMenu } from "@/components/inspector/review-export-menu";
import { PlaybookStatusBadge } from "@/components/playbook-status-badge";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  REVIEW_FLAG_PRESENTATION,
  ReviewFlagGlyphs,
  ReviewFlagMenuItems,
  useReviewFlagLabel,
} from "@/components/review-flags";
import { SearchDialog } from "@/components/search-dialog";
import { Switch } from "@/components/switch";
import Tooltip from "@/components/tooltip";
import { RunSizeConfirmDialog } from "@/components/usage/run-size-confirm-dialog";
import { getWordEditAuthorName } from "@/features/chat/hooks/use-chat-user-context";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import type { ExceptionFingerprintKey } from "@/lib/analytics/exception-fingerprint";
import { useAnalytics } from "@/lib/analytics/provider";
import { keysOf } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type {
  Negotiation,
  PlaybookListItem,
  PlaybookPositionsValue,
  Position,
} from "@/lib/knowledge/playbook-types";
import { positionReferencePassages } from "@/lib/knowledge/playbook-types";
import {
  knowledgeKeys,
  PLAYBOOK_PICKER_LIMIT,
  playbookDetailOptions,
  playbooksOptions,
} from "@/lib/knowledge/queries";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { createUuid } from "@/lib/uuid";
import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";
import { entityVersionsOptions } from "@/lib/workspaces/queries/entity-versions";
import { useCurrentWorkspaceView } from "@/lib/workspaces/use-workspace-view-params";
import { resolveWorkspaceViewParams } from "@/lib/workspaces/view-params.logic";

import { PlaybookQuerySection } from "./playbook-query-section";

/**
 * The wait for a run whose findings have not arrived yet. Its shape is the
 * results view's, row for row — the summary sentence, the queue row, the two
 * filter tabs, the clause band, then the cards — so nothing jumps when the run
 * lands. `cardCount` is what the history row said the run was planned against,
 * which is why the column does not resize under the reader.
 */
const ReviewResultsSkeleton = ({ cardCount }: { cardCount: number }) => {
  const t = useTranslations();
  return (
    <div
      aria-busy="true"
      aria-label={t("common.loading")}
      className="bg-background flex h-full flex-col"
      role="group"
    >
      <header className="space-y-2 border-b px-3 py-2.5">
        <div className="min-w-0 space-y-1.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-3 w-40" />
        </div>
        {/* The document's queue row: pending count, hide-accepted, accept-all. */}
        <div className="flex items-center gap-1">
          <Skeleton className="me-auto h-3 w-20" />
          <Skeleton className="size-6 rounded-md" />
          <Skeleton className="h-6 w-24 rounded-md" />
        </div>
      </header>
      <div className="flex-1 overflow-hidden px-2 py-2">
        <div className="mb-2 flex items-center justify-between gap-2 px-1">
          <Skeleton className="h-3 w-16" />
          <div className="bg-muted flex gap-0.5 rounded-lg p-0.5">
            <Skeleton className="h-8 w-20 rounded-md" />
            <Skeleton className="h-8 w-20 rounded-md" />
          </div>
        </div>
        <ul className="space-y-1.5">
          {Array.from({ length: cardCount }, (_unused, index) => (
            <li className="bg-card rounded-lg border" key={index}>
              <span className="flex min-h-11 w-full items-center gap-2 px-3 py-2.5">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="ms-auto h-3 w-16 shrink-0" />
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};

type PlaybookFacetProps = {
  entityId: string;
  fileFieldId: string;
  workspaceId: string;
};

export const PlaybookFacet = ({
  entityId,
  fileFieldId,
  workspaceId,
}: PlaybookFacetProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const user = useAuthenticatedUser();
  const author = getWordEditAuthorName(user);
  const navigate = useNavigate();

  const currentView = useCurrentWorkspaceView();
  const { viewId } = resolveWorkspaceViewParams(workspaceId, currentView);
  const { placement, paneSwap } = useDocumentPaneRouting({
    entityId,
    fileFieldId,
    viewId,
    workspaceId,
  });

  const registration = useActiveDocxStore(
    useShallow(
      (state) =>
        state.byKey[activeDocxKey(entityId, fileFieldId)]?.registration,
    ),
  );
  // Whether this document's review stops to have its checklist confirmed, and
  // the side it is judged for: both remembered per document, so a re-run of
  // the same contract does not ask the same two questions again.
  const { mode: startMode, setMode: setStartMode } = useReviewStartMode(
    entityId,
    fileFieldId,
  );
  const rememberedPerspective = usePlaybookReviewStore(
    (state) =>
      state.perspectiveByDocument[reviewSessionKey(entityId, fileFieldId)],
  );
  const session = usePlaybookReviewStore(
    (state) => state.sessions[reviewSessionKey(entityId, fileFieldId)],
  );
  const {
    startReview,
    startRun,
    confirmRunSize,
    dismissRunSize,
    confirmPositions,
    setPositions,
    setPerspective,
    resetSession,
    viewHistoricalRun,
    viewTrackedRun,
  } = usePlaybookReviewStore(
    useShallow((state) => ({
      startReview: state.startReview,
      startRun: state.startRun,
      confirmRunSize: state.confirmRunSize,
      dismissRunSize: state.dismissRunSize,
      confirmPositions: state.confirmPositions,
      setPositions: state.setPositions,
      setPerspective: state.setPerspective,
      resetSession: state.resetSession,
      viewHistoricalRun: state.viewHistoricalRun,
      viewTrackedRun: state.viewTrackedRun,
    })),
  );

  // Findings with a fix arrive as ordinary persisted DOCX suggestions, so
  // accepting one from a review card goes through the same owner the panel and
  // the floating bar use. The editor may not be mounted yet (the facet renders
  // over a hidden preview), which the fallback ref stands in for.
  const fallbackEditorRef = useRef<DocxEditorRef | null>(null);
  // The one handle on the reviewed document: what applies a fix, and what the
  // clause map and the margin notes read their geometry from.
  const targetEditorRef = registration?.editorRef ?? fallbackEditorRef;
  const reviewActions = useReviewActions({
    entityId,
    persistence: { type: "workspace", workspaceId, fileFieldId },
    docxEditorRef: targetEditorRef,
    docxEditable: registration?.editable ?? false,
    requestDocxEditMode: registration?.requestEditMode,
  });
  const suggestions = useReviewStore(
    (state) => state.sessions[entityId] ?? EMPTY_SUGGESTIONS,
  );
  // The queue as decisions, in reading order: the derivation the floating bar
  // reads, so the list, its counts and Accept all agree with the stepper on
  // what one change is.
  const documentBlocks = useFolioDocumentBlocks(
    targetEditorRef,
    suggestions.length > 0 ? reviewSessionKey(entityId, fileFieldId) : null,
  );
  const changes = groupReviewChanges(
    orderSuggestionsByDocumentPosition(suggestions, documentBlocks),
    documentBlocks,
  );
  // Changes the chat proposed over this document. A run stages its own fixes
  // as suggestions too, but those belong to the finding that proposed them and
  // are resolved from its card, so only the chat's get a group of their own.
  const chatChanges = changes.filter(
    (change) => change.members[0].origin === REVIEW_SUGGESTION_ORIGIN.chat,
  );

  // Which version of the document is on screen now. The tab's facet bar reads
  // the same query for its version badge, so a restored run learns whether it
  // still describes the current document without a request of its own.
  const versionsQuery = useQuery(
    entityVersionsOptions({ workspaceId, entityId }),
  );
  const versions = queryView(versionsQuery);

  const { playbooks, view: playbooksView } = usePlaybookPickerItems(
    user.activeOrganizationId,
  );

  const {
    history,
    historyRunId,
    restoreAllowed,
    runs,
    sessionRunId,
    shownRunId,
  } = useShownReviewRun({ entityId, fileFieldId, session, workspaceId });

  const editorAvailable = registration !== undefined;
  const { continueDraft } = reviewActions;
  const pendingPlaybookName = pendingPlaybookNameFor(session, playbooks);

  const reportStartFailure = (
    result: StartReviewResult,
    fingerprintKey: ExceptionFingerprintKey,
  ) => {
    if (result.ok) {
      return;
    }
    // A thrown request (client timeout / network) carries no API error to
    // capture; still surface the toast.
    if (result.error) {
      analytics.captureError(toAPIError(result.error), {
        fingerprintKey,
        scope: { type: "handler", handlerId: fingerprintKey },
      });
    }
    notifyUserError(
      result.error ? toAPIError(result.error) : undefined,
      t("inspector.review.failed"),
      { description: result.message },
    );
  };

  // The document's remembered start mode is what a review runs with, whether
  // it was launched from the picker or retried after a failure.
  const runReview = async (setup: ReviewSetup, seededPositions: Position[]) => {
    reportStartFailure(
      await startReview({
        workspaceId,
        setup,
        entityId,
        fileFieldId,
        unexpectedErrorMessage: t("common.unexpectedError"),
        documentsTooLargeMessage: t("inspector.review.documentsTooLarge"),
        startMode,
        seededPositions,
      }),
      "PlaybookFacet:start-review",
    );
  };

  // Retrying a failed run starts a new one from the same pinned basis and the
  // same confirmed positions: the run row is immutable, so a retry is a new run
  // rather than a resumed one.
  const retryRun = async (basis: RestoredReviewBasis) => {
    reportStartFailure(
      await startRun({
        workspaceId,
        entityId,
        fileFieldId,
        playbookId: basis.playbookId,
        references: basis.references,
        perspective: basis.perspective,
        positions: basis.positions,
        skipped: basis.skipped,
        unexpectedErrorMessage: t("common.unexpectedError"),
      }),
      "PlaybookFacet:retry-review",
    );
  };

  /**
   * Jump to a clause of the reviewed document.
   *
   * Where that document is read decides what has to happen first. Already in
   * the main pane, nothing is switched: reaching for the inspector's preview
   * there would replace this very panel. Reading in the inspector because the
   * review took the main pane, the hidden preview is brought back. On no
   * screen at all, the main viewer opens the document at the clause, the way
   * a reference opens, and this panel stays where it is. The scroll itself is
   * queued as a command, because an editor not on screen yet cannot scroll.
   */
  const scrollToBlock = (blockId: string, text?: string) => {
    switch (placement) {
      case DOCUMENT_PLACEMENT.main:
        break;
      case DOCUMENT_PLACEMENT.inspector:
        useInspectorTabsStore.getState().setFileFacet(fileFieldId, "preview");
        break;
      case DOCUMENT_PLACEMENT.offScreen:
        detached(
          navigate({
            to: "/workspaces/$workspaceId/$viewId/document",
            params: { workspaceId, viewId },
            search: (prev) => ({
              ...prev,
              block: blockId,
              editing: undefined,
              entity: entityId,
              field: fileFieldId,
              justification: undefined,
              justificationPage: undefined,
              // The arrangement belongs to the document being left. Carried
              // onto another file it would open that file in the inspector,
              // which is the one pane this navigation exists to avoid.
              pane: undefined,
              pdfPage: undefined,
            }),
          }),
          "playbook-facet.open-target-clause",
        );
        return;
      default:
        placement satisfies never;
        panic(`Unhandled document placement: ${String(placement)}`);
    }
    useInspectorCommandStore
      .getState()
      .requestBlockScroll({ tabId: fileFieldId, blockId, text });
  };

  /**
   * Open the reference where a document is read — the main viewer — at the
   * block the standard was quoted from.
   *
   * The route's own `block` deep link carries the scroll, so it survives the
   * navigation and the editor mounting after it; the stale reads of the
   * document being left (page, justification, edit session) are dropped rather
   * than carried onto another file. The review is keyed by run on the server,
   * so coming back to the target puts it straight back on screen.
   */
  const openReferenceCitation = (reference: ReferenceFile, blockId: string) => {
    detached(
      navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: resolveWorkspaceViewParams(reference.workspaceId, currentView),
        search: (prev) => ({
          ...prev,
          block: blockId,
          editing: undefined,
          entity: reference.entityId,
          field: reference.fileFieldId,
          justification: undefined,
          justificationPage: undefined,
          pane: undefined,
          pdfPage: undefined,
        }),
      }),
      "playbook-facet.open-reference",
    );
  };

  /**
   * Say how the note ended, and answer whether it is in the document: the
   * popover keeps the reviewer's text until it is.
   */
  const reportNote = (outcome: CounterpartyNoteOutcome, blockId: string) => {
    const { applied, tone, title, description } =
      reportCounterpartyNote(outcome);
    if (tone === "error") {
      notifyUserProblem(
        outcome.type === "failed" ? "docx-review" : "expected",
        t(title),
      );
      return applied;
    }
    const toast = {
      title: t(title),
      ...(description !== undefined && { description: t(description) }),
      ...(applied && {
        action: {
          label: t("inspector.review.showInDocument"),
          onClick: () => scrollToBlock(blockId),
        },
      }),
    };
    switch (tone) {
      case "success":
        stellaToast.add({ ...toast, type: "success" });
        break;
      case "warning":
        stellaToast.add({ ...toast, type: "warning" });
        break;
      case "info":
        stellaToast.add({ ...toast, type: "info" });
        break;
      default:
        tone satisfies never;
        return panic(`Unhandled counterparty note tone: ${String(tone)}`);
    }
    return applied;
  };

  /**
   * Write the reviewer's note on the cited clause as a DOCX comment.
   *
   * The reviewer's own text is the whole input: nothing derived from the
   * review — no precedent quote, no verdict, no rationale — has a path into
   * the document, which is what keeps another client's deal out of this one.
   */
  const addCounterpartyNote = async (
    blockId: string,
    note: string,
  ): Promise<boolean> => {
    if (!registration?.editorRef.current) {
      return reportNote({ type: "failed" }, blockId);
    }
    const getEditor = captureDocxEditor(registration.editorRef);
    const application = await Result.tryPromise(async () => {
      if (!registration.editable) {
        const editMode = await registration.requestEditMode();
        if (editMode.type === "blocked") {
          return { type: "blocked", reason: editMode.reason } as const;
        }
      }
      const active =
        useActiveDocxStore.getState().byKey[
          activeDocxKey(entityId, fileFieldId)
        ];
      const editor = getEditor();
      if (
        !editor ||
        active?.registration.editorRef !== registration.editorRef
      ) {
        return { type: "failed" } as const;
      }
      const snapshot = editor.createAIEditSnapshot();
      if (!snapshot) {
        return { type: "failed" } as const;
      }
      const result = editor.applyAIEditOperations({
        undefinedReferences: "refuse",
        snapshot,
        operations: [
          {
            id: `review-note-${createUuid()}`,
            type: "commentOnBlock",
            blockId,
            comment: { text: note },
          },
        ],
        mode: "tracked-changes",
        ...(author.length > 0 && { author }),
      });
      return result.applied.length === 0
        ? ({ type: "failed" } as const)
        : ({ type: "applied" } as const);
    });
    if (Result.isError(application)) {
      analytics.captureError(application.error, {
        fingerprintKey: "PlaybookFacet.addCounterpartyNote:failure",
        scope: {
          type: "handler",
          handlerId: "PlaybookFacet.addCounterpartyNote:failure",
        },
      });
      return reportNote({ type: "failed" }, blockId);
    }
    return reportNote(application.value, blockId);
  };

  const acceptChange = (change: ReviewChange) => {
    detached(
      reviewActions.acceptChange(change),
      "playbook-facet.accept-change",
    );
  };

  // A finding's fix is always a change of its own.
  const acceptSuggestion = (suggestion: ReviewSuggestion) => {
    acceptChange(reviewChangeOf(suggestion));
  };

  const rejectSuggestion = (suggestion: ReviewSuggestion) => {
    reviewActions.rejectChange(reviewChangeOf(suggestion));
  };

  // Everything pending on the document, whichever surface proposed it: the
  // queue is the document's, not one group's.
  const queueControls = (
    <ReviewQueueControls
      changes={changes}
      onAcceptAll={reviewActions.acceptAll}
    />
  );

  /** The chat's proposals as a group. The results view keeps the queue
   *  controls in its own header; the launcher has no header, so they ride
   *  along on the group's heading row instead. */
  const chatSectionWith = (controls: ReactNode) => (
    <ChatSuggestionsSection
      changes={chatChanges}
      controls={controls}
      continueDraft={continueDraft}
      editorAvailable={editorAvailable}
      entityId={entityId}
      onAccept={acceptChange}
      onFocus={reviewActions.navigateTo}
      onReject={reviewActions.rejectChange}
      onScrollToBlock={scrollToBlock}
    />
  );

  if (
    session?.status === "starting" ||
    session?.status === "proposing-positions"
  ) {
    // A proposal on screen keeps its cards: the run it started replaces them
    // when it has progress of its own to report, not before.
    if (session.proposal !== null) {
      return (
        <ProposalStreamView
          proposal={session.proposal}
          referenceNames={referenceNameLookup(session.setup)}
        />
      );
    }
    return <ReviewingState sourceName={pendingPlaybookName} />;
  }

  if (session?.status === "editing-positions") {
    return (
      <PositionConfirmStep
        error={session.error}
        onBack={() => resetSession(entityId, fileFieldId)}
        onChange={(positions) => setPositions(entityId, fileFieldId, positions)}
        onConfirm={() => {
          detached(
            (async () => {
              reportStartFailure(
                await confirmPositions(
                  workspaceId,
                  entityId,
                  fileFieldId,
                  t("common.unexpectedError"),
                ),
                "PlaybookFacet:confirm-positions",
              );
            })(),
            "playbook-facet.confirm-positions",
          );
        }}
        positions={session.positions}
        referenceNames={referenceNameLookup(session.setup)}
        skipped={session.skipped}
      />
    );
  }

  if (session?.status === "error") {
    return (
      <ErrorState
        message={session.error ?? t("common.unexpectedError")}
        onChangeBasis={() => resetSession(entityId, fileFieldId)}
        onRetry={() => {
          if (session.setup !== null) {
            detached(
              runReview(session.setup, session.positions),
              "playbook-facet.run-review",
            );
          }
        }}
      />
    );
  }

  // Deciding between a restored run and the launcher needs the history answer
  // first; showing the launcher meanwhile would flash a review the document
  // has already had.
  const historyPresentation = reviewHistoryPresentation({
    history,
    restoreAllowed,
    sessionRunId,
    shownRunId,
  });
  let historyFeedback: ReactNode = null;
  switch (historyPresentation.type) {
    case "pending":
      return <ReviewLauncherSkeleton />;
    case "error":
      return (
        <ErrorState
          message={t("common.somethingWentWrong")}
          onRetry={() => {
            detached(
              historyPresentation.retry(),
              "playbook-facet.retry-history",
            );
          }}
        />
      );
    case "ready": {
      const { feedback } = historyPresentation;
      if (feedback !== null) {
        historyFeedback = (
          <ReviewHistoryRetry
            onRetry={() => {
              detached(feedback.retry(), "playbook-facet.retry-history");
            }}
          />
        );
      }
      break;
    }
    default:
      historyPresentation satisfies never;
      return panic("Unhandled review history presentation");
  }

  // Rendered alongside whichever branch is on screen: a refused start
  // parks the session at "idle", where either the launcher or a restored
  // run panel may be showing.
  const sizeConfirmDialog = (
    <RunSizeConfirmDialog
      confirmLabel={t("inspector.review.sizeConfirmStart")}
      detail={session?.sizeConfirmation ?? null}
      title={t("inspector.review.sizeConfirmTitle")}
      onConfirm={() => {
        detached(
          (async () => {
            reportStartFailure(
              await confirmRunSize(entityId, fileFieldId),
              "PlaybookFacet:confirm-run-size",
            );
          })(),
          "playbook-facet.confirm-run-size",
        );
      }}
      onDismiss={() => dismissRunSize(entityId, fileFieldId)}
    />
  );

  if (shownRunId !== null) {
    return (
      <>
        {sizeConfirmDialog}
        {historyFeedback}
        <PlaybookQuerySection
          view={versions}
          pending={
            <ReviewResultsSkeleton
              cardCount={reviewSkeletonCardCount({ runs, runId: shownRunId })}
            />
          }
          empty={null}
        >
          {(answer) => (
            <ReviewRunPanel
              chatSection={chatSectionWith(null)}
              currentEntityVersionId={answer.currentVersionId}
              continueDraft={continueDraft}
              editorAvailable={editorAvailable}
              editorRef={targetEditorRef}
              entityId={entityId}
              queueControls={queueControls}
              history={{
                mode: historyRunId === null ? "tracked" : "history",
                onBackToLatest: () => viewTrackedRun(entityId, fileFieldId),
                onSelect: (runId) =>
                  viewHistoricalRun(entityId, fileFieldId, runId),
                runs,
                shownRunId,
              }}
              onAcceptSuggestion={acceptSuggestion}
              onAddCounterpartyNote={addCounterpartyNote}
              onOpenReferenceCitation={openReferenceCitation}
              onRejectSuggestion={rejectSuggestion}
              onRetry={(basis) => {
                detached(retryRun(basis), "playbook-facet.retry-run");
              }}
              onReviewAgain={() => resetSession(entityId, fileFieldId)}
              onScrollToBlock={scrollToBlock}
              organizationId={user.activeOrganizationId}
              paneSwap={paneSwap}
              runId={shownRunId}
              suggestions={suggestions}
              targetFileFieldId={fileFieldId}
              versions={answer.versions}
              workspaceId={workspaceId}
            />
          )}
        </PlaybookQuerySection>
      </>
    );
  }

  return (
    <>
      {sizeConfirmDialog}
      {historyFeedback}
      <QueryViewFeedback view={playbooksView} />
      <Launcher
        chatSection={chatSectionWith(queueControls)}
        history={
          runs.length === 0
            ? null
            : {
                mode: "tracked",
                onBackToLatest: () => viewTrackedRun(entityId, fileFieldId),
                onSelect: (runId) =>
                  viewHistoricalRun(entityId, fileFieldId, runId),
                runs,
                // Nothing is on screen from the history yet; a row opens one.
                shownRunId: null,
              }
        }
        onPerspectiveChange={(perspective) =>
          setPerspective(entityId, fileFieldId, perspective)
        }
        onStartModeChange={setStartMode}
        perspective={rememberedPerspective ?? NEUTRAL_PERSPECTIVE}
        playbooks={playbooks}
        startMode={startMode}
        target={{ entityId, fileFieldId }}
        workspaceId={workspaceId}
        onReview={(setup, seededPositions) => {
          detached(
            runReview(setup, seededPositions),
            "playbook-facet.run-review",
          );
        }}
      />
    </>
  );
};

// Stable empty reads: a `?? []` inside a store selector would hand Zustand a
// fresh array on every call and re-render forever.
const EMPTY_SUGGESTIONS: readonly ReviewSuggestion[] = [];
const EMPTY_RUNS: readonly DocumentReviewRunSummary[] = [];
/** A successful detection with no sides still offers the neutral perspective. */
const EMPTY_PARTIES: readonly ReviewParty[] = [];
/** A finding graded against an authored standard has no reference document
 *  behind it to quote, so the groups are absent rather than empty. */
const EMPTY_REFERENCE_CITATIONS: NonNullable<
  ReviewFinding["referenceCitations"]
> = [];

/** The passages a finding's own standard was quoted from. */
const referenceCitationGroups = (
  finding: ReviewFinding,
): NonNullable<ReviewFinding["referenceCitations"]> =>
  finding.referenceCitations ?? EMPTY_REFERENCE_CITATIONS;

/** Every reference passage one finding pins, across the documents it cites. */
const findingReferencePassages = (finding: ReviewFinding) =>
  referenceCitationGroups(finding).flatMap((group) => group.passages);

/** What a results list hands the passage-text read: every quote every card on
 *  it will draw, so the list costs one request rather than one per finding. */
const resultReferencePassages = (items: readonly ReviewResultItem[]) =>
  items.flatMap((item) => findingReferencePassages(item.finding));

/**
 * Which facet the document's inspector tab shows in each arrangement: the
 * document itself exactly when the main pane is not showing it. Total over the
 * pane vocabulary so a new arrangement cannot leave the inspector on whatever
 * the previous one happened to open.
 */
const PANE_INSPECTOR_FACET = {
  document: "playbook",
  review: "preview",
  margin: "playbook",
} as const satisfies Record<DocumentPane, FileFacet>;

/** The name to label each reference's passages by, keyed by the field it was
 *  picked from. */
const referenceNamesByField = (
  references: readonly Pick<ReferenceFile, "fileFieldId" | "name">[],
): ReferenceNameLookup =>
  new Map(
    references.map((reference) => [reference.fileFieldId, reference.name]),
  );

/** The names for the references a session picked. A session with no setup yet
 *  has picked none. */
const referenceNameLookup = (setup: ReviewSetup | null): ReferenceNameLookup =>
  referenceNamesByField(setup === null ? [] : setup.references);

type DocumentPaneRoutingArgs = {
  entityId: string;
  fileFieldId: string;
  viewId: string;
  workspaceId: string;
};

/**
 * Where the document itself is being read right now: in the main pane, in
 * the inspector's preview beside a review that took the main pane, or on no
 * screen at all because the route is showing something else (the matter
 * table, another document). A scroll to a clause has to know which, because
 * only the last one has a document to open first.
 */
const DOCUMENT_PLACEMENT = {
  main: "main",
  inspector: "inspector",
  offScreen: "off-screen",
} as const;
type DocumentPlacement =
  (typeof DOCUMENT_PLACEMENT)[keyof typeof DOCUMENT_PLACEMENT];

type DocumentPaneRouting = {
  placement: DocumentPlacement;
  /** The pane the document reads in, and the gesture that moves it, when the
   *  facet is looking at the route's own document. `null` otherwise. */
  paneSwap: ReviewPaneSwap | null;
};

/**
 * Which pane this document is reading in. Only the route's own document can
 * swap panes: another tab's facet has no main pane of its own to move into.
 */
const useDocumentPaneRouting = ({
  entityId,
  fileFieldId,
  viewId,
  workspaceId,
}: DocumentPaneRoutingArgs): DocumentPaneRouting => {
  const navigate = useNavigate();
  const documentMatch = useRouterState({
    select: ({ matches }) =>
      matches.find(
        (match) =>
          match.routeId ===
          "/_protected/workspaces/$workspaceId/$viewId/document",
      ),
  });
  const documentSearch = documentMatch?.search;
  const routeSearch =
    documentSearch?.entity === entityId && documentSearch.field === fileFieldId
      ? documentSearch
      : null;
  const currentPane = routeSearch?.pane ?? DOCUMENT_PANE.document;
  if (routeSearch === null) {
    return { placement: DOCUMENT_PLACEMENT.offScreen, paneSwap: null };
  }
  return {
    placement:
      currentPane === DOCUMENT_PANE.review
        ? DOCUMENT_PLACEMENT.inspector
        : DOCUMENT_PLACEMENT.main,
    paneSwap: {
      pane: currentPane,
      onToggle: (pane) => {
        // The panes trade places in one gesture: the inspector shows the
        // document exactly when the main pane does not. The route moves
        // first and the facet follows it: a full-view tab holding the
        // "preview" facet while the route still says the main pane is the
        // document gets corrected to Metadata by the full-view guard, so
        // setting the facet before the navigation landed on Metadata.
        const swap = async () => {
          await navigate({
            to: "/workspaces/$workspaceId/$viewId/document",
            params: { workspaceId, viewId },
            search: (prev) => ({
              ...prev,
              // The default arrangement is the absence of the param.
              pane: pane === DOCUMENT_PANE.document ? undefined : pane,
            }),
          });
          useInspectorTabsStore
            .getState()
            .setFileFacet(fileFieldId, PANE_INSPECTOR_FACET[pane]);
        };
        detached(swap(), "playbook-facet.swap-pane");
      },
    },
  };
};

/** The organization's playbooks, as the launcher's picker lists them. */
const usePlaybookPickerItems = (organizationId: string) => {
  const dataQuery = useQuery(
    playbooksOptions(organizationId, PLAYBOOK_PICKER_LIMIT),
  );
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "usePlaybookPickerItems:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  return {
    playbooks: data && "items" in data ? data.items : [],
    view: dataView,
  };
};

/** The playbook a starting run was launched with, named from the picker's
 *  list; empty while the session has picked none. */
const pendingPlaybookNameFor = (
  session: DocumentReviewSession | undefined,
  playbooks: readonly LauncherPlaybook[],
): string => {
  const pendingPlaybookId = session?.setup?.playbookId ?? null;
  if (pendingPlaybookId === null) {
    return "";
  }
  return (
    playbooks.find((playbook) => playbook.id === pendingPlaybookId)?.name ?? ""
  );
};

// -- Durable run --

type ShownReviewRunArgs = {
  entityId: string;
  fileFieldId: string;
  session: DocumentReviewSession | undefined;
  workspaceId: string;
};

/**
 * Which of the document's runs the facet shows.
 *
 * A facet with no session (a fresh open, or a reload mid-review) has decided
 * nothing yet: the server's newest runs for this document are what it shows.
 * A reviewer who went back to the launcher dismissed that restore, and the
 * dismissal has to outlive the run.
 */
const useShownReviewRun = ({
  entityId,
  fileFieldId,
  session,
  workspaceId,
}: ShownReviewRunArgs) => {
  const sessionRunId = session === undefined ? null : session.runId;
  const restoreAllowed =
    session === undefined ||
    (session.runId === null && session.restore === "allowed");
  // Read unconditionally: the same answer decides what to restore and fills
  // the History section, which a facet already tracking a run still shows.
  const query = useQuery({
    ...documentReviewRunsOptions({ workspaceId, entityId, fileFieldId }),
    select: (data) => data.items,
  });
  const history = queryView(query);
  let runs: readonly DocumentReviewRunSummary[] = EMPTY_RUNS;
  switch (history.type) {
    case "pending":
    case "error":
    case "empty":
      break;
    case "items":
      runs = history.items;
      break;
    default:
      history satisfies never;
      return panic("Unhandled review history query state");
  }
  const restoredRun = restoredRunId(resolveReviewRunRestore(runs));
  const trackedRunId =
    sessionRunId === null && restoreAllowed ? restoredRun : sessionRunId;
  // An earlier run opened from the history is a record: it is shown in place
  // of the tracked one and answers nothing.
  const selection = session?.selection ?? TRACKED_RUN_SELECTION;
  const historyRunId =
    selection.type === "history" &&
    runs.some((run) => run.id === selection.runId)
      ? selection.runId
      : null;
  return {
    history,
    historyRunId,
    restoreAllowed,
    runs,
    sessionRunId,
    shownRunId: historyRunId ?? trackedRunId,
  };
};

/**
 * The document's review history as the facet reads it: every run the list
 * endpoint returned, which of them is on screen, and whether it is on screen
 * as the tracked run or as a record opened from the history.
 */
type ReviewRunHistoryView = {
  runs: readonly DocumentReviewRunSummary[];
  /** The run on screen, or `null` when the facet is showing no run at all
   *  (the launcher, after a reviewer chose to start again). */
  shownRunId: string | null;
  mode: "tracked" | "history";
  onSelect: (runId: string) => void;
  onBackToLatest: () => void;
};

type ReviewRunPanelProps = {
  entityId: string;
  workspaceId: string;
  runId: string;
  /** The document's chat-proposed changes, listed under the run's findings. */
  chatSection: ReactNode;
  /** Accept-all / hide-accepted / pending count over the whole queue. */
  queueControls: ReactNode;
  organizationId: string;
  history: ReviewRunHistoryView;
  /** Where this document reads its review, when the facet is looking at the
   *  route's own document. `null` in every other mounting. */
  paneSwap: ReviewPaneSwap | null;
  /** The reviewed document's file field: where "Ask in chat" drafts land. */
  targetFileFieldId: string;
  /** The document's version history, so the run can name the version it
   *  pinned rather than whichever one is current. */
  versions: readonly EntityVersion[];
  /** The document's current version, or `null` while it is not known yet. */
  currentEntityVersionId: string | null;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  /** The reviewed document's live editor: where the clause map reads the
   *  block order and the margin notes read the painted geometry. */
  editorRef: RefObject<DocxEditorRef | null>;
  suggestions: readonly ReviewSuggestion[];
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  /** Writes the reviewer's note on a clause; resolves to whether it landed. */
  onAddCounterpartyNote: (blockId: string, note: string) => Promise<boolean>;
  onOpenReferenceCitation: (reference: ReferenceFile, blockId: string) => void;
  onRetry: (basis: RestoredReviewBasis) => void;
  onReviewAgain: () => void;
  onScrollToBlock: (blockId: string) => void;
};

/**
 * One durable review run: its progress while the worker executes it, its
 * findings once it completes, its error code if it fails. Everything rendered
 * here comes from the run row — including the playbook name, the confirmed
 * positions and the reference documents, which the run pinned — so a completed
 * review still describes itself after any of them has moved on.
 */
const ReviewRunPanel = ({
  entityId,
  workspaceId,
  runId,
  chatSection,
  queueControls,
  organizationId,
  history,
  paneSwap,
  targetFileFieldId,
  versions,
  currentEntityVersionId,
  continueDraft,
  editorAvailable,
  editorRef,
  suggestions,
  onAcceptSuggestion,
  onAddCounterpartyNote,
  onOpenReferenceCitation,
  onRejectSuggestion,
  onRetry,
  onReviewAgain,
  onScrollToBlock,
}: ReviewRunPanelProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const runQuery = documentReviewRunOptions({ workspaceId, runId });
  const {
    data: runDetail,
    error: runError,
    refetch: refetchRun,
  } = useQuery(runQuery);

  // The endpoint answers with the row it wrote, so the decision lands in the
  // run's cache entry directly: refetching the run per click would re-read
  // every finding to learn what this response already says.
  const decide = useMutation({
    mutationFn: decideReviewFinding,
    onSuccess: (decided) => {
      queryClient.setQueryData(runQuery.queryKey, (previous) =>
        applyFindingDecision(previous, decided),
      );
    },
    // `unwrapApiResponse` already localized and tagged what the endpoint returned, so
    // the thrown error is what gets captured and shown.
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "ReviewRunPanel:failure",
        scope: { type: "handler", handlerId: "ReviewRunPanel:failure" },
      });
      notifyUserError(error, t("inspector.review.decisionFailed"));
    },
  });
  const restored = runDetail === undefined ? null : restoreReviewRun(runDetail);
  const restoredPlaybookId =
    restored === null ? null : restored.basis.playbookId;

  // Negotiation guidance is authored on the playbook definition, not on the
  // finding: look each finding's guidance up by `sourceId`
  // (== `finding.positionId`) so a deviation/fallback card can surface what to
  // say without threading new fields through grading.
  const playbookDetailQuery = useQuery({
    ...playbookDetailOptions(organizationId, restoredPlaybookId ?? ""),
    enabled: restoredPlaybookId !== null,
  });
  const playbookDetailView = queryView(playbookDetailQuery);
  useQueryViewError(playbookDetailView, "ReviewRunPanel:query");
  const playbookDetail =
    playbookDetailView.type === "items" ? playbookDetailView.items : undefined;

  const navigate = useNavigate();
  const saveAsPlaybook = useIdempotentMutation({
    mutationFn: saveRunAsPlaybook,
    onSuccess: () => {
      // The new draft belongs in every playbook list, the library's too.
      detached(
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.playbooks.all(organizationId),
        }),
        "playbook-facet.invalidate-playbooks",
      );
      stellaToast.add({
        type: "success",
        title: t("inspector.review.savedAsPlaybook"),
        action: {
          label: t("inspector.review.openPlaybooks"),
          onClick: () => {
            detached(
              navigate({ to: "/knowledge/playbooks" }),
              "playbook-facet.open-playbooks",
            );
          },
        },
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "ReviewRunPanel:failure-2",
        scope: { type: "handler", handlerId: "ReviewRunPanel:failure-2" },
      });
      notifyUserError(error, t("inspector.review.saveAsPlaybookFailed"));
    },
  });

  // A poll that fails once must not blank a review already on screen, so the
  // read error only surfaces while there is nothing to show.
  if (runDetail === undefined || restored === null) {
    return runError === null ? (
      <ReviewResultsSkeleton
        cardCount={reviewSkeletonCardCount({ runs: history.runs, runId })}
      />
    ) : (
      <ErrorState
        message={t("common.unexpectedError")}
        onChangeBasis={onReviewAgain}
        onRetry={() => {
          detached(refetchRun(), "playbook-facet.refetch-run");
        }}
      />
    );
  }

  // Writing the note into the draft is the reviewer's answer to the finding,
  // so a write that lands also records the decision; nothing is recorded for
  // one that did not.
  const addCounterpartyNoteAndAccept = async (
    findingId: DocumentReviewFindingRow["id"],
    blockId: string,
    note: string,
  ): Promise<boolean> => {
    const added = await onAddCounterpartyNote(blockId, note);
    if (added) {
      decide.mutate({
        workspaceId,
        findingId,
        decision: REVIEW_DECISION.ACCEPTED,
      });
    }
    return added;
  };

  const { run } = runDetail;
  const view = reviewRunView(run.status);
  // The version the run measured, not whichever one is current: a completed
  // review names what it actually read.
  const reviewedVersion = versions.find(
    (version) => version.id === run.entityVersionId,
  );

  // The worker commits its findings batch by batch, so a run that has answered
  // some of its positions has something to read: the cards appear as they
  // land, under a progress line that turns into the run's summary sentence
  // when the last batch arrives. Only a run with nothing committed yet has
  // nothing to show but the wait.
  const executing = view === "progress";
  if (executing && restored.findings.length === 0) {
    return (
      <ReviewProgressState
        completed={run.completed}
        skipped={restored.basis.skipped}
        startedAt={run.startedAt}
        total={run.total}
      />
    );
  }

  if (view === "failed") {
    return (
      <ErrorState
        detail={run.errorCode}
        message={t(
          run.errorCode === DOCUMENT_TOO_LARGE_ERROR_CODE
            ? "inspector.review.documentTooLarge"
            : "inspector.review.failed",
        )}
        onChangeBasis={onReviewAgain}
        onRetry={() => onRetry(restored.basis)}
      />
    );
  }

  return (
    <ResultsView
      basis={restored.basis}
      chatSection={chatSection}
      entityId={entityId}
      queueControls={queueControls}
      decisionCounts={run.decisionCounts}
      decisionPending={decide.isPending}
      continueDraft={continueDraft}
      editorAvailable={editorAvailable}
      editorRef={editorRef}
      findings={restored.findings}
      freshness={resolveReviewRunFreshness({ run, currentEntityVersionId })}
      history={history}
      negotiationBySourceId={negotiationLookup(playbookDetail)}
      onAcceptSuggestion={onAcceptSuggestion}
      onAddCounterpartyNote={addCounterpartyNoteAndAccept}
      onDecide={(findingId, decision) => {
        decide.mutate({ workspaceId, findingId, decision });
      }}
      // A flag is not a disposition, so the current decision rides along
      // unchanged; the endpoint treats restating it as the no-op it is.
      onSetFlags={(findingId, decision, flags) => {
        decide.mutate({ workspaceId, findingId, decision, flags });
      }}
      onOpenReferenceCitation={(referenceFieldId, blockId) => {
        const reference = restored.basis.references.find(
          (candidate) => candidate.fileFieldId === referenceFieldId,
        );
        if (reference === undefined) {
          return;
        }
        onOpenReferenceCitation(reference, blockId);
      }}
      onRejectSuggestion={onRejectSuggestion}
      onReviewAgain={onReviewAgain}
      onSaveAsPlaybook={() => {
        saveAsPlaybook.mutate({ workspaceId, runId: run.id });
      }}
      onScrollToBlock={onScrollToBlock}
      paneSwap={paneSwap}
      progress={
        executing
          ? {
              completed: run.completed,
              startedAt: run.startedAt,
              total: run.total,
            }
          : null
      }
      // An earlier run is a record of what was reviewed: its decisions were
      // taken then, and re-answering them here would rewrite history rather
      // than the document.
      readOnly={history.mode === "history"}
      runId={run.id}
      saveAsPlaybookPending={saveAsPlaybook.isPending}
      suggestions={suggestions}
      fixesWithheld={run.status === "completed" ? run.fixesWithheld : 0}
      tableRunNotice={resolveTableRunNotice({
        shownRun: run,
        runs: history.runs,
        currentEntityVersionId,
      })}
      targetFileFieldId={targetFileFieldId}
      targetName={reviewedVersion?.file?.fileName ?? ""}
      withheldSources={run.withheldSources}
      targetVersionNumber={reviewedVersion?.versionNumber ?? null}
      workspaceId={workspaceId}
    />
  );
};

// -- Launcher --

/** Above this many playbooks the picker grows a filter box; below it, the
 *  whole list fits the panel and a filter would only add a control. */
const PLAYBOOK_FILTER_THRESHOLD = 6;
/** How many of the matter's own documents the picker offers as one-click
 *  references before the reviewer has typed anything. */
const REFERENCE_SUGGESTION_LIMIT = 3;

const SECTION_LABEL_CLASS = REVIEW_SECTION_LABEL_CLASS;
const CHAT_DRAFT_PASSAGES_PER_DOCUMENT = 2;

// The bold token is the builder's own; the words around it are the reviewer's
// and the document's, so they are escaped rather than parsed.
const paragraph = (label: string, value: string): string =>
  `**${composerText(label)}** ${composerText(value)}`;

/**
 * The finding as a chat draft: the issue, the cited passages of each document,
 * the explanation and the recommendation, then a question the reviewer can
 * keep or rewrite. The chat over the document carries the document itself, so
 * the draft only needs to say which point is at issue.
 */
/** The words the draft needs, resolved by the caller in the reader's
 *  language. Each label carries its own colon, which is punctuation the
 *  target locale owns rather than something the builder appends. */
type FindingChatDraftLabels = {
  issue: string;
  finding: string;
  rationale: string;
  impact: string;
  recommendation: string;
  question: string;
  /** The reviewed document, and the fallback name for a reference whose file
   *  the run no longer resolves. */
  target: string;
  reference: string;
};

const buildFindingChatDraft = ({
  item,
  references,
  impactLabel,
  labels,
  passageTextById,
}: {
  item: ReviewResultItem;
  references: readonly ReferenceFile[];
  /** The finding's direction in words, or `null` when it judged none. */
  impactLabel: string | null;
  labels: FindingChatDraftLabels;
  /** The words behind the reference passages. A quote this reader never
   *  received is left out of the draft rather than sent as an empty line. */
  passageTextById: ReadonlyMap<string, string>;
}): ComposerSource => {
  const { finding } = item;
  const parts: string[] = [paragraph(labels.issue, item.title)];
  for (const citation of finding.citations.slice(
    0,
    CHAT_DRAFT_PASSAGES_PER_DOCUMENT,
  )) {
    parts.push(paragraph(`${labels.target}:`, `"${citation.text.trim()}"`));
  }
  for (const group of referenceCitationGroups(finding)) {
    const name =
      references.find(
        (candidate) => candidate.fileFieldId === group.fileFieldId,
      )?.name ?? labels.reference;
    for (const quoted of quotedPassages(group.passages, passageTextById).slice(
      0,
      CHAT_DRAFT_PASSAGES_PER_DOCUMENT,
    )) {
      parts.push(paragraph(`${name}:`, `"${quoted.text.trim()}"`));
    }
  }
  if (finding.explanation?.type === "comparison") {
    parts.push(paragraph(labels.finding, finding.explanation.text));
  }
  if (finding.rationale !== null && finding.rationale.length > 0) {
    parts.push(paragraph(labels.rationale, finding.rationale));
  }
  if (impactLabel !== null) {
    parts.push(paragraph(labels.impact, impactLabel));
  }
  if (typeof finding.recommendation === "string") {
    parts.push(paragraph(labels.recommendation, finding.recommendation));
  }
  parts.push(composerText(labels.question));
  return composerMarkdown(parts.join("\n\n"));
};

type LauncherPlaybook = Pick<PlaybookListItem, "id" | "name" | "status">;

type LauncherProps = {
  playbooks: readonly LauncherPlaybook[];
  /** The document's chat-proposed changes. A document nobody has run a review
   *  over can still carry them, and the launcher is where they list. */
  chatSection: ReactNode;
  target: { entityId: string; fileFieldId: string };
  workspaceId: string;
  /** Runs this document has already had, when it has any: choosing a new basis
   *  must not be the gesture that hides the reviews already taken. */
  history: ReviewRunHistoryView | null;
  /** The side the run is judged for, chosen before anything is proposed. */
  perspective: ReviewPerspective;
  onPerspectiveChange: (perspective: ReviewPerspective) => void;
  startMode: ReviewStartMode;
  onStartModeChange: (mode: ReviewStartMode) => void;
  onReview: (setup: ReviewSetup, seededPositions: Position[]) => void;
};

type ResolveReviewStartDisabledReasonOptions = {
  setupRunnable: boolean;
  playbookReady: boolean;
  playbookLoading: boolean;
  t: (
    key:
      | "inspector.review.selectReviewBasis"
      | "knowledge.playbooks.loading"
      | "knowledge.playbooks.loadFailed"
      | "inspector.review.selectReviewPositionOrReference",
  ) => string;
};

const resolveReviewStartDisabledReason = ({
  setupRunnable,
  playbookReady,
  playbookLoading,
  t,
}: ResolveReviewStartDisabledReasonOptions) => {
  if (!setupRunnable) {
    return t("inspector.review.selectReviewBasis");
  }
  if (!playbookReady) {
    return playbookLoading
      ? t("knowledge.playbooks.loading")
      : t("knowledge.playbooks.loadFailed");
  }
  return t("inspector.review.selectReviewPositionOrReference");
};

const Launcher = ({
  playbooks,
  chatSection,
  target,
  workspaceId,
  history,
  perspective,
  onPerspectiveChange,
  startMode,
  onStartModeChange,
  onReview,
}: LauncherProps) => {
  const t = useTranslations();
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string | null>(
    null,
  );
  const [references, setReferences] = useState<ReferenceFile[]>([]);
  // The document's own sides, read before a reference is even chosen: the
  // question "whose side are we on" is about the contract on screen, and
  // asking it after the proposal has been paid for is asking it too late.
  const queryClient = useQueryClient();
  const partiesQuery = useQuery({
    ...documentReviewPartiesDetectOptions(
      { workspaceId, ...target },
      queryClient,
    ),
    select: (answer) => (answer.type === "cached" ? answer.parties : []),
  });
  const parties = queryView(partiesQuery);
  const setup: ReviewSetup = {
    ...emptyReviewSetup(),
    playbookId: selectedPlaybookId,
    perspective,
    references,
  };
  const user = useAuthenticatedUser();
  const selectedPlaybookQuery = useQuery({
    ...playbookDetailOptions(
      user.activeOrganizationId,
      selectedPlaybookId ?? "",
    ),
    enabled: selectedPlaybookId !== null,
  });
  const selectedPlaybookView = queryView(selectedPlaybookQuery);
  useQueryViewError(selectedPlaybookView, "Launcher:query");
  const selectedPlaybook =
    selectedPlaybookView.type === "items"
      ? selectedPlaybookView.items
      : undefined;
  // No playbook selected, or its detail is still loading: seed nothing. The
  // `playbookReady` flag below is what holds the review back meanwhile.
  const seededPositions: Position[] =
    selectedPlaybook === undefined
      ? []
      : selectedPlaybook.positions.items.filter((position) => position.enabled);
  const playbookReady =
    selectedPlaybookId === null || selectedPlaybook !== undefined;
  const selectedPlaybookName =
    playbooks.find((playbook) => playbook.id === selectedPlaybookId)?.name ??
    "";
  // A playbook with nothing enabled has no positions to send, and the create
  // endpoint requires at least one; without references there is nothing to
  // propose either, so the start is held rather than refused server-side.
  const canStart =
    isReviewSetupRunnable(setup) &&
    playbookReady &&
    (references.length > 0 || seededPositions.length > 0);
  const reviewStartDisabledReason = resolveReviewStartDisabledReason({
    setupRunnable: isReviewSetupRunnable(setup),
    playbookReady,
    playbookLoading: selectedPlaybookView.type === "pending",
    t,
  });

  return (
    <div className="bg-background flex h-full flex-col">
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {selectedPlaybookId !== null && (
          <QueryViewFeedback view={selectedPlaybookView} />
        )}
        <PlaybookQuerySection
          view={parties}
          pending={<PerspectivePickerSkeleton />}
          empty={
            <PerspectivePicker
              onSelect={onPerspectiveChange}
              parties={EMPTY_PARTIES}
              value={perspective}
            />
          }
        >
          {(items) => (
            <PerspectivePicker
              onSelect={onPerspectiveChange}
              parties={items}
              value={perspective}
            />
          )}
        </PlaybookQuerySection>
        <PlaybookPicker
          onSelect={setSelectedPlaybookId}
          playbooks={playbooks}
          selectedId={selectedPlaybookId}
        />
        {/* The divider is the whole instruction: either source alone starts a
            review, both together combine them. */}
        <TextSeparator>{t("inspector.review.basisDivider")}</TextSeparator>
        <ReferenceFilePicker
          onChange={setReferences}
          references={references}
          target={target}
          workspaceId={workspaceId}
        />
        {/* Nothing has been reviewed against a standard yet, but the chat may
            already have proposed changes; they are what the panel shows until
            a run gives it more. */}
        {chatSection}
      </div>
      {history !== null && <ReviewHistorySection history={history} />}
      {/* Pinned right above the action it describes, outside the scroll. */}
      <div className="shrink-0 space-y-2 px-4 pb-2">
        <StartModeToggle mode={startMode} onChange={onStartModeChange} />
        <LaunchBasisSummary
          playbookName={selectedPlaybookName}
          referenceCount={references.length}
        />
      </div>
      <footer
        className={cn(
          "flex shrink-0 items-center gap-2 border-t px-3",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        <Button
          className="flex-1"
          disabled={!canStart}
          disabledReason={reviewStartDisabledReason}
          onClick={() => {
            if (canStart) {
              onReview(setup, seededPositions);
            }
          }}
          size="sm"
        >
          <ScanSearchIcon className="me-1 size-3.5" />
          {t("inspector.review.run")}
        </Button>
      </footer>
    </div>
  );
};

/**
 * Whether the run waits for the checklist to be confirmed.
 *
 * Off by default and stated as the exception it is: a reviewer who wants the
 * findings does not want a form between them and the run, and the one who does
 * want to read the checklist first says so once per document.
 */
const StartModeToggle = ({
  mode,
  onChange,
}: {
  mode: ReviewStartMode;
  onChange: (mode: ReviewStartMode) => void;
}) => {
  const t = useTranslations();
  return (
    <Label className="flex min-h-11 cursor-pointer">
      <Switch
        checked={mode === REVIEW_START_MODE.confirmFirst}
        className="shrink-0"
        onCheckedChange={(checked) =>
          onChange(
            checked
              ? REVIEW_START_MODE.confirmFirst
              : REVIEW_START_MODE.immediate,
          )
        }
      />
      <span className="text-muted-foreground text-xs font-normal">
        {t("inspector.review.reviewPositionsFirst")}
      </span>
    </Label>
  );
};

/**
 * The picker measures its own pane, not the viewport: the inspector is
 * dragged narrower and wider independently of the window. Chips need room
 * for every party label at once; below the `@sm` container width they wrap
 * into a stack of rows, so a narrow pane gets the same choice as one select.
 */
const PERSPECTIVE_SECTION_CLASS = "@container space-y-2";
const PERSPECTIVE_CHIP_ROW_CLASS = "hidden flex-wrap gap-1 @sm:flex";
const PERSPECTIVE_SELECT_CLASS = "@sm:hidden";

/** The picker's own shape while the document's sides are being read: the
 *  section label and one row of chips (one select in a narrow pane), so
 *  nothing moves when they land. */
const PerspectivePickerSkeleton = () => {
  const t = useTranslations();
  return (
    <section
      aria-busy="true"
      aria-label={t("inspector.review.perspective.title")}
      className={PERSPECTIVE_SECTION_CLASS}
    >
      <h3 className={SECTION_LABEL_CLASS}>
        {t("inspector.review.perspective.title")}
      </h3>
      <div className={PERSPECTIVE_CHIP_ROW_CLASS}>
        <Skeleton className="h-8 w-24 rounded-full" />
        <Skeleton className="h-8 w-28 rounded-full" />
        <Skeleton className="h-8 w-20 rounded-full" />
      </div>
      <Skeleton className={cn(PERSPECTIVE_SELECT_CLASS, "h-8 rounded-lg")} />
    </section>
  );
};

const partyLabel = (party: ReviewParty): string =>
  party.name === null ? party.role : `${party.role} (${party.name})`;

const PERSPECTIVE_OTHER_KEY = "other";

const PerspectiveChip = ({
  checked,
  label,
  onPick,
}: {
  checked: boolean;
  label: string;
  onPick: () => void;
}) => (
  <Button
    aria-checked={checked}
    onClick={onPick}
    role="radio"
    selected={checked}
    size="chip"
    variant="outline"
  >
    {label}
  </Button>
);

type PerspectivePickerProps = {
  /** The target's parties as the proposal read them. */
  parties: readonly ReviewParty[];
  value: ReviewPerspective;
  onSelect: (perspective: ReviewPerspective) => void;
};

/**
 * Whose side the comparison judges, picked from the target's own parties. A
 * difference between two drafts has no direction on its own, so without this
 * the results can only say "different"; with it they can say "worse for the
 * Purchaser", which is what gets acted on. A role the proposal missed can be
 * typed in.
 */
const PerspectivePicker = ({
  parties,
  value,
  onSelect,
}: PerspectivePickerProps) => {
  const t = useTranslations();
  const listed =
    value.type === "party" &&
    parties.some((party) =>
      isSamePerspective({ type: "party", ...party }, value),
    );
  const [other, setOther] = useState(value.type === "party" && !listed);
  const [otherRole, setOtherRole] = useState(
    value.type === "party" && !listed ? value.role : "",
  );
  const options: {
    key: string;
    label: string;
    perspective: ReviewPerspective;
  }[] = [
    {
      key: "neutral",
      label: t("inspector.review.perspective.neutral"),
      perspective: NEUTRAL_PERSPECTIVE,
    },
    ...parties.map((party, index) => ({
      key: `party-${index}`,
      label: partyLabel(party),
      perspective: { type: "party" as const, ...party },
    })),
  ];
  // Null when nothing matches: the chips then show no choice and the select
  // shows its placeholder, rather than either claiming a side it was not given.
  const selectedKey = other
    ? PERSPECTIVE_OTHER_KEY
    : (options.find((option) => isSamePerspective(option.perspective, value))
        ?.key ?? null);
  const pick = (key: string) => {
    if (key === PERSPECTIVE_OTHER_KEY) {
      setOther(true);
      onSelect(customPerspectiveInput(otherRole).perspective);
      return;
    }
    const option = options.find((candidate) => candidate.key === key);
    if (option === undefined) {
      return;
    }
    setOther(false);
    setOtherRole("");
    onSelect(option.perspective);
  };
  const title = t("inspector.review.perspective.title");
  const otherLabel = t("inspector.review.perspective.other");
  return (
    <section className={PERSPECTIVE_SECTION_CLASS}>
      <h3 className={SECTION_LABEL_CLASS}>{title}</h3>
      <div
        aria-label={title}
        className={PERSPECTIVE_CHIP_ROW_CLASS}
        role="radiogroup"
      >
        {options.map((option) => (
          <PerspectiveChip
            checked={selectedKey === option.key}
            key={option.key}
            label={option.label}
            onPick={() => pick(option.key)}
          />
        ))}
        <PerspectiveChip
          checked={selectedKey === PERSPECTIVE_OTHER_KEY}
          label={otherLabel}
          onPick={() => pick(PERSPECTIVE_OTHER_KEY)}
        />
      </div>
      <Select
        onValueChange={(key) => {
          if (key !== null) {
            pick(key);
          }
        }}
        value={selectedKey}
      >
        <SelectTrigger
          aria-label={title}
          className={PERSPECTIVE_SELECT_CLASS}
          size={CONTROL_SIZE.sm}
        >
          <SelectValue placeholder={title} />
        </SelectTrigger>
        <SelectPopup>
          {options.map((option) => (
            <SelectItem key={option.key} value={option.key}>
              {option.label}
            </SelectItem>
          ))}
          <SelectItem value={PERSPECTIVE_OTHER_KEY}>{otherLabel}</SelectItem>
        </SelectPopup>
      </Select>
      {other && (
        <Input
          aria-label={t("inspector.review.perspective.otherPlaceholder")}
          autoFocus
          className="h-8 text-xs"
          onChange={(event) => {
            const input = customPerspectiveInput(event.target.value);
            setOtherRole(input.rawRole);
            onSelect(input.perspective);
          }}
          placeholder={t("inspector.review.perspective.otherPlaceholder")}
          value={otherRole}
        />
      )}
    </section>
  );
};

/**
 * Words for the reasons the engine decides itself, which reach the client as
 * codes rather than as English prose. Total over those codes, so one added on
 * the server has to state its words here instead of rendering as a blank; a
 * reason the model wrote is shown in the words it wrote, which follow the
 * document rather than this interface.
 */
const SKIP_REASON_LABEL_KEYS = {
  "deal-specific-value": "inspector.review.skipReason.dealSpecificValue",
  structural: "inspector.review.skipReason.structural",
  "lower-weight": "inspector.review.skipReason.lowerWeight",
} as const satisfies Record<
  Exclude<ReviewSkippedTerm["reason"]["kind"], "other">,
  TranslationKey
>;

/**
 * What the position proposal read but deliberately left off the checklist,
 * collapsed behind a count so it does not compete with the positions
 * themselves. A reviewer who wants to know why expands it; everyone else
 * reads past it in one line.
 */
const NotComparedDisclosure = ({
  skipped,
}: {
  skipped: readonly ReviewSkippedTerm[];
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  if (skipped.length === 0) {
    return null;
  }
  const reasonText = (reason: ReviewSkippedTerm["reason"]): string =>
    reason.kind === "other"
      ? reason.text
      : t(SKIP_REASON_LABEL_KEYS[reason.kind]);
  // Inline in the counts line; the list, when opened, takes the row below.
  return (
    <>
      <span aria-hidden="true">{SUMMARY_SEPARATOR.trim()}</span>
      <Button
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        size="inline"
        variant="muted"
      >
        {t("inspector.review.notComparedCount", { count: skipped.length })}
      </Button>
      {open && (
        <ul className="mt-1 basis-full space-y-0.5">
          {skipped.map((entry) => (
            <li className="leading-6" key={entry.subject}>
              <BidiText as="span">{`${entry.subject}: ${reasonText(entry.reason)}`}</BidiText>
            </li>
          ))}
        </ul>
      )}
    </>
  );
};

/** One line saying what the review will be measured against, so the reviewer
 *  reads the basis back before starting. Nothing chosen yet renders nothing:
 *  the disabled button already says the review cannot start. */
const LaunchBasisSummary = ({
  playbookName,
  referenceCount,
}: {
  playbookName: string;
  referenceCount: number;
}) => {
  const t = useTranslations();
  if (playbookName.length > 0 && referenceCount > 0) {
    return (
      <TruncatedText className="text-muted-foreground text-xs" render={<p />}>
        {t("inspector.review.basisCombined", {
          name: playbookName,
          count: referenceCount,
        })}
      </TruncatedText>
    );
  }
  if (playbookName.length > 0) {
    return (
      <TruncatedText className="text-muted-foreground text-xs" render={<p />}>
        {t("inspector.review.basisPlaybook", { name: playbookName })}
      </TruncatedText>
    );
  }
  if (referenceCount > 0) {
    return (
      <TruncatedText className="text-muted-foreground text-xs" render={<p />}>
        {t("inspector.review.basisReferences", { count: referenceCount })}
      </TruncatedText>
    );
  }
  return null;
};

type PlaybookPickerProps = {
  playbooks: readonly LauncherPlaybook[];
  selectedId: string | null;
  onSelect: (playbookId: string | null) => void;
};

/**
 * The organization's playbooks as a single-select list: the reviewer sees what
 * exists (with its approval status) instead of opening a menu to find out, and
 * clicking the chosen row again clears it, which is what makes the playbook
 * optional without a "none" entry.
 */
const PlaybookPicker = ({
  playbooks,
  selectedId,
  onSelect,
}: PlaybookPickerProps) => {
  const t = useTranslations();
  const [filter, setFilter] = useState("");
  const visiblePlaybooks = filterPlaybooksByName(playbooks, filter);

  return (
    <section className="space-y-2">
      <h3 className={SECTION_LABEL_CLASS}>
        {t("inspector.review.playbookSection")}
      </h3>
      {playbooks.length === 0 ? (
        <div className="bg-muted/50 flex min-h-11 items-center justify-between gap-2 rounded-lg ps-3 pe-1">
          <p className="text-muted-foreground text-xs">
            {t("knowledge.playbooks.empty")}
          </p>
          <Button
            render={<Link to="/knowledge/playbooks" />}
            size="xs"
            variant="ghost"
          >
            <PlusIcon className="me-1 size-3.5" />
            {t("knowledge.playbooks.createPlaybook")}
          </Button>
        </div>
      ) : (
        <>
          {playbooks.length > PLAYBOOK_FILTER_THRESHOLD && (
            <Input
              aria-label={t("inspector.review.searchPlaybooks")}
              className="min-h-11"
              onChange={(event) => setFilter(event.target.value)}
              placeholder={t("inspector.review.searchPlaybooks")}
              value={filter}
            />
          )}
          <ul
            aria-label={t("inspector.review.playbookSection")}
            className="space-y-0.5"
            role="radiogroup"
          >
            {visiblePlaybooks.map((playbook) => {
              const checked = playbook.id === selectedId;
              return (
                <li key={playbook.id}>
                  <Button
                    aria-checked={checked}
                    className="min-h-11"
                    onClick={() => onSelect(checked ? null : playbook.id)}
                    role="radio"
                    selected={checked}
                    size="row"
                    variant="ghost"
                  >
                    <ClipboardCheckIcon className="text-muted-foreground size-3.5 shrink-0" />
                    {/* Menu rows name their item in regular weight. */}
                    <TruncatedText
                      className="flex-1 font-normal"
                      render={<BidiText />}
                    >
                      {playbook.name}
                    </TruncatedText>
                    <PlaybookStatusBadge status={playbook.status} />
                    <CheckIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 transition-opacity duration-150",
                        checked ? "opacity-100" : "opacity-0",
                      )}
                    />
                  </Button>
                </li>
              );
            })}
          </ul>
          {visiblePlaybooks.length === 0 && (
            <p className="text-muted-foreground px-2.5 text-xs">
              {t("inspector.review.noPlaybooksMatch")}
            </p>
          )}
        </>
      )}
    </section>
  );
};

type ReferenceFilePickerProps = {
  workspaceId: string;
  target: { entityId: string; fileFieldId: string };
  references: readonly ReferenceFile[];
  onChange: (references: ReferenceFile[]) => void;
};

const ReferenceFilePicker = ({
  workspaceId,
  target,
  references,
  onChange,
}: ReferenceFilePickerProps) => {
  const t = useTranslations();
  const [pickerOpen, setPickerOpen] = useState(false);
  // The matter's own DOCX documents, offered as one-click references so the
  // common case (compare with the signed version sitting next to the draft)
  // needs no search at all. Anything else goes through the full search.
  const sourcePagesQuery = useInfiniteQuery(
    documentReviewSourcesOptions({ workspaceId, q: "" }),
  );
  const sourcePagesView = queryView(sourcePagesQuery);
  useQueryViewError(sourcePagesView, "ReferenceFilePicker:query");
  const sourcePages =
    sourcePagesView.type === "items" ? sourcePagesView.items : undefined;
  const sources =
    sourcePages === undefined
      ? []
      : sourcePages.pages.flatMap((page) => page.items);
  const selectedIds = new Set(
    references.map((reference) => reference.fileFieldId),
  );
  const atLimit = references.length >= DOCUMENT_REVIEW_LIMITS.referencesMax;
  const suggestedSources = atLimit
    ? []
    : sources
        .filter(
          (source) =>
            source.fileFieldId !== target.fileFieldId &&
            !selectedIds.has(source.fileFieldId),
        )
        .slice(0, REFERENCE_SUGGESTION_LIMIT);

  const selectReference = (reference: ReferenceFile) => {
    if (atLimit || selectedIds.has(reference.fileFieldId)) {
      return;
    }
    if (reference.fileFieldId === target.fileFieldId) {
      notifyUserProblem("expected", t("inspector.review.targetAsReference"));
      return;
    }
    onChange([...references, reference]);
  };

  return (
    <section className="space-y-2">
      <QueryViewFeedback view={sourcePagesView} />
      <div className="flex items-center justify-between gap-2">
        <h3 className={SECTION_LABEL_CLASS}>
          {t("inspector.review.referencesSection")}
        </h3>
        <span className="text-muted-foreground text-2xs tabular-nums">
          {t("inspector.review.referencesCount", {
            count: references.length,
            max: DOCUMENT_REVIEW_LIMITS.referencesMax,
          })}
        </span>
      </div>
      {references.length > 0 && (
        <ul className="space-y-1">
          {references.map((reference) => (
            <li
              className="bg-muted/50 flex min-h-11 items-center gap-2 rounded-lg ps-2.5 pe-1"
              key={reference.fileFieldId}
            >
              <DocumentIcon
                className="size-3.5 shrink-0"
                mimeType={DOCX_MIME_TYPE}
              />
              <TruncatedText className="flex-1 text-xs" render={<BidiText />}>
                {reference.name}
              </TruncatedText>
              {reference.workspaceId !== workspaceId &&
                reference.workspaceName !== null && (
                  <TruncatedText
                    className="text-muted-foreground text-2xs max-w-28 shrink-0"
                    render={<BidiText />}
                  >
                    {reference.workspaceName}
                  </TruncatedText>
                )}
              <Button
                aria-label={t("inspector.review.removeReference", {
                  name: reference.name,
                })}
                className="shrink-0"
                onClick={() =>
                  onChange(
                    references.filter(
                      (item) => item.fileFieldId !== reference.fileFieldId,
                    ),
                  )
                }
                size="icon-sm"
                variant="ghost"
              >
                <XIcon className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {/* The full search (content, previews, every matter) is the picker;
          a document from another matter is the usual case, not the edge. */}
      <Button
        className="group flex w-full"
        disabled={atLimit}
        disabledReason={t("inspector.review.referenceLimitReached")}
        onClick={() => setPickerOpen(true)}
        variant="plain"
      >
        <span className="hover:bg-muted/50 text-muted-foreground hover:text-foreground flex min-h-11 w-full items-center gap-2 rounded-lg border border-dashed px-2.5 text-xs group-disabled:opacity-60">
          <SearchIcon className="size-3.5 shrink-0" />
          {atLimit
            ? t("inspector.review.referenceLimitReached")
            : t("inspector.review.referencePlaceholder")}
        </span>
      </Button>
      <SearchDialog
        initialQuery=""
        mode={{
          type: "pick",
          mimeTypes: [DOCX_MIME_TYPE],
          excludeEntityIds: [
            target.entityId,
            ...references.map((reference) => reference.entityId),
          ],
          onPick: (document) => {
            selectReference({ ...document, fileName: document.name });
          },
        }}
        onOpenChange={setPickerOpen}
        open={pickerOpen}
      />
      {suggestedSources.length > 0 && (
        <div className="space-y-0.5">
          <p className="text-muted-foreground text-2xs px-2.5">
            {t("inspector.review.fromThisMatter")}
          </p>
          <ul className="space-y-0.5">
            {suggestedSources.map((source) => (
              <li key={source.fileFieldId}>
                <Button
                  aria-label={t("inspector.review.addReference", {
                    name: source.name,
                  })}
                  className="group flex w-full"
                  onClick={() =>
                    selectReference({
                      ...source,
                      workspaceId,
                      workspaceName: null,
                    })
                  }
                  variant="plain"
                >
                  <span className="hover:bg-muted/50 flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5">
                    <DocumentIcon
                      className="size-3.5 shrink-0"
                      mimeType={DOCX_MIME_TYPE}
                    />
                    <TruncatedText
                      className="flex-1 text-xs"
                      render={<BidiText />}
                    >
                      {source.name}
                    </TruncatedText>
                    <PlusIcon className="text-muted-foreground size-3.5 shrink-0 opacity-60 transition-opacity duration-150 group-hover:opacity-100" />
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};

// -- Confirm step --

const POSITION_STAGGER_MS = 40;
const POSITION_STAGGER_CAP = 8;

type PositionConfirmStepProps = {
  positions: readonly Position[];
  referenceNames: ReferenceNameLookup;
  skipped: readonly ReviewSkippedTerm[];
  error: string | null;
  onChange: (positions: Position[]) => void;
  onConfirm: () => void;
  onBack: () => void;
};

/**
 * The proposed positions as a list to read, not a form to fill: the issue, how
 * much it matters, the passages that state the standard, and whether the run
 * measures it. Everything else a position can carry (tiers, ask, negotiation,
 * the deterministic check) belongs to the playbook editor, not to the ten
 * seconds before a run starts.
 */
const PositionConfirmStep = ({
  positions,
  referenceNames,
  skipped,
  error,
  onChange,
  onConfirm,
  onBack,
}: PositionConfirmStepProps) => {
  const t = useTranslations();
  // One read for the whole checklist: the cards quote passages by id, and
  // twenty cards must not be twenty requests.
  const passageTexts = useReferencePassageTexts(
    positionReferencePassages(positions),
  );
  const enabledCount = positions.filter((position) => position.enabled).length;
  const canConfirm =
    enabledCount > 0 &&
    !positions.some(
      (position) => position.enabled && position.issue.trim().length === 0,
    );

  const updateAt = (index: number, next: Position) => {
    onChange(positions.map((position, at) => (at === index ? next : position)));
  };

  return (
    <div className="bg-background flex h-full flex-col">
      <InspectorHeader className="px-4">
        <InspectorHeaderText>
          <InspectorTitle>{t("inspector.review.topicsTitle")}</InspectorTitle>
        </InspectorHeaderText>
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {t("inspector.review.referencesCount", {
            count: enabledCount,
            max: positions.length,
          })}
        </span>
      </InspectorHeader>
      <div className="flex-1 overflow-y-auto px-2 py-2">
        {error && (
          <p className="text-destructive mx-1 mb-2 rounded-md border px-3 py-2 text-xs">
            {error}
          </p>
        )}
        <div className="mx-1 mb-3">
          <NotComparedDisclosure skipped={skipped} />
        </div>
        <ul className="space-y-1.5">
          {positions.map((position, index) => (
            <li
              className="animate-rise"
              key={position.sourceId}
              style={{
                animationDelay: `${String(
                  Math.min(index, POSITION_STAGGER_CAP) * POSITION_STAGGER_MS,
                )}ms`,
              }}
            >
              <PositionQuickRow
                onChange={(next) => updateAt(index, next)}
                onRemove={() =>
                  onChange(positions.filter((_, at) => at !== index))
                }
                passageTexts={passageTexts}
                position={position}
                referenceNames={referenceNames}
              />
            </li>
          ))}
        </ul>
      </div>
      <footer
        className={cn(
          "flex shrink-0 items-center gap-2 border-t px-3",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        <Button className="flex-1" onClick={onBack} size="sm" variant="outline">
          {t("common.back")}
        </Button>
        <Button
          className="flex-1"
          disabled={!canConfirm}
          disabledReason={
            enabledCount === 0
              ? t("inspector.review.selectPositionFirst")
              : t("inspector.review.completePositionIssues")
          }
          onClick={onConfirm}
          size="sm"
        >
          <ScanSearchIcon className="me-1 size-3.5" />
          {t("inspector.review.run")}
        </Button>
      </footer>
    </div>
  );
};

/**
 * The checklist as it is written.
 *
 * A reference proposal takes minutes; read as one answer it is a spinner, then
 * twenty positions at once. Streamed, the reviewer reads the list while the
 * model is still working, and by the time the run starts they already know
 * what it is measuring. The cards are the confirm step's own cards, read-only:
 * a position the model has not finished proposing is not one to edit, and the
 * list is about to be handed to the run.
 */
const ProposalStreamView = ({
  proposal,
  referenceNames,
}: {
  proposal: ReviewProposal;
  referenceNames: ReferenceNameLookup;
}) => {
  const t = useTranslations();
  // The list grows a position at a time, so the read grows with it: the
  // quotes already on screen stay while the longer answer is in flight.
  const passageTexts = useReferencePassageTexts(
    positionReferencePassages(proposal.positions),
  );
  const streaming = proposal.status === "streaming";
  return (
    <div className="bg-background flex h-full flex-col">
      <div className="flex min-h-11 shrink-0 items-center gap-2 border-b px-4">
        <TruncatedText className="text-muted-foreground text-xs tabular-nums">
          {streaming
            ? t("inspector.review.proposing", {
                count: proposal.positions.length,
              })
            : t("knowledge.playbooks.starters.positionCount", {
                count: proposal.positions.length,
              })}
        </TruncatedText>
        {!streaming && proposal.skipped.length > 0 && (
          <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
            {SUMMARY_SEPARATOR}
            {t("inspector.review.notComparedCount", {
              count: proposal.skipped.length,
            })}
          </span>
        )}
        {streaming && (
          <Loader
            className="ms-auto"
            label={t("inspector.review.reviewing")}
            size="sm"
          />
        )}
      </div>
      <div className="flex-1 overflow-y-auto px-2 py-2">
        <ul className="space-y-1.5">
          {proposal.positions.map((position, index) => (
            <li
              className="animate-rise"
              key={position.sourceId}
              style={{
                animationDelay: `${String(
                  Math.min(index, POSITION_STAGGER_CAP) * POSITION_STAGGER_MS,
                )}ms`,
              }}
            >
              <PositionQuickRow
                passageTexts={passageTexts}
                position={position}
                referenceNames={referenceNames}
              />
            </li>
          ))}
        </ul>
        <div className="mx-1">
          <NotComparedDisclosure skipped={proposal.skipped} />
        </div>
      </div>
    </div>
  );
};

// -- Reviewing --

// Proposing positions is one server call with no progress channel, so this
// state claims nothing beyond "in progress".
const ReviewingState = ({ sourceName }: { sourceName: string }) => {
  const t = useTranslations();
  return (
    <LoaderState
      className="bg-background"
      detail={sourceName.length > 0 ? sourceName : undefined}
      hint={t("inspector.review.reviewingHint")}
      label={t("inspector.review.reviewing")}
    />
  );
};

// mm:ss: a run answers in minutes at most, so hours would only pad the label.
const formatElapsedMinutesSeconds = (ms: number): string => {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

// The run's own progress: the worker commits one finding per confirmed
// position and counts them on the row, so the bar tracks a real fraction of
// the work rather than a timer pretending to be one. The elapsed clock is a
// second, independent read of the same "still working" fact.
type ReviewProgressStateProps = {
  completed: number;
  total: number;
  /** What the proposal behind this run left uncompared, so the count a
   *  reviewer read while confirming survives the run starting. */
  skipped: readonly ReviewSkippedTerm[];
  /** When the worker claimed the run, or `null` while it still sits queued. */
  startedAt: string | null;
};

/**
 * How long the worker has been on this run, ticking once a second, or `null`
 * while it still sits queued. The wall clock is the shared `useNow` clock;
 * the elapsed time is derived from it.
 */
const useElapsedClock = (startedAt: string | null): number | null => {
  const now = useNow(1000);
  return startedAt === null
    ? null
    : Math.max(0, now - new Date(startedAt).getTime());
};

const ReviewProgressState = ({
  completed,
  total,
  skipped,
  startedAt,
}: ReviewProgressStateProps) => {
  const t = useTranslations();
  const elapsedMs = useElapsedClock(startedAt);

  // The counted positions and the clock, and nothing else. The pin's name for
  // a list confirmed for this run alone is engine wording in one language, and
  // it says nothing the count does not.
  const detail = [
    t("inspector.review.progressPositions", { completed, total }),
    elapsedMs === null ? null : formatElapsedMinutesSeconds(elapsedMs),
  ]
    .filter((part): part is string => part !== null)
    .join(SUMMARY_SEPARATOR);

  return (
    <div className="bg-background flex h-full flex-col">
      <LoaderState
        className="flex-1"
        detail={detail}
        hint={t("inspector.review.reviewingHint")}
        label={t("inspector.review.reviewing")}
      />
      {skipped.length > 0 && (
        <div className="flex shrink-0 justify-center px-6 pb-4">
          <NotComparedDisclosure skipped={skipped} />
        </div>
      )}
    </div>
  );
};

// The facet is asking the server what this document's latest run is; the
// answer decides between a restored review and the launcher, so the skeleton
// is the launcher's own shape: a section label and two option groups.
const ReviewLauncherSkeleton = () => {
  const t = useTranslations();
  return (
    <div
      aria-busy="true"
      aria-label={t("common.loading")}
      className="bg-background flex h-full flex-col gap-3 p-4"
      role="group"
    >
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-20 w-full rounded-lg" />
      <Skeleton className="h-20 w-full rounded-lg" />
    </div>
  );
};

// -- Error --

const ReviewHistoryRetry = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations();
  return (
    <div
      className="flex items-center justify-center gap-2 px-3 py-2"
      role="alert"
    >
      <p className="text-destructive text-sm">
        {t("common.somethingWentWrong")}
      </p>
      <Button onClick={onRetry} size="xs" variant="ghost">
        {t("common.retry")}
      </Button>
    </div>
  );
};

type ErrorStateProps = {
  message: string;
  /** A closed-vocabulary failure code from a failed run, when there is one:
   *  it is what identifies the failure without exposing provider text. */
  detail?: string | null;
  onRetry: () => void;
  onChangeBasis?: () => void;
};

const ErrorState = ({
  message,
  detail,
  onRetry,
  onChangeBasis,
}: ErrorStateProps) => {
  const t = useTranslations();
  return (
    <div className="bg-background flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-destructive max-w-sm text-sm">{message}</p>
      {detail !== undefined && detail !== null && (
        <p className="text-muted-foreground max-w-sm font-mono text-xs">
          {detail}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button onClick={onRetry} size="sm">
          {t("common.retry")}
        </Button>
        {onChangeBasis !== undefined && (
          <Button onClick={onChangeBasis} size="sm" variant="outline">
            {t("inspector.review.changeBasis")}
          </Button>
        )}
      </div>
    </div>
  );
};

// -- Results --

/** A run still executing: what it has answered so far, and since when. */
type ReviewRunProgress = {
  completed: number;
  total: number;
  startedAt: string | null;
};

/**
 * The two phrases a basis sentence cannot read out of the run: where the
 * positions came from when no playbook is named, and the side the run was
 * judged for. One hook so the header and every history row word them the
 * same way.
 */
const useRunBasisLabels = () => {
  const t = useTranslations();
  return (role: string | null) => ({
    proposedFromReferencesLabel: t(
      "inspector.review.summary.proposedFromReferences",
    ),
    unnamedReferencesLabel: (count: number) =>
      t("inspector.review.summary.unnamedReferences", { count }),
    sideLabel:
      role === null
        ? t("inspector.review.summary.noSide")
        : t("inspector.review.summary.forParty", { role }),
  });
};

type ResultsViewProps = {
  entityId: string;
  basis: RestoredReviewBasis;
  /** The document's chat-proposed changes, as their own group under the run. */
  chatSection: ReactNode;
  /** Accept-all / hide-accepted / pending count over the whole queue. */
  queueControls: ReactNode;
  findings: readonly RestoredReviewFinding[];
  decisionCounts: Parameters<typeof reviewDecisionProgress>[0];
  decisionPending: boolean;
  freshness: ReviewRunFreshness;
  tableRunNotice: TableRunNotice;
  withheldSources: readonly ReviewRunWithheldSource[];
  /** Fixes the run left unstaged because a reference matter was unavailable. */
  fixesWithheld: number;
  history: ReviewRunHistoryView;
  /** Set while the worker is still committing findings; `null` once the run
   *  has settled. */
  progress: ReviewRunProgress | null;
  /** An earlier run, shown as the record it is: nothing here decides. */
  readOnly: boolean;
  paneSwap: ReviewPaneSwap | null;
  negotiationBySourceId: ReadonlyMap<string, Negotiation>;
  targetFileFieldId: string;
  targetName: string;
  targetVersionNumber: number | null;
  runId: string;
  workspaceId: string;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  /** The reviewed document's live editor: the clause map's block order and
   *  the margin notes' painted geometry both come from it. */
  editorRef: RefObject<DocxEditorRef | null>;
  saveAsPlaybookPending: boolean;
  suggestions: readonly ReviewSuggestion[];
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  onAddCounterpartyNote: (
    findingId: DocumentReviewFindingRow["id"],
    blockId: string,
    note: string,
  ) => Promise<boolean>;
  onDecide: (
    findingId: DocumentReviewFindingRow["id"],
    decision: DocumentReviewDecision,
  ) => void;
  onSetFlags: SetReviewFindingFlags;
  onOpenReferenceCitation: (referenceFieldId: string, blockId: string) => void;
  onReviewAgain: () => void;
  onSaveAsPlaybook: () => void;
  onScrollToBlock: (blockId: string) => void;
};

/**
 * Replace one finding's flag set.
 *
 * The decision travels with it unchanged: flags and dispositions are separate
 * axes, and the endpoint's schema requires the decision on every write.
 */
type SetReviewFindingFlags = (
  findingId: DocumentReviewFindingRow["id"],
  decision: DocumentReviewDecision,
  flags: readonly ReviewFlag[],
) => void;

const ResultsView = ({
  entityId,
  basis,
  chatSection,
  queueControls,
  findings,
  decisionCounts,
  decisionPending,
  freshness,
  tableRunNotice,
  withheldSources,
  fixesWithheld,
  history,
  progress: runProgress,
  readOnly,
  paneSwap,
  negotiationBySourceId,
  targetFileFieldId,
  targetName,
  targetVersionNumber,
  runId,
  workspaceId,
  continueDraft,
  editorAvailable,
  editorRef,
  saveAsPlaybookPending,
  suggestions,
  onAcceptSuggestion,
  onAddCounterpartyNote,
  onDecide,
  onSetFlags,
  onOpenReferenceCitation,
  onRejectSuggestion,
  onReviewAgain,
  onSaveAsPlaybook,
  onScrollToBlock,
}: ResultsViewProps) => {
  const t = useTranslations();
  const { findingLabel } = useReviewLabels();
  const runBasisLabels = useRunBasisLabels();
  const results = buildReviewResultItems({
    positions: basis.positions,
    findings,
  });
  const decisions = reviewDecisionProgress(decisionCounts);
  const flaggedCount = results.filter(isReviewDeviation).length;
  const marginMode = paneSwap?.pane === DOCUMENT_PANE.margin;
  // The document's own block order, for the clause map and the sidenotes.
  // Nothing to place while the run answered nothing, so nothing is read.
  const documentBlocks = useFolioDocumentBlocks(
    editorRef,
    results.length > 0 ? runId : null,
  );
  // A sidenote hands its finding back to the list: the note is a pointer, the
  // card is the thing. Local to this view, which survives the pane switch.
  const [focusedFindingId, setFocusedFindingId] = useState<
    DocumentReviewFindingRow["id"] | null
  >(null);
  // The sidenote hands back the id it was given; resolving it against the run
  // is what turns it back into a finding this view can point the list at.
  const openInPanel = (findingId: string) => {
    const item = results.find((candidate) => candidate.id === findingId);
    if (item === undefined) {
      return;
    }
    setFocusedFindingId(item.id);
    paneSwap?.onToggle(DOCUMENT_PANE.document);
  };

  const resultsBody = (() => {
    if (marginMode) {
      const { anchored, unanchored } = buildMarginNotes({
        results,
        findingLabel: (finding) => findingLabel(finding, basis.perspective),
        insufficientEvidenceLabel: t("inspector.review.insufficientEvidence"),
      });
      return (
        <ReviewMarginNotes
          blocks={documentBlocks}
          editorRef={editorRef}
          notes={anchored}
          onOpen={openInPanel}
          onScrollToBlock={onScrollToBlock}
          unanchored={unanchored}
        />
      );
    }
    return (
      <div className="flex-1 overflow-y-auto px-2 py-2">
        <ReviewFreshnessNotice
          freshness={freshness}
          onReviewAgain={onReviewAgain}
        />
        {results.length > 0 ? (
          <ReviewResultList
            // A run owns its findings, so the list's opened cards and its
            // filter start from the run being read, not from the one before.
            key={runId}
            decisionPending={decisionPending}
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            entityId={entityId}
            focusItemId={focusedFindingId}
            items={results}
            negotiationBySourceId={negotiationBySourceId}
            onAcceptSuggestion={onAcceptSuggestion}
            onAddCounterpartyNote={onAddCounterpartyNote}
            onDecide={onDecide}
            onSetFlags={onSetFlags}
            onOpenReferenceCitation={onOpenReferenceCitation}
            onRejectSuggestion={onRejectSuggestion}
            onScrollToBlock={onScrollToBlock}
            perspective={basis.perspective}
            readOnly={readOnly}
            references={basis.references}
            suggestions={suggestions}
            targetFileFieldId={targetFileFieldId}
          />
        ) : (
          <NoReviewIssues />
        )}
        {chatSection}
      </div>
    );
  })();

  const [basisOpen, setBasisOpen] = useState(false);
  const basisSentence = buildRunSummarySentence({
    targetName,
    targetVersionNumber,
    references: basis.references,
    playbookName: basis.playbookName,
    playbookProposed: basis.provenance === "ephemeral",
    ...runBasisLabels(
      basis.perspective.type === "party" ? basis.perspective.role : null,
    ),
  });

  return (
    <div className="bg-background flex h-full flex-col">
      <header className="space-y-1.5 border-b px-3 py-2">
        {/* Two lines, whatever the pane width: how far the run got, and one
            row of controls. What exactly was compared is a click away on the
            counts line. The tab above already carries the name; the heading
            stays for the outline and screen readers only. */}
        <h2 className="sr-only">{t("inspector.review.title")}</h2>
        {/* One line: while the worker runs it counts the positions it has
            answered, then it becomes the run's own summary, and what the run
            never measured sits beside it, because a checklist that silently
            omits half the document reads as if the other half were compliant. */}
        {/* One row: run-level controls as glyphs on the left, the counts in
            the middle giving way first, the document's own queue on the
            right. Only what a click opens (the basis sentence, the list of
            what was not compared) drops beneath it. */}
        <div className="flex flex-wrap items-center gap-1">
          <PaneSwapToggle swap={paneSwap} />
          {/* Only a run whose positions were never saved has a playbook to
              make; one that ran against a definition already has one. */}
          {basis.provenance === "ephemeral" && (
            <Tooltip
              content={t("inspector.review.saveAsPlaybook")}
              render={
                <Button
                  aria-busy={saveAsPlaybookPending}
                  aria-label={t("inspector.review.saveAsPlaybook")}
                  onClick={() => {
                    // Busy, not disabled: a disabled trigger loses its
                    // tooltip, and a second click while saving is a no-op.
                    if (!saveAsPlaybookPending) {
                      onSaveAsPlaybook();
                    }
                  }}
                  size="icon-xs"
                  variant="ghost"
                />
              }
            >
              <ClipboardCheckIcon className="size-3.5" />
            </Tooltip>
          )}
          <ReviewExportMenu
            // The counterparty file is the document, so it is addressed by the
            // field it lives on: nothing the run knows is in scope.
            counterparty={
              targetName.length === 0
                ? null
                : { fileFieldId: targetFileFieldId, fileName: targetName }
            }
            runId={runId}
            trigger="glyph"
            workspaceId={workspaceId}
          />
          <Tooltip
            content={t("inspector.review.reviewAgain")}
            render={
              <Button
                aria-label={t("inspector.review.reviewAgain")}
                onClick={onReviewAgain}
                size="icon-xs"
                variant="ghost"
              />
            }
          >
            <RotateCcwIcon className="size-3.5" />
          </Tooltip>
          {/* The counts give way first: while the worker runs they count
              the positions it has answered, then they become the run's own
              summary, with what the run never measured beside them, because
              a checklist that silently omits half the document reads as if
              the other half were compliant. */}
          <div className="text-muted-foreground ms-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-xs tabular-nums">
            <RunHeaderStatusLine
              decided={decisions.decided}
              flagged={flaggedCount}
              progress={runProgress}
              total={results.length}
            />
            <NotComparedDisclosure skipped={basis.skipped} />
          </div>
          <Tooltip
            content={t("inspector.review.basisToggle")}
            render={
              <Button
                aria-expanded={basisOpen}
                aria-label={t("inspector.review.basisToggle")}
                onClick={() => setBasisOpen((current) => !current)}
                size="icon-xs"
                variant="ghost"
              />
            }
          >
            <InfoIcon className="size-3.5" />
          </Tooltip>
          <div className="ms-auto">{queueControls}</div>
          {basisOpen && (
            <p className="text-muted-foreground basis-full text-xs leading-6">
              <BidiText as="span">{basisSentence}</BidiText>
            </p>
          )}
        </div>
      </header>

      <ReviewHistorySection history={history} />

      <DocumentCutNotice documentName={targetName} sources={withheldSources} />

      <TableRunNoticeSection
        notice={tableRunNotice}
        onOpenRun={history.onSelect}
        onReviewAgain={onReviewAgain}
      />

      {fixesWithheld > 0 && (
        <p className="text-muted-foreground shrink-0 border-b px-3 py-1.5 text-xs">
          {t("inspector.review.fixesWithheldNotice")}
        </p>
      )}

      {resultsBody}
    </div>
  );
};

/**
 * One finding as a sidenote: what it is, how it cuts, and the one sentence
 * explaining the difference. Only the flagged positions get a margin — a
 * column of "Compliant" notes beside every clause is wallpaper, and the
 * coverage list is where a reviewer goes to see what was checked.
 */
type MarginNoteSplit = {
  /** Findings pinned to a clause of the reviewed document. */
  anchored: ReviewMarginNote[];
  /** Findings with nothing in the document to pin to. */
  unanchored: Omit<ReviewMarginNote, "blockId">[];
};

const buildMarginNotes = ({
  results,
  findingLabel,
  insufficientEvidenceLabel,
}: {
  results: readonly ReviewResultItem[];
  /** The finding's judgment in words, already bound to the run's side. */
  findingLabel: (finding: ReviewFinding) => string;
  insufficientEvidenceLabel: string;
}): MarginNoteSplit => {
  const notes = results.filter(isReviewDeviation).map((item) => ({
    id: item.id,
    blockId: item.finding.citations.at(0)?.blockId ?? null,
    title: item.title,
    label: findingLabel(item.finding),
    caption: findingCaption(item.finding, insufficientEvidenceLabel),
    accent: isDealBreakingSeverity(item.finding.severity),
  }));
  return {
    // A missing clause cites nothing, because there is nothing in the
    // document to point at; it gets a row under the column instead.
    anchored: notes.flatMap((note) =>
      note.blockId === null ? [] : [{ ...note, blockId: note.blockId }],
    ),
    unanchored: notes.filter((note) => note.blockId === null),
  };
};

/** A run is identified by when it was taken, to the minute: a document can be
 *  reviewed twice in an afternoon. */
const HISTORY_RUN_DATE_FORMAT = {
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  month: "short",
} as const satisfies Intl.DateTimeFormatOptions;

/** What each run status reads as in the history list. Total over the run
 *  lifecycle, so a status added on the server states its word here. */
// A review run has the same lifecycle as any other run the product executes,
// so it reads out of the same words rather than a second set that would drift
// from them one locale at a time.
const RUN_STATUS_LABEL_KEYS = {
  queued: "common.queued",
  running: "flows.status.running",
  completed: "flows.status.completed",
  failed: "flows.status.failed",
  cancelled: "flows.status.cancelled",
} as const satisfies Record<DocumentReviewRunStatus, TranslationKey>;

/**
 * Every review this document has had, newest first, collapsed behind its own
 * count. A run is durable and a document is reviewed more than once, so the
 * earlier ones have to be reachable — but the current review is what the panel
 * is for, so the list opens only when asked for.
 */
const ReviewHistorySection = ({
  history,
}: {
  history: ReviewRunHistoryView;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const viewingHistory = history.mode === "history";
  // A single run that is already on screen is not a history worth offering.
  if (history.runs.length === 0) {
    return null;
  }
  if (
    history.runs.length === 1 &&
    !viewingHistory &&
    history.shownRunId !== null
  ) {
    return null;
  }

  return (
    <section className="shrink-0 border-b px-3 py-1.5">
      <div className="flex items-center gap-2">
        <Button
          aria-expanded={open}
          className="inline-flex"
          onClick={() => setOpen((current) => !current)}
          size="inline"
          variant="muted"
        >
          <span className="inline-flex min-h-11 items-center gap-1 text-xs">
            <DirectionalIcon
              className={cn(
                "size-3.5 transition-transform",
                open && "rotate-90",
              )}
              flip={!open}
              icon={ChevronRightIcon}
            />
            {t("common.history")} ({format.number(history.runs.length)})
          </span>
        </Button>
        {viewingHistory && (
          <Button
            className="ms-auto"
            onClick={history.onBackToLatest}
            size="xs"
            variant="outline"
          >
            {t("inspector.review.history.backToLatest")}
          </Button>
        )}
      </div>
      {open && (
        <ul className="mb-1 space-y-0.5">
          {history.runs.map((run) => (
            <li key={run.id}>
              <ReviewHistoryRow
                onSelect={() => history.onSelect(run.id)}
                run={run}
                shown={run.id === history.shownRunId}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

/** What the History row says about where a run came from. A panel review is
 *  the default kind and says nothing; a table run says so, because its
 *  findings carry no citations or proposed changes. */
const RUN_ORIGIN_LABEL_KEY = {
  worker: null,
  table: "inspector.review.history.fromTable",
} as const satisfies Record<
  DocumentReviewRunSummary["executor"],
  TranslationKey | null
>;

const ReviewHistoryRow = ({
  run,
  shown,
  onSelect,
}: {
  run: DocumentReviewRunSummary;
  shown: boolean;
  onSelect: () => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const runBasisLabels = useRunBasisLabels();
  const decisions = reviewDecisionProgress(run.decisionCounts);
  const originKey = RUN_ORIGIN_LABEL_KEY[run.executor];
  const basis = buildRunHistoryBasisSentence({
    originLabel: originKey === null ? null : t(originKey),
    playbookName: run.basis.playbookName,
    playbookProposed: run.basis.playbookProvenance === "ephemeral",
    references:
      run.basis.referenceCount === 0
        ? null
        : t("inspector.review.history.references", {
            count: run.basis.referenceCount,
          }),
    ...runBasisLabels(run.basis.perspectiveRole),
  });

  return (
    <Button
      aria-current={shown}
      className="flex-col"
      layout="wrap"
      onClick={onSelect}
      selected={shown}
      size="row"
      variant="ghost"
    >
      <span className="flex w-full flex-col items-start gap-0.5 font-normal">
        <span className="flex w-full items-baseline gap-2">
          <span className="text-foreground shrink-0 text-xs tabular-nums">
            {format.dateTime(new Date(run.createdAt), HISTORY_RUN_DATE_FORMAT)}
          </span>
          <TruncatedText
            className="text-muted-foreground flex-1 text-xs"
            render={<BidiText as="span" />}
          >
            {basis}
          </TruncatedText>
          <span className="text-muted-foreground shrink-0 text-xs">
            {t(RUN_STATUS_LABEL_KEYS[run.status])}
          </span>
        </span>
        {decisions.total > 0 && (
          <span className="text-muted-foreground text-xs tabular-nums">
            {t("inspector.review.history.decided", {
              decided: decisions.decided,
              total: decisions.total,
            })}
          </span>
        )}
      </span>
    </Button>
  );
};

type RunHeaderStatusLineProps = {
  progress: ReviewRunProgress | null;
  flagged: number;
  total: number;
  decided: number;
};

/** The header's third line. One element in both states, so the cards below it
 *  do not move when the run finishes. */
const RunHeaderStatusLine = ({
  progress,
  flagged,
  total,
  decided,
}: RunHeaderStatusLineProps) => {
  const t = useTranslations();
  const elapsedMs = useElapsedClock(progress?.startedAt ?? null);
  if (progress !== null) {
    const positions = t("inspector.review.progressPositions", {
      completed: progress.completed,
      total: progress.total,
    });
    return (
      <span>
        {elapsedMs === null
          ? positions
          : `${positions}${SUMMARY_SEPARATOR}${formatElapsedMinutesSeconds(elapsedMs)}`}
      </span>
    );
  }
  if (total === 0) {
    return null;
  }
  return (
    <span>
      {`${t("inspector.review.flaggedPositions", { flagged, total })}${SUMMARY_SEPARATOR}${t("inspector.review.decidedCount", { count: decided })}`}
    </span>
  );
};

/** Panel and main are layout glyphs and mirror under RTL; a sidenote's
 *  meaning is orientation-free, so it does not. */
const PaneDocumentIcon = ({ className }: { className?: string }) => (
  <DirectionalIcon className={cn(className)} icon={PanelRightIcon} />
);
const PaneReviewIcon = ({ className }: { className?: string }) => (
  <DirectionalIcon className={cn(className)} icon={PanelLeftIcon} />
);

/** How each arrangement introduces itself in the control. Total over the pane
 *  vocabulary, so a fourth arrangement has to state its glyph and its words
 *  rather than rendering as a blank segment. */
const PANE_PRESENTATION = {
  document: {
    icon: PaneDocumentIcon,
    labelKey: "inspector.review.pane.document",
  },
  review: { icon: PaneReviewIcon, labelKey: "inspector.review.pane.review" },
  margin: {
    icon: StickyNoteIcon,
    labelKey: "inspector.review.pane.margin",
  },
} as const satisfies Record<
  DocumentPane,
  { icon: ComponentType<{ className?: string }>; labelKey: TranslationKey }
>;

/** The order the control offers them, narrowest column first. */
const PANE_ORDER = [
  DOCUMENT_PANE.document,
  DOCUMENT_PANE.review,
  DOCUMENT_PANE.margin,
] as const satisfies readonly DocumentPane[];

type UnofferedPane = Exclude<DocumentPane, (typeof PANE_ORDER)[number]>;
true satisfies UnofferedPane extends never ? true : never;

/**
 * Move the review between the panes. Two documents' worth of prose does not
 * fit an inspector column, so a reviewer reading passages side by side wants
 * the wide pane; a reviewer editing wants the document there instead; and a
 * reviewer reading the deal end to end wants the findings in the margin.
 */
const PaneSwapToggle = ({ swap }: { swap: ReviewPaneSwap | null }) => {
  const t = useTranslations();
  if (swap === null) {
    return null;
  }
  return (
    <SegmentedIconToggle
      onChange={swap.onToggle}
      options={PANE_ORDER.map((pane) => ({
        value: pane,
        icon: PANE_PRESENTATION[pane].icon,
        label: t(PANE_PRESENTATION[pane].labelKey),
      }))}
      size="touch"
      value={swap.pane}
    />
  );
};

/** Which notice a pinned playbook calls for, or none while it is still the one
 *  an author would run today. Total over the freshness vocabulary. */
const PLAYBOOK_FRESHNESS_NOTICE = {
  current: null,
  stale: "inspector.review.playbookOutdated",
  missing: "inspector.review.playbookDeleted",
} as const satisfies Record<ReviewPlaybookFreshness, TranslationKey | null>;

type ReviewFreshnessNoticeKey =
  | "inspector.review.documentChanged"
  | NonNullable<
      (typeof PLAYBOOK_FRESHNESS_NOTICE)[keyof typeof PLAYBOOK_FRESHNESS_NOTICE]
    >;

/**
 * What this review has fallen behind. Both notices are shown together when
 * both apply: they are different reasons to run again, and a reviewer deciding
 * findings should see each one.
 */
const ReviewFreshnessNotice = ({
  freshness,
  onReviewAgain,
}: {
  freshness: ReviewRunFreshness;
  onReviewAgain: () => void;
}) => {
  const t = useTranslations();
  // Literal key union rather than TranslationKey: these messages carry no ICU
  // arguments, and the narrow type keeps the one-argument `t(key)` overload.
  const notices: ReviewFreshnessNoticeKey[] = [];
  if (freshness.documentChanged) {
    notices.push("inspector.review.documentChanged");
  }
  const playbookNotice = PLAYBOOK_FRESHNESS_NOTICE[freshness.playbook];
  if (playbookNotice !== null) {
    notices.push(playbookNotice);
  }
  if (notices.length === 0) {
    return null;
  }

  return (
    // A statement of fact, not an alarm: the usual reason the document moved
    // on is the reviewer accepting this run's own changes.
    <div className="text-muted-foreground mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 text-xs">
      {notices.map((notice) => (
        <span key={notice}>{t(notice)}</span>
      ))}
      {/* A run whose playbook was deleted is a record of what was reviewed,
          not something that can be measured again against that playbook. */}
      {freshness.playbook !== "missing" && (
        <Button
          className="h-auto min-h-0 p-0"
          onClick={onReviewAgain}
          size="xs"
          variant="link"
        >
          {t("inspector.review.reviewAgain")}
        </Button>
      )}
    </div>
  );
};

const TableRunNextStep = ({
  notice,
  onOpenRun,
  onReviewAgain,
}: {
  notice: Exclude<TableRunNotice, { type: "none" | "explanation-only" }>;
  onOpenRun: (runId: string) => void;
  onReviewAgain: () => void;
}) => {
  const t = useTranslations();
  switch (notice.type) {
    case "open-full-review":
      return (
        <>
          {t.rich("inspector.review.tableRunNotice.openFullReview", {
            link: (chunks) => (
              <Button
                onClick={() => onOpenRun(notice.runId)}
                size="inline"
                variant="link"
              >
                {chunks}
              </Button>
            ),
          })}
        </>
      );
    case "run-another-review":
      return (
        <>
          {t.rich("inspector.review.tableRunNotice.runAnotherReview", {
            label: t("inspector.review.reviewAgain"),
            action: (chunks) => (
              <Button onClick={onReviewAgain} size="inline" variant="link">
                {chunks}
              </Button>
            ),
          })}
        </>
      );
    default:
      notice satisfies never;
      return panic("Unhandled table run notice");
  }
};

/**
 * Says the findings rest on part of the document. It sits with the table-run
 * notice so the margin layout shows it too.
 */
const DocumentCutNotice = ({
  documentName,
  sources,
}: {
  documentName: string;
  sources: readonly ReviewRunWithheldSource[];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const share = withheldTextShare(sources);
  if (share === null) {
    return null;
  }
  return (
    <section
      className="text-muted-foreground shrink-0 border-b px-3 py-1.5 text-xs"
      role="note"
    >
      <p>
        {t.rich("inspector.review.documentCutNotice", {
          documentName,
          percent: format.number(share, { style: "percent" }),
          strong: (chunks) => (
            <strong className="text-foreground font-medium">{chunks}</strong>
          ),
        })}
      </p>
    </section>
  );
};

/**
 * Why these findings have no links or proposed changes. It sits outside the
 * findings list so the margin layout shows it too: that is where findings with
 * nothing to pin to are most puzzling.
 */
const TableRunNoticeSection = ({
  notice,
  onOpenRun,
  onReviewAgain,
}: {
  notice: TableRunNotice;
  onOpenRun: (runId: string) => void;
  onReviewAgain: () => void;
}) => {
  const t = useTranslations();
  if (notice.type === "none") {
    return null;
  }
  return (
    <section className="text-muted-foreground shrink-0 space-y-1 border-b px-3 py-1.5 text-xs">
      <p>
        {t.rich("inspector.review.tableRunNotice.origin", {
          strong: (chunks) => (
            <strong className="text-foreground font-medium">{chunks}</strong>
          ),
        })}
      </p>
      {notice.type !== "explanation-only" && (
        <p>
          <TableRunNextStep
            notice={notice}
            onOpenRun={onOpenRun}
            onReviewAgain={onReviewAgain}
          />
        </p>
      )}
    </section>
  );
};

const NoReviewIssues = () => {
  const t = useTranslations();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 px-6 py-8 text-center">
      <CheckIcon className="text-success mb-1 size-5" />
      <p className="text-foreground text-sm font-medium">
        {t("knowledge.playbooks.review.noFindings")}
      </p>
    </div>
  );
};

type ReviewResultListProps = {
  entityId: string;
  items: readonly ReviewResultItem[];
  /** A finding another surface asked the list to open — a clause-map segment,
   *  a sidenote. `null` when nobody asked. */
  focusItemId: DocumentReviewFindingRow["id"] | null;
  references: readonly ReferenceFile[];
  perspective: ReviewPerspective;
  targetFileFieldId: string;
  decisionPending: boolean;
  readOnly: boolean;
  negotiationBySourceId: ReadonlyMap<string, Negotiation>;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  suggestions: readonly ReviewSuggestion[];
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  onAddCounterpartyNote: (
    findingId: DocumentReviewFindingRow["id"],
    blockId: string,
    note: string,
  ) => Promise<boolean>;
  onDecide: (
    findingId: DocumentReviewFindingRow["id"],
    decision: DocumentReviewDecision,
  ) => void;
  onSetFlags: SetReviewFindingFlags;
  onOpenReferenceCitation: (referenceFieldId: string, blockId: string) => void;
  onScrollToBlock: (blockId: string) => void;
};

const ReviewResultList = ({
  entityId,
  items,
  focusItemId,
  references,
  perspective,
  targetFileFieldId,
  decisionPending,
  readOnly,
  negotiationBySourceId,
  continueDraft,
  editorAvailable,
  suggestions,
  onAcceptSuggestion,
  onAddCounterpartyNote,
  onDecide,
  onSetFlags,
  onOpenReferenceCitation,
  onRejectSuggestion,
  onScrollToBlock,
}: ReviewResultListProps) => {
  const t = useTranslations();
  // Every quote on the list in one read. Asked over the whole run rather than
  // the visible tab, so switching filters or opening a card never costs a
  // round trip for words the list already holds.
  const passageTexts = useReferencePassageTexts(resultReferencePassages(items));
  // Severity first, then the order the positions were confirmed in; nothing
  // about the verdict moves a row, so a position keeps its place across runs.
  const orderedItems = sortReviewResultItems(items);
  const deviations = orderedItems.filter(isUndecidedDeviation);
  // A list mounted with a finding already named (a sidenote click swapped the
  // pane) opens on that finding, in whichever tab shows it.
  const focusedOnMount =
    focusItemId !== null && orderedItems.some((item) => item.id === focusItemId)
      ? focusItemId
      : null;
  const tabs = {
    coverage: {
      items: orderedItems,
      label: t("inspector.review.filterCoverage"),
    },
    deviations: {
      items: deviations,
      label: t("inspector.review.filterDeviations"),
    },
  };
  const [filter, setFilter] = useState<keyof typeof tabs>(() => {
    if (focusedOnMount !== null) {
      return deviations.some((item) => item.id === focusedOnMount)
        ? "deviations"
        : "coverage";
    }
    return deviations.length > 0 ? "deviations" : "coverage";
  });
  // Narrows whichever list the tabs chose to one flag. Off by default: the
  // chips exist to find flagged work again, not to hide anything on arrival.
  const [flagFilter, setFlagFilter] = useState<ReviewFlag | null>(null);
  // Cards open and close on their own: opening one never closes another, so
  // nothing below the pointer moves except the card that was clicked.
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => {
    const first =
      focusedOnMount ?? deviations.at(0)?.id ?? orderedItems.at(0)?.id ?? null;
    return new Set(first === null ? [] : [first]);
  });
  const openCard = (id: string) =>
    setExpandedIds((current) =>
      current.has(id) ? current : new Set([...current, id]),
    );
  const toggleCard = (id: string) =>
    setExpandedIds((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  // A finding named from outside opens whatever filter shows it. Adjusted
  // during render (React's own pattern) rather than in an effect, so the card
  // is already open in the commit the request arrives in.
  const [answeredFocusId, setAnsweredFocusId] = useState(focusItemId);
  if (focusItemId !== answeredFocusId) {
    setAnsweredFocusId(focusItemId);
    if (focusItemId !== null) {
      openCard(focusItemId);
      setFlagFilter(null);
      if (!deviations.some((item) => item.id === focusItemId)) {
        setFilter("coverage");
      }
    }
  }

  // Counted over the whole run rather than the chosen tab, so a chip's number
  // means "flagged in this review" and does not move when the tab does.
  const flagCounts = tallyReviewFlags(orderedItems);
  const tabItems = tabs[filter].items;
  const visibleItems =
    flagFilter === null
      ? tabItems
      : tabItems.filter((item) => item.flags.includes(flagFilter));

  // Bring the opened card into view. The detail panel carries the id and only
  // exists once expanded, which the commit above has already done.
  useExternalSyncEffect(() => {
    if (focusItemId === null) {
      return;
    }
    document
      .querySelector(`#${CSS.escape(`review-result-${focusItemId}`)}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusItemId]);

  // The floating bar and the chat list read the same focused suggestion; a
  // finding whose fix was staged as that suggestion opens and scrolls into
  // view here too, so the two lists can never point at different changes.
  const focusedSuggestionId = useReviewStore((state) =>
    getReviewFocusedId(state, entityId),
  );
  const listRef = useRef<HTMLUListElement>(null);
  // Keyed on ids, not on the derived list: the list is a new array every
  // render, and keying on it re-opened the focused card on the very render
  // that collapsed it. Focus moving is the only thing that opens, adjusted
  // during render so the card is open in the commit the focus arrives in.
  const focusedItemId =
    focusedSuggestionId === null
      ? null
      : (orderedItems.find((item) => item.suggestionId === focusedSuggestionId)
          ?.id ?? null);
  const [openedFocusedItemId, setOpenedFocusedItemId] = useState<string | null>(
    null,
  );
  if (focusedItemId !== openedFocusedItemId) {
    setOpenedFocusedItemId(focusedItemId);
    if (focusedItemId !== null) {
      openCard(focusedItemId);
    }
  }
  useExternalSyncEffect(() => {
    if (focusedSuggestionId === null) {
      return;
    }
    listRef.current
      ?.querySelector(
        `[data-suggestion-id="${CSS.escape(focusedSuggestionId)}"]`,
      )
      ?.scrollIntoView({ block: "nearest" });
  }, [focusedSuggestionId, focusedItemId]);

  const suggestionById = new Map<string, (typeof suggestions)[number]>();
  for (const candidate of suggestions) {
    if (!suggestionById.has(candidate.id)) {
      suggestionById.set(candidate.id, candidate);
    }
  }

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <h3 className={REVIEW_SECTION_LABEL_CLASS}>
          {t("inspector.review.results")}
        </h3>
        <div className="bg-muted flex rounded-lg p-0.5">
          {keysOf(tabs).map((key) => (
            <FilterTab
              key={key}
              active={filter === key}
              count={tabs[key].items.length}
              label={tabs[key].label}
              onSelect={() => setFilter(key)}
            />
          ))}
        </div>
      </div>
      <ReviewFlagFilterChips
        counts={flagCounts}
        onSelect={setFlagFilter}
        selected={flagFilter}
      />
      <ul className="space-y-1.5" ref={listRef}>
        {visibleItems.map((item) => (
          <ReviewResultCard
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            decisionPending={decisionPending}
            expanded={expandedIds.has(item.id)}
            item={item}
            key={item.id}
            negotiation={negotiationBySourceId.get(item.positionId)}
            onAcceptSuggestion={onAcceptSuggestion}
            onAddCounterpartyNote={onAddCounterpartyNote}
            onDecide={onDecide}
            onSetFlags={onSetFlags}
            onOpenReferenceCitation={onOpenReferenceCitation}
            onRejectSuggestion={onRejectSuggestion}
            onScrollToBlock={onScrollToBlock}
            // Opening a card is looking at its change: the document focuses
            // the same suggestion, which is what paints its redline in place.
            onToggle={() => {
              const opening = !expandedIds.has(item.id);
              toggleCard(item.id);
              if (opening && item.suggestionId !== null) {
                useReviewStore
                  .getState()
                  .setFocusedId(entityId, item.suggestionId);
              }
            }}
            passageTexts={passageTexts}
            perspective={perspective}
            readOnly={readOnly}
            references={references}
            suggestion={
              item.suggestionId === null
                ? undefined
                : suggestionById.get(item.suggestionId)
            }
            targetFileFieldId={targetFileFieldId}
          />
        ))}
      </ul>
      {visibleItems.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-1 px-6 py-8 text-center">
          <CheckIcon className="text-success mb-1 size-5" />
          <p className="text-foreground text-sm font-medium">
            {/* An empty "Deviations" list means one of two different things:
                the run flagged nothing, or a reviewer has answered everything
                it flagged. */}
            {items.some(isReviewDeviation)
              ? t("inspector.review.allDecided")
              : t("inspector.review.noMaterialDifferences")}
          </p>
        </div>
      )}
    </section>
  );
};

const FilterTab = ({
  active,
  count,
  label,
  onSelect,
}: {
  active: boolean;
  count: number;
  label: string;
  onSelect: () => void;
}) => {
  const format = useFormatter();
  return (
    // A segment of the track: the active one is raised on the background.
    <Button
      aria-pressed={active}
      className="min-h-11"
      onClick={onSelect}
      selected={active}
      size="sm"
      variant="muted"
    >
      <span className="tabular-nums">
        {label} {format.number(count)}
      </span>
    </Button>
  );
};

/**
 * One chip per reviewer flag, with how many findings wear it.
 *
 * Absent entirely until something is flagged: a row of five zeroes is chrome
 * for a feature nobody has used yet. Once it appears every flag keeps its
 * chip, so clearing the last of one does not make the row jump.
 *
 * Glyph and count only — the name is the accessible name and the tooltip. Five
 * named pills would wrap the pane twice and outweigh the findings they filter.
 */
const ReviewFlagFilterChips = ({
  counts,
  selected,
  onSelect,
}: {
  counts: ReviewFlagTally;
  selected: ReviewFlag | null;
  onSelect: (flag: ReviewFlag | null) => void;
}) => {
  const format = useFormatter();
  const getFlagLabel = useReviewFlagLabel();
  if (!REVIEW_FLAGS.some((flag) => counts[flag] > 0)) {
    return null;
  }

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1 px-1">
      {REVIEW_FLAGS.map((flag) => {
        const active = selected === flag;
        const { color, icon: Icon } = REVIEW_FLAG_PRESENTATION[flag];
        const label = getFlagLabel(flag);
        return (
          <Button
            aria-label={label}
            aria-pressed={active}
            key={flag}
            onClick={() => onSelect(active ? null : flag)}
            selected={active}
            size="chip"
            tooltip={label}
            variant="muted"
          >
            <Icon className="size-3.5 shrink-0" style={{ color }} />
            <span className="tabular-nums">{format.number(counts[flag])}</span>
          </Button>
        );
      })}
    </div>
  );
};

type ReviewResultCardProps = {
  item: ReviewResultItem;
  references: readonly ReferenceFile[];
  perspective: ReviewPerspective;
  targetFileFieldId: string;
  decisionPending: boolean;
  readOnly: boolean;
  negotiation: Negotiation | undefined;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  expanded: boolean;
  suggestion: ReviewSuggestion | undefined;
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  onAddCounterpartyNote: (
    findingId: DocumentReviewFindingRow["id"],
    blockId: string,
    note: string,
  ) => Promise<boolean>;
  onDecide: (
    findingId: DocumentReviewFindingRow["id"],
    decision: DocumentReviewDecision,
  ) => void;
  onSetFlags: SetReviewFindingFlags;
  onToggle: () => void;
  onOpenReferenceCitation: (referenceFieldId: string, blockId: string) => void;
  onScrollToBlock: (blockId: string, text?: string) => void;
  /** The words behind every reference quote on the list this card sits in. */
  passageTexts: ReferencePassageTexts;
};

/** The reference a finding's standard was quoted from, when every cited group
 *  names the same one. `null` when the finding cites no reference, or cites
 *  more than one — a mixed standard gets no more specific a label than
 *  "Standard" on its own. */
const singleReferenceFieldId = (finding: ReviewFinding): string | null => {
  const groups = referenceCitationGroups(finding);
  const fieldIds = new Set(groups.map((group) => group.fileFieldId));
  const [first] = groups;
  return fieldIds.size === 1 && first !== undefined ? first.fileFieldId : null;
};

/**
 * One finding: what the document says, what the standard says, and what the
 * difference is. The judgment is one muted phrase at the end of the header —
 * words, because a reviewer opening this for the first time has no legend for
 * a glyph — so nothing here is a chip stack.
 */
const ReviewResultCard = ({
  item,
  references,
  perspective,
  targetFileFieldId,
  decisionPending,
  readOnly,
  negotiation,
  continueDraft,
  editorAvailable,
  expanded,
  suggestion,
  onAcceptSuggestion,
  onAddCounterpartyNote,
  onDecide,
  onSetFlags,
  onOpenReferenceCitation,
  onRejectSuggestion,
  onScrollToBlock,
  onToggle,
  passageTexts,
}: ReviewResultCardProps) => {
  const t = useTranslations();
  const { findingHeaderLabel, impactLabel } = useReviewLabels();
  const detailId = `review-result-${item.id}`;
  const { finding } = item;
  const judgment = findingHeaderLabel(finding, perspective);
  const standardPassages = standardPassagesFor(item, passageTexts.textById);
  // The standard quotes a document this reader cannot open: say so, rather
  // than let the column read as a standard that quoted nothing.
  const standardEmptyLabel =
    findingReferencePassages(finding).length > 0 && !passageTexts.pending
      ? t("inspector.review.passageUnavailable")
      : undefined;
  const targetBlockId = finding.citations.at(0)?.blockId ?? null;
  const caption = findingCaption(
    finding,
    t("inspector.review.insufficientEvidence"),
  );
  const referenceFieldIdByBlockId = new Map(
    referenceCitationGroups(finding).flatMap((group) =>
      group.passages.map((passage) => [passage.blockId, group.fileFieldId]),
    ),
  );
  // The cited passage's own text, so a scroll request can highlight it
  // instead of only flashing the block.
  const citationTextByBlockId = new Map(
    finding.citations.map((citation) => [citation.blockId, citation.text]),
  );
  const scrollToCitedBlock = (blockId: string) =>
    onScrollToBlock(blockId, citationTextByBlockId.get(blockId));
  // The note lands on the cited clause; a finding with no citation has no
  // block to comment on, and the popover is not offered for one.
  const addCounterpartyNote = async (note: string): Promise<boolean> =>
    targetBlockId !== null &&
    (await onAddCounterpartyNote(item.id, targetBlockId, note));
  const singleReferenceId = singleReferenceFieldId(finding);
  const singleReferenceName =
    singleReferenceId === null
      ? undefined
      : referenceNamesByField(references).get(singleReferenceId);
  // The run header already names a lone reference; a card says which one
  // only when the run compared against several and this finding's standard
  // came from one of them.
  const standardLabel =
    singleReferenceName === undefined || references.length < 2
      ? undefined
      : t("inspector.review.standardColumnFrom", { name: singleReferenceName });
  const decisionText = (() => {
    if (suggestion !== undefined && isAcceptedInDraft(suggestion)) {
      return t("inspector.review.acceptedInDraft");
    }
    return item.decision === REVIEW_DECISION.OPEN
      ? null
      : t(decisionLabel(item.decision));
  })();

  return (
    <li
      className={cn(
        // No overflow clipping on the card: the header below is sticky within
        // it, and a clipping ancestor would pin the header to the card's own
        // box instead of the scrolling panel.
        "bg-card rounded-lg border",
        // A decided card recedes while it is collapsed; opening it puts the
        // finding back at full strength so the reviewer can read what they
        // decided about.
        decisionText !== null && !expanded && "opacity-60",
      )}
      data-suggestion-id={suggestion?.id}
    >
      {/* The topic stays in view while a long card scrolls under it, and
          stops with the card, so the reader never loses which finding the
          passages belong to. */}
      <div
        className={cn(
          // The header's hover fill sits on this wrapper, which the plain
          // button fills edge to edge.
          "hover:bg-muted/70 rounded-t-lg",
          // Negative offset by the list's own padding, so the stuck header
          // sits flush with the panel edge instead of a padding-high gap.
          // The card colour keeps the passages from showing through it.
          expanded && "bg-card sticky -top-2 z-10 shadow-xs",
        )}
      >
        <Button
          aria-controls={detailId}
          aria-expanded={expanded}
          className="block w-full"
          onClick={onToggle}
          variant="plain"
        >
          <PositionHeader
            actions={
              <DirectionalIcon
                className={cn(
                  "text-muted-foreground size-4 shrink-0 transition-transform",
                  expanded && "rotate-90",
                )}
                flip={!expanded}
                icon={ChevronRightIcon}
              />
            }
            label={
              <>
                <ReviewFlagGlyphs
                  className="flex shrink-0 items-center gap-1"
                  flags={item.flags}
                />
                {decisionText !== null && (
                  <span className={POSITION_HEADER_META_CLASS}>
                    {decisionText}
                  </span>
                )}
                <span className={cn(POSITION_HEADER_META_CLASS, "text-end")}>
                  {judgment}
                </span>
              </>
            }
            title={
              <BidiText as="span" className="text-foreground font-medium">
                {item.title}
              </BidiText>
            }
          />
        </Button>
      </div>
      {expanded && (
        <div className="space-y-2 border-t px-3 py-3" id={detailId}>
          {/* One sentence first: what the finding is. The comparison below
              is the evidence for it, and the reasoning behind both is a
              click away and not in the way of the next finding. */}
          {caption !== null && (
            <p className="text-foreground text-sm leading-6 text-pretty">
              <BidiText as="span">{firstSentence(caption)}</BidiText>
            </p>
          )}
          <ReviewDeltaView
            delta={finding.delta}
            onShowInDocument={editorAvailable ? scrollToCitedBlock : undefined}
            // Only a standard quoted from a reference has a document to
            // open; an authored one is language the playbook holds, and
            // offering to "show" it would lead nowhere.
            onShowStandardPassage={
              referenceFieldIdByBlockId.size === 0
                ? undefined
                : (blockId) => {
                    const fieldId = referenceFieldIdByBlockId.get(blockId);
                    if (fieldId !== undefined) {
                      onOpenReferenceCitation(fieldId, blockId);
                    }
                  }
            }
            standard={{
              emptyLabel: standardEmptyLabel,
              label: t("inspector.review.standardColumn"),
              passages: standardPassages,
            }}
            standardLabel={standardLabel}
            target={{
              label: t("inspector.review.targetColumn"),
              passages: finding.citations,
            }}
          />
          {/* The standard's own passages did not agree with each other, which
              a reviewer weighing them has to know. */}
          {finding.consensus === "mixed" && (
            <p className="text-muted-foreground text-sm leading-6">
              {t("inspector.review.referencesDisagree")}
            </p>
          )}
          <WhyDisclosure
            caption={caption}
            finding={finding}
            id={detailId}
            negotiation={negotiation}
            purpose={positionPurpose(item.position)}
          />
          <ReviewCardActions
            decisionPending={decisionPending}
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            item={item}
            readOnly={readOnly}
            onAcceptSuggestion={onAcceptSuggestion}
            onAddCounterpartyNote={addCounterpartyNote}
            onAskInChat={() =>
              useInspectorCommandStore.getState().requestFileChatDraft({
                fileFieldId: targetFileFieldId,
                handoff: {
                  type: "prose",
                  delivery: FILE_CHAT_DRAFT_DELIVERY.draft,
                  markdown: buildFindingChatDraft({
                    item,
                    passageTextById: passageTexts.textById,
                    references,
                    impactLabel: isDirectedImpact(finding.impact)
                      ? impactLabel(finding.impact, perspective)
                      : null,
                    labels: {
                      finding: t("inspector.review.chatDraft.finding"),
                      impact: t("inspector.review.chatDraft.impact"),
                      issue: t("inspector.review.chatDraft.issue"),
                      question: t("inspector.review.chatDraft.question"),
                      rationale: t("inspector.review.chatDraft.rationale"),
                      recommendation: t("inspector.review.recommendation"),
                      reference: t("inspector.review.referenceDocument"),
                      target: t("inspector.review.targetDocument"),
                    },
                  }),
                },
              })
            }
            onDecide={(decision) => onDecide(item.id, decision)}
            onSetFlags={(flags) => onSetFlags(item.id, item.decision, flags)}
            onRejectSuggestion={onRejectSuggestion}
            onScrollToBlock={scrollToCitedBlock}
            suggestion={suggestion}
            targetBlockId={targetBlockId}
          />
        </div>
      )}
    </li>
  );
};

/**
 * Everything behind the card's one caption sentence.
 *
 * The card answers "what is different"; this answers "why we say so" — the
 * full reasoning, the rule or passage the verdict was decided by, what to say
 * about it, and what to do. Collapsed, it costs one text button; the reviewer
 * who trusts the comparison never pays for the argument behind it.
 */
const WhyDisclosure = ({
  caption,
  finding,
  id,
  negotiation,
  purpose,
}: {
  /** The whole caption, of which the card showed the first sentence. */
  caption: string | null;
  finding: ReviewFinding;
  /** The card's detail id; the panel derives its own from it. */
  id: string;
  negotiation: Negotiation | undefined;
  /** What the term is for, when the position states it. First inside the
   *  disclosure: it is the ground the rest of the argument stands on. */
  purpose: string | null;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const panelId = `${id}-why`;
  // A reference comparison carries its text as the caption and again in
  // `rationale` for readers of that field alone; the panel shows a text once.
  // Only a rationale that says something the caption does not is a second
  // paragraph here.
  const rationale =
    finding.rationale !== null && finding.rationale.trim() !== caption?.trim()
      ? finding.rationale
      : null;
  const fullCaption =
    caption !== null && firstSentence(caption) !== caption.trim()
      ? caption
      : null;
  const hasNegotiation =
    negotiation !== undefined &&
    finding.verdict !== null &&
    isNegotiableVerdict(finding.verdict);
  const hasWhy =
    purpose !== null ||
    fullCaption !== null ||
    (rationale !== null && rationale.length > 0) ||
    finding.matchedRef !== undefined ||
    typeof finding.recommendation === "string" ||
    hasNegotiation;
  if (!hasWhy) {
    return null;
  }

  return (
    <div>
      <Button
        aria-controls={panelId}
        aria-expanded={open}
        className="-mx-1 flex"
        onClick={() => setOpen(!open)}
        size="inline"
        variant="muted"
      >
        <span className="flex min-h-8 items-center gap-1 px-1 text-xs">
          <DirectionalIcon
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
            flip={!open}
            icon={ChevronRightIcon}
          />
          {t("inspector.review.why")}
        </span>
      </Button>
      {/* One voice inside: muted prose, a lead-in in the text colour where a
          paragraph answers a named question. The recommendation is not
          louder than the reasoning; the redline above it is what acts. */}
      {open && (
        <div className="space-y-2 pt-1" id={panelId}>
          {purpose !== null && (
            <p className="text-muted-foreground text-sm leading-6 text-pretty">
              <span className="text-foreground font-medium">
                {t("inspector.review.whyItMatters")}
              </span>{" "}
              <BidiText as="span">{purpose}</BidiText>
            </p>
          )}
          {fullCaption !== null && (
            <p className="text-muted-foreground text-sm leading-6 text-pretty">
              <BidiText as="span">{fullCaption}</BidiText>
            </p>
          )}
          {rationale !== null && rationale.length > 0 && (
            <p className="text-muted-foreground text-sm leading-6 text-pretty">
              <BidiText as="span">{rationale}</BidiText>
            </p>
          )}
          <MatchedRefLine matchedRef={finding.matchedRef} />
          <NegotiationBlock
            negotiation={negotiation}
            verdict={finding.verdict}
          />
          {typeof finding.recommendation === "string" && (
            <p className="text-muted-foreground text-sm leading-6 text-pretty">
              <span className="text-foreground font-medium">
                {t("inspector.review.recommendation")}
              </span>{" "}
              <BidiText as="span">{finding.recommendation}</BidiText>
            </p>
          )}
        </div>
      )}
    </div>
  );
};

const ReviewRedlines = ({
  suggestion,
  rejected,
}: {
  suggestion: ReviewSuggestion;
  rejected: boolean;
}) =>
  (suggestion.reviewPreviews ?? [suggestion.preview]).map((preview, index) => {
    const operation = suggestion.reviewBatch?.at(index);
    return (
      <RedlinePreview
        key={operation?.id ?? suggestion.id}
        preview={preview}
        rejected={rejected}
        srSummary={
          operation === undefined
            ? suggestion.summary
            : summarizeOperation(operation)
        }
      />
    );
  });

type ReviewCardActionsProps = {
  item: ReviewResultItem;
  suggestion: ReviewSuggestion | undefined;
  decisionPending: boolean;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  readOnly: boolean;
  targetBlockId: string | null;
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  onAddCounterpartyNote: (note: string) => Promise<boolean>;
  onAskInChat: () => void;
  onDecide: (decision: DocumentReviewDecision) => void;
  onSetFlags: (flags: readonly ReviewFlag[]) => void;
  onScrollToBlock: (blockId: string) => void;
};

/**
 * What a reviewer can do about one finding.
 *
 * A finding whose fix was staged as a DOCX suggestion is accepted and rejected
 * through that suggestion — the same gesture as the panel and the floating bar,
 * resolving the finding on the server in the same write. A finding with no
 * wording to propose keeps its own disposition.
 */
const ReviewCardActions = ({
  item,
  suggestion,
  decisionPending,
  continueDraft,
  editorAvailable,
  readOnly,
  targetBlockId,
  onAcceptSuggestion,
  onAddCounterpartyNote,
  onAskInChat,
  onDecide,
  onSetFlags,
  onRejectSuggestion,
  onScrollToBlock,
}: ReviewCardActionsProps) => {
  const t = useTranslations();

  return (
    <section
      aria-label={t("inspector.review.decision")}
      className="space-y-2 border-t pt-3"
    >
      {/* The change the buttons below act on, shown where the decision is
          taken. The same preview the chat's cards render; without it the card
          asked for a verdict on wording it never showed. */}
      {suggestion !== undefined && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className={REVIEW_SECTION_LABEL_CLASS}>
              {t("inspector.review.proposedChange")}
            </span>
            {targetBlockId !== null && (
              <Button
                disabled={!editorAvailable}
                disabledReason={t("inspector.review.noEditor")}
                onClick={() => onScrollToBlock(targetBlockId)}
                size="xs"
                variant="muted"
              >
                {t("inspector.review.showInDocument")}
              </Button>
            )}
          </div>
          <ReviewRedlines
            suggestion={suggestion}
            rejected={suggestion.status === "rejected"}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {readOnly ? (
          <span className="text-muted-foreground text-xs">
            {t("inspector.review.readOnlyRun")}
          </span>
        ) : (
          <FindingResolution
            decisionPending={decisionPending}
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            item={item}
            onAcceptSuggestion={onAcceptSuggestion}
            onDecide={onDecide}
            onRejectSuggestion={onRejectSuggestion}
            suggestion={suggestion}
          />
        )}
        {suggestion === undefined && targetBlockId !== null && (
          <Button
            className="text-muted-foreground hover:text-foreground h-7 px-2"
            disabled={!editorAvailable}
            disabledReason={t("inspector.review.noEditor")}
            onClick={() => onScrollToBlock(targetBlockId)}
            size="sm"
            variant="ghost"
          >
            {t("inspector.review.showInDocument")}
          </Button>
        )}
      </div>
      {/* What a reviewer does besides deciding: a note into the draft, a flag
          for later, a question. Quieter and on its own row, so the decision
          row reads as one. */}
      <div className="flex flex-wrap items-center gap-1">
        {targetBlockId !== null && (
          <CounterpartyNotePopover
            disabled={!editorAvailable}
            onSubmit={onAddCounterpartyNote}
          />
        )}
        {!readOnly && (
          <FindingFlagMenu flags={item.flags} onSetFlags={onSetFlags} />
        )}
        <CapabilityAction action={{ capability: "ai" }} surface="control">
          {(capabilityProps) => (
            <Button
              className="text-muted-foreground hover:text-foreground ms-auto h-7 px-2"
              onClick={onAskInChat}
              size="sm"
              variant="ghost"
              {...capabilityProps}
            >
              <MessageSquareIcon className="me-1 size-3.5" />
              {t("common.askInChat")}
            </Button>
          )}
        </CapabilityAction>
      </div>
    </section>
  );
};

/**
 * The reviewer flags on this finding, set through the same rows the files
 * table's cell menu offers — one vocabulary, one control.
 *
 * A flag is orthogonal to the decision: it survives accepting, dismissing and
 * reopening, and it carries onto the next run's finding when that run repeats
 * this one.
 */
const FindingFlagMenu = ({
  flags,
  onSetFlags,
}: {
  flags: readonly ReviewFlag[];
  onSetFlags: (flags: readonly ReviewFlag[]) => void;
}) => {
  const t = useTranslations();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            className="text-muted-foreground hover:text-foreground h-7 px-2"
            size="sm"
            variant="ghost"
          />
        }
      >
        {flags.length > 0 ? (
          <ReviewFlagGlyphs
            className="me-1 flex items-center gap-1"
            flags={flags}
          />
        ) : (
          <FlagIcon className="me-1 size-3.5" />
        )}
        {t("inspector.review.flag")}
      </MenuTrigger>
      <MenuPopup className="min-w-44">
        <ReviewFlagMenuItems
          active={flags}
          onToggle={(flag) =>
            onSetFlags(
              flags.includes(flag)
                ? flags.filter((current) => current !== flag)
                : [...flags, flag],
            )
          }
        />
      </MenuPopup>
    </Menu>
  );
};

/**
 * Which resolution a finding offers, decided by what its fix became.
 *
 * A staged suggestion owns the answer: accepting it resolves the finding in
 * the same server write, so the card never records a second, parallel
 * disposition. Only a finding that proposed no wording decides for itself.
 */
const FindingResolution = ({
  item,
  suggestion,
  decisionPending,
  continueDraft,
  editorAvailable,
  onAcceptSuggestion,
  onDecide,
  onRejectSuggestion,
}: {
  item: ReviewResultItem;
  suggestion: ReviewSuggestion | undefined;
  decisionPending: boolean;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  onAcceptSuggestion: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion: (suggestion: ReviewSuggestion) => void;
  onDecide: (decision: DocumentReviewDecision) => void;
}) => {
  const t = useTranslations();
  if (suggestion !== undefined) {
    return (
      <SuggestionButtons
        continueDraft={continueDraft}
        editorAvailable={editorAvailable}
        onAccept={() => onAcceptSuggestion(suggestion)}
        onReject={() => onRejectSuggestion(suggestion)}
        suggestion={suggestion}
      />
    );
  }
  if (item.suggestionId === null) {
    return (
      <FindingDecisionButtons
        decision={item.decision}
        onDecide={onDecide}
        pending={decisionPending}
      />
    );
  }
  // The run staged a redline for this finding, but the suggestion it lives on
  // is not loaded: the document's editor is not open, or not ready to build it.
  // Deciding here would answer the finding without touching the change it
  // stands for; the reviewer opens the document and resolves it there.
  return (
    <span className="text-muted-foreground text-xs">
      {t("inspector.review.suggestionStaged")}
    </span>
  );
};

const FindingDecisionButtons = ({
  decision,
  pending,
  onDecide,
}: {
  decision: DocumentReviewDecision;
  pending: boolean;
  onDecide: (decision: DocumentReviewDecision) => void;
}) => {
  const t = useTranslations();
  if (decision !== REVIEW_DECISION.OPEN) {
    return (
      <Button
        className="h-7 px-2.5"
        disabled={pending}
        disabledReason={t("docxReview.applyingReviewDecision")}
        onClick={() => onDecide(REVIEW_DECISION.OPEN)}
        size="sm"
        variant="ghost"
      >
        <RotateCcwIcon className="me-1 size-3.5" />
        {t("inspector.review.reopen")}
      </Button>
    );
  }
  return (
    <>
      <Button
        className="h-7 px-2.5"
        disabled={pending}
        disabledReason={t("docxReview.applyingReviewDecision")}
        onClick={() => onDecide(REVIEW_DECISION.ACCEPTED)}
        size="sm"
      >
        <CheckIcon className="me-1 size-3.5" />
        {t("inspector.review.acceptFinding")}
      </Button>
      <Button
        className="h-7 px-2.5"
        disabled={pending}
        disabledReason={t("docxReview.applyingReviewDecision")}
        onClick={() => onDecide(REVIEW_DECISION.DISMISSED)}
        size="sm"
        variant="ghost"
      >
        <XIcon className="me-1 size-3.5" />
        {t("inspector.review.dismissFinding")}
      </Button>
    </>
  );
};

/** The card mirrors the staged suggestion rather than tracking a second copy
 *  of its state: accepting from the panel and accepting from here are the same
 *  write, and both surfaces read the same row. */
const SuggestionButtons = ({
  suggestion,
  continueDraft,
  editorAvailable,
  onAccept,
  onReject,
}: {
  suggestion: ReviewSuggestion;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  onAccept: () => void;
  onReject: () => void;
}) => {
  const t = useTranslations();
  switch (suggestion.status) {
    case "accepted":
    case "accepted-by-other":
      return (
        <>
          <span className="text-muted-foreground flex items-center gap-1 text-xs">
            <CheckIcon className="size-3 shrink-0" />
            {t(
              isAcceptedInDraft(suggestion)
                ? "inspector.review.acceptedInDraft"
                : "inspector.review.decisions.accepted",
            )}
          </span>
          {suggestion.resumedFromDraft === true && continueDraft !== null && (
            <Button
              className="h-7 px-2.5"
              onClick={continueDraft}
              size="sm"
              variant="outline"
            >
              {t("inspector.review.continueDraft")}
            </Button>
          )}
        </>
      );
    case "rejected":
      return (
        <span className="text-muted-foreground text-xs">
          {t("chat.suggestionStatus.rejected")}
        </span>
      );
    case "skipped":
      return (
        <span className="text-muted-foreground text-xs">
          {t("inspector.review.suggestionSkipped")}
        </span>
      );
    case "pending":
    case "applying":
      return (
        <>
          <Button
            className="h-7 px-2.5"
            disabled={!editorAvailable || suggestion.status === "applying"}
            disabledReason={
              suggestion.status === "applying"
                ? t("docxReview.applyingReviewDecision")
                : t("inspector.review.noEditor")
            }
            onClick={onAccept}
            size="sm"
            {...(editorAvailable
              ? {}
              : { tooltip: t("inspector.review.noEditor") })}
          >
            <CheckIcon className="me-1 size-3.5" />
            {t("inspector.review.acceptChange")}
          </Button>
          <Button
            className="h-7 px-2.5"
            disabled={suggestion.status === "applying"}
            disabledReason={t("docxReview.applyingReviewDecision")}
            onClick={onReject}
            size="sm"
            variant="outline"
          >
            <XIcon className="me-1 size-3.5" />
            {t("knowledge.playbooks.review.reject")}
          </Button>
        </>
      );
    default:
      suggestion.status satisfies never;
      return panic(`Unhandled status: ${String(suggestion.status)}`);
  }
};

/**
 * The one path from a review to a comment in the document, and it carries the
 * reviewer's typed text and nothing else: no precedent quote, no verdict, no
 * rationale. Everything the review knows stays in Stella.
 */
const CounterpartyNotePopover = ({
  disabled,
  onSubmit,
}: {
  disabled: boolean;
  onSubmit: (note: string) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const trimmed = counterpartyNoteInput.read(note);

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        disabled={disabled}
        render={
          <Button
            className="text-muted-foreground hover:text-foreground h-7 px-2"
            size="sm"
            variant="ghost"
          />
        }
      >
        <MessageSquareIcon className="me-1 size-3.5" />
        {t("inspector.review.addNote")}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-72" padding="md">
        <div className="space-y-2">
          <Textarea
            aria-label={t("inspector.review.addNote")}
            autoFocus
            className="min-h-[72px] text-sm"
            // Frozen while the write is in flight: an edit typed during the
            // wait would be cleared below by a submission that never carried
            // it, which is the loss this whole path exists to prevent.
            disabled={submitting}
            maxLength={counterpartyNoteInput.maxLength}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t("inspector.review.addNotePlaceholder")}
            value={note}
          />
          <Button
            className="w-full"
            disabled={trimmed.length === 0 || submitting}
            disabledReason={
              submitting ? t("common.saving") : t("inspector.review.enterNote")
            }
            onClick={() => {
              setSubmitting(true);
              detached(
                (async () => {
                  const added = await onSubmit(trimmed);
                  setSubmitting(false);
                  // The text is the reviewer's only copy: clear it and close
                  // the popover once it is in the document, never before.
                  if (added) {
                    setNote("");
                    setOpen(false);
                  }
                })(),
                "playbook-facet.add-counterparty-note",
              );
            }}
            size="sm"
          >
            {t("inspector.review.addNoteSubmit")}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
};

// Additive line under the caption: the fallback that matched or the red line
// that was violated. Tolerant of `matchedRef` being absent (a verdict not
// decided by a specific tier reference).
const MatchedRefLine = ({
  matchedRef,
}: {
  matchedRef: ReviewFinding["matchedRef"];
}) => {
  const t = useTranslations();
  if (matchedRef === undefined) {
    return null;
  }
  const label =
    matchedRef.kind === "fallback"
      ? t("knowledge.playbooks.review.matchedFallback")
      : t("knowledge.playbooks.review.violatedRedLine");
  const text =
    matchedRef.kind === "fallback" && matchedRef.label
      ? `${matchedRef.label}: ${matchedRef.text}`
      : matchedRef.text;
  return (
    <p className="text-muted-foreground text-sm leading-6">
      <span className="text-foreground-strong-muted">{label}</span> {text}
    </p>
  );
};

// Reviewer-facing "what to say" guidance authored on the position, not the
// finding: surfaced only for the verdicts a reviewer would actually raise with
// the counterparty. Tolerant of `negotiation` being absent (the position
// authored no guidance).
const NegotiationBlock = ({
  negotiation,
  verdict,
}: {
  negotiation: Negotiation | undefined;
  verdict: ReviewVerdict | null;
}) => {
  const t = useTranslations();
  if (
    negotiation === undefined ||
    verdict === null ||
    !isNegotiableVerdict(verdict)
  ) {
    return null;
  }
  const { talkingPoints } = negotiation;
  return (
    <div className="border-border/70 mt-1 space-y-1.5 rounded-md border border-dashed p-2">
      <p className={REVIEW_SECTION_LABEL_CLASS}>
        {t("knowledge.playbooks.negotiation.title")}
      </p>
      {negotiation.rationale !== undefined && (
        <p className="text-muted-foreground text-sm leading-6">
          <span className="text-foreground-strong-muted">
            {t("knowledge.playbooks.negotiation.rationaleLabel")}:
          </span>{" "}
          {negotiation.rationale}
        </p>
      )}
      {talkingPoints !== undefined && talkingPoints.length > 0 && (
        <div className="text-sm leading-6">
          <span className="text-foreground-strong-muted">
            {t("knowledge.playbooks.negotiation.talkingPointsLabel")}:
          </span>
          <ul className="text-muted-foreground ms-4 list-disc">
            {talkingPoints.map((point, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- plain authored strings with no stable id; this list is read-only and never reordered from the review facet.
              <li key={index}>{point}</li>
            ))}
          </ul>
        </div>
      )}
      {negotiation.escalation !== undefined && (
        <p className="text-muted-foreground text-sm leading-6">
          <span className="text-foreground-strong-muted">
            {t("knowledge.playbooks.negotiation.escalationLabel")}:
          </span>{" "}
          {negotiation.escalation}
        </p>
      )}
    </div>
  );
};

// The reviewed playbook's positions, keyed by `sourceId` (== `finding.positionId`)
// so a finding can be joined back to the negotiation guidance its position
// authored. Tolerant of the detail query still loading / erroring (empty map).
const negotiationLookup = (
  detail: { positions: PlaybookPositionsValue } | undefined,
): ReadonlyMap<string, Negotiation> => {
  const map = new Map<string, Negotiation>();
  if (!detail) {
    return map;
  }
  for (const position of detail.positions.items) {
    if (position.mode === "graded" && position.negotiation !== undefined) {
      map.set(position.sourceId, position.negotiation);
    }
  }
  return map;
};

// -- helpers --

/** A synthetic block id for a standard that lives in the playbook rather than
 *  in a document: it keys the list row and never resolves to a block. */
const AUTHORED_STANDARD_BLOCK_ID = "authored-standard";

/**
 * What the standard column quotes.
 *
 * A reference standard quotes the passages the run cited. A tier ladder quotes
 * its ideal language when it is inline (that is the wording the position asks
 * for); failing that, the tier rule the verdict actually matched — the one
 * sentence the finding was decided by.
 */
const standardPassagesFor = (
  { finding, position }: ReviewResultItem,
  passageTextById: ReadonlyMap<string, string>,
): readonly DeltaCitation[] => {
  const pinned = findingReferencePassages(finding);
  // A finding that quoted a reference is answered by that reference or by
  // nothing: falling back to the playbook's own language would put a standard
  // on screen the run was not measured against.
  if (pinned.length > 0) {
    return quotedPassages(pinned, passageTextById);
  }
  const ideal = tieredIdeal(position);
  if (ideal !== null) {
    return [{ blockId: AUTHORED_STANDARD_BLOCK_ID, text: ideal }];
  }
  const { matchedRef } = finding;
  if (matchedRef !== undefined) {
    return [{ blockId: AUTHORED_STANDARD_BLOCK_ID, text: matchedRef.text }];
  }
  return [];
};

/** What the term is for, as the run pinned it. Only a graded position states
 *  one: an extract position captures a value and takes no side. */
const positionPurpose = (position: PinnedPosition | null): string | null => {
  if (position?.mode !== "graded") {
    return null;
  }
  const purpose = position.purpose?.trim() ?? "";
  return purpose.length === 0 ? null : purpose;
};

const tieredIdeal = (position: PinnedPosition | null): string | null => {
  if (position?.mode !== "graded") {
    return null;
  }
  const { standard } = position;
  if (standard.source !== "tiers") {
    return null;
  }
  const ideal = standard.tiers.acceptable.ideal;
  if (ideal?.source !== "inline") {
    return null;
  }
  const text = ideal.text.trim();
  return text.length === 0 ? null : text;
};

/**
 * The one line under the pair: the comparison in prose, the statement that
 * there was not enough to compare, or the tier match's own reasoning.
 *
 * Takes the already-resolved "not enough evidence" wording rather than the
 * translator: threading `useTranslations`' return type through a helper
 * signature is what makes the message-key union too large to instantiate.
 */
const findingCaption = (
  finding: ReviewFinding,
  insufficientEvidenceLabel: string,
): string | null => {
  const { explanation } = finding;
  if (explanation?.type === "comparison") {
    return explanation.text;
  }
  if (explanation?.type === "insufficient-evidence") {
    return insufficientEvidenceLabel;
  }
  const { rationale } = finding;
  return rationale !== null && rationale.length > 0 ? rationale : null;
};

// -- Changes proposed in the chat --

/** Severity as a word, so the meta slot reads without a legend. Total over the
 *  vocabulary: a new severity must say how it reads rather than render blank. */
const SEVERITY_LABEL_KEY = {
  high: "common.high",
  medium: "common.medium",
  low: "common.low",
  unspecified: "docxReview.severityUnspecified",
} as const satisfies Record<ReviewSeverityKey, TranslationKey>;

/**
 * What a reviewer can do to the whole queue at once: accept everything still
 * pending, stop showing what they have already answered, and see how much is
 * left. Scoped to the document rather than to a group, because the changes are
 * applied to the document — which surface proposed each one does not change
 * what "accept all" means.
 */
const ReviewQueueControls = ({
  changes,
  onAcceptAll,
}: {
  changes: readonly ReviewChange[];
  onAcceptAll: (changes: readonly ReviewChange[]) => Promise<void>;
}) => {
  const t = useTranslations();
  const hideAccepted = useReviewStore((state) => state.hideAccepted);
  const setHideAccepted = useReviewStore((state) => state.setHideAccepted);
  const pending = changes.filter(
    (change) => reviewChangeStatus(change) === "pending",
  );
  if (changes.length === 0) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-center justify-end gap-1">
      <span className="text-muted-foreground me-auto text-xs tabular-nums">
        {t("inspector.review.pendingCount", { count: pending.length })}
      </span>
      <Tooltip
        content={t("docxReview.hideAccepted")}
        render={
          <Button
            aria-label={t("docxReview.hideAccepted")}
            aria-pressed={hideAccepted}
            onClick={() => setHideAccepted(!hideAccepted)}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        {hideAccepted ? (
          <HideIcon className="size-3.5" />
        ) : (
          <EyeIcon className="size-3.5" />
        )}
      </Tooltip>
      <AcceptAllButton
        onAcceptAll={onAcceptAll}
        pendingChanges={pending}
        size="xs"
        variant="outline"
      >
        {t("docxReview.acceptAll")}
      </AcceptAllButton>
    </div>
  );
};

type ChatSuggestionsSectionProps = {
  entityId: string;
  /** The chat's proposals for this document as decisions, in reading order. */
  changes: readonly ReviewChange[];
  /** Rendered on the heading row. The launcher puts the queue controls here;
   *  the results view has its own header for them. */
  controls: ReactNode;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  onAccept: (change: ReviewChange) => void;
  onReject: (change: ReviewChange) => void;
  /** Park the in-document stepper on this change; the floating bar reads the
   *  same focused id, so the two can never point at different changes. */
  onFocus: (change: ReviewChange) => void;
  onScrollToBlock: (blockId: string) => void;
};

/**
 * The changes the chat proposed over this document, as their own group.
 *
 * They answer no position, so they are counted and filtered on their own and
 * stay out of the run's coverage and deviation tallies. Everything else about
 * them is the run's: the same header row, the same accept and reject, the same
 * focused change as the floating stepper.
 */
const ChatSuggestionsSection = ({
  entityId,
  changes,
  controls,
  continueDraft,
  editorAvailable,
  onAccept,
  onReject,
  onFocus,
  onScrollToBlock,
}: ChatSuggestionsSectionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const hideAccepted = useReviewStore((state) => state.hideAccepted);
  const focusedId = useReviewStore((state) =>
    getReviewFocusedId(state, entityId),
  );
  const focusedChangeId =
    changes.find((change) => reviewChangeHasMember(change, focusedId))?.id ??
    null;
  const listRef = useRef<HTMLUListElement>(null);

  // The stepper moved the focus, in the document or from the floating bar:
  // bring the card it landed on into view here too.
  useExternalSyncEffect(() => {
    if (focusedChangeId === null) {
      return;
    }
    listRef.current
      ?.querySelector(`[data-suggestion-id="${CSS.escape(focusedChangeId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusedChangeId]);

  if (changes.length === 0) {
    return null;
  }

  const visible = filterReviewChanges(changes, { hideAccepted });

  return (
    <section className="mt-4">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <h3
          className={cn(REVIEW_SECTION_LABEL_CLASS, "flex items-center gap-2")}
        >
          <span>{t("inspector.review.fromChat")}</span>
          <span className="text-foreground-ghost tabular-nums">
            {format.number(visible.length)}
          </span>
        </h3>
        {controls}
      </div>
      <ul className="space-y-1.5" ref={listRef}>
        {visible.map((change) => (
          <ChatSuggestionCard
            change={change}
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            focused={focusedChangeId === change.id}
            key={change.id}
            onAccept={() => onAccept(change)}
            onFocus={() => onFocus(change)}
            onReject={() => onReject(change)}
            onScrollToBlock={onScrollToBlock}
          />
        ))}
      </ul>
    </section>
  );
};

/**
 * One change the chat proposed: what it does, why, and the redline it would
 * write. The same card shape as a finding — header row, one caption, the
 * comparison, then the actions — so a reviewer reads one list, not two. A
 * deletion run shows each paragraph it removes, in document order.
 */
const ChatSuggestionCard = ({
  change,
  focused,
  continueDraft,
  editorAvailable,
  onAccept,
  onFocus,
  onReject,
  onScrollToBlock,
}: {
  change: ReviewChange;
  focused: boolean;
  continueDraft: ReviewActions["continueDraft"];
  editorAvailable: boolean;
  onAccept: () => void;
  onFocus: () => void;
  onReject: () => void;
  onScrollToBlock: (blockId: string) => void;
}) => {
  const t = useTranslations();
  const summarize = useReviewChangeSummary();
  const { members } = change;
  const [first] = members;
  const status = reviewChangeStatus(change);
  const isResolved = status !== "pending" && status !== "applying";
  const summary = summarize(describeReviewChangeSummary(change));
  // Operations from one tool call often carry the same rationale; say it once.
  const comments = [
    ...new Set(
      members.flatMap((member) =>
        member.comment === undefined ? [] : [member.comment],
      ),
    ),
  ];

  return (
    <li
      className={cn(
        "bg-card overflow-hidden rounded-lg border",
        focused && "ring-ring ring-1",
        isResolved && "opacity-60",
      )}
      data-suggestion-id={change.id}
    >
      <div className="hover:bg-muted/70">
        <Button className="block w-full" onClick={onFocus} variant="plain">
          <PositionHeader
            label={
              <>
                {first.blockLabel !== undefined && (
                  <span className={POSITION_HEADER_META_CLASS}>
                    {first.blockLabel}
                  </span>
                )}
                {first.severity !== "unspecified" && (
                  <span className={cn(POSITION_HEADER_META_CLASS, "text-end")}>
                    {t(SEVERITY_LABEL_KEY[first.severity])}
                  </span>
                )}
              </>
            }
            title={
              <BidiText as="span" className="text-foreground font-medium">
                {summary}
              </BidiText>
            }
          />
        </Button>
      </div>
      <div className="space-y-3 border-t px-3 py-3">
        {comments.map((comment) => (
          <p
            className="text-muted-foreground text-sm leading-6 text-pretty"
            key={comment}
          >
            <BidiText as="span">{comment}</BidiText>
          </p>
        ))}
        {members.map((member) => (
          <ReviewRedlines
            key={member.id}
            suggestion={member}
            rejected={status === "rejected"}
          />
        ))}
        {status === "skipped" && first.skipReason !== undefined && (
          <p className="text-destructive text-xs">
            {t("docxReview.notApplied")}
          </p>
        )}
        <section
          aria-label={t("inspector.review.decision")}
          className="flex flex-wrap items-center gap-2 border-t pt-3"
        >
          <SuggestionButtons
            continueDraft={continueDraft}
            editorAvailable={editorAvailable}
            onAccept={onAccept}
            onReject={onReject}
            suggestion={first}
          />
          <Button
            className="text-muted-foreground hover:text-foreground h-7 px-2"
            disabled={!editorAvailable}
            disabledReason={t("inspector.review.noEditor")}
            onClick={() => onScrollToBlock(first.blockId)}
            size="sm"
            variant="ghost"
          >
            {t("inspector.review.showInDocument")}
          </Button>
        </section>
      </div>
    </li>
  );
};
