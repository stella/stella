import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DialogFormState } from "@stll/ui/dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import type { UploadOptionProps } from "@/components/workspaces/upload-option";
import { COURT_PORTAL_NAME } from "@/features/correspondence/delivery-upload";

import {
  DELIVERY_DETAILS_LIMIT,
  deliveryTree,
  readDelivery,
} from "./delivery.logic";

export const CourtPortalDelivery = ({
  onUpload,
  disabled,
  disabledReason,
}: UploadOptionProps) => {
  const t = useTranslations();
  const id = useId();
  const [details, setDetails] = useState("");
  const delivery = readDelivery(details);
  const invalid = details.trim() !== "" && !delivery;
  return (
    <Collapsible>
      <DialogFormState
        dirty={details.trim() !== ""}
        onDiscard={() => setDetails("")}
      />
      <CollapsibleTrigger
        render={<Button type="button" variant="ghost" size="sm" />}
      >
        <bdi lang="pl">{COURT_PORTAL_NAME}</bdi>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-2">
          <Label htmlFor={id}>{t("correspondence.courtPortal.details")}</Label>
          <Textarea
            id={id}
            dir="ltr"
            lang="pl"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${id}-error` : undefined}
            value={details}
            onChange={(event) => setDetails(event.target.value)}
          />
          {invalid && (
            <p
              className="text-destructive text-sm"
              id={`${id}-error`}
              role="alert"
            >
              {t("correspondence.courtPortal.invalid", {
                limit: DELIVERY_DETAILS_LIMIT,
              })}
            </p>
          )}
          {delivery && (
            <>
              <p className="text-sm">
                <BidiText>{delivery.folder}</BidiText>
              </p>
              <Button
                className="self-start"
                type="button"
                disabled={disabled}
                disabledReason={disabledReason}
                onClick={() =>
                  openFilePicker({
                    multiple: true,
                    onPick: (files) => onUpload(deliveryTree(delivery, files)),
                  })
                }
              >
                {t("correspondence.courtPortal.upload")}
              </Button>
            </>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};
