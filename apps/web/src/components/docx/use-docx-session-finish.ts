import type { RefObject } from "react";

import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import type { DocxEditorRef } from "@stll/folio-react";
import { stellaToast } from "@stll/ui/toast";

import { useReviewStore } from "@/components/ai-suggestions/review-store";
import { holdingSharepointSave } from "@/features/sharepoint/sync/sharepoint-save-underway";
import type { SharepointPublishSync } from "@/features/sharepoint/sync/use-sharepoint-push-after-publish";
import { getTranslator } from "@/i18n/translator";
import type { TranslationKey } from "@/i18n/types";
import { notifyUserError } from "@/lib/errors/user-toast";

import { shouldFinalizeEditSession } from "./docx-browser-editor.logic";
import type {
  DocxPreviewFile,
  OptimisticPreviewFile,
  PreservedLoadedBuffer,
} from "./docx-browser-editor.logic";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import { useEditSession } from "./use-edit-session";
import type { EditSession } from "./use-edit-session";
import { checkpointLeaveAction } from "./use-edit-session.logic";

class CollaborationCloseCutError extends TaggedError(
  "CollaborationCloseCutError",
)<{
  message: string;
}> {}

/** Why the editor could not hand over a document to save. */
class DocxSaveUnavailableError extends TaggedError("DocxSaveUnavailableError")<{
  reason: "editorUnmounted" | "serializeFailed";
  message: string;
}> {}

const SAVE_UNAVAILABLE = {
  editorUnmounted: {
    message: "The editor closed before its changes were saved.",
    title: "folio.saveEditorUnavailableTitle",
    description: "folio.saveEditorUnavailableDescription",
  },
  serializeFailed: {
    message: "The editor could not serialize the document.",
    title: "folio.saveSerializeFailedTitle",
    description: "folio.saveSerializeFailedDescription",
  },
} as const satisfies Record<
  DocxSaveUnavailableError["reason"],
  { message: string; title: TranslationKey; description: TranslationKey }
>;

const notifySaveUnavailable = (reason: DocxSaveUnavailableError["reason"]) => {
  const { message, title, description } = SAVE_UNAVAILABLE[reason];
  const t = getTranslator();
  notifyUserError(new DocxSaveUnavailableError({ reason, message }), t(title), {
    description: t(description),
  });
};

type UseDocxEditSessionOptions = {
  entityId: string;
  fieldId: string;
  finalizedBufferRef: RefObject<ArrayBuffer | null>;
  onClose: () => void;
  onSaved: ((fieldId: string) => void) | undefined;
  optimisticPreviewRef: RefObject<OptimisticPreviewFile | null>;
  preservedLoadedBufferRef: RefObject<PreservedLoadedBuffer | null>;
  previewFile: DocxPreviewFile | null;
  propertyId: string;
  /**
   * Writes each saved version to the document's SharePoint file, as a
   * co-editing room's published version is. Required, so an editor cannot
   * leave a saved version behind.
   */
  sharepoint: Pick<SharepointPublishSync, "pushPublishedVersion">;
  workspaceId: string;
};

/**
 * The local edit session. A finalize hands the bytes it saved to the
 * optimistic preview, keyed by the new version's field, so the editor keeps
 * showing them while the preview refetches.
 */
export const useDocxEditSession = ({
  entityId,
  fieldId,
  finalizedBufferRef,
  onClose,
  onSaved,
  optimisticPreviewRef,
  preservedLoadedBufferRef,
  previewFile,
  propertyId,
  sharepoint,
  workspaceId,
}: UseDocxEditSessionOptions) =>
  useEditSession({
    workspaceId,
    entityId,
    fieldId,
    propertyId,
    initialBuffer: previewFile?.buffer,
    onFinalized: (result) => {
      if (result.outcome === "finalized") {
        const finalizedBuffer = finalizedBufferRef.current;
        if (finalizedBuffer !== null && previewFile !== null) {
          optimisticPreviewRef.current = {
            fieldId: result.fieldId,
            file: {
              ...previewFile,
              buffer: finalizedBuffer,
            },
          };
        }
        const preservedLoadedBuffer = preservedLoadedBufferRef.current;
        if (preservedLoadedBuffer !== null) {
          preservedLoadedBufferRef.current = {
            ...preservedLoadedBuffer,
            fieldId: result.fieldId,
          };
        }
        // The session has ended, so a refused push has no room to leave. The
        // push outlives the editor, which a save on leaving unmounts.
        sharepoint.pushPublishedVersion(() => undefined);
        onSaved?.(result.fieldId);
      }
      finalizedBufferRef.current = null;
      onClose();
    },
    onCancelled: onClose,
  });

export type UseDocxSessionFinishOptions = {
  finishAfterCheckpoints: (finish: () => Promise<boolean>) => Promise<boolean>;
  collaboration: Pick<
    DocxBrowserCollaboration,
    | "cancelCollaboration"
    | "collaborationSession"
    | "collaborationState"
    | "isCollaborativeEditing"
    | "publishCollaborationVersion"
  >;
  editSession: Pick<
    EditSession,
    "cancel" | "finalize" | "isDirty" | "saveCheckpoint"
  >;
  editorRef: RefObject<Pick<
    DocxEditorRef,
    "save" | "hasPendingChanges"
  > | null>;
  entityId: string;
  fieldId: string;
  /** Receives the saved bytes until the finalize callback takes them. */
  finalizedBufferRef: RefObject<ArrayBuffer | null>;
  hasSessionChangesRef: RefObject<boolean>;
  lastEditingBufferRef: RefObject<ArrayBuffer | null>;
  onClose: () => void;
  optimisticPreviewRef: RefObject<OptimisticPreviewFile | null>;
  preservedLoadedBufferRef: RefObject<PreservedLoadedBuffer | null>;
  previewFile: DocxPreviewFile | null;
  setAutosaveStatus: (status: AutosaveStatus) => void;
};

