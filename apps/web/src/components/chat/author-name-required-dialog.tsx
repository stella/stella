import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";

import { createUserUpdateMutation } from "@/lib/account/update-user";
import { sessionOptions } from "@/lib/auth-query-options";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

const PREFERRED_NAME_MAX_LENGTH = 120;

type AuthorNameRequiredDialogProps = {
  /** The name was saved; the caller retries the edit turn from here. */
  onNameSaved: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};

/**
 * Prompts for a preferred name when the server-executed `suggest_changes`
 * variant returns `{success: false, code: "author_name_required"}` --
 * automatic DOCX edits
 * write tracked changes attributed to the acting user, so a name is
 * required before the tool can apply anything. Saves via the same
 * `authClient.updateUser({ preferredName })` mutation as the account
 * settings page, then hands control back so the caller can retry the turn.
 */
export const AuthorNameRequiredDialog = ({
  onNameSaved,
  onOpenChange,
  open,
}: AuthorNameRequiredDialogProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useMaybeAuthenticatedUser();
  const [preferredName, setPreferredName] = useState("");
  const trimmedName = preferredName.trim();

  const { mutate, isPending } = useMutation({
    mutationFn: createUserUpdateMutation({
      queryClient,
      owner:
        user === null
          ? null
          : { userId: user.id, organizationId: user.activeOrganizationId },
      input: () => ({ preferredName: trimmedName }),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
      onNameSaved();
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setPreferredName("");
        }
        onOpenChange(nextOpen);
      }}
      open={open}
    >
      <DialogPopup className="max-w-sm">
        <DialogFormState
          dirty={preferredName !== ""}
          onDiscard={() => {
            setPreferredName("");
          }}
        />
        <DialogHeader>
          <DialogTitle>
            {t("chat.tool.suggestChangesAuthorNameDialogTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("settings.account.preferredNameDescription")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Field>
            <FieldLabel htmlFor="author-name-required-input">
              {t("settings.account.nameInWord")}
            </FieldLabel>
            <Input
              autoFocus
              id="author-name-required-input"
              maxLength={PREFERRED_NAME_MAX_LENGTH}
              onChange={(event) => setPreferredName(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  trimmedName.length > 0 &&
                  !isPending
                ) {
                  mutate();
                }
              }}
              placeholder={t("settings.account.preferredNamePlaceholder")}
              disabled={isPending}
              value={preferredName}
            />
          </Field>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={trimmedName.length === 0 || isPending}
                disabledReason={
                  isPending ? t("common.saving") : t("chat.enterAuthorName")
                }
                enterSends={trimmedName.length > 0}
                loading={isPending}
                onClick={() => mutate()}
              >
                {t("common.save")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
