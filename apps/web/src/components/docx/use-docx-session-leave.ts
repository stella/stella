import { useRef } from "react";

import { useRouter } from "@tanstack/react-router";
import { Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { leavePhase } from "@/hooks/open-work";
import type { LeaveAnswer } from "@/hooks/open-work";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useLeaveQuestion, useUnsavedWork } from "@/hooks/use-unsaved-work";
import { isPageHeld } from "@/lib/account/page-document";
import { isSessionExpiredShown } from "@/lib/errors/session-expired";
import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFile } from "@/lib/utils";
import { leavesAppFrame } from "@/routes/-route-pending-view";

import { getDocxLeaveAction } from "./docx-browser-editor.logic";
import {
  finishDocxEditorNow,
  isDocxEditorReleaseFailed,
} from "./docx-editor-host-store";
import { docxEditorHostKey } from "./docx-editor-host.logic";
import { writeDocumentCopy } from "./editor-snapshot";
import type { FolioCollaborationRoom } from "./folio-collaboration-lifecycle";
import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import type { DocxEditorSurface } from "./use-docx-editor-viewport";
import { useDocxSessionFinish } from "./use-docx-session-finish";
import type { UseDocxSessionFinishOptions } from "./use-docx-session-finish";
import type { EditSession } from "./use-edit-session";

class DocumentCopyUnavailableError extends TaggedError(
  "DocumentCopyUnavailableError",
)<{
  message: string;
}> {}

type UseDocxSessionLeaveOptions = UseDocxSessionFinishOptions & {
  copySource: {
    buffer: ArrayBuffer | undefined;
    shapesAllowed: boolean | undefined;
  };
  collaboration: Pick<
    DocxBrowserCollaboration,
    | "canEditCollaboratively"
    | "collaborationState"
    | "hasUnsentText"
    | "requestCollaboration"
  >;
  editSession: Pick<EditSession, "holdsUnfinishedEdit"> & {
    record: Pick<EditSession["record"], "holdsUnsavedWork">;
  };
  surface: DocxEditorSurface;
  workspaceId: string;
};

/** Not on a page that is held for another member, nor once its session ended:
 *  the server refuses the finish there, and publishes stored text itself. */
const canFinish = () => !isPageHeld() && !isSessionExpiredShown();

/**
 * The way out of the editor. An open session is finished. A shared document
 * that outlived its room and may hold text nobody else has cannot be: it
 * offers a copy and the current version, and whoever leaves it is asked first.
 */
