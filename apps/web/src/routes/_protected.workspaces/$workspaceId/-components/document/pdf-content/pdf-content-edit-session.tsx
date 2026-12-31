import { useRef, useState } from "react";

import { useSuspenseQuery } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { withCleanup } from "@stll/concurrency/with-cleanup";
import { useIsMounted, useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import {
  type PdfSignableFile,
  readSavedPdfSignTarget,
} from "@/components/inspector/pdf-signing";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";
import {
  ClientOperationError,
  transformUnknownError,
} from "@/lib/errors/client";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fileOptions } from "@/lib/files/queries";
import { ENTITY_VERSION_UPLOAD_RESULT } from "@/lib/files/upload-entity-version";
import { useSendEntityVersion } from "@/lib/files/use-entity-version-upload";

import { PDFContentEditor } from "./pdf-content-editor";

type PdfEditSource = PdfSignableFile & { versionId: string };

type PdfContentEditSessionProps = {
  currentSource: PdfEditSource | null;
  canUpdateEntity: boolean;
  initialPage: number;
  onClose: () => void;
  onSaved: (fieldId: string, page: number) => void;
};

export const PdfContentEditSession = ({
  currentSource,
  canUpdateEntity,
  ...props
}: PdfContentEditSessionProps) => {
  const t = useTranslations();
  // Version refreshes may arrive before the save receipt. Pin this session to
  // the source it opened. The route remounts on a new matter, entity or field.
  const [source] = useState(currentSource);
  if (source === null) {
    return (
      <Navigate
        from="/workspaces/$workspaceId/$viewId/document"
        replace
        search={(previous) => ({ ...previous, pdfMode: undefined })}
      />
    );
  }
  let saveBlockedReason = null;
  if (!canUpdateEntity) {
    saveBlockedReason = t(
      "workspaces.pdf.pageEditor.versionPermissionRequired",
    );
  } else if (currentSource?.versionId !== source.versionId) {
    saveBlockedReason = t("errors.apiCodes.versionConflict");
  }
  return (
    <LoadedPdfContentEditSession
      {...props}
      source={source}
      saveBlockedReason={saveBlockedReason}
    />
  );
};

type LoadedPdfContentEditSessionProps = Omit<
  PdfContentEditSessionProps,
  "currentSource" | "canUpdateEntity"
> & {
  source: PdfEditSource;
  saveBlockedReason: string | null;
};

const LoadedPdfContentEditSession = ({
  source,
  saveBlockedReason,
  initialPage,
  onClose,
  onSaved,
}: LoadedPdfContentEditSessionProps) => {
  const t = useTranslations();
  const isMounted = useIsMounted();
  const { data: original } = useSuspenseQuery(
    fileOptions({
      workspaceId: source.workspaceId,
      fieldId: source.fieldId,
      purpose: "download",
    }),
  );
  // A file refetch during upload must not replace the editor's draft source.
  const [bytes] = useState(() => new Uint8Array(original.buffer));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const saved = useRef(false);
  const upload = useRef<AbortController | null>(null);
  const send = useSendEntityVersion();
  useMountEffect(() => () => upload.current?.abort());

  const blocker = useUnsavedWork({
    surface: "pdf-content-editor",
    guard: "confirm-navigation",
    isDirty: dirty || saving,
    shouldBlockNavigation: () => !saved.current,
  });

  const save = async (edited: Uint8Array, page: number) => {
    if (upload.current !== null || saved.current) {
      return;
    }
    if (saveBlockedReason !== null) {
      notifyUserProblem("expected", saveBlockedReason);
      return;
    }
    const controller = new AbortController();
    upload.current = controller;
    setSaving(true);
    await withCleanup(
      async () => {
        const result = await send({
          workspaceId: source.workspaceId,
          entityId: source.entityId,
          expectedPropertyId: source.propertyId,
          expectedCurrentVersionId: source.versionId,
          file: new File([edited.slice()], original.fileName, {
            type: PDF_MIME_TYPE,
          }),
          signal: controller.signal,
        });
        if (!isMounted()) {
          return;
        }
        switch (result.type) {
          case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
            return;
          case ENTITY_VERSION_UPLOAD_RESULT.failed:
            notifyUserError(
              result.error,
              t("workspaces.files.versionUploadFailed"),
            );
            return;
          case ENTITY_VERSION_UPLOAD_RESULT.uploaded: {
            saved.current = true;
            stellaToast.add({
              type: "success",
              title: t("workspaces.pdf.pageEditor.versionSaved"),
            });
            const readback = await Result.tryPromise({
              try: async () =>
                await readSavedPdfSignTarget({ ...result, target: source }),
              catch: transformUnknownError,
            });
            if (!isMounted()) {
              return;
            }
            if (
              Result.isOk(readback) &&
              readback.value?.propertyId === source.propertyId
            ) {
              onSaved(readback.value.fieldId, page);
              return;
            }
            notifyUserError(
              Result.isError(readback)
                ? readback.error
                : new ClientOperationError({
                    action: "read-edited-pdf-version",
                    message:
                      "The uploaded PDF was missing from its document property.",
                  }),
              t("common.loadFailed"),
            );
            onClose();
            return;
          }
          default:
            result satisfies never;
            panic(`Unhandled PDF version upload: ${String(result)}`);
        }
      },
      () => {
        upload.current = null;
        if (isMounted()) {
          setSaving(false);
        }
      },
    );
  };

  return (
    <>
      <PDFContentEditor
        bytes={bytes}
        initialPage={initialPage}
        onClose={onClose}
        onDirtyChange={setDirty}
        onSave={(edited, page) =>
          detached(save(edited, page), "pdf-content-editor.save-version")
        }
        saveBlockedReason={saveBlockedReason}
        saving={saving}
      />
      <UnsavedWorkDialog blocker={blocker} />
    </>
  );
};
