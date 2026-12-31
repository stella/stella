import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Trash2Icon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { usePermissions } from "@/hooks/use-permissions";
import { useDeleteContact } from "@/lib/contacts/mutations";
import { contactsKeys } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";

type ContactRowActionsProps = {
  contact: { id: string; displayName: string; clientMatterCount: number };
};

/**
 * The row's one action. The icon-size button is named by `aria-label`, which
 * the Button also shows as its tooltip.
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
      {canDeleteContact && (
        <Button
          aria-label={t("contacts.deleteContact")}
          className="opacity-0! transition-opacity group-hover:opacity-100! focus-visible:opacity-100! pointer-coarse:opacity-100!"
          disabled={deleteContact.isPending}
          disabledReason={t("common.deleting")}
          onClick={handleDeleteOpen}
          size="icon-xs"
          variant="ghost"
        >
          <Trash2Icon />
        </Button>
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={contact.displayName}
        description={t("common.cannotBeUndone")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={deleteContact.isPending}
        onConfirm={handleDelete}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        phrase="in-title"
        title={t("contacts.deleteContactTitle", {
          name: isolatedText(contact.displayName),
        })}
      />
    </div>
  );
};
