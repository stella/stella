import { useRef, useState } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createCoalescedDrain } from "@stll/concurrency/coalesced-drain";
import {
  useDebouncedCallback,
  useIsMounted,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import {
  type PdfSignableFile,
  readSavedPdfSignTarget,
} from "@/components/inspector/pdf-signing";
import { detached } from "@/lib/detached";
import {
  ClientOperationError,
  transformUnknownError,
} from "@/lib/errors/client";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import type { EntityVersionUploadResult } from "@/lib/files/upload-entity-version";
import { useSendEntityVersion } from "@/lib/files/use-entity-version-upload";

export type InlinePdfSource = PdfSignableFile & {
  versionId: string;
  fileName: string;
};
export type InlinePdfReceipt = { fieldId: string; versionId: string };
type UploadReceipt = Extract<EntityVersionUploadResult, { type: "uploaded" }>;
type SaveStatus = "saved" | "pending" | "saving" | "failed";

type InlinePdfSaveOptions = {
  source: InlinePdfSource;
  currentVersionId: string | null;
  canUpdateEntity: boolean;
  onSaved: (receipt: InlinePdfReceipt) => void;
};

export const useInlinePdfSave = ({
  source: openingSource,
  currentVersionId,
  canUpdateEntity,
  onSaved,
}: InlinePdfSaveOptions) => {
  const [source] = useState(openingSource);
  const t = useTranslations();
  const send = useSendEntityVersion();
  const isMounted = useIsMounted();
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [ownVersions, setOwnVersions] = useState(
    () => new Set([source.versionId]),
  );
  const confirmedVersions = useRef(ownVersions);
  const savedFieldId = useRef(source.fieldId);
  const expectedVersion = useRef(source.versionId);
  const latest = useRef<Uint8Array | null>(null);
  const uploaded = useRef<Uint8Array | null>(null);
  const awaitingReadback = useRef<UploadReceipt | null>(null);
  const active = useRef<AbortController | null>(null);
  useMountEffect(() => () => active.current?.abort());

  let saveBlockedReason: string | null = null;
  if (!canUpdateEntity) {
    saveBlockedReason = t(
      "workspaces.pdf.pageEditor.versionPermissionRequired",
    );
  } else if (currentVersionId === null || !ownVersions.has(currentVersionId)) {
    saveBlockedReason = t("errors.apiCodes.versionConflict");
  }

  const write = useLatestCallback(async (bytes: Uint8Array) => {
    if (
      !canUpdateEntity ||
      currentVersionId === null ||
      !confirmedVersions.current.has(currentVersionId)
    ) {
      notifyUserProblem(
        "expected",
        !canUpdateEntity
          ? t("workspaces.pdf.pageEditor.versionPermissionRequired")
          : t("errors.apiCodes.versionConflict"),
      );
      return false;
    }
    const controller = new AbortController();
    active.current = controller;
    const result = await send({
      ...source,
      expectedPropertyId: source.propertyId,
      expectedCurrentVersionId: expectedVersion.current,
      file: new File([bytes.slice()], source.fileName, { type: PDF_MIME_TYPE }),
      signal: controller.signal,
    });
    active.current = null;
    if (!isMounted()) {
      return false;
    }
    switch (result.type) {
      case "cancelled":
        return false;
      case "failed":
        notifyUserError(
          result.error,
          t("workspaces.files.versionUploadFailed"),
        );
        return false;
      case "uploaded":
        expectedVersion.current = result.entityVersionId;
        confirmedVersions.current = new Set([
          ...confirmedVersions.current,
          result.entityVersionId,
        ]);
        setOwnVersions(confirmedVersions.current);
        uploaded.current = bytes;
        awaitingReadback.current = result;
        return true;
      default:
        return panic(
          "Unknown PDF version upload receipt",
          result satisfies never,
        );
    }
  });

  const confirm = useLatestCallback(async (receipt: UploadReceipt) => {
    const field = await readSavedPdfSignTarget({ ...receipt, target: source });
    if (!isMounted()) {
      return false;
    }
    if (!field || field.propertyId !== source.propertyId) {
      notifyUserError(
        new ClientOperationError({
          action: "read-edited-pdf-version",
          message: "The uploaded PDF was missing from its document property.",
        }),
        t("common.loadFailed"),
      );
      return false;
    }
    awaitingReadback.current = null;
    savedFieldId.current = field.fieldId;
    onSaved({ fieldId: field.fieldId, versionId: receipt.entityVersionId });
    return true;
  });

  const run = useLatestCallback(async () => {
    if (!isMounted()) {
      return;
    }
    const result = await Result.tryPromise({
      try: async () => {
        while (isMounted()) {
          // A successful write may still need its immutable field read back.
          // Retry that read before spending another version on a newer edit.
          if (
            awaitingReadback.current !== null &&
            !(await confirm(awaitingReadback.current))
          ) {
            return false;
          }
          const bytes = latest.current;
          if (bytes === null || bytes === uploaded.current) {
            return true;
          }
          setStatus("saving");
          if (!(await write(bytes))) {
            return false;
          }
        }
        return false;
      },
      catch: transformUnknownError,
    });
    if (!isMounted()) {
      return;
    }
    if (Result.isError(result)) {
      notifyUserError(result.error, t("workspaces.files.versionUploadFailed"));
      setStatus("failed");
    } else {
      setStatus(result.value ? "saved" : "failed");
    }
  });
  const [drain] = useState(() => createCoalescedDrain(run));
  const scheduled = useDebouncedCallback(
    () => {
      detached(drain().completion, "pdf.inline-autosave");
    },
    2000,
    { maxWait: 10_000 },
  );
  const commit = (bytes: Uint8Array) => {
    if (latest.current === bytes) {
      return;
    }
    latest.current = bytes;
    setStatus("pending");
    scheduled();
  };
  const flush = async () => {
    scheduled.cancel();
    await drain().completion;
    return (
      isMounted() &&
      latest.current === uploaded.current &&
      awaitingReadback.current === null
    );
  };
  return {
    commit,
    flush,
    savedFieldId,
    dirty: status !== "saved",
    status,
    saveBlockedReason,
  };
};
