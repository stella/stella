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

import type { LeaveRisk } from "@/hooks/settle-open-work";
import type { useUnsavedWork } from "@/hooks/use-unsaved-work";

type LeaveGuardProps = {
  blocker: ReturnType<typeof useUnsavedWork>;
  /** What leaving may lose; an editor asks about its own changes. */
  risk?: LeaveRisk;
};

export const UnsavedWorkDialog = ({
  blocker,
  risk = "unsaved-changes",
}: LeaveGuardProps) => {
  const common = useTranslations("common");
  const session = useTranslations("session");
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") {
          blocker.reset();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{common("confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {risk === "unfinished-work"
              ? session("unfinishedWork")
              : common("unsavedLeaveConfirm")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {common("goBackToEditing")}
          </AlertDialogClose>
          <Button
            onClick={() => {
              if (blocker.status === "blocked") {
                blocker.proceed();
              }
            }}
          >
            {common("confirm")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
