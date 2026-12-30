import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";

import { useShowMoreLabel } from "@/components/capped-items";
import type { LinkedItem } from "@/components/workspaces/copy-to-matter-dialog.logic";
import { TransferFailures } from "@/components/workspaces/copy-to-matter-failures";

type TaskLinksConfirmationProps = {
  /** The items the server left in place, each with the links it would lose. */
  items: readonly LinkedItem[];
  /** The dialog behind the question already names a single item. */
  named: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

/** Asks before a move removes the links between the moved items and tasks. */
export const TaskLinksConfirmation = ({
  items,
  named,
  onCancel,
  onConfirm,
}: TaskLinksConfirmationProps) => {
  const t = useTranslations();
  const showMore = useShowMoreLabel();
  // Two items may share a link, so several items get no total.
  const [only, ...others] = items;
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
      open
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("workspaces.copyToMatter.taskLinksTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {only === undefined || others.length > 0
              ? t("workspaces.copyToMatter.taskLinksDescriptionSeveral")
              : t("workspaces.copyToMatter.taskLinksDescription", {
                  count: only.confirmedTaskLinks,
                })}
            {!named && (
              <TransferFailures
                failures={items.map(
                  ({ entityId, entityName, confirmedTaskLinks }) => ({
                    entityId,
                    entityName,
                    reason: t("workspaces.copyToMatter.taskLinksCount", {
                      count: confirmedTaskLinks,
                    }),
                  }),
                )}
                showMore={showMore}
              />
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <Button onClick={onCancel} variant="outline">
                {t("common.cancel")}
              </Button>
            }
            main={
              <Button onClick={onConfirm}>
                {t("workspaces.copyToMatter.moveButton")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
