import { useRef } from "react";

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

import type { LeaveRisk } from "@/hooks/open-work";
import type { useUnsavedWork } from "@/hooks/use-unsaved-work";

type LeaveGuardProps = {
  blocker: ReturnType<typeof useUnsavedWork>;
  /** The unfinished work; an editor asks about its own changes. */
  risk?: LeaveRisk;
};

export const UnsavedWorkDialog = ({
  blocker,
  risk = "unsaved-changes",
}: LeaveGuardProps) => {
  const common = useTranslations("common");
  const session = useTranslations("session");
  const backRef = useRef<HTMLButtonElement>(null);
  const losesChanges = risk === "unsaved-changes";
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") {
          blocker.reset();
        }
      }}
    >
      <AlertDialogPopup initialFocus={losesChanges ? backRef : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {losesChanges
              ? common("leaveUnsavedTitle")
              : common("confirmAction")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {losesChanges
              ? common("leaveUnsavedDescription")
              : session("unfinishedWork")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                ref={backRef}
                render={<Button variant="outline" />}
              >
                {common("goBackToEditing")}
              </AlertDialogClose>
            }
            main={
              <Button
                variant={losesChanges ? "destructive" : "default"}
                onClick={() => {
                  if (blocker.status === "blocked") {
                    blocker.proceed();
                  }
                }}
              >
                {losesChanges
                  ? common("leaveUnsavedAction")
                  : common("confirm")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