export const useDocxSessionLeave = (options: UseDocxSessionLeaveOptions) => {
  const {
    collaboration: {
      canEditCollaboratively,
      cancelCollaboration,
      collaborationState,
      hasUnsentText,
      requestCollaboration,
    },
    editSession,
    editorRef,
    entityId,
    fieldId,
    onClose,
    previewFile,
    surface,
    workspaceId,
  } = options;
  const { handleFinalize: finish, leaveWithCopy } =
    useDocxSessionFinish(options);
  const t = useTranslations();
  const download = useSingleFlight();
  const opening = useSingleFlight();
  const { ask, blocker } = useLeaveQuestion();
  const kept = collaborationState.status === "kept" ? collaborationState : null;

  // Text that cannot be published from here goes only if the person says so.
  const unpublishableRoom =
    hasUnsentText && !canEditCollaboratively ? collaborationState.room : null;

  const questionRef = useRef<Promise<LeaveAnswer> | null>(null);
  /** Whoever asks while the question is open waits for the same answer. */
  const askOnce = async () => {
    questionRef.current ??= ask().finally(() => {
      questionRef.current = null;
    });
    return await questionRef.current;
  };
  const leavingRef = useRef<{
    room: FolioCollaborationRoom;
    answer: Promise<boolean>;
  } | null>(null);

  const askToGiveUp = async (room: FolioCollaborationRoom) => {
    if ((await askOnce()) === "stay") {
      leavingRef.current = null;
      return false;
    }
    room.releaseUnsentText();
    cancelCollaboration();
    onClose();
    return true;
  };

  const leave = async (way: Parameters<typeof finish>[0]): Promise<boolean> => {
    if (unpublishableRoom === null) {
      return await finish(way);
    }
    // A change of the session has one question for all of the open work.
    if (leavePhase() !== "idle") {
      return false;
    }
    const room = unpublishableRoom;
    // Closing sets off a navigation that asks again before this has rendered:
    // a document has one question at a time, and none once it is given up.
    if (leavingRef.current?.room === room) {
      return await leavingRef.current.answer;
    }
    const answer = askToGiveUp(room);
    leavingRef.current = { room, answer };
    return await answer;
  };
  const handleFinalize = async () => await leave("close");
  const hostKey = docxEditorHostKey({
    workspaceId,
    entityId,
    fileFieldId: fieldId,
  });
  const goOn = async () =>
    await finishDocxEditorNow(hostKey, async () => await leave("go on"));
  /** Only stored text is left, and the person knows its finish failed. */
  const isToldOfStoredText = () =>
    unpublishableRoom === null &&
    !editSession.record.holdsUnsavedWork() &&
    isDocxEditorReleaseFailed(hostKey);

  // The panes hand the editor around within the app's frame. A page with a
  // frame of its own takes the editor down, and unsent text with it.
  const router = useRouter();
  useUnsavedWork({
    surface: "docx-edit-session",
    guard: "decide-navigation",
    // An edit on its way over an open connection arrives without the editor.
    isDirty:
      unpublishableRoom !== null ||
      (hasUnsentText && collaborationState.status !== "synced"),
    leavesWork: (move) => leavesAppFrame(router.routesById, move),
    // The document's own page finishes its edit before any way off the page.
    // A second way out, taken while the first one saves, waits for that save.
    ...(surface === "inspector" &&
    getDocxLeaveAction(editSession.state) === "finalize"
      ? {
          isDirtyNow: editSession.record.holdsUnsavedWork,
          // Stored text becomes the document's version only with the finish.
          isUnfinished: () => canFinish() && editSession.holdsUnfinishedEdit(),
          onSessionChange: {
            type: "save",
            save: goOn,
            canSave: canFinish,
          },
        }
      : { onSessionChange: { type: "covered" } }),
    shouldBlockNavigation: async () =>
      hasUnsentText && unpublishableRoom === null
        ? (await askOnce()) === "stay"
        : !isToldOfStoredText() && !(await goOn()),
  });

  const saveCopy = async () => {
    const written = await Result.tryPromise({
      try: async () =>
        await writeDocumentCopy(editorRef.current, {
          ...options.copySource,
          changed:
            hasUnsentText ||
            editSession.isDirty ||
            options.hasSessionChangesRef.current,
        }),
      catch: (error) => error,
    });
    const saved = written.andThen((buffer) =>
      buffer === null || previewFile === null
        ? Result.err(
            new DocumentCopyUnavailableError({
              message: "The editor did not write a copy of the document.",
            }),
          )
        : Result.try({
            try: () =>
              downloadFile(
                new Blob([buffer], { type: DOCX_MIME_TYPE }),
                previewFile.fileName,
                "recovery",
              ),
            catch: (error) => error,
          }),
    );
    if (Result.isError(saved)) {
      notifyUserError(saved.error, t("folio.downloadCopyFailedTitle"), {
        description: t("folio.downloadCopyFailedDescription"),
      });
    }
  };

  const screenCopy = {
    isDownloading: download.pending,
    onDownload: async () => await download.run(saveCopy),
  };

  return {
    /** Resolves true once the person may go. */
    handleFinalize,
    leaveQuestion: blocker,
    leaveWithCopy,
    /** The text on screen as a file, written without the server. */
    screenCopy,
    keptDocument:
      kept === null
        ? null
        : {
            ...screenCopy,
            reason: kept.reason,
            isOpening: opening.pending,
            onOpenCurrentVersion: async () => {
              // Whatever asked for the edit first may have stopped asking.
              requestCollaboration();
              await opening.run(kept.room.openCurrentVersion);
            },
          },
  };
};

export type DocxSessionLeave = ReturnType<typeof useDocxSessionLeave>;
