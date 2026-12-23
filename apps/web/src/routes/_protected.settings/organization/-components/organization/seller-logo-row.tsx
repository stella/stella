import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { ImageIcon, ImageOffIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import type { TranslationKey } from "@/i18n/types";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { sendSellerLogoCommand } from "@/lib/organization/seller-profiles";
import type { SellerLogoCommand } from "@/lib/organization/seller-profiles";
import { resourceMutation } from "@/lib/workspace-realtime";
import { OrganizationProfileLogoRow } from "@/routes/_protected.settings/organization/-components/organization/profile-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

import {
  SELLER_LOGO_ACCEPT,
  SELLER_LOGO_MAX_UPLOAD_MEGABYTES,
  sellerLogoUploadType,
} from "./seller-profile-form.logic";
import { SellerProfileRefusal } from "./seller-profile-refusal";

const SUCCESS_KEYS = {
  upload: "billing.sellerProfiles.logoSaved",
  remove: "billing.sellerProfiles.logoRemoved",
} as const satisfies Record<SellerLogoCommand["type"], TranslationKey>;

type SellerLogoRowProps = {
  organizationId: string;
  profileId: string;
  logoFormat: SellerLogoFormat | null;
};

/**
 * A saved issuer profile's logo, printed at the head of its invoices: whether
 * it has one, and the actions to upload, replace or remove it. Each action is
 * its own write, independent of the profile form's save.
 */
export const SellerLogoRow = ({
  organizationId,
  profileId,
  logoFormat,
}: SellerLogoRowProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const mutation = useSettingsMutation({
    exceptionScope: (command: SellerLogoCommand) => ({
      type: "handler",
      handlerId: `settings.seller-profile.logo.${command.type}`,
    }),
    mutationFn: resourceMutation({
      mutation: "changeSellerLogo",
      queryClient,
      scope: { type: "organization" },
      mutationFn: sendSellerLogoCommand,
    }),
    saveOrder: SETTINGS_SAVE_ORDER.sellerProfiles(organizationId),
    onSuccess: (_data, command) => {
      stellaToast.add({
        title: t(SUCCESS_KEYS[command.type]),
        type: "success",
      });
    },
  });
  const pendingCommand = mutation.isPending
    ? mutation.variables.type
    : undefined;

  const pickLogo = () => {
    openFilePicker({
      accept: SELLER_LOGO_ACCEPT,
      onPick: ([file]) => {
        const mimeType = sellerLogoUploadType(file);
        if (mimeType === null) {
          notifyUserProblem(
            "expected",
            t("billing.sellerProfiles.logoInvalidFile", {
              limit: SELLER_LOGO_MAX_UPLOAD_MEGABYTES,
            }),
          );
          return;
        }
        mutation.mutate({ type: "upload", id: profileId, file, mimeType });
      },
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <OrganizationProfileLogoRow>
        <div className="bg-muted text-muted-foreground flex size-12 shrink-0 items-center justify-center rounded-lg">
          {logoFormat === null ? (
            <ImageOffIcon aria-hidden className="size-5" />
          ) : (
            <ImageIcon aria-hidden className="size-5" />
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-sm font-medium">
            {t("billing.sellerProfiles.invoiceLogo")}
          </p>
          <p className="text-muted-foreground text-xs text-pretty">
            {logoFormat === null
              ? t("billing.sellerProfiles.logoNone")
              : t("billing.sellerProfiles.logoSet")}{" "}
            {t("billing.sellerProfiles.logoRequirements", {
              limit: SELLER_LOGO_MAX_UPLOAD_MEGABYTES,
            })}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <Button
            disabled={pendingCommand === "remove"}
            disabledReason={t("common.saving")}
            loading={pendingCommand === "upload"}
            onClick={pickLogo}
            size="sm"
            type="button"
            variant="outline"
          >
            {logoFormat === null
              ? t("settings.organization.uploadLogo")
              : t("billing.sellerProfiles.replaceLogo")}
          </Button>
          {logoFormat !== null && (
            <DestructiveConfirm
              cancelLabel={t("common.cancel")}
              confirmLabel={t("billing.sellerProfiles.removeLogo")}
              description={t("billing.sellerProfiles.removeLogoConsequence")}
              describeFailure={(error) =>
                describeUserError(error, t("errors.actionFailed"))
              }
              onConfirm={async () => {
                await mutation.mutateAsync({ type: "remove", id: profileId });
                return "done";
              }}
              title={t("billing.sellerProfiles.removeLogoTitle")}
              trigger={
                <Button
                  disabled={pendingCommand === "upload"}
                  disabledReason={t("common.saving")}
                  loading={pendingCommand === "remove"}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  {t("common.remove")}
                </Button>
              }
            />
          )}
        </div>
      </OrganizationProfileLogoRow>
      {mutation.error !== null && mutation.variables.type === "upload" && (
        <SellerProfileRefusal error={mutation.error} />
      )}
    </div>
  );
};
