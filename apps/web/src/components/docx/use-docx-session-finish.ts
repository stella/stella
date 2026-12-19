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
import type { FinishAfterDrain } from "./use-docx-checkpoint-autosave";
import { useEditSession } from "./use-edit-session";
import type { EditSession } from "./use-edit-session";
import { checkpointLeaveAction } from "./use-edit-session.logic";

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
  });

// Folio can deliver the last change notification after the locked snapshot
// was taken. Re-read once under the same lock only after a successful upload.
// A second invalidation leaves the editor open with its dirty guard intact.
const FINAL_SNAPSHOT_LIMIT = 2;

const checkpointBeforeLeave = async (
  prepare: Parameters<FinishAfterDrain>[0],
  editorRef: UseDocxSessionFinishOptions["editorRef"],
  setAutosaveStatus: UseDocxSessionFinishOptions["setAutosaveStatus"],
) => {
  for (let attempt = 0; attempt < FINAL_SNAPSHOT_LIMIT; attempt++) {
    const write = prepare();
    if (!write) {
      return null;
    }
    const editor = editorRef.current;
    if (!editor) {
      setAutosaveStatus("failed");
      notifySaveUnavailable("editorUnmounted");
      return null;
    }
    const buffer = await editor.save({ selective: true });
    if (!buffer) {
      setAutosaveStatus("failed");
      notifySaveUnavailable("serializeFailed");
      return null;
    }
    const checkpoint = await write(buffer);
    if (!checkpoint) {
      return null;
    }
    if (checkpoint.type !== "superseded") {
      return { buffer, checkpoint };
    }
  }
  return null;
};

export type UseDocxSessionFinishOptions = {
  finishAfterCheckpoints: (finish: FinishAfterDrain) => Promise<boolean>;
  collaboration: Pick<
    DocxBrowserCollaboration,
    | "cancelCollaboration"
    | "isCollaborativeEditing"
    | "publishCollaborationVersion"
  >;
  editSession: Pick<EditSession, "finalize" | "isDirty">;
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
 * for changed documents, releasing an unchanged session without a version.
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
    isCollaborativeEditing,
    publishCollaborationVersion,
  } = collaboration;
  const { finalize: finalizeActiveSession, isDirty } = editSession;
  const t = useTranslations();

  // The server owns the no-change decision. A resumed checkpoint can
  // contain edits even when this particular editor hasn't received input.
  const commit = async () => {
    const result = await Result.tryPromise({
      try: holdingSharepointSave(entityId, finalizeActiveSession),
      catch: (error) => error,
    });
    if (Result.isError(result)) {
      notifyUserError(result.error, t("common.networkError"));
      return false;
    }
    return result.value;
  };

  const finalize: FinishAfterDrain = async (prepare) => {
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
      // Joining a room or receiving another writer's changes does not
      // itself end a local editing session with a new version.
      if (
        hasSessionChangesRef.current &&
        !(await publishCollaborationVersion())
      ) {
        return false;
      }
      cancelCollaboration();
      onClose();
      return true;
    }

    const ref = editorRef.current;
    if (
      !shouldFinalizeEditSession({
        isDirty,
        hasSessionChanges: hasSessionChangesRef.current,
        hasPendingEditorChanges: ref?.hasPendingChanges() ?? false,
      })
    ) {
      return await commit();
    }
    const snapshot = await checkpointBeforeLeave(
      prepare,
      editorRef,
      setAutosaveStatus,
    );
    if (!snapshot) {
      return false;
    }
    const { checkpoint, buffer } = snapshot;
    const leave = checkpointLeaveAction(checkpoint, {
      userEdited: hasSessionChangesRef.current,
    });
    switch (leave.type) {
      case "finalize":
        break;
      case "close":
        setAutosaveStatus("synced");
        return await commit();
      case "recover":
        setAutosaveStatus("failed");
        return await leave.recover();
      case "stay":
        setAutosaveStatus("failed");
        return false;
      case "report":
        setAutosaveStatus("failed");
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
    return await commit();
  };

  return {
    handleFinalize: async () => await finishAfterCheckpoints(finalize),
  };
};
