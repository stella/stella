import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";

type ConfirmDialogProps = {
  /** Defaults to "Delete". */
  confirmLabel?: string;
  description: string;
  /** A way on that deletes nothing, between Cancel and the confirmation. */
  alternative?: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  title: ReactNode;
};

/** Asks before something is deleted; Cancel and Escape change nothing. */
export const ConfirmDialog = ({
  confirmLabel,
  description,
  alternative,
  onClose,
  onConfirm,
  title,
}: ConfirmDialogProps) => {
  const t = useTranslations("activity");
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup className="max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="ghost" />}>
            {t("cancel")}
          </DialogClose>
          {alternative}
          <Button onClick={onConfirm} variant="destructive">
            {confirmLabel ?? t("delete")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
