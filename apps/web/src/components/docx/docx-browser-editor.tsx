import { useRef, useState } from "react";
/**
 * DocxBrowserEditor — wrapper that manages the edit session lifecycle
 * and renders the Folio DocxEditor.
 */
import type { CSSProperties, ReactNode, RefObject } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { FolioUIProvider, FormattingBar } from "@stll/folio-react";
import type {
  DocxCompatibility,
  DocxEditorCollaboration,
  DocxEditorProps,
  DocxEditorRef,
} from "@stll/folio-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";

import { DocumentUnavailable } from "@/components/viewer/document-unavailable";
import "@stll/folio-react/editor.css";

import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { DocxEditorAiOverlay } from "@/components/docx/docx-editor-ai-overlay";
import { DocxFindBar } from "@/components/docx/docx-find-bar";
import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import { DocxSuggestionsStatus } from "@/components/docx/docx-suggestions-status";
import {
  EvidenceReferencesButton,
  EvidenceReferencesDialog,
} from "@/components/docx/evidence-references";
import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import { RenderStormRegion } from "@/components/render-storm-canary";
import { StatusMessage } from "@/components/route-components";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import type { SharepointDocumentRef } from "@/features/sharepoint/sharepoint-queries";
import { SharepointEditorNotice } from "@/features/sharepoint/sync/sharepoint-conflict-dialog";
import {
  type SharepointPublishSync,
  useSharepointPushAfterPublish,
} from "@/features/sharepoint/sync/use-sharepoint-push-after-publish";
import { folioUIComponents } from "@/lib/folio-ui-components";
import { downloadFile } from "@/lib/utils";
import "@/components/pdf/peek/peek-docx.css";

import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";

import { detached } from "@/lib/detached";

