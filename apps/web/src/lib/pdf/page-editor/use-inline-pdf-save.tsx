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
  useExternalSyncEffect,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";

import type { PdfSignableFile } from "@/components/inspector/pdf-signing";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import {
  ClientOperationError,
  transformUnknownError,
} from "@/lib/errors/client";
import { notifySessionExpired } from "@/lib/errors/session-expired";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fetchStorageArrayBuffer } from "@/lib/files/storage-fetch";
import { refreshEntityVersions } from "@/lib/files/use-entity-version-upload";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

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

const usePdfSessionRequests = () => {
  const client = useQueryClient();
  const openSession = resourceMutation({
    queryClient: client,
    mutation: "openBrowserEdit",
    mutationFn: async ({
      workspaceId,
      entityId: documentId,
      propertyId,
      fieldId,
    }: PdfSignableFile) =>
      await invokeAppOnlyWrite("documents.edit-session.open", async () => {
        const documents = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });
        return unwrapApiResponse(
          await documents["desktop-edit-sessions"].open.post({
            entityId: toSafeId<"entity">(documentId),
            propertyId: toSafeId<"property">(propertyId),
            shownFieldId: toSafeId<"field">(fieldId),
            onExpiry: "finalize",
          }),
        );
      }),
  });
  const closeSession = resourceMutation({
    queryClient: client,
    mutation: "finishBrowserEdit",
    mutationFn: async (
      _target: PdfSignableFile,
      { sessionId, sessionToken }: Session,
      intent: "publish" | "discard",
    ) =>
      await invokeAppOnlyWrite("documents.edit-session.finalize", async () =>
        unwrapApiResponse(
          await api["desktop-edit-sessions"]({ sessionId }).finalize.post(
            {
              sessionToken,
              ...(intent === "discard" && { onConflict: "discard" }),
            },
            { fetch: { keepalive: true } },
          ),
        ),
      ),
  });
  return { openSession, closeSession };
};

const usePdfReadback = (source: InlinePdfSource) => {
  const isMounted = useIsMounted();
  const client = useQueryClient();
  const t = useTranslations();
  const entities = api.entities({
    workspaceId: toSafeId<"workspace">(source.workspaceId),
  });
  const entityId = toSafeId<"entity">(source.entityId);
  return useLatestCallback(async (receipt: InlinePdfReceipt) => {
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
    return true;
  });
};

type Recovery = {
  credentials: Session;
  kind: "interrupted" | "diverged";
  file: File;
};

const matchesLocalCheckpoint = (
  previous: ArrayBuffer,
  candidates: (Uint8Array | null)[],
) => {
  const held = new Uint8Array(previous);
  return candidates.some(
    (candidate) =>
      candidate?.length === held.length &&
      candidate.every((value, index) => value === held[index]),
  );
};

