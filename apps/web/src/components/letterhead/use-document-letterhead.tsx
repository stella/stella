import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Label } from "@stll/ui/label";
import { Switch } from "@stll/ui/switch";

import { useLetterheadStatus } from "@/components/letterhead/use-letterhead-status";
import { detached } from "@/lib/detached";

export const useDocumentLetterhead = (
  busy: boolean,
  source: "new" | "template" = "new",
) => {
  const t = useTranslations();
  const switchId = useId();
  const { organizationId, userId, failed, pending, retry, status } =
    useLetterheadStatus();
  const [checked, setChecked] = useState(true);
  const configured = status?.configured === true;
  const applyLetterhead = checked && configured;
  const waiting = checked && (failed || pending);
  const statusMessage = failed
    ? t("common.somethingWentWrong")
    : t("common.loading");
  const disabledReason = waiting ? statusMessage : null;
  const label =
    source === "template"
      ? t("common.letterhead.template")
      : t("common.letterhead.use");
  const control =
    failed || pending || configured ? (
      <div className="space-y-1 px-2 py-2 text-sm">
        <div className="flex min-h-11 items-center gap-2">
          <Label className="flex-1 cursor-pointer" htmlFor={switchId}>
            {label}
          </Label>
          <Switch
            id={switchId}
            aria-label={label}
            checked={checked}
            disabled={busy}
            disabledReason={t("common.saving")}
            onCheckedChange={setChecked}
          />
        </div>
        {failed && (
          <div
            className="text-destructive flex items-center gap-2 text-xs"
            role="alert"
          >
            {t("common.somethingWentWrong")}
            <Button
              onClick={() => detached(retry(), "letterhead.retry")}
              size="xs"
              type="button"
              variant="outline"
            >
              {t("common.retry")}
            </Button>
          </div>
        )}
      </div>
    ) : null;
  return {
    applyLetterhead,
    control,
    disabledReason,
    organizationId,
    userId,
    revision: applyLetterhead ? status.revision : null,
  };
};