import { CommentedDocxEditor } from "./commented-docx-editor";
import type { DocumentCommentHolder } from "./document-comment-mentions";
import { useIsDocumentBeingLeft } from "./document-leave";
import {
  editSessionErrorDescriptionKey,
  getDocxEditorBlockingError,
  selectDocxBrowserEditorBuffer,
} from "./docx-browser-editor.logic";
import type {
  DocxEditorBlockingError,
  OptimisticPreviewFile,
  PreservedLoadedBuffer,
} from "./docx-browser-editor.logic";
import {
  useDocxDocumentStatusStore,
  useReportDocxDocument,
} from "./docx-document-status-store";
import { resolveDocxDocumentStatus } from "./docx-document-status.logic";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { docxEditorHostKey } from "./docx-editor-host.logic";
import {
  KeptDocumentNotice,
  UnconfirmedDocumentNotice,
} from "./kept-document-notice";
import { UnsavedCopiesNotice } from "./unsaved-copies-notice";
import { useActiveDocxRegistration } from "./use-active-docx-registration";
import { useDocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import type { DocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
import { useDocxCheckpointAutosave } from "./use-docx-checkpoint-autosave";
import { useDocxCompatibility } from "./use-docx-compatibility";
import { useDocxEditOpening } from "./use-docx-edit-opening";
import { useDocxEditorMode } from "./use-docx-editor-mode";
import { useDocxEditorView } from "./use-docx-editor-view";
import {
  DOCX_TIMING_SURFACE,
  useDocxEditorViewport,
} from "./use-docx-editor-viewport";
import type { DocxEditorSurface } from "./use-docx-editor-viewport";
import { useDocxOpenTiming } from "./use-docx-open-timing";
import { useDocxPreviewFile } from "./use-docx-preview-file";
import { useDocxSessionEnding } from "./use-docx-session-ending";
import { useDocxEditSession } from "./use-docx-session-finish";
import type { DocxSessionLeave } from "./use-docx-session-leave";
import { useDocxUnlockTransition } from "./use-docx-unlock-transition";
import { useDraftHistory } from "./use-draft-history";
import type { EditSession } from "./use-edit-session";
import { activeDraft } from "./use-edit-session.logic";
import type { EditSessionState } from "./use-edit-session.logic";
import { useEvidenceReferenceInsertion } from "./use-evidence-reference-insertion";
import type {
  EvidenceReferenceInsertion,
  EvidenceReferencesDialogState,
} from "./use-evidence-reference-insertion";
import { useRetainedStylePickerLabel } from "./use-retained-style-picker-label";
import { useShownDocument } from "./use-shown-document";

const noop = () => undefined;

/** The switch as the editor first shows it; the loading bar takes no press. */
const LOADING_TRACKING_MODE = { isSuggesting: false, onSuggestingChange: noop };
/** The bar of a document that is being left: it has no switch of an edit. */
const CLOSED_TOOLBAR = {
  reason: "viewing-mode",
  onEditAttempt: noop,
} as const;

type DocxBrowserEditorBaseProps = {
  zoomOverlay?: ReactNode;
  workspaceId: string;
  entityId: string;
  fieldId: string;
  propertyId: string;
  initialScrollTop?: number | undefined;
  isEditing?: boolean | undefined;
  onClose: () => void;
  onCompatibilityChange?:
    ((compatibility: DocxCompatibility) => void) | undefined;
  canUnlock: boolean;
  /** Read, not edited: `canUnlock` is false then, and this is why. */
  isOlderVersion: boolean;
  onUnlockedChange?: ((isUnlocked: boolean) => void) | undefined;
  onSaved?: ((fieldId: string) => void) | undefined;
  onScrollTopChange?: ((scrollTop: number) => void) | undefined;
  collaboration?: DocxEditorCollaboration | undefined;
  onWheelZoom?: ((deltaY: number, fitZoom: number) => void) | undefined;
  scaleOffset?: number | undefined;
  hostActionsRef: RefObject<DocxBrowserEditorActions | null>;
  actionsKey?: string | undefined;
  actionsMapRef?: RefObject<Map<string, DocxBrowserEditorActions>> | undefined;
  actionsRef?: RefObject<DocxBrowserEditorActions | null> | undefined;
  actionBarControls?: ReactNode | undefined;
  showActionBar?: boolean | undefined;
  /** Which chrome hosts the editor; selects the find-bar behavior. */
  surface: DocxEditorSurface;
  errorFallback?: ((props: { reset: () => void }) => ReactNode) | undefined;
  onError?: ((error: Error) => void) | undefined;
};

type DocxBrowserEditorProps = DocxBrowserEditorBaseProps;

type DocxBrowserEditorContentProps = DocxBrowserEditorProps & {
  retryingRead: boolean;
  onReadSuccess: () => void;
  evidenceReferencesDialogState: EvidenceReferencesDialogState;
  onEvidenceReferencesDialogStateChange: (
    state: EvidenceReferencesDialogState,
  ) => void;
  sharepoint: SharepointPublishSync;
};

export const DocxBrowserEditor = (props: DocxBrowserEditorProps) => {
  const { entityId, errorFallback, fieldId, onError, workspaceId } = props;
  // The editor itself remounts on a query retry. Keep the retry tied to
  // this file until it reports the replacement document on screen.
  const [retryingRead, setRetryingRead] = useKeyedState(
    docxEditorHostKey({ workspaceId, entityId, fileFieldId: fieldId }),
    false,
  );
  const [evidenceReferencesDialogState, setEvidenceReferencesDialogState] =
    useState<EvidenceReferencesDialogState>("closed");
  // Outside the suspense boundary, so a refusal's prompt outlives the editor
  // reloading on SharePoint's version.
  const sharepoint = useSharepointPushAfterPublish({ workspaceId, entityId });

  return (
    <QuerySuspenseBoundary
      area="docx-browser-editor"
      errorFallback={({ reset }) => (
        <UnavailableEditorReport document={props}>
          {(errorFallback ?? defaultDocxBrowserEditorErrorFallback)({
            reset: () => {
              setRetryingRead(true);
              reset();
            },
          })}
        </UnavailableEditorReport>
      )}
      suspenseFallback={
        retryingRead ? (
          <UnavailableEditorReport document={props}>
            <DocxBrowserEditorPendingFallback {...props} />
          </UnavailableEditorReport>
        ) : (
          <DocxBrowserEditorPendingFallback {...props} />
        )
      }
      onError={onError}
      resetKeys={[workspaceId, fieldId]}
    >
      <RenderStormRegion name="docx-browser-editor">
        <DocxBrowserEditorContent
          {...props}
          retryingRead={retryingRead}
          onReadSuccess={() => setRetryingRead(false)}
          evidenceReferencesDialogState={evidenceReferencesDialogState}
          onEvidenceReferencesDialogStateChange={
            setEvidenceReferencesDialogState
          }
          sharepoint={sharepoint}
        />
      </RenderStormRegion>
    </QuerySuspenseBoundary>
  );
};

/** The editor's optional props are exact: one that is not given is left out. */
const givenEditorOptions = (
  {
    initialScrollTop,
    onScrollTopChange,
  }: Pick<DocxBrowserEditorProps, "initialScrollTop" | "onScrollTopChange">,
  collaboration: DocxEditorProps["collaboration"],
) => ({
  ...(collaboration === undefined ? {} : { collaboration }),
  ...(initialScrollTop === undefined ? {} : { initialScrollTop }),
  ...(onScrollTopChange === undefined ? {} : { onScrollTopChange }),
});

/** Tells the pane whether the document holds work it must not drop. */
const useHeldOpenReport = (
  isHeldOpen: boolean,
  onUnlockedChange: DocxBrowserEditorProps["onUnlockedChange"],
) => {
  useExternalSyncEffect(() => {
    onUnlockedChange?.(isHeldOpen);
  }, [isHeldOpen, onUnlockedChange]);
};

const useDocxEditingSource = (
  props: DocxBrowserEditorContentProps,
  lastEditingBufferRef: RefObject<ArrayBuffer | null>,
  preservedLoadedBufferRef: RefObject<PreservedLoadedBuffer | null>,
) => {
  const {
    workspaceId,
    entityId,
    fieldId,
    propertyId,
    canUnlock,
    collaboration,
    isEditing = true,
    onCompatibilityChange,
  } = props;
  const pendingEditRequestRef = useRef(false);
  const optimisticPreviewRef = useRef<OptimisticPreviewFile | null>(null);
  const finalizedBufferRef = useRef<ArrayBuffer | null>(null);
  const hasSessionChangesRef = useRef(false);
  const editTargetKey = `${workspaceId}:${entityId}:${propertyId}:${fieldId}`;
  const { isPlaceholderData: isPreviewPlaceholderData, previewFile } =
    useDocxPreviewFile({
      fieldId,
      optimisticPreviewRef,
      workspaceId,
    });
  const { compatibility, handleCompatibilityChange, resetCompatibility } =
    useDocxCompatibility({
      editTargetKey,
      isPreviewPlaceholderData,
      onCompatibilityChange,
    });
  const collaborationRuntime = useDocxBrowserCollaboration({
    canUnlock,
    externalCollaboration: collaboration,
    entityId,
    hasSessionChangesRef,
    initiallyRequested:
      isEditing &&
      !isPreviewPlaceholderData &&
      compatibility?.canSafelyEdit === true,
    onVersionPublished: props.sharepoint.pushPublishedVersion,
    propertyId,
    workspaceId,
  });
  const { activeCollaboration, collaborationSession, collaborationState } =
    collaborationRuntime;

  const [autosaveStatus, setAutosaveStatus] =
    useState<AutosaveStatus>("synced");
  const editSession = useDocxEditSession({
    entityId,
    fieldId,
    finalizedBufferRef,
    host: props,
    optimisticPreviewRef,
    preservedLoadedBufferRef,
    previewFile,
    propertyId,
    setAutosaveStatus,
    workspaceId,
  });
  const { state } = editSession;

  useExternalSyncEffect(() => {
    if (optimisticPreviewRef.current?.fieldId === fieldId) {
      return;
    }
    optimisticPreviewRef.current = null;
    finalizedBufferRef.current = null;
    lastEditingBufferRef.current = null;
    hasSessionChangesRef.current = false;
    preservedLoadedBufferRef.current = null;
    pendingEditRequestRef.current = false;
    resetCompatibility();
  }, [
    editTargetKey,
    fieldId,
    resetCompatibility,
    lastEditingBufferRef,
    preservedLoadedBufferRef,
  ]);

  return {
    pendingEditRequestRef,
    optimisticPreviewRef,
    finalizedBufferRef,
    hasSessionChangesRef,
    previewFile,
    compatibility,
    handleCompatibilityChange,
    collaborationRuntime,
    activeCollaboration,
    collaborationSession,
    collaborationState,
    autosaveStatus,
    setAutosaveStatus,
    editSession,
    state,
  };
};

const DocxBrowserEditorContent = (props: DocxBrowserEditorContentProps) => {
  const {
    workspaceId,
    entityId,
    evidenceReferencesDialogState,
    fieldId,
    actionBarControls,
    canUnlock,
    isEditing = true,
    onClose,
    isOlderVersion,
    onEvidenceReferencesDialogStateChange,
    onUnlockedChange,
    scaleOffset = 0,
    showActionBar = true,
    surface,
  } = props;
  const editorRef = useRef<DocxEditorRef>(null);
  const attachEditor = useDocxOpenTiming({ editorRef, fieldId, surface });
  const containerRef = useRef<HTMLDivElement>(null);
  const view = useDocxEditorView({ editorRef, entityId, fieldId, workspaceId });
  const lastEditingBufferRef = useRef<ArrayBuffer | null>(null);
  const preservedLoadedBufferRef = useRef<PreservedLoadedBuffer | null>(null);
  const { composedContainerRef, find, zoomProps } = useDocxEditorViewport({
    containerRef,
    editorRef,
    onWheelZoom: props.onWheelZoom,
    scaleOffset,
    surface,
  });
  const {
    pendingEditRequestRef,
    optimisticPreviewRef,
    finalizedBufferRef,
    hasSessionChangesRef,
    previewFile,
    compatibility,
    handleCompatibilityChange,
    collaborationRuntime,
    activeCollaboration,
    collaborationSession,
    collaborationState,
    autosaveStatus,
    setAutosaveStatus,
    editSession,
    state,
  } = useDocxEditingSource(
    props,
    lastEditingBufferRef,
    preservedLoadedBufferRef,
  );

  // Hold the last editing buffer so the editor doesn't swap to the
  // preview buffer during the save transition (`state` becomes
  // "saving" with no buffer of its own). Without this we'd reload the
  // editor against `previewFile.buffer` for the few hundred ms before
  // the parent unmounts us — and the Stella fallback would flash.
  /* oxlint-disable react/refs -- editing buffers and the derived editor buffer are intentionally latched in refs across the save transition */
  const editorBuffer = resolveAndPreserveDocxEditorBuffer({
    collaborationSeedBuffer: collaborationSession?.seedDocumentBuffer ?? null,
    fieldId,
    lastEditingBufferRef,
    preservedLoadedBufferRef,
    previewBuffer: previewFile?.buffer,
    state,
  });
  /* oxlint-enable react/refs */
  const shown = useShownDocument({
    retryingRead: props.retryingRead,
    onReadSuccess: props.onReadSuccess,
    collaborationSession,
    editorBuffer,
    previewFile,
  });

  const { editorKey, noteDocumentLoaded, noteEditorError, shapesAllowed } =
    shown;
  const isBeingLeft = useIsDocumentBeingLeft({ fieldId, surface });
  const opening = useDocxEditOpening({
    canUnlock,
    collaboration: collaborationRuntime,
    compatibility,
    documentLoad: shown.editLoad,
    editorRef,
    editSession,
    fieldId,
    isBeingLeft,
    isEditing,
    isOlderVersion,
    onClose,
    pendingEditRequestRef,
    previewFile,
  });
  const { requestEditMode } = opening;
  const isUnlocked = opening.isUnlocked && shapesAllowed === true;
  const { editorMode, handleEditorModeChange, handleReadonlyEditAttempt } =
    useDocxEditorMode(isUnlocked, opening.handleLockedEditAttempt);

  const editorHandle = useComposedRefs<DocxEditorRef>(
    attachEditor,
    editSession.record.attachEditor,
    view.attachScroll,
  );

  const evidence = useEvidenceReferenceInsertion({
    canUnlock,
    compatibility,
    didOpenRef: opening.didOpenRef,
    dialogState: evidenceReferencesDialogState,
    editorMode,
    editorRef,
    isUnlocked,
    onDialogStateChange: onEvidenceReferencesDialogStateChange,
    requestEditMode,
  });

  const historyProps = useDraftHistory(evidence.plugins, state, editorRef);

  // Unsent text is still open in its pane: the pane asks before it goes.
  useHeldOpenReport(
    isUnlocked || collaborationRuntime.hasUnsentText,
    onUnlockedChange,
  );

  useDocxUnlockTransition({ editorRef, isUnlocked, setAutosaveStatus });

  const noWriter = useRef(null);
  const writerRef = shapesAllowed === false ? noWriter : editorRef;
  const autosave = useDocxCheckpointAutosave({
    draft: activeDraft(state),
    editorRef: writerRef,
    hasSessionChangesRef,
    isCollaborativeEditing: collaborationRuntime.isCollaborativeEditing,
    isUnlocked,
    watchMember: editSession.watchMember,
    keepUnwritten: async (buffer) =>
      await editSession.keepUnwritten(editorRef.current, buffer),
    record: editSession.record,
    saveCheckpoint: editSession.saveCheckpoint,
    setAutosaveStatus,
    timingSurface: DOCX_TIMING_SURFACE[surface],
  });

  // The final snapshot is taken while the draft closes, so nothing may change
  // the document then, the inspector included.
  const canEdit = isUnlocked && !autosave.isClosing && !isBeingLeft;
  const { handleFinalize, shownDocument, ...leaving } = useDocxSessionEnding({
    copySource: shown.copySource,
    autosave,
    collaboration: collaborationRuntime,
    editSession,
    editorRef: writerRef,
    finalizedBufferRef,
    hasSessionChangesRef,
    host: props,
    lastEditingBufferRef,
    optimisticPreviewRef,
    preservedLoadedBufferRef,
    previewFile,
    requestEditMode,
    setAutosaveStatus,
  });
  useActiveDocxRegistration({
    editorRef,
    entityId,
    fieldId,
    canEdit,
    editSession,
    isLoadingDraft: opening.isLoadingDraft,
    shown: shownDocument,
    requestEditMode,
  });

  const toolbarExtra = docxEditorToolbarExtra({
    controls: actionBarControls,
    evidence,
    isAlwaysShown: showActionBar,
  });

  const blockingError = getDocxEditorBlockingError({
    collaborationState,
    state,
  });
  useReportEditorDocument({
    openCopy: editSession.confirmedCopy?.asked ?? false,
    autosaveStatus,
    collaborationState,
    hostKey: docxEditorHostKey({ workspaceId, entityId, fileFieldId: fieldId }),
    isBlocked: blockingError !== null,
    isFinishing: state.status === "saving",
    unreadable: shown.reviewUnavailable,
    leave: handleFinalize,
    opening,
    surface,
  });
  const editorShown =
    blockingError === null &&
    previewFile !== null &&
    editorBuffer !== undefined;
  const retainedStyle = useRetainedStylePickerLabel(containerRef, editorShown);
  if (blockingError !== null) {
    return (
      <DocxEditorBlockingErrorMessage error={blockingError} onClose={onClose} />
    );
  }

  const loadingFallback = (
    <DocxEditorLoadingFallback
      fieldId={fieldId}
      surface={surface}
      scaleOffset={scaleOffset}
      showActionBar={showActionBar}
      stylePickerLabel={retainedStyle.lastStyleLabel}
      stylePickerLabelStyle={retainedStyle.lastStyleLabelStyle}
      toolbarExtra={toolbarExtra}
    />
  );

  if (previewFile === null || editorBuffer === undefined) {
    return loadingFallback;
  }

  const { recovery, draftOpen, waitingForDraft } = documentRecovery({
    document: props,
    fileName: previewFile.fileName,
    state,
    checked: compatibility !== null,
    load: shown,
  });
  return (
    <div
      ref={composedContainerRef}
      className="flex h-full w-full min-w-0 flex-col"
    >
      <EvidenceReferencesDialog
        workspaceId={workspaceId}
        entityId={entityId}
        fieldId={fieldId}
        view={view.editorView}
        {...evidence.dialog}
      />
      <DocxEditorNotices
        session={editSession}
        retry={autosave.flushPendingChanges}
        unconfirmed={canEdit && autosaveStatus === "failed"}
        document={props}
        editSession={state}
        finishEditing={handleFinalize}
        leaving={leaving}
        onReopen={opening.reopenReleasedSession}
      />
      {recovery && !draftOpen ? (
        recovery
      ) : (
        <>
          <DocxSuggestionsStatus document={props} editorRef={editorRef} />
          {find.isOpen && <DocxFindBar find={find} />}
          <DocxEditorAiOverlay
            waitingForDraft={waitingForDraft}
            key={`ai-${previewFile.fileId}`}
            closing={autosave.isClosing}
            onEditAttempt={opening.handleLockedEditAttempt}
            citationCheckCard={view.citationCheckCard}
            canSafelyEdit={shapesAllowed && compatibility?.canSafelyEdit}
            canUnlock={canUnlock}
            editorRef={editorRef}
            entityId={entityId}
            fieldId={fieldId}
            fileName={previewFile.fileName}
            isUnlocked={canEdit}
            requestEditMode={requestEditMode}
            workspaceId={workspaceId}
          >
            {recovery ?? (
              <CommentedDocxEditor
                key={editorKey}
                ref={editorHandle}
                commentHolder={commentHolder(state, collaborationSession)}
                workspaceId={workspaceId}
                accessibleName={previewFile.fileName}
                autoOpenReviewSidebar={false}
                // Docked, the pane has a find bar of its own and no Folio binding
                // may answer beside it. Full view keeps Folio's bindings for a
                // press inside the editor; the registry covers the rest.
                keyboardShortcuts={surface === "inspector" ? "none" : "editor"}
                className="folio-docx-preview folio-peek h-full"
                documentBuffer={editorBuffer}
                {...zoomProps}
                readOnly={shapesAllowed === false}
                mode={canEdit ? editorMode : "viewing"}
                onModeChange={handleEditorModeChange}
                onCompatibilityChange={(next) => {
                  detached(
                    canEditDocxShapes(editorBuffer).then((allowed) => {
                      if (noteDocumentLoaded(allowed)) {
                        handleCompatibilityChange(
                          allowed ? next : { ...next, canSafelyEdit: false },
                        );
                      }
                      return allowed;
                    }),
                    "docx.check-shapes",
                  );
                }}
                onError={noteEditorError}
                {...view.editorProps}
                {...historyProps}
                derivedFields={evidence.derivedFields}
                showToolbar={showActionBar || opening.showsEditTools}
                toolbarExtra={toolbarExtra}
                onChange={view.editorChange(
                  isUnlocked ? autosave.handleChange : null,
                )}
                onReadonlyEditAttempt={handleReadonlyEditAttempt}
                {...givenEditorOptions(props, activeCollaboration)}
                loadingIndicator={loadingFallback}
                preserveDocumentWhileLoading
              />
            )}
          </DocxEditorAiOverlay>
        </>
      )}
    </div>
  );
};

const documentRecovery = ({
  document: { workspaceId, entityId, fieldId },
  fileName,
  state,
  checked,
  load: {
    editorKey,
    retryDocument,
    loadError,
    reviewUnavailable,
    documentLoad,
  },
}: {
  document: DocxBrowserEditorContentProps;
  fileName: string;
  state: Parameters<typeof activeDraft>[0];
  checked: boolean;
  load: ReturnType<typeof useShownDocument>;
}) => {
  // A stored draft can fail after the original opened. Keep that chat and
  // any unanswered approval attached to the same document throughout retry.
  const draftOpen = activeDraft(state) !== null && checked;
  const recovery = loadError ? (
    <DocumentUnavailable
      key={editorKey}
      file={{
        workspaceId,
        entityId,
        fieldId,
        fileName,
      }}
      retry={retryDocument}
      error={loadError}
      previewOnly={draftOpen}
      word
    />
  ) : null;
  return {
    recovery,
    draftOpen,
    waitingForDraft:
      reviewUnavailable ||
      state.status === "opening" ||
      (draftOpen && documentLoad !== "shown"),
  };
};

/** What the document is edited in; a shared edit takes a comment first. */
const commentHolder = (
  state: Parameters<typeof activeDraft>[0],
  room: { roomId: string } | null | undefined,
): DocumentCommentHolder | null => {
  if (room) {
    return { type: "room", roomId: room.roomId };
  }
  const draft = activeDraft(state);
  return draft === null
    ? null
    : { type: "session", sessionId: draft.sessionId };
};

type ResolveAndPreserveDocxEditorBufferOptions = {
  collaborationSeedBuffer: ArrayBuffer | null;
  fieldId: string;
  lastEditingBufferRef: RefObject<ArrayBuffer | null>;
  preservedLoadedBufferRef: RefObject<PreservedLoadedBuffer | null>;
  previewBuffer: ArrayBuffer | undefined;
  state: EditSessionState;
};

const resolveAndPreserveDocxEditorBuffer = ({
  collaborationSeedBuffer,
  fieldId,
  lastEditingBufferRef,
  preservedLoadedBufferRef,
  previewBuffer,
  state,
}: ResolveAndPreserveDocxEditorBufferOptions) => {
  const preservedLoadedBufferSnapshot = preservedLoadedBufferRef.current;
  const preservedLoadedBuffer =
    preservedLoadedBufferSnapshot?.fieldId === fieldId
      ? preservedLoadedBufferSnapshot.buffer
      : null;
  const editorBuffer = selectDocxBrowserEditorBuffer({
    collaborationSeedBuffer,
    lastEditingBuffer: lastEditingBufferRef.current,
    preservedLoadedBuffer,
    previewBuffer,
    state,
  });
  if (
    (state.status === "editing" || collaborationSeedBuffer !== null) &&
    editorBuffer !== undefined
  ) {
    lastEditingBufferRef.current = editorBuffer;
    preservedLoadedBufferRef.current = null;
  }
  return editorBuffer;
};

type ReportEditorDocumentOptions = Pick<
  Parameters<typeof useReportDocxDocument>[0],
  "hostKey" | "leave" | "surface" | "openCopy" | "unreadable"
> &
  Pick<
    Parameters<typeof resolveDocxDocumentStatus>[0],
    "autosaveStatus" | "collaborationState" | "isFinishing"
  > & {
    /** The error that stands in the document's place says it all. */
    isBlocked: boolean;
    opening: Pick<
      Parameters<typeof resolveDocxDocumentStatus>[0],
      "isLoadingDraft" | "isUnlocked"
    >;
  };

const useReportEditorDocument = ({
  autosaveStatus,
  collaborationState,
  isBlocked,
  isFinishing,
  opening: { isLoadingDraft, isUnlocked },
  ...report
}: ReportEditorDocumentOptions) =>
  useReportDocxDocument({
    ...report,
    awareness: collaborationState.room?.awareness ?? null,
    status: isBlocked
      ? null
      : resolveDocxDocumentStatus({
          autosaveStatus,
          collaborationState,
          isFinishing,
          isLoadingDraft,
          isUnlocked,
        }),
  });

type DocxEditorToolbarExtraOptions = {
  controls: ReactNode;
  evidence: Pick<
    EvidenceReferenceInsertion,
    "canInsert" | "hasReferences" | "onClick"
  >;
  isAlwaysShown: boolean;
};

const docxEditorToolbarExtra = ({
  controls,
  evidence,
  isAlwaysShown,
}: DocxEditorToolbarExtraOptions) =>
  isAlwaysShown || controls !== undefined ? (
    <>
      {controls}
      <EvidenceReferencesButton
        canInsert={evidence.canInsert}
        hasReferences={evidence.hasReferences}
        onClick={evidence.onClick}
      />
    </>
  ) : undefined;

type DocxEditorBlockingErrorMessageProps = {
  error: DocxEditorBlockingError;
  onClose: () => void;
};

const DocxEditorBlockingErrorMessage = ({
  error,
  onClose,
}: DocxEditorBlockingErrorMessageProps) => {
  const t = useTranslations();
  const { description, title } = (() => {
    switch (error.type) {
      case "finalizeFailed":
        return {
          description:
            // For known reasons, prefer the localized message — the
            // backend `state.detail` is wire jargon ("Desktop editing
            // moved to another device.") even for in-browser sessions
            // and reads as alarming. Fall back to detail only when the
            // reason is "unknown".
            error.reason === "unknown" && error.detail !== undefined
              ? error.detail
              : t(editSessionErrorDescriptionKey(error.reason)),
          title: t("folio.editSaveFailedTitle"),
        };
      case "collaborationUnavailable":
        return {
          description: error.message,
          title: t("folio.editOpenFailedTitle"),
        };
      default: {
        error satisfies never;
        return panic(`Unhandled blocking error: ${String(error)}`);
      }
    }
  })();

  return (
    <StatusMessage
      actionButton={
        <Button onClick={onClose} size="sm" variant="outline">
          {t("common.close")}
        </Button>
      }
      className="h-full w-full"
      description={description}
      title={title}
    />
  );
};

// A failed initial read can stop before the hosted editor mounts. While the
// boundary owns the slot, its header and inspector must not offer Review.
const UnavailableEditorReport = ({
  document: { workspaceId, entityId, fieldId, surface },
  children,
}: {
  document: DocxBrowserEditorProps;
  children: ReactNode;
}): ReactNode => {
  const hostKey = docxEditorHostKey({
    workspaceId,
    entityId,
    fileFieldId: fieldId,
  });
  useExternalSyncEffect(() => {
    const { setReport, clearReport } = useDocxDocumentStatusStore.getState();
    setReport(hostKey, { unreadable: true, status: null, surface, room: null });
    return () => clearReport(hostKey);
  }, [hostKey, surface]);
  return children;
};

const defaultDocxBrowserEditorErrorFallback = ({
  reset,
}: {
  reset: () => void;
}) => <DocxBrowserEditorErrorFallback onRetry={reset} />;

const DocxBrowserEditorPendingFallback = ({
  actionBarControls,
  fieldId,
  scaleOffset = 0,
  showActionBar = true,
  surface,
}: DocxBrowserEditorProps) => {
  const toolbarExtra =
    showActionBar || actionBarControls !== undefined
      ? actionBarControls
      : undefined;

  return (
    <DocxEditorLoadingFallback
      fieldId={fieldId}
      surface={surface}
      scaleOffset={scaleOffset}
      showActionBar={showActionBar}
      toolbarExtra={toolbarExtra}
    />
  );
};

type DocxEditorLoadingFallbackProps = {
  fieldId: string;
  scaleOffset: number;
  showActionBar: boolean;
  stylePickerLabel?: string | undefined;
  stylePickerLabelStyle?: CSSProperties | undefined;
  surface: DocxEditorSurface;
  toolbarExtra?: ReactNode | undefined;
};

const DocxEditorLoadingFallback = ({
  fieldId,
  scaleOffset,
  showActionBar,
  stylePickerLabel,
  stylePickerLabelStyle,
  surface,
  toolbarExtra,
}: DocxEditorLoadingFallbackProps) => {
  const t = useTranslations();
  const isBeingLeft = useIsDocumentBeingLeft({ fieldId, surface });

  return (
    <div
      aria-live="polite"
      className="flex h-full w-full flex-col"
      role="status"
    >
      <DocxLoadingToolbar
        isClosed={isBeingLeft}
        showActionBar={showActionBar}
        stylePickerLabel={stylePickerLabel}
        stylePickerLabelStyle={stylePickerLabelStyle}
        toolbarExtra={toolbarExtra}
      />
      <DocxLoadingSheet scaleOffset={scaleOffset} />
      <span className="sr-only">{t("folio.loadingDocument")}</span>
    </div>
  );
};

type DocxLoadingToolbarProps = {
  isClosed: boolean;
  showActionBar: boolean;
  stylePickerLabel?: string | undefined;
  stylePickerLabelStyle?: CSSProperties | undefined;
  toolbarExtra?: ReactNode | undefined;
};

const DocxLoadingToolbar = ({
  isClosed,
  showActionBar,
  stylePickerLabel,
  stylePickerLabelStyle,
  toolbarExtra,
}: DocxLoadingToolbarProps) => {
  if (!showActionBar) {
    return null;
  }

  return (
    <div
      className="pointer-events-none z-50 shrink-0 p-2 [&_[data-slot=select-trigger]:focus-visible]:ring-0 [&_[data-slot=select-trigger]:hover]:!bg-transparent [&_[data-slot=select-trigger][data-pressed]]:!bg-transparent [&_button:active]:!bg-transparent [&_button:focus-visible]:ring-0 [&_button:hover]:!bg-transparent [&_button[data-pressed]]:!bg-transparent [&_button[data-pressed]]:shadow-none"
      style={{ background: "var(--doc-canvas-surface)" }}
    >
      <FolioUIProvider components={folioUIComponents}>
        <FormattingBar
          canRedo={false}
          canUndo={false}
          currentFormatting={{}}
          onFormat={noop}
          onRedo={noop}
          onUndo={noop}
          stylePickerLabel={stylePickerLabel}
          stylePickerLabelStyle={stylePickerLabelStyle}
          readOnly={isClosed ? CLOSED_TOOLBAR : null}
          trackingMode={isClosed ? undefined : LOADING_TRACKING_MODE}
        >
          {toolbarExtra}
        </FormattingBar>
      </FolioUIProvider>
    </div>
  );
};

const DocxBrowserEditorErrorFallback = ({
  onRetry,
}: {
  onRetry: () => void;
}) => {
  const t = useTranslations();

  return (
    <StatusMessage
      actionButton={
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("common.tryAgain")}
        </Button>
      }
      className="h-full w-full"
      description={t("common.unexpectedError")}
      title={t("common.somethingWentWrong")}
    />
  );
};

const DraftConflictDialog = ({
  diverged,
  file,
  resolve,
}: NonNullable<ReturnType<typeof useDocxEditSession>["conflict"]>) => {
  const t = useTranslations();
  const [downloadRequested, setDownloadRequested] = useState(false);
  const textOnly = file.type === PLAIN_TEXT_MIME_TYPE;
  const draftDescription = diverged
    ? t("folio.unsentNewerVersion")
    : t("folio.unsavedCopyOnlyInWindow");
  const downloadAction = (
    <Button
      key="download"
      variant="outline"
      onClick={() => {
        downloadFile(file, file.name, "recovery");
        setDownloadRequested(true);
      }}
    >
      {t("common.download")}
    </Button>
  );
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          resolve(false);
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("folio.editSaveFailedTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {textOnly
              ? t("folio.unsavedCopyNotKeptDescription")
              : draftDescription}
            {downloadRequested && textOnly && (
              <span className="block">
                {t("folio.unsavedCopyDownloadText")}
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {textOnly ? t("onboarding.continue") : t("common.cancel")}
              </AlertDialogClose>
            }
            others={[!textOnly && downloadAction]}
            main={
              textOnly ? (
                downloadAction
              ) : (
                <Button variant="destructive" onClick={() => resolve(true)}>
                  {t("folio.discardChanges")}
                </Button>
              )
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DocxEditorNoticesProps = {
  session: Pick<EditSession, "copyInHand" | "conflict" | "confirmedCopy">;
  retry: () => Promise<void>;
  unconfirmed: boolean;
  document: SharepointDocumentRef & {
    fieldId: string;
    zoomOverlay?: ReactNode;
    canUnlock: boolean;
    sharepoint: SharepointPublishSync;
  };
  editSession: EditSessionState;
  finishEditing: () => Promise<boolean>;
  leaving: Pick<
    DocxSessionLeave,
    "keptDocument" | "leaveQuestion" | "leaveWithCopy" | "screenCopy"
  >;
  onReopen: () => void;
};

const DocxEditorNotices = ({
  session: { conflict, copyInHand, confirmedCopy },
  retry,
  unconfirmed,
  document: {
    fieldId,
    zoomOverlay,
    canUnlock,
    workspaceId,
    entityId,
    sharepoint,
  },
  editSession,
  finishEditing,
  leaving: { keptDocument, leaveQuestion, leaveWithCopy, screenCopy },
  onReopen,
}: DocxEditorNoticesProps) => {
  const expanded = useDocxDocumentStatusStore(
    (s) =>
      s.reports[
        docxEditorHostKey({ workspaceId, entityId, fileFieldId: fieldId })
      ]?.copyExpanded,
  );
  return (
    <>
      {unconfirmed && editSession.status === "editing" && (
        <UnconfirmedDocumentNotice copy={screenCopy} retry={retry} />
      )}
      {conflict && <DraftConflictDialog {...conflict} />}
      {keptDocument !== null && <KeptDocumentNotice {...keptDocument} />}
      <UnsavedCopiesNotice
        canEdit={canUnlock}
        copyInHand={copyInHand}
        opened={
          expanded && confirmedCopy
            ? {
                revision: confirmedCopy.revision,
                leave: async () => {
                  if (!(await leaveWithCopy(confirmedCopy.leave))) {
                    await retry();
                  }
                },
                retry: confirmedCopy.retryable ? retry : null,
              }
            : undefined
        }
        entityId={entityId}
        finishEditing={editSession.status === "editing" ? finishEditing : null}
        workspaceId={workspaceId}
      />
      <UnsavedWorkDialog blocker={leaveQuestion} />
      {editSession.status === "released" && (
        <EditSessionReleasedNotice
          reasons={releasedReasons(editSession)}
          onReopen={onReopen}
        />
      )}
      <SharepointEditorNotice
        conflictPrompt={sharepoint.conflictPrompt}
        entityId={entityId}
        workspaceId={workspaceId}
      />
      {zoomOverlay !== undefined && zoomOverlay !== null && (
        <div className="relative z-10 h-0 shrink-0">{zoomOverlay}</div>
      )}
    </>
  );
};

const releasedReasons = (
  state: Extract<EditSessionState, { status: "released" }>,
): readonly (keyof typeof RELEASED_REASON_LABELS)[] => {
  switch (state.reason) {
    case "takenOver":
      return state.hasUnsavedChanges
        ? ["released", "unsavedChanges"]
        : ["released"];
    case "ended":
      return ["notApplied"];
    default:
      state satisfies never;
      return panic("Unhandled release reason");
  }
};

const RELEASED_REASON_LABELS = {
  released: "folio.editSessionReleased",
  unsavedChanges: "folio.editSessionReleasedUnsaved",
  // What showed the person that the session was over.
  notApplied: "docxReview.notApplied",
} as const;

type EditSessionReleasedNoticeProps = {
  reasons: ReturnType<typeof releasedReasons>;
  onReopen: () => void;
};

/**
 * The session is over, or moved to another tab, window or device. Losing the
 * lock is not a failure the user has to clear: the document stays open
 * read-only, so this states what happened and offers the way back.
 */
const EditSessionReleasedNotice = ({
  reasons,
  onReopen,
}: EditSessionReleasedNoticeProps) => {
  const t = useTranslations();
  return (
    <div aria-live="polite" className="shrink-0 px-3 pt-3" role="status">
      <ReviewOutOfDateNotice
        actionLabel={t("folio.editSessionReopen")}
        onAction={onReopen}
        reasons={reasons.map((id) => ({
          id,
          label: t(RELEASED_REASON_LABELS[id]),
        }))}
        tone="muted"
      />
    </div>
  );
};
