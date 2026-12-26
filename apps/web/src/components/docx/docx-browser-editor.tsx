import { useRef, useState, useSyncExternalStore } from "react";
/**
 * DocxBrowserEditor — wrapper that manages the edit session lifecycle
 * and renders the Folio DocxEditor.
 */
import type { CSSProperties, ReactNode, RefObject } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";
import type { Awareness } from "y-protocols/awareness";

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
import { CheckCircle2Icon, EyeIcon, PenLineIcon, XIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import {
  Select as StSelect,
  SelectItem as StSelectItem,
  SelectPopup as StSelectPopup,
  SelectTrigger as StSelectTrigger,
  SelectValue as StSelectValue,
} from "@stll/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";
import "@stll/folio-react/editor.css";

import { useExternalSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";

import { useDocxWheelZoom } from "@/components/docx-preview-zoom";
import { DocxEditorAiOverlay } from "@/components/docx/docx-editor-ai-overlay";
import { DocxFindBar } from "@/components/docx/docx-find-bar";
import { DocxLoadingShell } from "@/components/docx/docx-loading-shell";
import { DocxSuggestionsStatus } from "@/components/docx/docx-suggestions-status";
import {
  EvidenceReferencesButton,
  EvidenceReferencesDialog,
} from "@/components/docx/evidence-references";
import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import { RenderStormRegion } from "@/components/render-storm-canary";
import { StatusMessage } from "@/components/route-components";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { UserIdentityAvatar } from "@/components/user-avatar";
import type { SharepointDocumentRef } from "@/features/sharepoint/sharepoint-queries";
import { SharepointEditorNotice } from "@/features/sharepoint/sync/sharepoint-conflict-dialog";
import {
  type SharepointPublishSync,
  useSharepointPushAfterPublish,
} from "@/features/sharepoint/sync/use-sharepoint-push-after-publish";
import { detached } from "@/lib/detached";
import { folioUIComponents } from "@/lib/folio-ui-components";
import { downloadFile } from "@/lib/utils";
import "@/components/pdf/peek/peek-docx.css";

import { TruncatedText } from "@stll/ui/truncated-text";

import { CommentedDocxEditor } from "./commented-docx-editor";
import type { DocumentCommentHolder } from "./document-comment-mentions";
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
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import type {
  FolioCollaborationRoom,
  FolioCollaborationRoomState,
} from "./folio-collaboration-lifecycle";
import { KeptDocumentNotice } from "./kept-document-notice";
import { useActiveDocxRegistration } from "./use-active-docx-registration";
import { useDocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import { useDocxBrowserEditorActions } from "./use-docx-browser-editor-actions";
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
import { useDocxSessionEvents } from "./use-docx-session-events";
import { useDocxEditSession } from "./use-docx-session-finish";
import { useDocxSessionLeave } from "./use-docx-session-leave";
import type { DocxSessionLeave } from "./use-docx-session-leave";
import { useDocxUnlockTransition } from "./use-docx-unlock-transition";
import { useDraftHistory } from "./use-draft-history";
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

type DocxBrowserEditorBaseProps = {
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
  onBlockedUnlock?: (() => void) | undefined;
  onUnlockedChange?: ((isUnlocked: boolean) => void) | undefined;
  onSaved?: ((fieldId: string) => void) | undefined;
  onScrollTopChange?: ((scrollTop: number) => void) | undefined;
  collaboration?: DocxEditorCollaboration | undefined;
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
  evidenceReferencesDialogState: EvidenceReferencesDialogState;
  onEvidenceReferencesDialogStateChange: (
    state: EvidenceReferencesDialogState,
  ) => void;
  sharepoint: SharepointPublishSync;
};

export const DocxBrowserEditor = (props: DocxBrowserEditorProps) => {
  const { entityId, errorFallback, fieldId, onError, workspaceId } = props;
  const [evidenceReferencesDialogState, setEvidenceReferencesDialogState] =
    useState<EvidenceReferencesDialogState>("closed");
  // Outside the suspense boundary, so a refusal's prompt outlives the editor
  // reloading on SharePoint's version.
  const sharepoint = useSharepointPushAfterPublish({ workspaceId, entityId });

  return (
    <QuerySuspenseBoundary
      area="docx-browser-editor"
      errorFallback={errorFallback ?? defaultDocxBrowserEditorErrorFallback}
      suspenseFallback={<DocxBrowserEditorPendingFallback {...props} />}
      onError={onError}
      resetKeys={[workspaceId, fieldId]}
    >
      <RenderStormRegion name="docx-browser-editor">
        <DocxBrowserEditorContent
          {...props}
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

const DocxBrowserEditorContent = (props: DocxBrowserEditorContentProps) => {
  const {
    workspaceId,
    entityId,
    evidenceReferencesDialogState,
    fieldId,
    propertyId,
    actionsKey,
    actionsMapRef,
    actionsRef,
    actionBarControls,
    canUnlock,
    collaboration,
    isEditing = true,
    onClose,
    onCompatibilityChange,
    onBlockedUnlock,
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
  const pendingEditRequestRef = useRef(false);
  const optimisticPreviewRef = useRef<OptimisticPreviewFile | null>(null);
  const finalizedBufferRef = useRef<ArrayBuffer | null>(null);
  const lastEditingBufferRef = useRef<ArrayBuffer | null>(null);
  const hasSessionChangesRef = useRef(false);
  const preservedLoadedBufferRef = useRef<PreservedLoadedBuffer | null>(null);
  const editTargetKey = `${workspaceId}:${entityId}:${propertyId}:${fieldId}`;
  const [autosaveStatus, setAutosaveStatus] =
    useState<AutosaveStatus>("synced");
  const { composedContainerRef, find, targetZoom, zoomMode } =
    useDocxEditorViewport({
      containerRef,
      editorRef,
      scaleOffset,
      surface,
    });
  const { isPlaceholderData: isPreviewPlaceholderData, previewFile } =
    useDocxPreviewFile({ fieldId, optimisticPreviewRef, workspaceId });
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

  const editSession = useDocxEditSession({
    entityId,
    fieldId,
    finalizedBufferRef,
    onClose,
    onSaved: props.onSaved,
    optimisticPreviewRef,
    preservedLoadedBufferRef,
    previewFile,
    propertyId,
    sharepoint: props.sharepoint,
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
  }, [editTargetKey, fieldId, resetCompatibility]);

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
  const { documentLoad, editorKey, noteDocumentLoaded, noteEditorError } =
    useShownDocument({ collaborationSession, editorBuffer, previewFile });

  const opening = useDocxEditOpening({
    canUnlock,
    collaboration: collaborationRuntime,
    compatibility,
    documentLoad,
    editorRef,
    editSession,
    fieldId,
    isEditing,
    onBlockedUnlock,
    onClose,
    pendingEditRequestRef,
    previewFile,
  });
  const { isUnlocked, requestEditMode } = opening;
  const { editorMode, handleEditorModeChange, handleReadonlyEditAttempt } =
    useDocxEditorMode(isUnlocked, opening.handleLockedEditAttempt);

  useDocxWheelZoom(containerRef, editorRef);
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

  const autosave = useDocxCheckpointAutosave({
    draft: activeDraft(state),
    editorRef,
    hasSessionChangesRef,
    isCollaborativeEditing: collaborationRuntime.isCollaborativeEditing,
    isUnlocked,
    record: editSession.record,
    saveCheckpoint: editSession.saveCheckpoint,
    setAutosaveStatus,
    timingSurface: DOCX_TIMING_SURFACE[surface],
  });

  // The final snapshot is taken while the draft closes, so nothing may change
  // the document then, the inspector included.
  const canEdit = isUnlocked && !autosave.isClosing;
  useActiveDocxRegistration({
    editorRef,
    entityId,
    fieldId,
    canEdit,
    requestEditMode,
  });

  const { handleFinalize, ...leaving } = useDocxSessionLeave({
    finishAfterCheckpoints: autosave.finishAfterCheckpoints,
    collaboration: collaborationRuntime,
    editSession,
    editorRef,
    entityId,
    fieldId,
    finalizedBufferRef,
    hasSessionChangesRef,
    lastEditingBufferRef,
    onClose,
    optimisticPreviewRef,
    preservedLoadedBufferRef,
    previewFile,
    setAutosaveStatus,
  });

  useDocxSessionEvents(editSession, handleFinalize);
  useDocxBrowserEditorActions({
    hostActionsRef: props.hostActionsRef,
    actionsKey,
    actionsMapRef,
    actionsRef,
    editSession,
    editorRef,
    flushPendingChanges: autosave.flushPendingChanges,
    handleFinalize,
    isCollaborativeEditing: collaborationRuntime.isCollaborativeEditing,
    requestEditMode,
  });

  const toolbarExtra = (
    <DocxEditorToolbarExtra
      isLoadingDraft={opening.isLoadingDraft}
      actionBarControls={actionBarControls}
      autosaveStatus={autosaveStatus}
      showAutosave={isUnlocked && !collaborationRuntime.isCollaborativeEditing}
      collaborationState={collaborationState}
      evidence={evidence}
      onClose={handleFinalize}
      showActionBar={showActionBar}
    />
  );

  const blockingError = getDocxEditorBlockingError({
    collaborationState,
    state,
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
      scaleOffset={scaleOffset}
      showActionBar={showActionBar}
      stylePickerLabel={retainedStyle.lastStyleLabel}
      stylePickerLabelStyle={retainedStyle.lastStyleLabelStyle}
      toolbarExtra={toolbarExtra}
      zoom={targetZoom}
    />
  );

  if (previewFile === null || editorBuffer === undefined) {
    return loadingFallback;
  }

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
        conflict={editSession.conflict}
        document={props}
        editSession={state}
        leaving={leaving}
        onReopen={opening.reopenReleasedSession}
      />
      <DocxSuggestionsStatus document={props} editorRef={editorRef} />
      {find.isOpen && <DocxFindBar find={find} />}
      <DocxEditorAiOverlay
        key={`ai-${previewFile.fileId}`}
        closing={autosave.isClosing}
        onEditAttempt={opening.handleLockedEditAttempt}
        citationCheckCard={view.citationCheckCard}
        canSafelyEdit={compatibility?.canSafelyEdit}
        canUnlock={canUnlock}
        editorRef={editorRef}
        entityId={entityId}
        fieldId={fieldId}
        fileName={previewFile.fileName}
        isUnlocked={canEdit}
        requestEditMode={requestEditMode}
        workspaceId={workspaceId}
      >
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
          initialZoom={zoomMode === "fit-width" ? "fit-width" : targetZoom}
          mode={canEdit ? editorMode : "viewing"}
          onModeChange={handleEditorModeChange}
          onCompatibilityChange={(next) => {
            noteDocumentLoaded();
            handleCompatibilityChange(next);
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
      </DocxEditorAiOverlay>
    </div>
  );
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

type DocxEditorToolbarExtraProps = {
  isLoadingDraft: boolean;
  autosaveStatus: AutosaveStatus;
  showAutosave: boolean;
  actionBarControls: ReactNode;
  collaborationState: FolioCollaborationRoomState;
  evidence: Pick<
    EvidenceReferenceInsertion,
    "canInsert" | "hasReferences" | "onClick"
  >;
  onClose: () => Promise<boolean>;
  showActionBar: boolean;
};

const DocxEditorToolbarExtra = ({
  isLoadingDraft,
  autosaveStatus,
  showAutosave,
  actionBarControls,
  collaborationState,
  evidence,
  onClose,
  showActionBar,
}: DocxEditorToolbarExtraProps) => (
  <>
    {isLoadingDraft && <DocxDraftLoadingStatus />}
    {showAutosave && <DocxAutosaveStatus status={autosaveStatus} />}
    {!showActionBar && collaborationState.room !== null && (
      <CollaborationStatusIndicator status={collaborationState.status} />
    )}
    {(showActionBar || actionBarControls !== undefined) && (
      <>
        {actionBarControls}
        <EvidenceReferencesButton
          canInsert={evidence.canInsert}
          hasReferences={evidence.hasReferences}
          onClick={evidence.onClick}
        />
        {showActionBar && collaborationState.room !== null && (
          <DocxCollaborationToolbarControls
            collaborationState={collaborationState}
            onClose={onClose}
          />
        )}
      </>
    )}
  </>
);

type DocxCollaborationToolbarControlsProps = {
  collaborationState: Extract<
    FolioCollaborationRoomState,
    { room: FolioCollaborationRoom }
  >;
  onClose: () => Promise<boolean>;
};

const DocxCollaborationToolbarControls = ({
  collaborationState,
  onClose,
}: DocxCollaborationToolbarControlsProps) => {
  const t = useTranslations();
  return (
    <>
      <CollaborationStatusIndicator status={collaborationState.status} />
      <CollaborationPresence awareness={collaborationState.room.awareness} />
      <Button
        aria-label={t("common.close")}
        className="min-h-11 px-3"
        onClick={() => {
          detached(onClose(), "docx-browser-editor.close");
        }}
        size="sm"
        tooltip={t("common.close")}
        variant="ghost"
      >
        <XIcon />
        <span>{t("common.close")}</span>
      </Button>
    </>
  );
};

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

const DocxDraftLoadingStatus = () => {
  const t = useTranslations();
  return (
    <span className="text-foreground-muted px-2 text-xs" role="status">
      {t("folio.loadingDocument")}
    </span>
  );
};

const DocxAutosaveStatus = ({ status }: { status: AutosaveStatus }) => {
  const t = useTranslations();
  const labels = {
    pending: t("folio.savingDocument"),
    syncing: t("folio.savingDocument"),
    synced: t("folio.synced"),
    failed: t("folio.saveCheckpointFailedTitle"),
  } satisfies Record<AutosaveStatus, string>;
  return (
    <span
      className={cn(
        "px-2 text-xs",
        status === "failed" ? "text-destructive" : "text-foreground-muted",
      )}
      role={status === "failed" ? "alert" : "status"}
    >
      {labels[status]}
    </span>
  );
};

const CollaborationStatusIndicator = ({
  status,
}: {
  status: Extract<
    FolioCollaborationRoomState,
    { room: FolioCollaborationRoom }
  >["status"];
}) => {
  const t = useTranslations();
  const label = (() => {
    switch (status) {
      case "kept":
      case "readOnly":
        return t("folio.viewOnly");
      case "reconnecting":
        return t("common.reconnecting");
      case "synced":
        return t("folio.synced");
      default: {
        status satisfies never;
        return panic(`Unhandled status: ${String(status)}`);
      }
    }
  })();
  const icon = (() => {
    switch (status) {
      case "synced":
        return <CheckCircle2Icon className="size-3.5" />;
      case "kept":
      case "readOnly":
        return <EyeIcon className="size-3.5" />;
      case "reconnecting":
        return <Loader className="size-3.5" size="sm" variant="decorative" />;
      default: {
        status satisfies never;
        return panic(`Unhandled status: ${String(status)}`);
      }
    }
  })();

  return (
    <span
      className="text-foreground-muted inline-flex min-h-11 items-center gap-1.5 px-2 text-xs"
      role="status"
    >
      {icon}
      <span>{label}</span>
    </span>
  );
};

type CollaborationPresenceUser = {
  id: string;
  image: string | null;
  name: string;
};

const readCollaborationPresenceUser = (
  value: unknown,
): CollaborationPresenceUser | null => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (!("user" in value)) {
    return null;
  }
  const user = value.user;
  if (user === null || typeof user !== "object" || Array.isArray(user)) {
    return null;
  }
  if (!("id" in user) || !("image" in user) || !("name" in user)) {
    return null;
  }
  const { id, image, name } = user;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    (image !== null && typeof image !== "string")
  ) {
    return null;
  }
  return { id, image, name };
};

const readCollaborationPresence = (awareness: Awareness) => {
  const users = new Map<string, CollaborationPresenceUser>();
  for (const state of awareness.getStates().values()) {
    const user = readCollaborationPresenceUser(state);
    if (user !== null) {
      users.set(user.id, user);
    }
  }
  return [...users.values()];
};

const hasSameCollaborationPresence = (
  previous: CollaborationPresenceUser[],
  next: CollaborationPresenceUser[],
) =>
  previous.length === next.length &&
  previous.every((user, index) => {
    const nextUser = next.at(index);
    return (
      nextUser !== undefined &&
      user.id === nextUser.id &&
      user.image === nextUser.image &&
      user.name === nextUser.name
    );
  });

// The last presence list read per awareness: a snapshot that keeps its
// identity until someone joins, leaves or changes their name or picture.
const presenceSnapshots = new WeakMap<Awareness, CollaborationPresenceUser[]>();

const readPresenceSnapshot = (awareness: Awareness) => {
  const previous = presenceSnapshots.get(awareness);
  const next = readCollaborationPresence(awareness);
  if (previous !== undefined && hasSameCollaborationPresence(previous, next)) {
    return previous;
  }
  presenceSnapshots.set(awareness, next);
  return next;
};

const CollaborationPresence = ({ awareness }: { awareness: Awareness }) => {
  // The awareness is the store: its `change` event notifies, and the list is
  // read from it in the render that shows it.
  const subscribe = (onChange: () => void) => {
    awareness.on("change", onChange);
    return () => {
      awareness.off("change", onChange);
    };
  };
  const readPresence = () => readPresenceSnapshot(awareness);
  const users = useSyncExternalStore(subscribe, readPresence, readPresence);

  return (
    <ul className="overlap-stack min-h-11 px-2">
      {users.map((user) => (
        <Tooltip key={user.id}>
          <TooltipTrigger
            render={<li aria-label={user.name} className="rounded-full" />}
          >
            <UserIdentityAvatar
              className="text-3xs size-7"
              image={user.image}
              name={user.name}
            />
          </TooltipTrigger>
          <TooltipPopup>{user.name}</TooltipPopup>
        </Tooltip>
      ))}
    </ul>
  );
};

const defaultDocxBrowserEditorErrorFallback = ({
  reset,
}: {
  reset: () => void;
}) => <DocxBrowserEditorErrorFallback onRetry={reset} />;

const DocxBrowserEditorPendingFallback = ({
  actionBarControls,
  scaleOffset = 0,
  showActionBar = true,
}: DocxBrowserEditorProps) => {
  const toolbarExtra =
    showActionBar || actionBarControls !== undefined
      ? actionBarControls
      : undefined;

  return (
    <DocxEditorLoadingFallback
      scaleOffset={scaleOffset}
      showActionBar={showActionBar}
      toolbarExtra={toolbarExtra}
    />
  );
};

type DocxEditorLoadingFallbackProps = {
  scaleOffset: number;
  showActionBar: boolean;
  stylePickerLabel?: string | undefined;
  stylePickerLabelStyle?: CSSProperties | undefined;
  toolbarExtra?: ReactNode | undefined;
  zoom?: number | undefined;
};

const DocxEditorLoadingFallback = ({
  scaleOffset,
  showActionBar,
  stylePickerLabel,
  stylePickerLabelStyle,
  toolbarExtra,
  zoom,
}: DocxEditorLoadingFallbackProps) => {
  const t = useTranslations();

  return (
    <div
      aria-live="polite"
      className="flex h-full w-full flex-col"
      role="status"
    >
      <DocxLoadingToolbar
        showActionBar={showActionBar}
        stylePickerLabel={stylePickerLabel}
        stylePickerLabelStyle={stylePickerLabelStyle}
        toolbarExtra={toolbarExtra}
      />
      <DocxLoadingShell scaleOffset={scaleOffset} zoom={zoom} />
      <span className="sr-only">{t("folio.loadingDocument")}</span>
    </div>
  );
};

type DocxLoadingToolbarProps = {
  showActionBar: boolean;
  stylePickerLabel?: string | undefined;
  stylePickerLabelStyle?: CSSProperties | undefined;
  toolbarExtra?: ReactNode | undefined;
};

const DocxLoadingToolbar = ({
  showActionBar,
  stylePickerLabel,
  stylePickerLabelStyle,
  toolbarExtra,
}: DocxLoadingToolbarProps) => {
  if (!showActionBar) {
    return null;
  }

  return (
    <div className="pointer-events-none z-50 flex shrink-0 flex-col gap-0 bg-[var(--doc-page)] [&_[data-slot=select-trigger]:focus-visible]:ring-0 [&_[data-slot=select-trigger]:hover]:!bg-transparent [&_[data-slot=select-trigger][data-pressed]]:!bg-transparent [&_button:active]:!bg-transparent [&_button:focus-visible]:ring-0 [&_button:hover]:!bg-transparent [&_button[data-pressed]]:!bg-transparent [&_button[data-pressed]]:shadow-none">
      <FolioUIProvider components={folioUIComponents}>
        <FormattingBar
          canRedo={false}
          canUndo={false}
          currentFormatting={{}}
          onFormat={noop}
          onRedo={noop}
          onUndo={noop}
          priorityExtra={<DocxLoadingPriorityExtra />}
          stylePickerLabel={stylePickerLabel}
          stylePickerLabelStyle={stylePickerLabelStyle}
        >
          {toolbarExtra}
        </FormattingBar>
      </FolioUIProvider>
    </div>
  );
};

const DocxLoadingPriorityExtra = () => {
  const t = useTranslations("folio");
  const tFileDetail = useTranslations("fileDetail");

  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button
        onClick={noop}
        onMouseDown={(e) => e.preventDefault()}
        aria-pressed={false}
        aria-label={t("toggleTrackChanges")}
        className="h-8 min-w-[140px] justify-start gap-1.5 rounded-md border-transparent px-2 text-[var(--doc-text-muted)] shadow-none hover:border-[var(--doc-border)] hover:bg-[var(--doc-primary-light)] hover:text-[var(--doc-text)]"
        size="xs"
        title={t("toggleTrackChanges")}
        variant="ghost"
      >
        <PenLineIcon className="size-3.5" />
        <TruncatedText>{t("trackingOff")}</TruncatedText>
      </Button>
      <StSelect value="all-markup" onValueChange={noop}>
        <StSelectTrigger
          aria-label={tFileDetail("redlinePreview")}
          size="sm"
          className="h-8 min-h-0 w-[132px] min-w-0 shrink-0 border-transparent bg-transparent text-xs text-[var(--doc-text-muted)] shadow-none hover:bg-[var(--doc-primary-light)] hover:text-[var(--doc-text)] data-[pressed]:bg-[var(--doc-primary-light)]"
        >
          <EyeIcon size={14} className="shrink-0" />
          <StSelectValue />
        </StSelectTrigger>
        <StSelectPopup>
          <StSelectItem value="all-markup">
            {t("markupView.allMarkup")}
          </StSelectItem>
          <StSelectItem value="simple-markup">
            {t("markupView.simple")}
          </StSelectItem>
          <StSelectItem value="no-markup">
            {t("markupView.noMarkup")}
          </StSelectItem>
          <StSelectItem value="original">
            {t("markupView.original")}
          </StSelectItem>
        </StSelectPopup>
      </StSelect>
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
  file,
  resolve,
}: NonNullable<ReturnType<typeof useDocxEditSession>["conflict"]>) => {
  const t = useTranslations();
  const [downloadRequested, setDownloadRequested] = useState(false);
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
            {t("workspaces.files.desktopEdit.draftConflict")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <Button
            variant="outline"
            onClick={() => {
              downloadFile(file, file.name);
              setDownloadRequested(true);
            }}
          >
            {t("common.download")}
          </Button>
          <Button
            variant="destructive"
            disabled={!downloadRequested}
            disabledReason={t("workspaces.files.desktopEdit.draftConflict")}
            onClick={() => resolve(true)}
          >
            {t("folio.discardChanges")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DocxEditorNoticesProps = {
  conflict: ReturnType<typeof useDocxEditSession>["conflict"];
  document: SharepointDocumentRef & { sharepoint: SharepointPublishSync };
  editSession: EditSessionState;
  leaving: Pick<DocxSessionLeave, "keptDocument" | "leaveQuestion">;
  onReopen: () => void;
};

const DocxEditorNotices = ({
  conflict,
  document: { workspaceId, entityId, sharepoint },
  editSession,
  leaving: { keptDocument, leaveQuestion },
  onReopen,
}: DocxEditorNoticesProps) => (
  <>
    {conflict && <DraftConflictDialog {...conflict} />}
    {keptDocument !== null && <KeptDocumentNotice {...keptDocument} />}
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
  </>
);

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
