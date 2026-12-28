import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { DICTATION_PREFERENCES_PATH } from "@stll/api-contract/dictation-preferences";
import { mayHaveReachedServer } from "@stll/api-contract/request-delivery";

import { SignedOutError } from "@/connection/errors";
import type { TokenError } from "@/connection/errors";
import { fetchWithTimeout } from "@/connection/http";
import type { Fetch } from "@/connection/http";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { reportConnectivity } from "@/state/connectivity";

export class ApiRequestError extends TaggedError("ApiRequestError")<{
  message: string;
  status?: number | undefined;
  /**
   * The token lacks a scope the route needs (RFC 6750 §3.1), as a session
   * from before the app asked for that scope does; signing in again grants it.
   */
  insufficientScope?: boolean | undefined;
  /** What the server said was wrong, and how to fix it, when it said so. */
  detail?: string | undefined;
  /** The refusal's own code, when the server named one. */
  code?: string | undefined;
  /**
   * The refusal's body as the server sent it, for a route whose refusal is
   * an answer with its own shape (a 409 that says why), read by its caller.
   */
  refusal?: unknown;
  cause?: unknown;
}> {}

const refusalSchema = v.object({
  message: v.optional(v.string()),
  hint: v.optional(v.string()),
  code: v.optional(v.string()),
});

/** The code a refusal's body names, if any. */
export const refusalCode = (json: unknown): string | undefined => {
  const parsed = v.safeParse(refusalSchema, json);
  return parsed.success ? parsed.output.code : undefined;
};

/** The server's own words for a refusal, from its `{ message, hint }` body. */
const refusalDetail = (json: unknown): string | undefined => {
  const parsed = v.safeParse(refusalSchema, json);
  if (!parsed.success) {
    return undefined;
  }
  const words = [parsed.output.message, parsed.output.hint].filter(
    (part): part is string => part !== undefined && part !== "",
  );
  return words.length === 0 ? undefined : words.join(" ");
};

/** Whether `error` is the server asking for a scope this sign-in never granted. */
export const needsConsent = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" && error.insufficientScope === true;

export type ApiError = ApiRequestError | SignedOutError | TokenError;

/**
 * Whether a request that failed may still have done what it asked
 * (`mayHaveReachedServer`); one that never went for want of a sign-in did
 * nothing.
 */
export const mayHaveArrived = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" && mayHaveReachedServer(error.status);

/** One load of a screen's data, stamped with when it returned so rows can say "2 hours ago" without reading the clock while rendering. */
export type Load<T> = {
  readonly loadedAt: number;
  readonly result: Result<T, ApiError>;
};

type ApiRequest<TSchema extends v.GenericSchema> = {
  readonly path: string;
  readonly schema: TSchema;
  /**
   * A body makes the request a POST, unless `method` says otherwise. Form
   * data goes as multipart, the platform choosing its boundary; anything
   * else goes as JSON.
   */
  readonly body?: unknown;
  /** Without one, a request with a body is a POST and one without a GET. */
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** For a route that is slow by design; the default suits the rest. */
  readonly timeoutMs?: number;
  /** Ends the request early; one not sent yet is then never sent. */
  readonly signal?: AbortSignal;
};

// PUT also serves idempotent setters. Those endpoints reject receipt keys.
// Keep the exceptions narrow so a new PUT cannot silently opt out.
type SetterPath =
  | typeof DICTATION_PREFERENCES_PATH
  | "/v1/me/push-devices"
  | `/v1/me/timer-activity-devices/${string}`
  | `/v1/chat/threads/${string}/queue/hold`
  | `/v1/chat/threads/${string}/limit-reminder${string}`
  | `/v1/chat/threads/${string}/shares${string}`
  | `/v1/workspaces/${string}/members`;

type CreatePath =
  | "/v1/contacts"
  | "/v1/workspaces"
  | `/v1/tasks/${string}`
  | `/v1/workspaces/${string}/contacts`;

/** A POST that creates, and takes a receipt key as the creating PUTs do. */
export type CreatePostPath =
  | `/v1/tasks/${string}/${string}/comments`
  | `/v1/chat/threads/${string}/messages/${string}/comments`
  | `/v1/chat/threads/${string}/shares/messages/${string}/comments`;

/** One owner per open form. Failed attempts retain their keys even when
 * the user edits another field and then returns to the original values. */
export const createPutIntent = (createKey: () => string) => {
  const keys = new Map<string, string>();
  return {
    reset: () => keys.clear(),
    prepare: (
      { signInId, userId }: StoredSession,
      url: string,
      body: unknown,
    ) => {
      // Capture the exact payload once, including omission of optional fields,
      // so token refresh cannot replay different data under the same key.
      const json = JSON.stringify(body);
      const fingerprint = JSON.stringify([signInId, userId, url, json]);
      const key = keys.get(fingerprint) ?? createKey();
      keys.set(fingerprint, key);
      return {
        json,
        key,
        acknowledge: () => {
          if (keys.get(fingerprint) === key) {
            keys.delete(fingerprint);
          }
        },
      };
    },
  };
};

export type PutIntent = ReturnType<typeof createPutIntent>;

