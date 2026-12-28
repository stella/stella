import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import { Textarea } from "@stll/ui/textarea";

import { detached } from "@/lib/detached";

type DismissPopoverProps = {
  showLabel?: boolean;
  disabled: boolean;
  onDismiss: (reason: string | null) => Promise<boolean>;
};

export const DismissPopover = ({
  showLabel = false,
  disabled,
  onDismiss,
}: DismissPopoverProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={t("common.dismiss")}
            disabled={disabled}
            disabledReason={t("docxReview.applyingReviewDecision")}
            size="sm"
            tooltip={t("common.dismiss")}
            variant="muted"
          />
        }
      >
        {showLabel ? t("common.dismiss") : <XIcon />}
      </PopoverTrigger>
      <PopoverPanel className="w-72">
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={t("inbox.dismissReason")}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("inbox.dismissReason")}
            rows={2}
            value={reason}
          />
          <div className="flex justify-end gap-1">
            <Button onClick={() => setOpen(false)} size="sm" variant="ghost">
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => {
                detached(
                  (async () => {
                    const trimmed = reason.trim();
                    const ok = await onDismiss(trimmed === "" ? null : trimmed);
                    if (ok) {
                      setOpen(false);
                      setReason("");
                    }
                  })(),
                  "inbox.dismiss",
                );
              }}
              size="sm"
            >
              {t("common.dismiss")}
            </Button>
          </div>
        </div>
      </PopoverPanel>
    </Popover>
  );
};
