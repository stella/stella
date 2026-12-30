import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { useIsMounted } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import {
  EndingMatterTextQuestion,
  shownEndingText,
  useEndingText,
} from "@/components/workspaces/ending-text-question";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { describeUserError } from "@/lib/errors/user-toast";
import { queryViewError } from "@/lib/query-view.logic";
import { deleteMatterQueries } from "@/lib/workspaces/delete-matter-queries";
import { useDeleteWorkspace } from "@/lib/workspaces/mutations";
import { isUnsavedTextRefusal } from "@/lib/workspaces/mutations/entities.logic";

type MatterDeletionDialogProps = {
  matter: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the matter is gone, while the surface that asked is still there. */
  onDeleted?: (() => void) | undefined;
};

/**
 * The one question before a matter is deleted, wherever that was asked for.
 * Nothing of a deleted matter comes back, so the action stays off until the
 * server has said whose unpublished changes would go with it.
 */
export const MatterDeletionDialog = ({
  matter,
  open,
  onOpenChange,
  onDeleted,
}: MatterDeletionDialogProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const isMounted = useIsMounted();
  const deleteWorkspace = useDeleteWorkspace({ errorOwner: "dialog" });
  // Each opening and each refusal is a question of its own.
  const [question, setQuestion] = useState({ number: 0, askedAgain: false });
  const endingText = useEndingText({
    workspaceId: matter.id,
    target: { type: "matter" },
    question: question.number,
    enabled: open,
  });
  const checkFailed = queryViewError(endingText) !== undefined;

  const describeFailure = (error: unknown) =>
    describeUserError(error, t("errors.failedToDeleteWorkspace"));

  const handleDelete = async (): Promise<DestructiveConfirmOutcome> => {
    if (deleteWorkspace.isPending) {
      return "keep-open";
    }
    const toastId = stellaToast.add({
      title: t("workspaces.deletingWorkspace"),
      type: "loading",
    });
    const deleted = await Result.tryPromise({
      try: async () =>
        await deleteWorkspace.mutateAsync({
          workspaceId: matter.id,
          confirmedUnsavedText: shownEndingText(endingText)?.confirmation,
        }),
      catch: (error) => error,
    });
    if (Result.isOk(deleted)) {
      stellaToast.update(toastId, {
        title: t("success.workspaceDeletedSuccessfully"),
        type: "success",
      });
      detached(
        deleteMatterQueries({
          activeOrganizationId: user.activeOrganizationId,
          queryClient,
          userId: user.id,
          workspaceId: matter.id,
        }),
        "matter-deletion-dialog.delete-queries",
      );
      if (isMounted()) {
        onDeleted?.();
      }
      return "done";
    }
    stellaToast.close(toastId);
    // Text saved since the question: nothing was deleted, so ask again.
    if (isUnsavedTextRefusal(deleted.error)) {
      setQuestion(({ number }) => ({ number: number + 1, askedAgain: true }));
      return "keep-open";
    }
    const message = describeFailure(deleted.error);
    return message === null ? "keep-open" : { type: "failed", message };
  };

  return (
    <DestructiveConfirmDialog
      cancelLabel={t("common.cancel")}
      confirmLabel={t("common.delete")}
      confirmation={matter.name}
      description={
        <>
          {question.askedAgain && (
            <>
              {t("workspaces.endingText.matterListChanged")}
              <br />
            </>
          )}
          {t("workspaces.deleteWorkspaceConfirmDescription")}
        </>
      }
      describeFailure={describeFailure}
      disabledReason={
        checkFailed ? t("workspaces.endingText.matterFailed") : undefined
      }
      inputLabel={t("common.typeNameToConfirm")}
      loading={
        (open && endingText.type === "pending") || deleteWorkspace.isPending
      }
      onConfirm={handleDelete}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setQuestion(({ number }) => ({
            number: number + 1,
            askedAgain: false,
          }));
        }
        onOpenChange(nextOpen);
      }}
      open={open}
      title={t("workspaces.deleteWorkspace")}
    >
      <EndingMatterTextQuestion view={endingText} />
    </DestructiveConfirmDialog>
  );
};
