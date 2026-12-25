import { Result } from "better-result";
import type { UnhandledException } from "better-result";
import * as v from "valibot";

import {
  fileDeliveryLink,
  LINK_DELIVERY,
  storageLinkSchema,
} from "@stll/api-contract/storage-link";
import { fetchWithTimeout } from "@stll/fetch";
import type { FetchTimeout } from "@stll/fetch";
import {
  readBodyJsonWithIdleDeadline,
  readBodyWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { duringPageWork } from "@/lib/account/page-work";
import { sessionDownloadFetch } from "@/lib/account/session-fetch";
import {
  browserApiBaseUrl,
  isBrowserApiUrl,
  toBrowserApiUrl,
} from "@/lib/api-origins";
import { APIError, toAPIError } from "@/lib/errors/api";
import { isNativeFetchTimeout } from "@/lib/errors/native-fetch-failure";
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

const DOWNLOAD_TIMEOUT_MS = 60_000;
const METADATA_BODY_MAX_BYTES = 64 * 1024;

type FetchSignedFileOptions = {
  timeout: FetchTimeout;
  signal?: AbortSignal | undefined;
};

/** Storage reads the signature alone: no cookie, and not which page asks. */
const fetchSignedFile = async (
  url: string,
  { timeout, signal }: FetchSignedFileOptions,
) =>
  await fetchWithTimeout(url, {
    timeout,
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });

// A cross-origin redirect from the API to storage would send Origin: null.
// Start a new request to the signed destination so storage sees the web origin.
const fetchFileResponse = async (
  fileUrl: string,
  deadlineMs: number,
  signal?: AbortSignal,
) => {
  const url = toBrowserApiUrl(fileUrl);
  const timeout = { type: "headers", ms: deadlineMs } as const;
  const grant = url.startsWith(fileDeliveryLink(browserApiBaseUrl(), ""));
  let requestUrl = url;
  if (grant) {
    const linkUrl = new URL(url);
    linkUrl.searchParams.set("delivery", LINK_DELIVERY.link);
    requestUrl = linkUrl.href;
  }
  const response = await fetchWithTimeout(requestUrl, { timeout, signal });
  // Matter-scoped generated documents always arrive as attachments, even JSON files.
  if (
    !grant ||
    !response.ok ||
    response.redirected ||
    response.headers.has("content-disposition")
  ) {
    return { fileUrl, response };
  }
  const link = v.parse(
    storageLinkSchema,
    await readBodyJsonWithIdleDeadline(response, {
      idleMs: deadlineMs,
      maxBytes: METADATA_BODY_MAX_BYTES,
      signal,
    }),
  );
  return {
    fileUrl: link.url,
    response: await fetchSignedFile(link.url, { timeout, signal }),
  };
};

type FetchStorageArrayBufferOptions = {
  signal: AbortSignal;
  purpose: StorageFetchPurpose;
  deadlineMs?: number;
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
  options: FetchStorageArrayBufferOptions,
): Promise<ArrayBuffer> => {
  const read = async () => await readStorageArrayBuffer(presignedUrl, options);
  return options.purpose === "download"
    ? await duringPageWork("download", read)
    : await read();
};

const readStorageArrayBuffer = async (
  presignedUrl: string,
  {
    signal,
    purpose,
    deadlineMs = DOWNLOAD_TIMEOUT_MS,
  }: FetchStorageArrayBufferOptions,
): Promise<ArrayBuffer> => {
  let file;
  try {
    file = await fetchFileResponse(presignedUrl, deadlineMs, signal);
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }

    throw toStorageNetworkError({ error, phase: "response", purpose });
  }

  const { response, fileUrl } = file;
  if (!response.ok) {
    await Promise.allSettled([response.body?.cancel()]);
    throw fileUrlRefusal({
      fileUrl,
      response,
      message: `Failed to fetch file from storage (purpose=${purpose})`,
      details: { phase: "response", purpose },
    });
  }

  try {
    const bytes = await readBodyWithIdleDeadline(response, {
      idleMs: deadlineMs,
      signal,
    });
    return bytes.buffer instanceof ArrayBuffer
      ? bytes.buffer
      : Uint8Array.from(bytes).buffer;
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
}: StorageNetworkErrorOptions) => {
  const lost = {
    status: 0,
    transportKind: isNativeFetchTimeout(error) ? "timeout" : "network",
  } as const;
  return new APIError({
    ...lost,
    message: toAPIError({
      status: lost.status,
      kind: lost.transportKind,
      value: null,
    }).message,
    details: {
      causeType: getCauseType(error),
      phase,
      purpose,
    },
  });
};

