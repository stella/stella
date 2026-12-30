import { useTranslations } from "use-intl";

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

import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";

import {
  cancelPlaybookPaneLeave,
  confirmPlaybookPaneLeave,
  usePlaybookPaneHasUnsavedWork,
  usePlaybookPaneLeave,
} from "./playbook-pane-parking";

export const PlaybookPaneLeaveConfirmation = () => {
  const t = useTranslations();
  const request = usePlaybookPaneLeave();
  const isDirty = usePlaybookPaneHasUnsavedWork();
  useUnsavedWork({ surface: "playbook-editor", guard: "unload", isDirty });
  const failed =
    request.type === "confirm" && request.leaveState === "save-failed";
  const saving = request.type === "confirm" && request.phase === "saving";
  const discardFailedDraft = failed && request.saveBeforeLeave === null;
  return (
    <AlertDialog
      open={request.type === "confirm"}
      onOpenChange={(open) => {
        if (!open) {
          cancelPlaybookPaneLeave();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(
              failed && !discardFailedDraft
                ? "knowledge.playbooks.saveFailed"
                : "common.unsavedLeaveConfirm",
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.goBackToEditing")}
              </AlertDialogClose>
            }
            main={
              <Button
                disabled={saving}
                disabledReason={t("common.saving")}
                onClick={() =>
                  detached(
                    confirmPlaybookPaneLeave(),
                    "playbook-pane.confirm-leave",
                  )
                }
              >
                {t(
                  failed && !discardFailedDraft
                    ? "common.save"
                    : "clauses.leaveAndDiscard",
                )}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
