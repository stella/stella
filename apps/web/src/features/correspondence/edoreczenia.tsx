import { useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { ScrollArea } from "@stll/ui/scroll-area";

import { detached } from "@/lib/detached";

import type { DeliveryUploadProps } from "./delivery-upload";
import {
  DELIVERY_ARCHIVE_LIMITS,
  readDeliveryArchive,
} from "./edoreczenia.logic";

type Selection =
  | { status: "idle" | "loading" }
  | Awaited<ReturnType<typeof readDeliveryArchive>>;

export const EDoreczenia = ({
  onUpload,
  disabled,
  disabledReason,
}: DeliveryUploadProps) => {
  const t = useTranslations();
  const [selection, setSelection] = useState<Selection>({ status: "idle" });
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled || selection.status === "loading"}
        disabledReason={disabled ? disabledReason : t("common.loading")}
        onClick={() =>
          openFilePicker({
            accept: ".zip",
            onPick: ([file]) => {
              setSelection({ status: "loading" });
              detached(
                readDeliveryArchive(file).then(setSelection),
                "correspondence.read-delivery-archive",
              );
            },
          })
        }
      >
        <bdi lang="pl">{t("correspondence.eDeliveryArchive")}</bdi>
        {selection.status === "loading" && t("common.loading")}
      </Button>
      {selection.status === "invalid" && (
        <p className="text-destructive text-sm" role="alert">
          {t("correspondence.invalidDeliveryArchive", DELIVERY_ARCHIVE_LIMITS)}
        </p>
      )}
      {selection.status === "ready" && (
        <>
          <ScrollArea className="max-h-40">
            <ul className="text-sm wrap-anywhere">
              {selection.tree.files.map(({ file }) => (
                <li key={file.name}>
                  <BidiText>{file.name}</BidiText>
                </li>
              ))}
            </ul>
          </ScrollArea>
          <Button
            type="button"
            disabled={disabled}
            disabledReason={disabledReason}
            onClick={() => onUpload(selection.tree)}
          >
            {t("common.uploadFiles")} ·{" "}
            <bdi lang="pl">{t("correspondence.eDelivery")}</bdi>
          </Button>
        </>
      )}
    </>
  );
};
