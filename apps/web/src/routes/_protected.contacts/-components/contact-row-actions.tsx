import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { EllipsisVerticalIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { stellaToast } from "@stll/ui/toast";

import { usePermissions } from "@/hooks/use-permissions";
import { useDeleteContact } from "@/lib/contacts/mutations";
import { contactsKeys } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

type ContactRowActionsProps = {
  contact: { id: string; displayName: string; clientMatterCount: number };
};

/**
 * The row's actions menu. The icon-size trigger is named by `aria-label`,
 * which the Button also shows as its tooltip.
 */
export const ContactRowActions = ({ contact }: ContactRowActionsProps) => {
  const t = useTranslations();
  const canDeleteContact = usePermissions({ contact: ["delete"] });
  const deleteContact = useDeleteContact();
  const queryClient = useQueryClient();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const deleteBlockedDescription = t("contacts.deleteContactBlockedByMatters");

  const handleDelete = async (): Promise<DestructiveConfirmOutcome> => {
    await deleteContact.mutateAsync(
      { contactId: contact.id },
      {
        onSuccess: () => {
          detached(
            queryClient.invalidateQueries({
              queryKey: contactsKeys.all,
            }),
            "contacts.invalidate",
          );
          stellaToast.add({
            title: t("success.contactDeleted"),
            type: "success",
          });
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
    return "done";
  };

  const handleDeleteOpen = () => {
    if (contact.clientMatterCount > 0) {
      notifyUserProblem("expected", deleteBlockedDescription);
      return;
    }

    setDeleteOpen(true);
  };

  return (
    <div className="flex justify-end">
      <Menu>
        <MenuTrigger
          aria-label={t("common.actions")}
          className="opacity-0! transition-opacity group-hover:opacity-100! focus-visible:opacity-100! data-popup-open:opacity-100! pointer-coarse:opacity-100!"
          render={<Button size="icon-xs" variant="ghost" />}
        >
          <EllipsisVerticalIcon />
        </MenuTrigger>
        <MenuPopup>
          {canDeleteContact && (
            <MenuItem
              disabled={deleteContact.isPending}
              onClick={handleDeleteOpen}
              variant="destructive"
            >
              {t("contacts.deleteContact")}
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={contact.displayName}
        description={t("contacts.deleteContactConfirmDescription")}
        failureMessage={t("errors.actionFailed")}
        inputLabel={t("common.typeNameToConfirm")}
        loading={deleteContact.isPending}
        onConfirm={handleDelete}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        title={t("contacts.deleteContact")}
      />
    </div>
  );
};
