import { useState } from "react";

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
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowLeftIcon } from "@stll/ui/icons";

import type { UnsavedWorkBlocker } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";

type LeaveConfirmDialogProps = {
  /** The navigation the editor's unsaved work holds back. */
  blocker: UnsavedWorkBlocker;
  discardLabel: string;
  /** Resolves true once nothing is left unsaved; it says itself why not. */
  save: () => Promise<boolean>;
};

/** Asks what becomes of an editor's unsaved work before a navigation leaves
 *  it: save and go, drop it and go, or stay. */
export const LeaveConfirmDialog = ({
  blocker,
  discardLabel,
  save,
}: LeaveConfirmDialogProps) => {
  const t = useTranslations();
  const [saving, setSaving] = useState(false);

  const saveAndLeave = async () => {
    if (blocker.status !== "blocked") {
      return;
    }
    setSaving(true);
    const saved = await save();
    setSaving(false);
    if (saved) {
      blocker.proceed();
    } else {
      blocker.reset();
    }
  };

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") {
          blocker.reset();
        }
      }}
      open={blocker.status === "blocked"}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("common.unsavedLeaveConfirm")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="justify-between sm:justify-between">
          <AlertDialogClose render={<Button variant="ghost" />}>
            <DirectionalIcon icon={ArrowLeftIcon} />
            {t("common.goBackToEditing")}
          </AlertDialogClose>
          <div className="flex items-center gap-2">
            <Button
              onClick={() => {
                if (blocker.status === "blocked") {
                  blocker.proceed();
                }
              }}
              variant="destructive"
            >
              {discardLabel}
            </Button>
            <Button
              loading={saving}
              onClick={() => {
                detached(saveAndLeave(), "leave-confirm-dialog.save-and-leave");
              }}
            >
              {t("common.saveAndLeave")}
            </Button>
          </div>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
