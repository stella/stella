import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { FileInput } from "@stll/ui/file-input";
import { UploadIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

import { getClauseImportPreviewCount } from "./clause-import-dialog.logic";

type ImportResult = {
  created: number;
  skipped: number;
  errors: string[];
};

type ClauseImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: () => void;
};

export const ClauseImportDialog = ({
  open,
  onOpenChange,
  onImported,
}: ClauseImportDialogProps) => {
  const t = useTranslations();
  const [file, setFile] = useState<File | null>(null);
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const handleFileChange = (selected: File) => {
    setFile(selected);
    setResult(null);

    // Preview: parse to count clauses
    selected
      .text()
      .then((text) => {
        setPreviewCount(getClauseImportPreviewCount(text, selected.name));
        return;
      })
      .catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "ClauseImportDialog.handleFileChange:failure",
          scope: {
            type: "handler",
            handlerId: "ClauseImportDialog.handleFileChange:failure",
          },
        });
        setPreviewCount(null);
      });
  };

  const handleImport = async () => {
    if (!file) {
      return;
    }

    setImporting(true);
    const response = await api.clauses.import.post({
      file,
    });
    setImporting(false);

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("clauses.importFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    const data = response.data;
    if (data instanceof Response) {
      notifyUserProblem("clause-import", t("clauses.importFailed"));
      return;
    }

    setResult(data);
    stellaToast.add({
      type: "success",
      title: t("clauses.importSuccess", {
        count: data.created,
      }),
    });

    onImported();
  };

  const handleClose = (isOpen: boolean) => {
    if (!isOpen) {
      setFile(null);
      setPreviewCount(null);
      setResult(null);
    }
    onOpenChange(isOpen);
  };

  return (
    <Dialog onOpenChange={handleClose} open={open}>
      <DialogPopup className="sm:max-w-md">
        <DialogFormState
          dirty={file !== null && result === null}
          onDiscard={() => {
            setFile(null);
            setPreviewCount(null);
          }}
        />
        <DialogHeader>
          <DialogTitle>{t("common.import")}</DialogTitle>
        </DialogHeader>
        <DialogPanel className="grid gap-4">
          <div className="flex flex-col items-center gap-3 rounded-lg border-2 border-dashed p-6">
            <UploadIcon className="text-muted-foreground size-8" />
            <FileInput
              accept=".json,.csv"
              chooseLabel={t("common.chooseFile")}
              emptyLabel={t("common.noFileChosen")}
              file={file}
              onFileChange={handleFileChange}
            />
            {previewCount !== null && (
              <p className="text-muted-foreground text-sm">
                {t("clauses.clauseCount", { count: previewCount })}
              </p>
            )}
          </div>

          {result && (
            <div className="bg-muted/30 rounded-lg border p-3 text-sm">
              <p>
                {t("clauses.importResult", {
                  created: result.created,
                  skipped: result.skipped,
                })}
              </p>
              {result.errors.length > 0 && (
                <ul className="text-destructive-foreground mt-2 list-inside list-disc">
                  {result.errors.map((err) => (
                    <li key={err}>{err}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </DialogClose>
          {!result && (
            <Button
              disabled={!file || importing}
              disabledReason={
                importing ? t("clauses.importing") : t("common.selectFile")
              }
              onClick={() => {
                detached(handleImport(), "clause-import-dialog.import");
              }}
            >
              {importing ? t("clauses.importing") : t("common.import")}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
