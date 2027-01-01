import type { ReactNode } from "react";
import { useId, useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { documentReferenceBase, refiledStamp } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { DocumentIcon } from "@/components/document-icon";
import { detached } from "@/lib/detached";
import type { ReferenceUploadAction } from "@/lib/files/document-reference";
import {
  defaultReferenceUploadAction,
  DOCUMENT_REFERENCE_EVIDENCE,
  REFERENCE_UPLOAD_ACTION,
} from "@/lib/files/document-reference";
import type { ReferencedFile } from "@/lib/files/document-reference-queries";
import type { DocumentReferenceUploadPrompt } from "@/lib/files/document-reference-upload-store";
import {
  currentDocumentReferenceUploadPrompt,
  useDocumentReferenceUploadStore,
} from "@/lib/files/document-reference-upload-store";
import { createUuid } from "@/lib/uuid";
import { useUploadVersion } from "@/lib/workspaces/mutations/use-upload-version";

import type { ReferencedFileRowState } from "./document-reference-upload-dialog.logic";
import { uploadReferencedVersions } from "./document-reference-upload-dialog.logic";

/**
 * Asks what to do with uploaded files that turned out to be versions of
 * documents already in this organization.
 *
 * Mounted once at the protected layout; `useCreateFileEntities` raises the
 * question from whichever surface the files came in through. Files with no
 * reference never reach this dialog, so an ordinary upload is never
 * interrupted.
 *
 * Each row starts on what that file's own evidence argues for: one that kept
 * only the hidden property, its visible reference line deleted, starts on
 * "new document".
 */
export const DocumentReferenceUploadDialog = () => {
  const queuedPrompt = useDocumentReferenceUploadStore(
    currentDocumentReferenceUploadPrompt,
  );
  const close = useDocumentReferenceUploadStore((store) => store.close);

  if (queuedPrompt === null) {
    return null;
  }

  return (
    <DocumentReferenceUploadDialogBody
      key={queuedPrompt.id}
      onClose={() => close(queuedPrompt.id)}
      prompt={queuedPrompt.prompt}
    />
  );
};

type DocumentReferenceUploadDialogBodyProps = {
  prompt: DocumentReferenceUploadPrompt;
  onClose: () => void;
};

const DocumentReferenceUploadDialogBody = ({
  prompt: { referenced, onResolved, onCancelled },
  onClose,
}: DocumentReferenceUploadDialogBodyProps) => {
  const t = useTranslations();
  const uploadVersion = useUploadVersion();
  const [rows, setRows] = useState<readonly ReferencedFileRowState[]>(() =>
    referenced.map((entry) => ({
      id: createUuid(),
      entry,
      choice: defaultReferenceUploadAction(entry.evidence),
    })),
  );
  const [isSending, setIsSending] = useState(false);
  const isSendingRef = useRef(false);

  const cancel = () => {
    if (isSendingRef.current) {
      return;
    }
    onCancelled();
    onClose();
  };

  const confirm = async () => {
    if (isSendingRef.current) {
      return;
    }
    isSendingRef.current = true;
    setIsSending(true);
    const outcome = await uploadReferencedVersions({
      rows,
      // Sequential: each version upload is a separate document's history, and
      // the mutation reports its own outcome. Failures are surfaced there and
      // remain in the dialog without abandoning the other files.
      uploadVersion: async ({ file, match }) =>
        await uploadVersion.mutateAsync({
          workspaceId: match.workspaceId,
          entityId: match.entityId,
          // A file document's name is its filename, which is all the extension
          // pre-check reads.
          entityFileName: match.entityName,
          file,
        }),
    });

    switch (outcome.type) {
      case "retry":
        setRows(outcome.rows);
        isSendingRef.current = false;
        setIsSending(false);
        return;
      case "complete":
        onResolved(outcome.newDocumentFiles);
        onClose();
        return;
      default: {
        outcome satisfies never;
        panic("Unhandled referenced-version upload outcome");
      }
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          cancel();
        }
      }}
      open
    >
      <DialogPopup className="max-w-lg">
        <DialogFormState
          dirty={rows.some(
            (row) =>
              row.choice !== defaultReferenceUploadAction(row.entry.evidence),
          )}
          onDiscard={() => {
            setRows(
              rows.map((row) => ({
                ...row,
                choice: defaultReferenceUploadAction(row.entry.evidence),
              })),
            );
          }}
        />
        <DialogHeader>
          <DialogTitle>
            {t("workspaces.files.referencedUpload.title")}
          </DialogTitle>
          <DialogDescription>
            {t("workspaces.files.referencedUpload.description", {
              count: rows.length,
            })}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-3">
          {rows.map((row) => (
            <ReferencedFileRow
              choice={row.choice}
              disabled={isSending}
              entry={row.entry}
              key={row.id}
              onChoiceChange={(choice) =>
                setRows((current) =>
                  current.map((existing) =>
                    existing.id === row.id ? { ...existing, choice } : existing,
                  ),
                )
              }
            />
          ))}
        </DialogPanel>

        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <Button
                disabled={isSending}
                disabledReason={t("workspaces.files.uploading")}
                onClick={cancel}
                variant="outline"
              >
                {t("common.cancel")}
              </Button>
            }
            main={
              <Button
                disabled={isSending}
                disabledReason={t("workspaces.files.uploading")}
                loading={isSending}
                onClick={() =>
                  detached(confirm(), "document-reference-upload.confirm")
                }
              >
                {t("common.uploadFiles")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type ReferencedFileRowProps = {
  entry: ReferencedFile;
  choice: ReferenceUploadAction;
  onChoiceChange: (choice: ReferenceUploadAction) => void;
  disabled: boolean;
};

const ReferencedFileRow = ({
  entry: { file, match, evidence },
  choice,
  onChoiceChange,
  disabled,
}: ReferencedFileRowProps) => {
  const t = useTranslations();
  // Two files in one batch can share a filename, so the label cannot be tied
  // to the row by name.
  const selectId = useId();
  const bdi = (chunks: ReactNode) => <BidiText>{chunks}</BidiText>;
  const refiled = refiledStamp(match);
  const refiledReference =
    refiled === null ? null : documentReferenceBase(refiled);

  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <span className="flex items-center gap-2 text-sm font-medium">
        <DocumentIcon
          className="size-4 shrink-0"
          fileName={file.name}
          mimeType={file.type}
        />
        <BidiText>{file.name}</BidiText>
      </span>
      <span className="text-muted-foreground text-xs">
        {t.rich("workspaces.files.referencedUpload.matchedDocument", {
          bdi,
          documentName:
            match.entityName ??
            t("workspaces.files.versionOrNewFile.unnamedDocument"),
          matterName: match.workspaceName,
          reference: match.stamp,
          version: match.versionNumber,
        })}
      </span>
      {refiledReference !== null && (
        <span className="text-muted-foreground text-xs">
          {t.rich("workspaces.files.versionOrNewFile.referenceRefiled", {
            bdi,
            reference: refiledReference,
          })}
        </span>
      )}
      {match.versionNumber < match.currentVersionNumber && (
        <span className="text-muted-foreground text-xs">
          {t("workspaces.files.versionOrNewFile.referenceSuperseded", {
            basedOn: match.versionNumber,
            current: match.currentVersionNumber,
          })}
        </span>
      )}
      {evidence === DOCUMENT_REFERENCE_EVIDENCE.propertiesOnly && (
        <span className="text-muted-foreground text-xs">
          {t("workspaces.files.versionOrNewFile.referenceLineRemoved")}
        </span>
      )}
      <Label className="sr-only" htmlFor={selectId}>
        {t("workspaces.files.referencedUpload.choiceLabel", {
          fileName: file.name,
        })}
      </Label>
      <Select
        disabled={disabled}
        onValueChange={(nextChoice) => {
          if (nextChoice !== null) {
            onChoiceChange(nextChoice);
          }
        }}
        value={choice}
      >
        <SelectTrigger className="w-full" id={selectId} size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={REFERENCE_UPLOAD_ACTION.version}>
            {t("workspaces.files.versionOrNewFile.addAsVersion", {
              version: match.currentVersionNumber + 1,
            })}
          </SelectItem>
          <SelectItem value={REFERENCE_UPLOAD_ACTION.newDocument}>
            {t("workspaces.files.referencedUpload.uploadAsNewDocument")}
          </SelectItem>
        </SelectPopup>
      </Select>
      {choice === REFERENCE_UPLOAD_ACTION.newDocument && (
        <span className="text-muted-foreground text-xs">
          {t("workspaces.files.versionOrNewFile.newDocumentDropsReference")}
        </span>
      )}
    </div>
  );
};
