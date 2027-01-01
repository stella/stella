import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
  useFocusAfterDialog,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";

import {
  EndingTextQuestion,
  shownEndingText,
} from "@/components/workspaces/ending-text-question";
import type { EndingTextView } from "@/components/workspaces/ending-text-question";

type RowDeleteDialogProps = {
  /** The server refused this deletion once, because of newly saved text. */
  askedAgain?: boolean;
  /** Unpublished text the deletion would end; absent where there can be none. */
  endingText?: EndingTextView | undefined;
  /** Where the focus goes back to, when the opener is not enough. */
  finalFocus?: HTMLElement | null | undefined;
  isBulk: boolean;
  name: string;
  onConfirm: (confirmedUnsavedText: string | undefined) => void;
  onOpenChange: (open: boolean) => void;
  /** After the closing motion. */
  onOpenChangeComplete?: (open: boolean) => void;
  open: boolean;
  selectedCount: number;
};

export const RowDeleteDialog = ({
  askedAgain = false,
  endingText,
  finalFocus,
  isBulk,
  name,
  onConfirm,
  onOpenChange,
  onOpenChangeComplete,
  open,
  selectedCount,
}: RowDeleteDialogProps) => {
  const t = useTranslations();
  const { popupProps, remember } = useFocusAfterDialog({
    isOpen: open,
    opener: finalFocus,
  });
  return (
    <AlertDialog
      onOpenChange={onOpenChange}
      open={open}
      {...(onOpenChangeComplete ? { onOpenChangeComplete } : {})}
    >
      <AlertDialogPopup {...popupProps}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isBulk
              ? t("workspaces.deleteItems", { count: selectedCount })
              : t("workspaces.deleteItem")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {!isBulk && (
              <>
                <bdi>{name}</bdi>
                <br />
              </>
            )}
            {askedAgain && (
              <>
                {t("workspaces.endingText.nothingDeletedYet")}
                <br />
              </>
            )}
            {t("workspaces.deleteUndoHint")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {endingText !== undefined && endingText.type !== "empty" && (
          <AlertDialogPanel>
            <EndingTextQuestion view={endingText} />
          </AlertDialogPanel>
        )}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <ConfirmDeletion
            endingText={endingText}
            onConfirm={(confirmedUnsavedText) => {
              // The rows can go in this very press.
              remember();
              onConfirm(confirmedUnsavedText);
            }}
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type ConfirmDeletionProps = {
  endingText: EndingTextView | undefined;
  onConfirm: (confirmedUnsavedText: string | undefined) => void;
};

/**
 * Waits for the answer about unpublished text. When that cannot be read the
 * deletion goes without one, and the server refuses it if there is any.
 */
export const ConfirmDeletion = ({
  endingText,
  onConfirm,
}: ConfirmDeletionProps) => {
  const t = useTranslations();
  const asked = endingText === undefined ? null : shownEndingText(endingText);
  return (
    <AlertDialogClose
      render={
        <Button
          loading={endingText?.type === "pending"}
          onClick={() => onConfirm(asked?.confirmation)}
          variant="destructive"
        />
      }
    >
      {asked === null
        ? t("common.delete")
        : t("workspaces.endingText.deleteAnyway")}
    </AlertDialogClose>
  );
};
