import { Result } from "better-result";

import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import { toBrowserApiUrl } from "@/lib/api-origins";
import { APIError, toAPIError } from "@/lib/errors/api";
import type { StorageFetchPurpose } from "@/lib/files/file-metadata-query.logic";

type FetchStorageArrayBufferOptions = {
  signal: AbortSignal;
  purpose: StorageFetchPurpose;
};

type StorageFetchPhase = "response" | "body";

type StorageNetworkErrorOptions = {
  error: unknown;
  phase: StorageFetchPhase;
  purpose: StorageFetchPurpose;
};

// Direct presigned URL fetches fail without an HTTP response for CORS,
// TLS, DNS, offline, and content-blocker cases. Keep those failures
// network-shaped for the route boundary while recording the storage phase.
export const fetchStorageArrayBuffer = async (
  presignedUrl: string,
  { signal, purpose }: FetchStorageArrayBufferOptions,
) => {
  let response: Response;
  try {
    response = await fetchWithTimeout(toBrowserApiUrl(presignedUrl), {
      signal,
      timeoutMs: 60_000,
    });
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }

    throw toStorageNetworkError({ error, phase: "response", purpose });
  }

  if (!response.ok) {
    await Promise.allSettled([response.body?.cancel()]);
    throw new APIError({
      status: response.status,
      message: `Failed to fetch file from storage (purpose=${purpose})`,
      details: { phase: "response", purpose },
    });
  }

  try {
    return await response.arrayBuffer();
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }

    throw toStorageNetworkError({ error, phase: "body", purpose });
  }
};

const toStorageNetworkError = ({
  error,
  phase,
  purpose,
}: StorageNetworkErrorOptions) =>
  new APIError({
    status: 0,
    message:
      phase === "response"
        ? `Storage fetch failed before response (purpose=${purpose})`
        : `Storage response body read failed (purpose=${purpose})`,
    details: {
      causeType: getCauseType(error),
      phase,
      purpose,
    },
  });

const getCauseType = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name;
  }

  if (error === null) {
    return "null";
  }

  return typeof error;
};

const DOWNLOAD_TIMEOUT_MS = 60_000;
const ERROR_BODY_MAX_BYTES = 64 * 1024;

type FetchAuthenticatedDownloadOptions = {
  url: string;
};

export type AuthenticatedDownloadResult = {
  blob: Blob;
  contentDisposition: string | null;
};

/**
 * Fetch an authenticated same-origin/API binary download with bounded header
 * and idle-body deadlines.
 */
export const fetchAuthenticatedDownload = async ({
  url,
}: FetchAuthenticatedDownloadOptions): Promise<
  Result<AuthenticatedDownloadResult, unknown>
> => {
  const responseResult = await Result.tryPromise(
    async () =>
      await fetchWithTimeout(url, {
        credentials: "include",
        timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
      }),
  );
  if (Result.isError(responseResult)) {
    return Result.err(responseResult.error);
  }
  const response = responseResult.value;
  if (!response.ok) {
    const payloadResult = await Result.tryPromise(async () => {
      const errorBytes = await readBodyWithIdleDeadline(response, {
        idleMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: ERROR_BODY_MAX_BYTES,
      });
      const parsed: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(errorBytes),
      );
      return parsed;
    });
    return Result.err(
      toAPIError({
        status: response.status,
        value: Result.isError(payloadResult) ? undefined : payloadResult.value,
      }),
    );
  }
  const bytesResult = await Result.tryPromise(
    async () =>
      await readBodyWithIdleDeadline(response, {
        idleMs: DOWNLOAD_TIMEOUT_MS,
      }),
  );
  if (Result.isError(bytesResult)) {
    return Result.err(bytesResult.error);
  }
  const contentType =
    response.headers.get("content-type") ?? "application/octet-stream";
  return Result.ok({
    blob: new Blob([Uint8Array.from(bytesResult.value).buffer], {
      type: contentType,
    }),
    contentDisposition: response.headers.get("content-disposition"),
  });
};
