import { panic, Result } from "better-result";

import { DOCUMENT_UPLOAD_PUT_TIMEOUT_MS } from "@stll/api-contract";
import { sleep } from "@stll/concurrency/sleep";
import { fetchWithTimeout } from "@stll/fetch";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  hashActiveUploadFile,
  withActiveUpload,
} from "@/lib/files/active-uploads";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";

import {
  ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT,
  preflightAttachedTemplateUpload,
} from "./attached-template-upload-preflight";
import { completeEntityVersionUpload } from "./upload-entity-version.logic";

type UploadEntityVersionOptions = {
  workspaceId: string;
  entityId: string;
  file: File;
  expectedPropertyId?: string | undefined;
  expectedCurrentVersionId?: string | undefined;
  signal?: AbortSignal | undefined;
};

export const ENTITY_VERSION_UPLOAD_RESULT = {
  cancelled: "cancelled",
  failed: "failed",
  uploaded: "uploaded",
} as const;

type SentEntityVersion =
  | { type: typeof ENTITY_VERSION_UPLOAD_RESULT.cancelled }
  | {
      type: typeof ENTITY_VERSION_UPLOAD_RESULT.uploaded;
      entityVersionId: SafeId<"entityVersion">;
      fileId: string;
    };

/** A failure is part of the answer, so every caller decides who hears of it. */
export type EntityVersionUploadResult =
  | SentEntityVersion
  | { type: typeof ENTITY_VERSION_UPLOAD_RESULT.failed; error: unknown };

const abortUpload = async (
  workspaceId: string,
  uploadId: string,
): Promise<void> => {
  try {
    // Best-effort cleanup; the storage lifecycle and pending-upload prune
    // reclaim abandoned staging objects if this request also fails.
    const response = await api
      .uploads({ workspaceId: toSafeId<"workspace">(workspaceId) })({
        uploadId,
      })
      .abort.post({});
    unwrapApiResponse(response);
  } catch {
    // Preserve the original upload failure. Cleanup is intentionally best effort.
  }
};

const sendEntityVersion = async ({
  workspaceId,
  entityId,
  expectedPropertyId,
  expectedCurrentVersionId,
  file,
  signal,
}: UploadEntityVersionOptions): Promise<EntityVersionUploadResult> => {
  signal?.throwIfAborted();
  const preflight = await preflightAttachedTemplateUpload([file]);
  signal?.throwIfAborted();
  let fileToUpload: File;
  switch (preflight.type) {
    case ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT.cancelled:
      return { type: ENTITY_VERSION_UPLOAD_RESULT.cancelled };
    case ATTACHED_TEMPLATE_UPLOAD_PREFLIGHT.ready:
      fileToUpload = preflight.replacements.get(file) ?? file;
      break;
    default:
      preflight satisfies never;
      return panic(
        `Unhandled attached-template preflight: ${String(preflight)}`,
      );
  }

  // The page holds the bytes until this settles, so a reload must prompt.
  return await withActiveUpload(
    async () => {
      signal?.throwIfAborted();
      const sha256Hex = await hashActiveUploadFile(fileToUpload);
      signal?.throwIfAborted();

      const wsClient = api.uploads({
        workspaceId: toSafeId<"workspace">(workspaceId),
      });
      const presign = await wsClient.presign.post(
        {
          purpose: "entity_version",
          entityId: toSafeId<"entity">(entityId),
          expectedCurrentVersionId:
            expectedCurrentVersionId === undefined
              ? undefined
              : toSafeId<"entityVersion">(expectedCurrentVersionId),
          expectedPropertyId:
            expectedPropertyId === undefined
              ? undefined
              : toSafeId<"property">(expectedPropertyId),
          name: fileToUpload.name,
          mimeType: fileToUpload.type || "application/octet-stream",
          size: fileToUpload.size,
          sha256Hex,
        },
        signal ? { fetch: { signal } } : undefined,
      );
      const { uploadId, url, headers } = unwrapApiResponse(presign);

      const finalized = await completeEntityVersionUpload({
        abort: async () => await abortUpload(workspaceId, uploadId),
        finalize: async () => {
          const response = await wsClient({ uploadId }).finalize.post(
            undefined,
            signal ? { fetch: { signal } } : undefined,
          );
          return unwrapApiResponse(response).finalizedResult;
        },
        put: async () =>
          await fetchWithTimeout(url, {
            method: "PUT",
            headers,
            body: fileToUpload,
            signal,
            timeout: { type: "headers", ms: DOCUMENT_UPLOAD_PUT_TIMEOUT_MS },
          }),
        wait: async (milliseconds) =>
          await sleep(milliseconds, signal ? { signal } : {}),
      });
      if (Result.isError(finalized)) {
        return signal?.aborted === true
          ? { type: ENTITY_VERSION_UPLOAD_RESULT.cancelled }
          : {
              type: ENTITY_VERSION_UPLOAD_RESULT.failed,
              error: finalized.error,
            };
      }
      if (finalized.value.type !== "entity_version") {
        return panic("Entity version upload finalized with another purpose");
      }
      return {
        type: ENTITY_VERSION_UPLOAD_RESULT.uploaded,
        entityVersionId: finalized.value.entityVersionId,
        fileId: finalized.value.fileId,
      };
    },
    {
      isDone: ({ type }) => type !== ENTITY_VERSION_UPLOAD_RESULT.failed,
    },
  );
};

/** Upload transformed bytes as a new version through the canonical file path. */
export const uploadEntityVersion = async (
  options: UploadEntityVersionOptions,
): Promise<EntityVersionUploadResult> => {
  const sent = await Result.tryPromise({
    try: async () => await sendEntityVersion(options),
    catch: (cause) => cause,
  });
  if (Result.isOk(sent)) {
    return sent.value;
  }
  return options.signal?.aborted === true
    ? { type: ENTITY_VERSION_UPLOAD_RESULT.cancelled }
    : { type: ENTITY_VERSION_UPLOAD_RESULT.failed, error: sent.error };
};
