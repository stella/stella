import type { APIRequestContext } from "@playwright/test";
import { panic, Result } from "better-result";

import type { ExactRequestBody } from "@stll/api-client";

import type { WebRoutes } from "../../src/generated/api-routes.gen";
import { observeRead, readDownload } from "../core/evidence";
import type { ApiOk, RouteNode } from "./route-mock";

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

type WriteMethod = "patch" | "post" | "put";

type SendJsonOptions = {
  readonly method: WriteMethod;
  readonly path: string;
  readonly body: unknown;
};

const sendJson = async <T>(
  request: APIRequestContext,
  { method, path, body }: SendJsonOptions,
): Promise<T> => {
  const send = async () => {
    const response = await request.fetch(url(path), {
      method: method.toUpperCase(),
      data: body,
      timeout: API_REQUEST_TIMEOUT_MS,
    });
    if (!response.ok()) {
      throw new Error(
        `${method.toUpperCase()} ${path} -> ${String(response.status())}: ${await response.text()}`,
      );
    }
    return { response, value: (await response.json()) as T };
  };
  return method === "post"
    ? await observeRead("POST", send)
    : (await send()).value;
};

export const apiPut = async <T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Json,
): Promise<T> => await sendJson<T>(request, { method: "put", path, body });

export const apiPost = async <T = unknown>(
  request: APIRequestContext,
  path: string,
  body: Json,
): Promise<T> => await sendJson<T>(request, { method: "post", path, body });

/** The body a route takes, or `never` for a path and method it does not hold. */
type RouteBody<Path extends string, Method extends WriteMethod> = [
  RouteNode<WebRoutes, Path>,
] extends [never]
  ? never
  : RouteNode<WebRoutes, Path> extends Record<Method, { body: infer Body }>
    ? Body
    : never;

/** The `:name` segments of a route path. */
type PathParam<Path extends string> = Path extends `${infer Head}/${infer Rest}`
  ? PathParam<Head> | PathParam<Rest>
  : Path extends `:${infer Name}`
    ? Name
    : never;

type ApiWriteOptions<
  Path extends string,
  Method extends WriteMethod,
  Body extends RouteBody<Path, Method>,
> = {
  readonly method: Method;
  /** The route as the API declares it, such as `v1/tasks/:workspaceId`. */
  readonly path: Path;
  readonly body: ExactRequestBody<RouteBody<Path, Method>, Body>;
} & ([PathParam<Path>] extends [never]
  ? { readonly params?: never }
  : { readonly params: Readonly<Record<PathParam<Path>, string>> });

const fillPath = (
  path: string,
  params: Readonly<Record<string, string>>,
): string =>
  path
    .replace(/^v1\//u, "")
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? encodeURIComponent(
            params[segment.slice(1)] ?? panic(`${path} needs ${segment}`),
          )
        : segment,
    )
    .join("/");

/**
 * Sends a write whose body, path parameters and answer are typed by the API
 * route, so a field the route does not take fails the type check. New calls
 * use this; `apiPut` and `apiPost` take any JSON as the body.
 */
export const apiWrite = async <
  const Path extends string,
  const Method extends WriteMethod,
  Body extends RouteBody<Path, Method>,
>(
  request: APIRequestContext,
  { method, path, params, body }: ApiWriteOptions<Path, Method, Body>,
): Promise<ApiOk<Path, Method>> =>
  await sendJson<ApiOk<Path, Method>>(request, {
    method,
    path: fillPath(path, params ?? {}),
    body,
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
  /** For a route that names the record in its body, not in its path. */
  body?: Json,
): Promise<void> => {
  const result = await apiDeleteStatus(request, path, body);
  if (result.status >= 300 && result.status !== 404) {
    throw new Error(
      `DELETE ${path} -> ${String(result.status)}: ${result.body}`,
    );
  }
};

export const apiDeleteStatus = async (
  request: APIRequestContext,
  path: string,
  body?: Json,
): Promise<{ status: number; body: string }> => {
  // A DELETE is idempotent here: a repeat answers 404, which callers accept.
  const response = await withStaleSocketRetry(
    async () =>
      await request.delete(url(path), {
        data: body,
        timeout: API_REQUEST_TIMEOUT_MS,
      }),
  );
  const result = { status: response.status(), body: await response.text() };
  await response.dispose();
  return result;
};

type UploadVersionOptions = {
  workspaceId: string;
  entityId: string;
  /** The file field the new version is made from. */
  expectedFieldId: string;
  file: { name: string; mimeType: string; buffer: Buffer };
};

export const apiUploadDocxVersion = async (
  request: APIRequestContext,
  { workspaceId, entityId, expectedFieldId, file }: UploadVersionOptions,
) => {
  const response = await request.post(
    url(`/entities/${workspaceId}/upload-version`),
    {
      timeout: API_REQUEST_TIMEOUT_MS,
      multipart: { entityId, expectedFieldId, file },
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