/** Saves again when the browser is back online, while an edit waits for it. */
const useSaveOnReconnect = (
  isWaiting: boolean,
  drain: ReturnType<typeof createCoalescedDrain>,
) => {
  useExternalSyncEffect(() => {
    if (!isWaiting) {
      return undefined;
    }
    const save = () => detached(drain().completion, "pdf.inline-reconnect");
    window.addEventListener("online", save);
    return () => window.removeEventListener("online", save);
  }, [isWaiting, drain]);
};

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
  const [ownVersions, setOwnVersions] = useState(
    () => new Set([source.versionId]),
  );
  const savedFieldId = useRef(source.fieldId);
  const latest = useRef<Uint8Array | null>(null);
  const stored = useRef<Uint8Array | null>(null);
  const unanswered = useRef<Uint8Array | null>(null);
  const awaitingReadback = useRef<InlinePdfReceipt | null>(null);
  const session = useRef<Session | null>(null);
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [live, setLive] = useState<Session | null>(null);
  const publishing = useRef(false);
  const uncertainFinish = useRef<Session | null>(null);
  let saveBlockedReason: string | null = null;
  if (!canUpdateEntity) {
    saveBlockedReason = t(
      "workspaces.pdf.pageEditor.versionPermissionRequired",
    );
  } else if (currentVersionId === null || !ownVersions.has(currentVersionId)) {
    saveBlockedReason = t("errors.apiCodes.versionConflict");
  }

  const readback = usePdfReadback(source);
  const confirm = useLatestCallback(async (receipt: InlinePdfReceipt) => {
    if (!(await readback(receipt))) {
      return false;
    }
    awaitingReadback.current = null;
    savedFieldId.current = receipt.fieldId;
    onSaved(receipt);
    return true;
  });

  const { openSession, closeSession } = usePdfSessionRequests();
  const expiredId = useRef<string | null>(null);
  const releaseExpired = (error: unknown) => {
    if (
      !APIError.is(error) ||
      error.code !== "desktop_edit_session_token_expired"
    ) {
      return false;
    }
    expiredId.current = session.current?.sessionId ?? null;
    session.current = null;
    uncertainFinish.current = null;
    setLive(null);
    return true;
  };
  const rememberPublication = ({ fieldId, versionId }: InlinePdfReceipt) => {
    setOwnVersions((previous) => new Set([...previous, versionId]));
    const receipt = { fieldId, versionId };
    awaitingReadback.current = receipt;
    return receipt;
  };
  const [recoveryHidden, setRecoveryHidden] = useState(false);
  const resolvingRecovery = useRef(false);
  const resolveRecovery = async () => {
    if (!recovery || resolvingRecovery.current) {
      return;
    }
    resolvingRecovery.current = true;
    const resolved = await Result.tryPromise({
      try: async () => {
        const answer = await closeSession(
          source,
          recovery.credentials,
          recovery.kind === "diverged" ? "discard" : "publish",
        );
        if (answer.outcome === "finalized") {
          // This receipt belongs to the retained copy. Keep the local edit
          // dirty until it has its own checkpoint against the recovered field.
          await confirm(rememberPublication(answer));
        } else {
          await refreshEntityVersions(client, source);
        }
      },
      catch: transformUnknownError,
    });
    resolvingRecovery.current = false;
    if (Result.isError(resolved)) {
      if (releaseExpired(resolved.error) || awaitingReadback.current) {
        // Retry the readback or reopen with fresh credentials on the next save.
        setRecovery(null);
      }
      notifyUserError(
        resolved.error,
        recovery.kind === "diverged"
          ? t("folio.unsavedCopyNotDeleted")
          : t("workspaces.files.versionUploadFailed"),
      );
      return;
    }
    setRecovery(null);
  };

  const checkpoint = useLatestCallback(async (bytes: Uint8Array) => {
    if (recovery) {
      setRecoveryHidden(false);
      return false;
    }
    if (!session.current) {
      const opened = await openSession({
        ...source,
        fieldId: savedFieldId.current,
      });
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
        const known =
          expiredId.current === opened.sessionId &&
          opened.newerVersionNumber === null &&
          matchesLocalCheckpoint(previous, [
            stored.current,
            unanswered.current,
          ]);
        if (!known) {
          setRecoveryHidden(false);
          setRecovery({
            kind:
              opened.newerVersionNumber === null ? "interrupted" : "diverged",
            credentials,
            file: new File([previous], opened.fileName, {
              type: PDF_MIME_TYPE,
            }),
          });
          return false;
        }
      }
      expiredId.current = null;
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
          if (response.error.status === 401 && !releaseExpired(error)) {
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
    const answer = await closeSession(source, active, "publish");
    uncertainFinish.current = null;
    session.current = null;
    setLive(null);
    if (latest.current === bytes) {
      latest.current = null;
    }
    stored.current = null;
    if (answer.outcome === "finalized") {
      rememberPublication(answer);
    }
  };

  const run = useLatestCallback(async () => {
    const publish = publishing.current;
    publishing.current = false;
    // The recovery action owns its receipt until the readback settles.
    if (resolvingRecovery.current) {
      return;
    }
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
          if (!session.current || bytes !== stored.current) {
            if (!(await checkpoint(bytes))) {
              return false;
            }
            continue;
          }
          const active = session.current;
          if (!publish && !uncertainFinish.current) {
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
      releaseExpired(result.error);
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
  const canRetry = recovery === null && saveBlockedReason === null;
  useSaveOnReconnect(status === "failed" && canRetry, drain);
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

  return {
    live: recovery?.credentials ?? live,
    commit,
    flush,
    savedFieldId,
    recovery: recoveryHidden ? null : recovery,
    resolveRecovery,
    cancelRecovery: () => setRecoveryHidden(true),
    dirty: status !== "saved",
    status,
    saveBlockedReason,
  };
};
