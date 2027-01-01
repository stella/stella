import type { RefObject } from "react";

import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { sleep } from "@stll/concurrency/sleep";
import { useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import {
  hasReviewSessionWrites,
  settleReviewSessionWrites,
} from "@/components/ai-suggestions/review-session-writes";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import { holdingSharepointSave } from "@/features/sharepoint/sync/sharepoint-save-underway";
import type { SharepointPublishSync } from "@/features/sharepoint/sync/use-sharepoint-push-after-publish";
import type { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";

import {
  checkpointBeforeLeave,
  type FinishAfterCheckpoints,
  type FinishAfterDrain,
} from "./checkpoint-protocol";
import { shouldFinalizeEditSession } from "./docx-browser-editor.logic";
import type {
  DocxPreviewFile,
  OptimisticPreviewFile,
  PreservedLoadedBuffer,
} from "./docx-browser-editor.logic";
import { finishDocxDraft } from "./docx-draft-suggestions";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { holdsUnwrittenChanges } from "./editor-snapshot";
import type { SnapshotEditor, SnapshotResult } from "./editor-snapshot";
import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import { useEditSession } from "./use-edit-session";
import type { EditSession } from "./use-edit-session";
import {
  activeDraft,
  checkpointLeaveAction,
  finishNoticeId,
  isStorageFull,
} from "./use-edit-session.logic";

/** Closing never waits longer than this for a decision being saved. */
const PENDING_DECISIONS_WAIT_MS = 5000;

/** Why the editor could not hand over a document to save. */
class DocxSaveUnavailableError extends TaggedError("DocxSaveUnavailableError")<{
  message: string;
}> {}

type UseDocxEditSessionOptions = {
  entityId: string;
  fieldId: string;
  finalizedBufferRef: RefObject<ArrayBuffer | null>;
  host: {
    onClose: () => void;
    /** The edit ended in this version; told instead of `onClose`. */
    onSaved?: ((fieldId: string) => void) | undefined;
    /**
     * Writes each saved version to the document's SharePoint file, as a
     * co-editing room's published version is. Required, so an editor cannot
     * leave a saved version behind.
     */
    sharepoint: Pick<SharepointPublishSync, "pushPublishedVersion">;
  };
  optimisticPreviewRef: RefObject<OptimisticPreviewFile | null>;
  preservedLoadedBufferRef: RefObject<PreservedLoadedBuffer | null>;
  previewFile: DocxPreviewFile | null;
  propertyId: string;
  setAutosaveStatus: (status: AutosaveStatus) => void;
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
  host: { onClose, onSaved, sharepoint },
  optimisticPreviewRef,
  preservedLoadedBufferRef,
  previewFile,
  propertyId,
  setAutosaveStatus,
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
        sharepoint.pushPublishedVersion(result.versionId, () => undefined);
      }
      finalizedBufferRef.current = null;
      // One of the two: whoever shows the saved version closes the edit on it,
      // and a close of its own would move the address a second time.
      if (result.outcome === "finalized" && onSaved !== undefined) {
        onSaved(result.fieldId);
      } else {
        onClose();
      }
    },
    onStorageFull: () => setAutosaveStatus("storageFull"),
  });