const requestJson = async <TSchema extends v.GenericSchema>(
  fetch: Fetch,
  url: string,
  /** Null for a public route, which answers anyone. */
  accessToken: string | null,
  {
    schema,
    body,
    method = body === undefined ? "GET" : "POST",
    timeoutMs,
    signal,
    replay,
  }: Omit<ApiRequest<TSchema>, "path"> & {
    replay?: ReturnType<PutIntent["prepare"]> | undefined;
  },
): Promise<Result<v.InferOutput<TSchema>, ApiRequestError>> => {
  const form = body instanceof FormData ? body : undefined;
  const failed = (cause: unknown) =>
    new ApiRequestError({ message: `The request to ${url} failed`, cause });
  const transport = await Result.tryPromise({
    try: async () =>
      await fetchWithTimeout(
        fetch,
        url,
        {
          headers: {
            Accept: "application/json",
            ...(accessToken === null
              ? {}
              : { Authorization: `Bearer ${accessToken}` }),
            ...(body === undefined || form !== undefined
              ? {}
              : { "Content-Type": "application/json" }),
            ...(replay === undefined ? {} : { "Idempotency-Key": replay.key }),
          },
          method,
          ...(signal === undefined ? {} : { signal }),
          ...(body === undefined
            ? {}
            : { body: replay?.json ?? form ?? JSON.stringify(body) }),
        },
        timeoutMs,
      ),
    catch: failed,
  });
  reportConnectivity(transport);
  if (Result.isError(transport)) {
    return Result.err(transport.error);
  }
  const response = transport.value;
  const answered = await Result.tryPromise({
    try: async () => {
      if (!response.ok) {
        const insufficientScope =
          response.headers
            .get("WWW-Authenticate")
            ?.includes('error="insufficient_scope"') === true;
        const refusal: unknown = await response.json().catch(() => undefined);
        return {
          status: response.status,
          json: undefined,
          insufficientScope,
          detail: refusalDetail(refusal),
          code: refusalCode(refusal),
          refusal,
        };
      }
      const json: unknown = await response.json();
      return {
        status: response.status,
        json,
        insufficientScope: false,
        detail: undefined,
        code: undefined,
        refusal: undefined,
      };
    },
    catch: failed,
  });
  if (Result.isError(answered)) {
    return Result.err(answered.error);
  }
  const { status, json, insufficientScope, detail, code, refusal } =
    answered.value;
  if (json === undefined) {
    return Result.err(
      new ApiRequestError({
        message: `The request to ${url} responded ${status}`,
        status,
        insufficientScope,
        detail,
        code,
        refusal,
      }),
    );
  }
  const parsed = v.safeParse(schema, json);
  return parsed.success
    ? Result.ok(parsed.output)
    : Result.err(
        new ApiRequestError({
          message: `The request to ${url} answered an unexpected body`,
          cause: new v.ValiError(parsed.issues),
        }),
      );
};

/**
 * Runs `request` on a current access token. A rejected token is spent
 * whatever its clock says, so it is dropped and the request runs once more
 * on a fresh one; a second rejection is the server's answer.
 */
export const withAccessToken = async <T>(
  source: AccessTokenSource,
  request: (accessToken: string) => Promise<Result<T, ApiRequestError>>,
): Promise<Result<T, ApiError>> =>
  await Result.gen(async function* () {
    const token = yield* Result.await(source.accessToken());
    const first = await request(token);
    if (Result.isOk(first) || first.error.status !== 401) {
      return first;
    }
    source.invalidate();
    const fresh = yield* Result.await(source.accessToken());
    return await request(fresh);
  });

/**
 * One JSON request to the signed-in server, read through `schema`. The
 * server is validated against at runtime rather than trusted by type: a
 * phone runs whatever build it installed, so the server it talks to may be
 * newer than the app.
 */
export const requestApi = async <TSchema extends v.GenericSchema>({
  fetch,
  source,
  path,
  intent,
  ...request
}: ApiRequest<TSchema> & {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
} & (
    | {
        readonly intent?: never;
        readonly method?: Exclude<ApiRequest<TSchema>["method"], "PUT">;
      }
    | { readonly intent?: never; readonly path: SetterPath }
    | {
        readonly intent: PutIntent;
        readonly method: "PUT";
        readonly path: CreatePath;
        readonly body: Record<string, unknown>;
      }
    | {
        readonly intent: PutIntent;
        readonly method: "POST";
        readonly path: CreatePostPath;
        readonly body: Record<string, unknown>;
      }
  )): Promise<Result<v.InferOutput<TSchema>, ApiError>> => {
  const session = source.session();
  if (session === undefined) {
    return Result.err(
      new SignedOutError({ message: "The session is no longer current" }),
    );
  }
  const { serverUrl } = session;
  const url = `${serverUrl}${path}`;
  const replay = intent?.prepare(session, url, request.body);
  const result = await withAccessToken(
    source,
    async (token) =>
      await requestJson(fetch, url, token, { ...request, replay }),
  );
  if (Result.isOk(result)) {
    replay?.acknowledge();
  }
  return result;
};

/**
 * One JSON request to a public route of the signed-in server, such as the
 * case-law corpus, which answers without a token. Sending none keeps the
 * read working whatever state the session's tokens are in.
 */
export const requestPublicApi = async <TSchema extends v.GenericSchema>({
  fetch,
  path,
  serverUrl,
  ...request
}: ApiRequest<TSchema> & {
  readonly method?: Exclude<ApiRequest<TSchema>["method"], "PUT">;
  readonly fetch: Fetch;
  readonly serverUrl: string;
}): Promise<Result<v.InferOutput<TSchema>, ApiRequestError>> =>
  await requestJson(fetch, `${serverUrl}${path}`, null, request);
