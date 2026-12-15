import { Result } from "better-result";
import type { UnhandledException } from "better-result";

import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import { isBrowserApiUrl, toBrowserApiUrl } from "@/lib/api-origins";
import { APIError, toAPIError } from "@/lib/errors/api";
import type { StorageFetchPurpose } from "@/lib/files/file-metadata-query.logic";

/** Which hop refused a file URL: the API's route, or the storage behind it. */
export const FILE_URL_REFUSAL_CODE = {
  delivery: "file_delivery_refused",
  storage: "file_storage_refused",
} as const;

type FileUrlRefusalOptions = {
  fileUrl: string;
  response: Response;
  message: string;
  details?: Record<string, unknown> | undefined;
};

/**
 * A file URL carries its own permission, so its 401 or 403 says nothing about
 * the person's session or role. Without a code it would read as exactly that
 * (`isAuthRefusal`), and this developer-facing message would be shown.
 */
const fileUrlRefusal = ({
  fileUrl,
  response: { redirected, status },
  message,
  details,
}: FileUrlRefusalOptions): APIError =>
  new APIError({
    code:
      redirected || !isBrowserApiUrl(fileUrl)
        ? FILE_URL_REFUSAL_CODE.storage
        : FILE_URL_REFUSAL_CODE.delivery,
    status,
    message,
    details,
  });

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
    throw fileUrlRefusal({
      fileUrl: presignedUrl,
      response,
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

const readDownloadBlob = async (
  response: Response,
): Promise<Result<Blob, UnhandledException>> =>
  await Result.tryPromise(async () => {
    const bytes = await readBodyWithIdleDeadline(response, {
      idleMs: DOWNLOAD_TIMEOUT_MS,
    });
    return new Blob([Uint8Array.from(bytes).buffer], {
      type: response.headers.get("content-type") ?? "application/octet-stream",
    });
  });

/**
 * Fetch a generated file from the delivery URL the API answered with, under
 * bounded header and idle-body deadlines. The URL redirects to storage, which
 * takes no credentials.
 */
export const fetchDeliveredFile = async (
  downloadUrl: string,
): Promise<Result<Blob, APIError | UnhandledException>> => {
  const responseResult = await Result.tryPromise(
    async () =>
      await fetchWithTimeout(toBrowserApiUrl(downloadUrl), {
        timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
      }),
  );
  if (Result.isError(responseResult)) {
    return Result.err(responseResult.error);
  }
  const response = responseResult.value;
  if (!response.ok) {
    await Promise.allSettled([response.body?.cancel()]);
    return Result.err(
      fileUrlRefusal({
        fileUrl: downloadUrl,
        response,
        message: `File download failed (HTTP ${response.status})`,
      }),
    );
  }
  return await readDownloadBlob(response);
};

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
  const blobResult = await readDownloadBlob(response);
  if (Result.isError(blobResult)) {
    return Result.err(blobResult.error);
  }
  return Result.ok({
    blob: blobResult.value,
    contentDisposition: response.headers.get("content-disposition"),
  });
};
