import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  checkpointNeverStored,
  mayHaveReachedServer,
} from "@stll/api-contract/request-delivery";
import { createCoalescedDrain } from "@stll/concurrency/coalesced-drain";
import {
  useDebouncedCallback,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";

import type { PdfSignableFile } from "@/components/inspector/pdf-signing";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import {
  ClientOperationError,
  transformUnknownError,
} from "@/lib/errors/client";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fetchStorageArrayBuffer } from "@/lib/files/storage-fetch";
import { useBrowserEditEvents } from "@/lib/files/use-browser-edit-events";
import { refreshEntityVersions } from "@/lib/files/use-entity-version-upload";
import { toSafeId } from "@/lib/safe-id";

export type InlinePdfSource = PdfSignableFile & {
  versionId: string;
  fileName: string;
};
export type InlinePdfReceipt = { fieldId: string; versionId: string };
type SaveStatus = "saved" | "pending" | "saving" | "checkpointed" | "failed";

type InlinePdfSaveOptions = {
  source: InlinePdfSource;
  currentVersionId: string | null;
  canUpdateEntity: boolean;
  onSaved: (receipt: InlinePdfReceipt) => void;
};

type Session = { sessionId: string; sessionToken: string; fileName: string };

export const useInlinePdfSave = ({
  source: openingSource,
  currentVersionId,
  canUpdateEntity,
  onSaved,
}: InlinePdfSaveOptions) => {
  const [source] = useState(openingSource);
  const t = useTranslations();
  const client = useQueryClient();
  const isMounted = useIsMounted();
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [ownVersions] = useState(() => new Set([source.versionId]));
  const savedFieldId = useRef(source.fieldId);
  const latest = useRef<Uint8Array | null>(null);
  const stored = useRef<Uint8Array | null>(null);
  const unanswered = useRef<Uint8Array | null>(null);
  const awaitingReadback = useRef<InlinePdfReceipt | null>(null);
  const session = useRef<Session | null>(null);
  const [recovery, setRecovery] = useState<{
    credentials: Session;
    file: File;
  } | null>(null);
  const [live, setLive] = useState<Session | null>(null);
  const publishing = useRef(false);
  const uncertainFinish = useRef<Session | null>(null);
  const entities = api.entities({
    workspaceId: toSafeId<"workspace">(source.workspaceId),
  });
  const entityId = toSafeId<"entity">(source.entityId);
  let saveBlockedReason: string | null = null;
  if (!canUpdateEntity) {
    saveBlockedReason = t(
      "workspaces.pdf.pageEditor.versionPermissionRequired",
    );
  } else if (currentVersionId === null || !ownVersions.has(currentVersionId)) {
    saveBlockedReason = t("errors.apiCodes.versionConflict");
  }

  const confirm = useLatestCallback(async (receipt: InlinePdfReceipt) => {
    const version = unwrapApiResponse(
      await entities
        .entity({ entityId })
        .versions({
          versionId: toSafeId<"entityVersion">(receipt.versionId),
        })
        .get(),
    );
    if (!isMounted()) {
      return false;
    }
    if (
      !version.fields.some(
        (field) =>
          field.id === receipt.fieldId &&
          field.propertyId === source.propertyId &&
          field.content.type === "file" &&
          field.content.mimeType === PDF_MIME_TYPE,
      )
    ) {
      notifyUserError(
        new ClientOperationError({
          action: "read-edited-pdf-version",
          message: "The saved PDF was missing from its document property.",
        }),
        t("common.loadFailed"),
      );
      return false;
    }
    await refreshEntityVersions(client, source);
    if (!isMounted()) {
      return false;
    }
    awaitingReadback.current = null;
    savedFieldId.current = receipt.fieldId;
    onSaved(receipt);
    return true;
  });

  const discardRecovery = async () => {
    if (!recovery) {
      return;
    }
    const { sessionId, sessionToken } = recovery.credentials;
    const discarded = await Result.tryPromise(
      async () =>
        await invokeAppOnlyWrite("documents.edit-session.finalize", async () =>
          unwrapApiResponse(
            await api["desktop-edit-sessions"]({ sessionId }).finalize.post({
              sessionToken,
              onConflict: "discard",
            }),
          ),
        ),
    );
    if (Result.isError(discarded)) {
      notifyUserError(discarded.error, t("folio.unsavedCopyNotDeleted"));
      return;
    }
    setRecovery(null);
  };

  const checkpoint = useLatestCallback(async (bytes: Uint8Array) => {
    if (recovery) {
      return false;
    }
    if (!session.current) {
      const opened = await invokeAppOnlyWrite(
        "documents.edit-session.open",
        async () =>
          unwrapApiResponse(
            await entities["desktop-edit-sessions"].open.post({
              entityId,
              propertyId: toSafeId<"property">(source.propertyId),
              shownFieldId: toSafeId<"field">(savedFieldId.current),
              onExpiry: "finalize",
            }),
          ),
      );
      if (opened.fileType !== "pdf") {
        notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
        return false;
      }
      const credentials = {
        sessionId: opened.sessionId,
        sessionToken: opened.sessionToken,
        fileName: opened.fileName,
      };
      if (opened.resumedFromCheckpoint) {
        const previous = await fetchStorageArrayBuffer(opened.downloadUrl, {
          signal: AbortSignal.timeout(30_000),
          purpose: "download",
        });
        setRecovery({
          credentials,
          file: new File([previous], opened.fileName, { type: PDF_MIME_TYPE }),
        });
        return false;
      }
      session.current = credentials;
      setLive(session.current);
    }
    const { sessionId, sessionToken, fileName } = session.current;
    // A lost response may have rotated the token. Replay exactly those
    // bytes before sending the next edit, even if typing continued.
    const replay = unanswered.current === bytes;
    unanswered.current = bytes;
    const reply = await invokeAppOnlyWrite(
      "documents.edit-session.checkpoint",
      async () => {
        const response = await api["desktop-edit-sessions"]({
          sessionId,
        }).checkpoint.post({
          sessionToken,
          file: new File([bytes.slice()], fileName, { type: PDF_MIME_TYPE }),
        });
        if (response.error) {
          const error = toAPIError(response.error);
          if (
            replay
              ? checkpointNeverStored(error)
              : !mayHaveReachedServer(response.error.status)
          ) {
            unanswered.current = null;
          }
          if (response.error.status === 401) {
            notifySessionExpired(error);
          }
          notifyUserError(error, t("workspaces.files.versionUploadFailed"));
          return null;
        }
        return response.data;
      },
    );
    if (!reply) {
      return false;
    }
    session.current = {
      sessionId,
      sessionToken: reply.rotatedSessionToken,
      fileName,
    };
    setLive(session.current);
    stored.current = bytes;
    unanswered.current = null;
    return true;
  });

  const finish = async (active: Session, bytes: Uint8Array) => {
    uncertainFinish.current = active;
    const answer = await invokeAppOnlyWrite(
      "documents.edit-session.finalize",
      async () =>
        unwrapApiResponse(
          await api["desktop-edit-sessions"]({
            sessionId: active.sessionId,
          }).finalize.post(
            { sessionToken: active.sessionToken },
            { fetch: { keepalive: true } },
          ),
        ),
    );
    uncertainFinish.current = null;
    session.current = null;
    setLive(null);
    if (latest.current === bytes) {
      latest.current = null;
    }
    stored.current = null;
    if (answer.outcome === "finalized") {
      ownVersions.add(answer.versionId);
      awaitingReadback.current = {
        fieldId: answer.fieldId,
        versionId: answer.versionId,
      };
    }
  };

  const run = useLatestCallback(async () => {
    const publish = publishing.current;
    publishing.current = false;
    const result = await Result.tryPromise({
      try: async () => {
        while (isMounted()) {
          if (
            awaitingReadback.current &&
            !(await confirm(awaitingReadback.current))
          ) {
            return false;
          }
          // A finish can commit before its reply is lost. Settle that
          // session before trying to checkpoint a later edit.
          const bytes = uncertainFinish.current
            ? stored.current
            : (unanswered.current ?? latest.current);
          if (!bytes) {
            return true;
          }
          if (saveBlockedReason && !uncertainFinish.current) {
            notifyUserProblem("expected", saveBlockedReason);
            return false;
          }
          setStatus("saving");
          if (bytes !== stored.current) {
            if (!(await checkpoint(bytes))) {
              return false;
            }
            continue;
          }
          const active = session.current;
          if ((!publish && !uncertainFinish.current) || !active) {
            return true;
          }
          await finish(active, bytes);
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
    } else if (!result.value) {
      setStatus("failed");
    } else {
      setStatus(session.current ? "checkpointed" : "saved");
    }
  });
  const [drain] = useState(() => createCoalescedDrain(run));
  const scheduled = useDebouncedCallback(
    () => detached(drain().completion, "pdf.inline-autosave"),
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
    publishing.current = true;
    await drain().completion;
    return (
      isMounted() &&
      latest.current === null &&
      awaitingReadback.current === null
    );
  };
  useBrowserEditEvents(live, flush);
  return {
    commit,
    flush,
    savedFieldId,
    recovery,
    discardRecovery,
    cancelRecovery: () => setRecovery(null),
    dirty: status !== "saved",
    status,
    saveBlockedReason,
  };
};
