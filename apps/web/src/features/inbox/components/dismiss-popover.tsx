import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import { Textarea } from "@stll/ui/textarea";

import { detached } from "@/lib/detached";

type DismissPopoverProps = {
  disabled: boolean;
  /** Kept by the caller, so that it outlives this popover. */
  reason: string;
  onReasonChange: (reason: string) => void;
  onDismiss: (reason: string | null) => Promise<boolean>;
};

export const DismissPopover = ({
  disabled,
  reason,
  onReasonChange,
  onDismiss,
}: DismissPopoverProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        render={
          <Button
            disabled={disabled}
            disabledReason={t("docxReview.applyingReviewDecision")}
            size="sm"
            variant="muted"
          />
        }
      >
        {t("common.dismiss")}
      </PopoverTrigger>
      <PopoverPanel className="w-72">
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={t("inbox.dismissReason")}
            onChange={(event) => onReasonChange(event.target.value)}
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
