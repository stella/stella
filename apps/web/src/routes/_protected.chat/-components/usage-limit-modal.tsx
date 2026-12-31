import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@stll/ui/dialog";

import { ManageHostedUsageButton } from "@/components/usage/manage-hosted-usage-button";
import {
  USAGE_LIMIT_DESCRIPTION_KEYS,
  USAGE_LIMIT_TITLE_KEYS,
} from "@/components/usage/usage-limit-text";
import type { UsageLimitExceededReason } from "@/components/usage/usage-limit-text";

/** Modal shown when the current organisation cannot run more AI work. */

export type UsageLimitModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  required: number;
  available: number;
  reason: UsageLimitExceededReason;
  /**
   * Whether the org has a hosted entitlement. Drives which CTA
   * is shown. The caller knows this from the entitlement query.
   */
  hasHostedEntitlement: boolean;
};

export const UsageLimitModal = ({
  open,
  onOpenChange,
  required,
  available,
  reason,
  hasHostedEntitlement,
}: UsageLimitModalProps) => {
  const t = useTranslations();

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(USAGE_LIMIT_TITLE_KEYS[reason])}</DialogTitle>
          <DialogDescription>
            {t(USAGE_LIMIT_DESCRIPTION_KEYS[reason])}
          </DialogDescription>
        </DialogHeader>

        <div className="bg-muted-subtle rounded-md p-3 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">
              {t("settings.organization.usageLimitNeeded")}
            </span>
            <span className="font-medium">
              {t("settings.organization.usageUnitCount", { count: required })}
            </span>
          </div>
          <div className="mt-1 flex justify-between">
            <span className="text-muted-foreground">
              {t("settings.organization.usageLimitAvailable")}
            </span>
            <span className="font-medium">
              {t("settings.organization.usageUnitCount", { count: available })}
            </span>
          </div>
        </div>

        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>
            {t("common.notNow")}
          </DialogClose>
          {hasHostedEntitlement ? <ManageHostedUsageButton /> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
