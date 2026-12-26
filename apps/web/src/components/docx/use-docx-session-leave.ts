import { Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { leavePhase } from "@/hooks/open-work";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useLeaveQuestion } from "@/hooks/use-unsaved-work";
import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFile } from "@/lib/utils";

import { writeDocumentCopy } from "./editor-snapshot";
import type { DocxBrowserCollaboration } from "./use-docx-browser-collaboration";
import { useDocxSessionFinish } from "./use-docx-session-finish";
import type { UseDocxSessionFinishOptions } from "./use-docx-session-finish";

class DocumentCopyUnavailableError extends TaggedError(
  "DocumentCopyUnavailableError",
)<{
  message: string;
}> {}

type UseDocxSessionLeaveOptions = UseDocxSessionFinishOptions & {
  collaboration: Pick<DocxBrowserCollaboration, "collaborationState">;
};

/**
 * The way out of the editor. An open session is finished. A shared document
 * that outlived its room and may hold text nobody else has cannot be: it
 * offers a copy and the current version, and whoever leaves it is asked first.
 */
export const useDocxSessionLeave = (options: UseDocxSessionLeaveOptions) => {
  const {
    collaboration: { cancelCollaboration, collaborationState },
    editorRef,
    onClose,
    previewFile,
  } = options;
  const { handleFinalize: finish } = useDocxSessionFinish(options);
  const t = useTranslations();
  const download = useSingleFlight();
  const opening = useSingleFlight();
  const { ask, blocker } = useLeaveQuestion();
  const kept = collaborationState.status === "kept" ? collaborationState : null;

  const saveCopy = async () => {
    const copy = await Result.tryPromise({
      try: async () => {
        const buffer = await writeDocumentCopy(editorRef.current);
        if (buffer === null || previewFile === null) {
          throw new DocumentCopyUnavailableError({
            message: "The editor did not write a copy of the document.",
          });
        }
        downloadFile(
          new Blob([buffer], { type: DOCX_MIME_TYPE }),
          previewFile.fileName,
        );
      },
      catch: (error) => error,
    });
    if (Result.isError(copy)) {
      notifyUserError(copy.error, t("folio.downloadCopyFailedTitle"), {
        description: t("folio.downloadCopyFailedDescription"),
      });
    }
  };

  return {
    /** Resolves true once the person may go. */
    handleFinalize: async (): Promise<boolean> => {
      if (kept === null) {
        return await finish();
      }
      // A change of the session has one question for all of the open work.
      if (leavePhase() !== "idle" || (await ask()) === "stay") {
        return false;
      }
      cancelCollaboration();
      onClose();
      return true;
    },
    leaveQuestion: blocker,
    keptDocument:
      kept === null
        ? null
        : {
            reason: kept.reason,
            isDownloading: download.pending,
            isOpening: opening.pending,
            onDownload: async () => await download.run(saveCopy),
            onOpenCurrentVersion: async () =>
              await opening.run(kept.room.openCurrentVersion),
          },
  };
};

export type DocxSessionLeave = ReturnType<typeof useDocxSessionLeave>;
