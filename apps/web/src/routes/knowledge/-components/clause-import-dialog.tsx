import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";

import { getClauseImportPreviewCount } from "./clause-import-dialog.logic";

type ImportResult = {
  created: number;
  skipped: number;
  errors: string[];
};

type ClauseImportDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export const ClauseImportDialog = ({
  open,
  onOpenChange,
}: ClauseImportDialogProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [previewCount, setPreviewCount] = useState<number | null>(null);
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

  const storeImport = resourceMutation({
    mutation: "importClauses",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (selected: File) =>
      unwrapApiResponse(
        await invokeCapability("clauses.import", async (request) =>
          api.clauses.import.post({ file: selected }, request),
        ),
      ),
  });
  const importClauses = useMutation({
    mutationFn: storeImport,
    onSuccess: (imported) => {
      setResult(imported);
      stellaToast.add({
        type: "success",
        title: t("clauses.importSuccess", {
          count: imported.created,
        }),
      });
    },
    onError: (error) => {
      notifyUserError(error, t("clauses.importFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });
  const importing = importClauses.isPending;

  const handleImport = () => {
    if (file) {
      importClauses.mutate(file);
    }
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
            <div className="bg-muted-subtle rounded-lg border p-3 text-sm">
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
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              !result && (
                <Button
                  disabled={!file || importing}
                  disabledReason={
                    importing ? t("clauses.importing") : t("common.selectFile")
                  }
                  onClick={handleImport}
                >
                  {importing ? t("clauses.importing") : t("common.import")}
                </Button>
              )
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
