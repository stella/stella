import type { APIRequestContext } from "@playwright/test";
import { Result } from "better-result";

import { observeRead, readDownload } from "../core/evidence";

/** The API server's origin; its auth and dev routes live outside `/v1`. */
export const E2E_API_ORIGIN =
  process.env["E2E_API_URL"] ?? "http://localhost:3001";

// The web client mounts the Eden treaty at `${VITE_API_URL}/v1`
// (apps/web/src/lib/api.ts:19); mirror that here so paths read the
// same way as the route definitions.
const API_BASE_URL = `${E2E_API_ORIGIN}/v1`;
export const API_REQUEST_TIMEOUT_MS = 30_000;

type Json =
  Record<string, unknown> | unknown[] | string | number | boolean | null;

/**
 * Playwright keeps API sockets alive between requests, and the API closes a
 * socket that sat idle. A request written to a socket the server has just
 * closed fails before the API sees it ("socket hang up", ECONNRESET). Only an
 * idempotent request is sent again, once, on a fresh socket.
 */
const STALE_SOCKET = /socket hang up|ECONNRESET/u;

const isStaleSocket = (error: unknown): boolean => {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  ) {
    if (STALE_SOCKET.test(current.message)) {
      return true;
    }
  }
  return false;
};

export const withStaleSocketRetry = async <T>(
  send: () => Promise<T>,
): Promise<T> => {
  const first = await Result.tryPromise(send);
  if (Result.isOk(first)) {
    return first.value;
  }
  if (!isStaleSocket(first.error)) {
    const { cause } = first.error;
    throw cause instanceof Error ? cause : first.error;
  }
  return await send();
};

const url = (path: string) =>
  `${API_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;

export const apiGet = async <T = unknown>(
  request: APIRequestContext,
  path: string,
): Promise<T> =>
  await observeRead("GET", async () => {
    const response = await withStaleSocketRetry(
      async () =>
        await request.get(url(path), { timeout: API_REQUEST_TIMEOUT_MS }),
    );
    if (!response.ok()) {
      throw new Error(
        `GET ${path} -> ${String(response.status())}: ${await response.text()}`,
      );
    }
    return { response, value: (await response.json()) as T };
  });

export const apiStatus = async (
  request: APIRequestContext,
  path: string,
): Promise<number> => {
  const response = await withStaleSocketRetry(
    async () =>
      await request.get(url(path), { timeout: API_REQUEST_TIMEOUT_MS }),
  );
  const status = response.status();
  await response.dispose();
  return status;
};

export const apiPut = async <T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Json,
): Promise<T> => {
  const response = await request.put(url(path), {
    data: body,
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  if (!response.ok()) {
    throw new Error(
      `PUT ${path} -> ${String(response.status())}: ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
};

export const apiPost = async <T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Json,
): Promise<T> =>
  await observeRead("POST", async () => {
    const response = await request.post(url(path), {
      data: body,
      timeout: API_REQUEST_TIMEOUT_MS,
    });
    if (!response.ok()) {
      throw new Error(
        `POST ${path} -> ${String(response.status())}: ${await response.text()}`,
      );
    }
    return { response, value: (await response.json()) as T };
  });

/** The status of a change that the caller expects to be refused. */
export const apiPatchStatus = async (
  request: APIRequestContext,
  path: string,
  body: Json,
): Promise<number> => {
  const response = await request.patch(url(path), {
    data: body,
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  const status = response.status();
  await response.dispose();
  return status;
};

export const apiDelete = async (
  request: APIRequestContext,
  path: string,
): Promise<void> => {
  const result = await apiDeleteStatus(request, path);
  if (result.status >= 300 && result.status !== 404) {
    throw new Error(
      `DELETE ${path} -> ${String(result.status)}: ${result.body}`,
    );
  }
};

export const apiDeleteStatus = async (
  request: APIRequestContext,
  path: string,
): Promise<{ status: number; body: string }> => {
  // A DELETE is idempotent here: a repeat answers 404, which callers accept.
  const response = await withStaleSocketRetry(
    async () =>
      await request.delete(url(path), { timeout: API_REQUEST_TIMEOUT_MS }),
  );
  const result = { status: response.status(), body: await response.text() };
  await response.dispose();
  return result;
};

type UploadVersionOptions = {
  workspaceId: string;
  entityId: string;
  file: { name: string; mimeType: string; buffer: Buffer };
};

export const apiUploadDocxVersion = async (
  request: APIRequestContext,
  { workspaceId, entityId, file }: UploadVersionOptions,
) => {
  const response = await request.post(
    url(`/entities/${workspaceId}/upload-version`),
    {
      timeout: API_REQUEST_TIMEOUT_MS,
      multipart: { entityId, file },
      failOnStatusCode: true,
    },
  );
  await response.dispose();
};

export const apiUploadDocx = async (
  request: APIRequestContext,
  workspaceId: string,
  propertyId: string,
  file: { name: string; mimeType: string; buffer: Buffer },
) => {
  const response = await request.post(url(`/entities/${workspaceId}/upload`), {
    timeout: API_REQUEST_TIMEOUT_MS,
    multipart: {
      file: {
        name: file.name,
        mimeType: file.mimeType,
        buffer: file.buffer,
      },
      name: file.name,
      propertyId,
    },
  });
  if (!response.ok()) {
    throw new Error(
      `POST /entities/${workspaceId}/upload -> ${String(response.status())}: ${await response.text()}`,
    );
  }
  return (await response.json()) as {
    entityId: string;
    fieldId: string;
    fileId: string;
    fileName: string;
    renamed: boolean;
  };
};

type UploadTemplateOptions = {
  file: { name: string; mimeType: string; buffer: Buffer };
  name: string;
};

export const apiUploadTemplate = async (
  request: APIRequestContext,
  { file, name }: UploadTemplateOptions,
) => {
  const response = await request.put(url("/templates"), {
    timeout: API_REQUEST_TIMEOUT_MS,
    multipart: {
      file,
      name,
    },
  });
  if (!response.ok()) {
    throw new Error(
      `PUT /templates -> ${String(response.status())}: ${await response.text()}`,
    );
  }
  return (await response.json()) as {
    id: string;
    name: string;
    fileName: string;
    fieldCount: number;
    sizeBytes: number;
    createdAt: string;
  };
};

export const apiDownloadFileField = async (
  request: APIRequestContext,
  workspaceId: string,
  fieldId: string,
): Promise<Buffer> =>
  await readDownload(
    async () => {
      const metadata = await apiGet<{ presignedUrl: string }>(
        request,
        `/files/${workspaceId}/url/${fieldId}?purpose=download`,
      );
      const response = await request.get(metadata.presignedUrl, {
        timeout: API_REQUEST_TIMEOUT_MS,
      });
      if (!response.ok()) {
        throw new Error(
          `GET presigned file ${fieldId} -> ${String(response.status())}: ${await response.text()}`,
        );
      }
      return response;
    },
    { workspaceId, fieldId },
  );