/**
 * Ends the active session: finalize saves the document and creates a version
 * (a published version for a collaboration room), cancel leaves without one.
 */
export const useDocxSessionFinish = ({
  finishAfterCheckpoints,
  collaboration,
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
}: UseDocxSessionFinishOptions) => {
  const {
    cancelCollaboration,
    collaborationSession,
    collaborationState,
    isCollaborativeEditing,
    publishCollaborationVersion,
  } = collaboration;
  const {
    cancel: cancelDesktopSession,
    finalize: finalizeActiveSession,
    isDirty,
    saveCheckpoint: saveActiveCheckpoint,
  } = editSession;
  const t = useTranslations();

  /**
   * Leaves the session without a version. A failure is the person's to see and
   * is reported once, where they are told about it; the answer is whether the
   * session ended, so no caller reports the same failure again.
   */
  const cancelActiveSession = async (): Promise<boolean> => {
    if (collaborationSession !== null) {
      if (collaborationState.status === "readOnly") {
        cancelCollaboration();
        onClose();
        return true;
      }
      const flushResult = await Result.tryPromise(
        async () => await collaborationSession.flushSnapshot(),
      );
      if (Result.isError(flushResult)) {
        notifyUserError(flushResult.error, t("common.networkError"));
        return false;
      }
      if (
        flushResult.value.localMutationRevision !==
        collaborationSession.getLocalMutationRevision()
      ) {
        notifyUserError(
          new CollaborationCloseCutError({
            message: "The local collaboration state changed during close.",
          }),
          t("common.networkError"),
        );
        return false;
      }
      cancelCollaboration();
      onClose();
      return true;
    }

    const cancelResult = Result.flatten(
      await Result.tryPromise(async () => await cancelDesktopSession()),
    );
    if (Result.isError(cancelResult)) {
      notifyUserError(cancelResult.error, t("common.networkError"));
      return false;
    }
    return true;
  };

  const finalize = async () => {
    // Soft, non-blocking reminder: if AI suggestions are still pending
    // for this entity, note it once before finalizing. Purely
    // informational — finalize proceeds either way (the suggestions
    // persist and can be reviewed after).
    const pendingSuggestionCount =
      useReviewStore
        .getState()
        .sessions[entityId]?.filter((s) => s.status === "pending").length ?? 0;
    if (pendingSuggestionCount > 0) {
      stellaToast.info(
        t("docxReview.finalizePendingNote", {
          count: pendingSuggestionCount,
        }),
      );
    }

    if (isCollaborativeEditing) {
      return await publishCollaborationVersion();
    }

    const ref = editorRef.current;
    if (
      !shouldFinalizeEditSession({
        isDirty,
        hasSessionChanges: hasSessionChangesRef.current,
        hasPendingEditorChanges: ref?.hasPendingChanges() ?? false,
      })
    ) {
      return await cancelActiveSession();
    }
    // Changes were made, but the editor holding them is gone.
    if (!ref) {
      notifySaveUnavailable("editorUnmounted");
      return false;
    }

    const buffer = await ref.save({ selective: true });
    if (!buffer) {
      notifySaveUnavailable("serializeFailed");
      return false;
    }

    setAutosaveStatus("syncing");
    const leave = checkpointLeaveAction(await saveActiveCheckpoint(buffer), {
      userEdited: hasSessionChangesRef.current,
    });
    switch (leave.type) {
      case "finalize":
        break;
      case "close":
        setAutosaveStatus("synced");
        return await cancelActiveSession();
      case "stay":
        setAutosaveStatus("pending");
        return false;
      case "report":
        setAutosaveStatus("pending");
        notifyUserError(leave.error, t("folio.saveCheckpointFailedTitle"), {
          description: t("folio.saveCheckpointFailedDescription"),
        });
        return false;
      default:
        leave satisfies never;
        return panic("Unhandled leave action");
    }
    setAutosaveStatus("synced");
    if (previewFile !== null) {
      optimisticPreviewRef.current = {
        fieldId,
        file: {
          ...previewFile,
          buffer,
        },
      };
    }
    if (lastEditingBufferRef.current !== null) {
      preservedLoadedBufferRef.current = {
        fieldId,
        buffer: lastEditingBufferRef.current,
      };
    }
    finalizedBufferRef.current = buffer;
    hasSessionChangesRef.current = false;
    return await holdingSharepointSave(entityId, finalizeActiveSession)();
  };

  const cancel = async () => {
    if (!(await cancelActiveSession())) {
      return false;
    }
    preservedLoadedBufferRef.current = null;
    hasSessionChangesRef.current = false;
    return true;
  };

  return {
    handleCancel: async () => await finishAfterCheckpoints(cancel),
    handleFinalize: async () => await finishAfterCheckpoints(finalize),
  };
};
