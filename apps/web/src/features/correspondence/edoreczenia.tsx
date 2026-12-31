import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { ScrollArea } from "@stll/ui/scroll-area";

import { DocumentIcon } from "@/components/document-icon";
import type { UploadOptionProps } from "@/components/workspaces/upload-option";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

import {
  DELIVERY_ARCHIVE_LIMITS,
  E_DELIVERY_ARCHIVE_LABEL,
  E_DELIVERY_NAME,
} from "./delivery-upload";
import type { readDeliveryArchive } from "./edoreczenia.logic";

type Selection =
  | { status: "idle" | "loading" }
  | Awaited<ReturnType<typeof readDeliveryArchive>>;

// The ZIP reader arrives with the first archive, not with the dialog.
const loadArchiveReader = async () =>
  await Result.tryPromise(async () => await import("./edoreczenia.logic"));

export const EDoreczenia = ({
  onUpload,
  disabled,
  disabledReason,
}: Omit<UploadOptionProps, "draft" | "onDraftChange">) => {
  const t = useTranslations();
  const [selection, setSelection] = useState<Selection>({ status: "idle" });
  const read = async (archive: File) => {
    setSelection({ status: "loading" });
    const reader = await loadArchiveReader();
    if (Result.isError(reader)) {
      setSelection({ status: "idle" });
      notifyUserError(reader.error, t("errors.actionFailed"));
      return;
    }
    setSelection(await reader.value.readDeliveryArchive(archive));
  };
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
            onPick: ([file]) =>
              detached(read(file), "correspondence.read-delivery-archive"),
          })
        }
      >
        <bdi lang="pl">{E_DELIVERY_ARCHIVE_LABEL}</bdi>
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
                <li className="flex items-center gap-2" key={file.name}>
                  <DocumentIcon
                    className="size-4 shrink-0"
                    fileName={file.name}
                    mimeType={file.type}
                  />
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
            {t("common.uploadFiles")} · <bdi lang="pl">{E_DELIVERY_NAME}</bdi>
          </Button>
        </>
      )}
    </>
  );
};
