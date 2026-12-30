import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { TWO_FACTOR_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/two-factor-policy";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { stellaToast } from "@stll/ui/toast";

import {
  resetOrgMemberTwoFactor,
  TWO_FACTOR_SETTINGS_QUERY_KEY,
} from "@/features/two-factor/two-factor-policy-api";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";

/** The settings strings a refused reset names, by the API's refusal code. */
const REFUSAL_KEYS = {
  [TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered]:
    "settings.organization.twoFactor.enablerNotCovered",
  [TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberInOtherOrganizations]:
    "settings.organization.twoFactor.resetRefusedOtherOrganizations",
  [TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotEnrolled]:
    "settings.organization.twoFactor.resetRefusedNotEnrolled",
  [TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberRoleOutranks]:
    "settings.organization.twoFactor.resetRefusedRole",
} as const;

const refusalKeyOf = (error: unknown) => {
  if (!APIError.is(error) || error.code === undefined) {
    return undefined;
  }
  switch (error.code) {
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.enablerNotCovered:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberInOtherOrganizations:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberNotEnrolled:
    case TWO_FACTOR_SETTINGS_REFUSAL_CODE.memberRoleOutranks:
      return REFUSAL_KEYS[error.code];
    default:
      return undefined;
  }
};

/**
 * Confirms removing a member's two-factor authentication after they lost
 * their authenticator and recovery codes. The member is signed out
 * everywhere and sets two-factor up again at their next sign-in.
 */
export const ResetMemberTwoFactorDialog = ({
  memberId,
  memberName,
  onOpenChange,
  open,
}: {
  memberId: string;
  memberName: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const reset = useMutation({
    mutationFn: resourceMutation({
      mutation: "resetOrganizationMemberTwoFactor",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => await resetOrgMemberTwoFactor(memberId),
    }),
    onSuccess: async () => {
      onOpenChange(false);
      stellaToast.add({
        title: t("settings.organization.twoFactor.resetDone", {
          name: memberName,
        }),
        type: "success",
      });
      await queryClient.invalidateQueries({
        queryKey: TWO_FACTOR_SETTINGS_QUERY_KEY,
      });
    },
    onError: (error) => {
      const refusal = refusalKeyOf(error);
      notifyUserError(
        error,
        refusal === undefined ? t("errors.actionFailed") : t(refusal),
      );
    },
  });

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {t("settings.organization.twoFactor.resetTitle", {
              name: memberName,
            })}
          </DialogTitle>
          <DialogDescription>
            {t("settings.organization.twoFactor.resetDescription")}
          </DialogDescription>
        </DialogHeader>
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
                disabled={reset.isPending}
                disabledReason={t("common.saving")}
                onClick={() => reset.mutate()}
                variant="destructive"
              >
                {t("settings.organization.twoFactor.resetConfirm")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
