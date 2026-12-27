import { Result } from "better-result";

import { buildVersionedApiUrl } from "@stll/api-contract";

import { env } from "@/env";
import { OutlookAPIError } from "@/lib/outlook-api-error";
import { type OutlookAuth, outlookAuth } from "@/lib/outlook-auth";

const REQUEST_TIMEOUT_MS = 10_000;
const UNAUTHORIZED = 401;

type ParseResponse<TResponse> = (
  input: unknown,
) => { output: TResponse; success: true } | { success: false };

type OutlookApiRequestOptions<TResponse> = {
  body?: unknown;
  method?: "GET" | "POST" | "PUT";
  parse: ParseResponse<TResponse>;
  path: `/${string}`;
  timeoutMs?: number;
};

type OutlookApiClientDependencies = {
  readonly auth: Pick<
    OutlookAuth,
    "forgetIfCurrent" | "getAccessToken" | "refreshAfterUnauthorized"
  >;
  readonly baseUrl: string;
  readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
};

/** The reason a refusal gives, or null when it gives none. */
const refusalReason = (input: unknown): string | null => {
  if (typeof input === "string") {
    return input;
  }
  if (
    typeof input === "object" &&
    input !== null &&
    "message" in input &&
    typeof input.message === "string"
  ) {
    return input.message;
  }
  return null;
};

/** The code a refusal carries, or null when it has none. */
const refusalCode = (input: unknown): string | null =>
  typeof input === "object" &&
  input !== null &&
  "code" in input &&
  typeof input.code === "string"
    ? input.code
    : null;

const signedOut = () =>
  new OutlookAPIError({ message: "Sign in to stella", status: UNAUTHORIZED });

export const createOutlookApiClient =
  ({ auth, baseUrl, fetch }: OutlookApiClientDependencies) =>
  async <TResponse>({
    body,
    method = "GET",
    parse,
    path,
    timeoutMs = REQUEST_TIMEOUT_MS,
  }: OutlookApiRequestOptions<TResponse>): Promise<TResponse> => {
    const send = async (token: string) =>
      await fetch(buildVersionedApiUrl(baseUrl, path), {
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        credentials: "omit",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        method,
        signal: AbortSignal.timeout(timeoutMs),
      });

    const token = await auth.getAccessToken();
    if (token === null) {
      throw signedOut();
    }
    const sendWithRefresh = async () => {
      const first = await send(token);
      if (first.status !== UNAUTHORIZED) {
        return first;
      }
      const refreshed = await auth.refreshAfterUnauthorized(token);
      if (refreshed === null) {
        throw signedOut();
      }
      const retry = await send(refreshed);
      if (retry.status === UNAUTHORIZED) {
        auth.forgetIfCurrent(refreshed);
        throw signedOut();
      }
      return retry;
    };

    const response = await sendWithRefresh();
    const decoded = await Result.tryPromise(
      async (): Promise<unknown> => await response.json(),
    );
    if (!response.ok) {
      const reason = Result.isOk(decoded) ? refusalReason(decoded.value) : null;
      const code = Result.isOk(decoded) ? refusalCode(decoded.value) : null;
      const { status } = response;
      throw reason === null
        ? new OutlookAPIError({
            explanation: "none",
            message: "API request failed",
            status,
          })
        : new OutlookAPIError({
            ...(code === null ? {} : { code }),
            message: reason,
            status,
          });
    }
    if (Result.isError(decoded)) {
      throw new OutlookAPIError({
        message: "Invalid API response",
        status: 502,
      });
    }
    const parsed = parse(decoded.value);
    if (!parsed.success) {
      throw new OutlookAPIError({
        message: "Invalid API response",
        status: 502,
      });
    }
    return parsed.output;
  };

let defaultClient: ReturnType<typeof createOutlookApiClient> | null = null;

/** A JSON request to the stella API with the task pane's access token. */
export const requestOutlookApi = async <TResponse>(
  options: OutlookApiRequestOptions<TResponse>,
): Promise<TResponse> => {
  defaultClient ??= createOutlookApiClient({
    auth: outlookAuth(),
    baseUrl: env.apiFetchBase,
    fetch: async (input, init) => await fetch(input, init),
  });
  return await defaultClient(options);
};
