import { useId } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";

import type { StoredChange } from "@/components/billing/stored-now.logic";

/**
 * What someone else stored in a field while this person typed in it. Saving
 * replaces it, so it is said before the save, and can be taken over instead.
 */
export const StoredNow = ({ change }: { change: StoredChange | undefined }) => {
  const t = useTranslations("billing.quickEntry");
  const textId = useId();
  return change === undefined ? null : (
    <div className="text-muted-foreground flex items-start gap-1 text-xs">
      <p className="min-w-0 wrap-anywhere whitespace-pre-line" id={textId}>
        {t.rich("storedNow", {
          value: change.text,
          bdi: (chunks) => <BidiText>{chunks}</BidiText>,
        })}
      </p>
      <Button
        aria-describedby={textId}
        className="-my-1.5 sm:-my-1"
        onClick={change.take}
        size="xs"
        type="button"
        variant="ghost"
      >
        {t("useStored")}
      </Button>
    </div>
  );
};