const getCauseType = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name;
  }

  if (error === null) {
    return "null";
  }

  return typeof error;
};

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

const readDeliveredFile = async (
  request: () => ReturnType<typeof fetchFileResponse>,
): Promise<Result<Blob, APIError | UnhandledException>> => {
  const responseResult = await Result.tryPromise(request);
  if (Result.isError(responseResult)) {
    return Result.err(responseResult.error);
  }
  const { response, fileUrl } = responseResult.value;
  if (!response.ok) {
    await Promise.allSettled([response.body?.cancel()]);
    return Result.err(
      fileUrlRefusal({
        fileUrl,
        response,
        message: `File download failed (HTTP ${response.status})`,
      }),
    );
  }
  return await readDownloadBlob(response);
};

/**
 * Fetch a stored file from the API route that serves it: the session asks for
 * its storage link, and a request without the cookie reads the bytes.
 */
export const fetchStoredFileByLink = async (
  routeUrl: string,
): Promise<Result<Blob, unknown>> =>
  await duringPageWork(
    "download",
    async () => await readStoredFileByLink(routeUrl),
    { isDone: Result.isOk },
  );

const readStoredFileByLink = async (
  routeUrl: string,
): Promise<Result<Blob, unknown>> => {
  const linkUrl = new URL(routeUrl);
  linkUrl.searchParams.set("delivery", LINK_DELIVERY.link);
  const answer = await fetchAuthenticatedDownload({ url: linkUrl.href });
  if (Result.isError(answer)) {
    return Result.err(answer.error);
  }
  const link = await Result.tryPromise(async () =>
    v.parse(storageLinkSchema, JSON.parse(await answer.value.blob.text())),
  );
  if (Result.isError(link)) {
    return Result.err(link.error);
  }
  const fileUrl = link.value.url;
  return await readDeliveredFile(async () => ({
    fileUrl,
    response: await fetchSignedFile(fileUrl, {
      timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
    }),
  }));
};

/**
 * Fetch a generated file from the delivery URL the API answered with, under
 * bounded header and idle-body deadlines.
 */
export const fetchDeliveredFile = async (
  downloadUrl: string,
): Promise<Result<Blob, APIError | UnhandledException>> =>
  await duringPageWork(
    "download",
    async () =>
      await readDeliveredFile(
        async () => await fetchFileResponse(downloadUrl, DOWNLOAD_TIMEOUT_MS),
      ),
    { isDone: Result.isOk },
  );

type FetchAuthenticatedDownloadOptions = {
  jsonBody?: object;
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
export const fetchAuthenticatedDownload = async (
  options: FetchAuthenticatedDownloadOptions,
): Promise<Result<AuthenticatedDownloadResult, unknown>> =>
  await duringPageWork(
    "download",
    async () => await readAuthenticatedDownload(options),
    { isDone: Result.isOk },
  );

const readAuthenticatedDownload = async ({
  url,
  jsonBody,
}: FetchAuthenticatedDownloadOptions): Promise<
  Result<AuthenticatedDownloadResult, unknown>
> => {
  const responseResult = await Result.tryPromise(
    async () =>
      await sessionDownloadFetch(url, {
        ...(jsonBody
          ? {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(jsonBody),
            }
          : {}),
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
        maxBytes: METADATA_BODY_MAX_BYTES,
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