export type UseDocxSessionFinishOptions = {
  finishAfterCheckpoints: FinishAfterCheckpoints;
  collaboration: Pick<
    DocxBrowserCollaboration,
    | "cancelCollaboration"
    | "isCollaborativeEditing"
    | "publishCollaborationVersion"
  >;
  editSession: Pick<
    EditSession,
    | "explainBlockedSave"
    | "finalize"
    | "finalizeStored"
    | "holdsStoredEdit"
    | "isDirty"
    | "state"
  >;
  editorRef: RefObject<SnapshotEditor | null>;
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

/** Closing the document, or going on to where the editor cannot stay. */
type LeaveWay = "close" | "go on";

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
  const { finalize: finalizeActiveSession, isDirty, state } = editSession;
  const t = useTranslations();

  // The server owns the no-change decision. A resumed checkpoint can
  // contain edits even when this particular editor hasn't received input.
  const commitWith = async <T>(finish: () => Promise<T>): Promise<T | null> => {
    const result = await Result.tryPromise({
      try: holdingSharepointSave(entityId, finish),
      catch: (error) => error,
    });
    if (Result.isError(result)) {
      notifyUserError(result.error, t("common.networkError"), {
        id: finishNoticeId(fieldId),
      });
      return null;
    }
    return result.value;
  };
  const commit = async () => (await commitWith(finalizeActiveSession)) ?? false;

  const { leaveUnwritten, reportStorageFull } = useUnwrittenLeave({
    commit,
    explainBlockedSave: editSession.explainBlockedSave,
    fieldId,
    hasSessionChangesRef,
    setAutosaveStatus,
  });

  // The document can change while the leave waits.
  const isDirtyNow = useLatestCallback(() => isDirty);

  const finalize = async (
    prepare: Parameters<FinishAfterDrain>[0],
    way: LeaveWay,
  ): Promise<boolean | "ended"> => {
    const count = pendingSuggestionCount(entityId);
    if (count > 0) {
      stellaToast.info(t("docxReview.finalizePendingNote", { count }));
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

    // Stored text needs no other save: a refused one would keep a copy of what
    // the server has.
    if (way === "go on" && editSession.holdsStoredEdit()) {
      // An earlier, refused finish may have left other text here.
      finalizedBufferRef.current = null;
      const outcome = await commitWith(editSession.finalizeStored);
      if (outcome === "finished") {
        hasSessionChangesRef.current = false;
      }
      return outcome === "ended"
        ? outcome
        : outcome === "finished" || outcome === "left to the server";
    }

    const ref = editorRef.current;
    if (
      !shouldFinalizeEditSession({
        isDirty: isDirtyNow(),
        hasSessionChanges: hasSessionChangesRef.current,
        hasPendingEditorChanges: holdsUnwrittenChanges(ref),
      })
    ) {
      return await commit();
    }
    setAutosaveStatus("syncing");
    const snapshot = await checkpointBeforeLeave(prepare, editorRef, () => {
      setAutosaveStatus("failed");
      notifyUserError(
        new DocxSaveUnavailableError({
          message: "The editor closed before its changes were saved.",
        }),
        t("folio.saveEditorUnavailableTitle"),
        { description: t("folio.saveEditorUnavailableDescription") },
      );
    });
    if (!snapshot) {
      return false;
    }
    if (snapshot.type === "unwritten") {
      return await leaveUnwritten(snapshot);
    }
    const { buffer } = snapshot;
    const leave = checkpointLeaveAction(snapshot, {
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
        if (isStorageFull(snapshot.checkpoint)) {
          reportStorageFull(snapshot.checkpoint.error);
          return false;
        }
        setAutosaveStatus("failed");
        if (editSession.explainBlockedSave()) {
          return false;
        }
        notifyUserError(leave.error, t("folio.saveCheckpointFailedTitle"), {
          id: finishNoticeId(fieldId),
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
    leaveWithCopy: async (leave: () => boolean) =>
      await leaveConfirmedCopy(
        {
          state,
          isCollaborativeEditing,
          entityId,
          finishAfterCheckpoints,
          hasSessionChangesRef,
        },
        leave,
      ),
    handleFinalize: async (way: LeaveWay = "close") => {
      if (state.status === "released" && state.reason === "ended") {
        // The server has the person's text, and there is no session to finish.
        onClose();
        return true;
      }
      const decisions = hasReviewSessionWrites(entityId)
        ? waitForDecisions(entityId)
        : undefined;
      const draft = activeDraft(state);
      const edit = { hasEnded: false };
      const finishBy = async (by: LeaveWay) =>
        await finishAfterCheckpoints(async (prepare) => {
          const end = async () => await finalize(prepare, by);
          // Its last save is part of the finish: an editor that leaves during
          // that save leaves the draft to the version as well.
          const left = await (draft === null
            ? end()
            : finishDocxDraft(draft, end));
          edit.hasEnded = left === "ended";
          return left === true;
        }, decisions);
      const left = await finishBy(way);
      if (!edit.hasEnded) {
        return left;
      }
      // No version has the stored text, whoever typed it and when, and nobody
      // makes one any more: a save keeps the copy.
      hasSessionChangesRef.current = true;
      // A last save may have readied its text for a version that never comes.
      finalizedBufferRef.current = null;
      optimisticPreviewRef.current = null;
      return await finishBy("close");
    },
  };
};

type UnwrittenSnapshot = Extract<SnapshotResult, { type: "unwritten" }>;

type UseUnwrittenLeaveOptions = Pick<
  UseDocxSessionFinishOptions,
  "fieldId" | "hasSessionChangesRef" | "setAutosaveStatus"
> &
  Pick<UseDocxSessionFinishOptions["editSession"], "explainBlockedSave"> & {
    commit: () => Promise<boolean | "ended">;
  };

/** Leaving a document that was not stored: what the person can do differs. */
const useUnwrittenLeave = ({
  commit,
  explainBlockedSave,
  fieldId,
  hasSessionChangesRef,
  setAutosaveStatus,
}: UseUnwrittenLeaveOptions) => {
  const t = useTranslations();

  const reportStorageFull = (error: APIError) => {
    setAutosaveStatus("storageFull");
    notifyUserError(error, t("folio.notSavedStorageFull"), {
      id: finishNoticeId(fieldId),
      description: t("folio.storageFullDescription"),
    });
  };

  const leaveUnwritten = async ({
    checkpoint,
    text,
  }: UnwrittenSnapshot): Promise<boolean> => {
    if (text.type !== "kept" && isStorageFull(checkpoint)) {
      reportStorageFull(checkpoint.error);
      return text.type === "recover" && (await text.recover());
    }
    switch (text.type) {
      case "kept": {
        setAutosaveStatus("kept");
        // The last checkpoint would publish an earlier draft, not this text.
        if (text.end && typeof text.end === "object") {
          text.end.ask();
          return false;
        }
        if (text.end === null) {
          if ((await commit()) !== true) {
            // Locking during finalization resets the status. The copy still holds the changes.
            setAutosaveStatus("kept");
            return false;
          }
        } else {
          text.end();
        }
        hasSessionChangesRef.current = false;
        stellaToast.add({
          title: t("folio.unsavedCopyKeptTitle"),
          description: t("folio.unsavedCopyKeptDescription"),
          type: "warning",
        });
        return true;
      }
      case "recover":
        setAutosaveStatus("failed");
        return await text.recover();
      case "onScreen":
        setAutosaveStatus("failed");
        if (explainBlockedSave()) {
          return false;
        }
        notifyUserError(text.error, t("folio.unsavedCopyNotKeptTitle"), {
          id: finishNoticeId(fieldId),
          description: t("folio.unsavedCopyNotKeptDescription"),
        });
        return false;
      default:
        text satisfies never;
        return panic("Unhandled unwritten text");
    }
  };

  return { leaveUnwritten, reportStorageFull };
};

const leaveConfirmedCopy = async (
  {
    state,
    isCollaborativeEditing,
    entityId,
    finishAfterCheckpoints,
    hasSessionChangesRef,
  }: Pick<
    UseDocxSessionFinishOptions,
    "entityId" | "finishAfterCheckpoints" | "hasSessionChangesRef"
  > &
    Pick<EditSession, "state"> &
    Pick<DocxBrowserCollaboration, "isCollaborativeEditing">,
  leave: () => boolean,
) => {
  if (
    isCollaborativeEditing ||
    state.status !== "editing" ||
    hasReviewSessionWrites(entityId)
  ) {
    return false;
  }
  return await finishAfterCheckpoints(
    async () =>
      await finishDocxDraft(state.draft, async () => {
        const left = leave();
        if (left) {
          hasSessionChangesRef.current = false;
        }
        return await Promise.resolve(left);
      }),
  );
};

// A refused decision can still change the document, so give pending writes
// a moment to settle before the final snapshot.
const waitForDecisions = async (entityId: string) =>
  await Promise.race([
    settleReviewSessionWrites(entityId),
    sleep(PENDING_DECISIONS_WAIT_MS),
  ]);

// Pending suggestions remain available after the document is closed.
const pendingSuggestionCount = (entityId: string) =>
  useReviewStore
    .getState()
    .sessions[entityId]?.filter((s) => s.status === "pending").length ?? 0;
