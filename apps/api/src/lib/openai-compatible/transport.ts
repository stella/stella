import type { AnyTextAdapter } from "@tanstack/ai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
import { panic, Result } from "better-result";
import type { ClientOptions } from "openai";

import { env } from "@/api/env";
import { safeOutboundFetchStream } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type {
  OutboundNetworkPolicy,
  SafeOutboundFetchBody,
} from "@/api/lib/safe-outbound-fetch";

/**
 * The destinations an organization's OpenAI-compatible server may sit at:
 * public HTTPS hosts, plus the private origins the operator of a self-hosted
 * deployment listed in `OPENAI_COMPATIBLE_PRIVATE_ORIGINS`.
 */
export const openAICompatibleNetworkPolicy = (): OutboundNetworkPolicy => {
  const origins = env.OPENAI_COMPATIBLE_PRIVATE_ORIGINS;
  return origins === undefined || origins.length === 0
    ? { type: "public" }
    : { type: "operator-private-origins", origins };
};

type ClientFetch = NonNullable<ClientOptions["fetch"]>;
type ClientFetchInput = Parameters<ClientFetch>[0];
type ClientFetchInit = Parameters<ClientFetch>[1];

/**
 * How long a model server may take to answer a request's headers. A local
 * server may load the model into memory before its first byte, so this is
 * generous; the streamed body is bounded by the run's own deadlines and
 * cancellation.
 */
const OPENAI_COMPATIBLE_HEADERS_TIMEOUT_MS = 120_000;

/** The largest response body a model request may stream. */
const OPENAI_COMPATIBLE_RESPONSE_MAX_BYTES = 32_000_000;

/**
 * The request headers an organization's server receives. The OpenAI client
 * also adds headers of its own, of OpenAI's platform, and from the process
 * environment (`OPENAI_CUSTOM_HEADERS`, `OPENAI_ORG_ID`); none of those is
 * the organization's, so only these pass.
 */
const FORWARDED_HEADERS = ["accept", "content-type"] as const;

const AUTHORIZATION_HEADER = "authorization";

type OpenAICompatibleFetchOptions = {
  /** The organization's API key for its server; absent sends none. */
  apiKey: string | undefined;
  network: OutboundNetworkPolicy;
};

/**
 * The fetch every request to an organization's OpenAI-compatible server goes
 * through: the safe outbound transport, which resolves and pins the
 * destination, refuses redirects, bounds the response and holds the
 * address to `network`. Only `FORWARDED_HEADERS` and the organization's
 * own key (when it configured one) reach the server.
 *
 * A model request is made for the organization that configured the server,
 * from its own chat, agent and workflow runs; no chat script reaches it.
 */
export const createOpenAICompatibleFetch = ({
  apiKey,
  network,
}: OpenAICompatibleFetchOptions): ClientFetch => {
  const permit = grantThirdPartyOutboundPermit();
  return async (input, init) => {
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted === true) {
      throw signal.reason;
    }
    const headers = forwardedHeaders(requestHeaders(input, init), apiKey);
    const response = await safeOutboundFetchStream({
      body: await requestBody(input, init),
      headers,
      maxBytes: OPENAI_COMPATIBLE_RESPONSE_MAX_BYTES,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      network,
      permit,
      redirect: "error",
      signal: signal ?? undefined,
      timeout: { type: "headers", ms: OPENAI_COMPATIBLE_HEADERS_TIMEOUT_MS },
      url: requestUrl(input),
    });
    if (Result.isError(response)) {
      throw response.error;
    }
    return new Response(response.value.body, {
      headers: [...response.value.headers],
      status: response.value.status,
    });
  };
};

/**
 * The key the OpenAI client is built with for a server that takes none. The
 * client refuses to start without one, and would otherwise read OpenAI's
 * key from the process environment; `createOpenAICompatibleFetch` removes
 * the header it produces, so it never leaves the process.
 */
const OPENAI_COMPATIBLE_KEYLESS = "keyless";

/**
 * Client options that leave nothing to the process environment: without
 * them the client reads `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and
 * `OPENAI_LOG`, and would send or log on their account. The key and base
 * URL are always passed, which stops `OPENAI_API_KEY` and `OPENAI_BASE_URL`.
 * Retries are off: one attempt per request, as for every other provider.
 */
const OPENAI_COMPATIBLE_CLIENT_ISOLATION = {
  organization: null,
  project: null,
  logLevel: "off",
  maxRetries: 0,
} as const satisfies Pick<
  ClientOptions,
  "organization" | "project" | "logLevel" | "maxRetries"
>;

type OpenAICompatibleServer = OpenAICompatibleFetchOptions & {
  /** The server's `/v1` root. */
  baseURL: string;
};

/**
 * The text adapters of one organization's server, by model id: the SDK
 * client bound to `createOpenAICompatibleFetch`, so its every request goes
 * through the safe outbound transport.
 */
export const createOpenAICompatibleTextAdapters = ({
  apiKey,
  baseURL,
  network,
}: OpenAICompatibleServer): ((modelId: string) => AnyTextAdapter) => {
  const fetch = createOpenAICompatibleFetch({ apiKey, network });
  return (modelId) =>
    openaiCompatibleText(modelId, {
      baseURL,
      apiKey: apiKey ?? OPENAI_COMPATIBLE_KEYLESS,
      fetch,
      ...OPENAI_COMPATIBLE_CLIENT_ISOLATION,
    });
};

/** The headers the server receives: see `FORWARDED_HEADERS`, plus the key. */
const forwardedHeaders = (
  headers: Headers,
  apiKey: string | undefined,
): Headers => {
  const forwarded = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = headers.get(name);
    if (value !== null) {
      forwarded.set(name, value);
    }
  }
  if (apiKey !== undefined) {
    forwarded.set(AUTHORIZATION_HEADER, `Bearer ${apiKey}`);
  }
  return forwarded;
};

const requestUrl = (input: ClientFetchInput): URL =>
  input instanceof Request ? new URL(input.url) : new URL(input.toString());

const requestHeaders = (
  input: ClientFetchInput,
  init: ClientFetchInit,
): Headers => {
  const headers = new Headers(input instanceof Request ? input.headers : {});
  for (const [key, value] of new Headers(init?.headers).entries()) {
    headers.set(key, value);
  }
  return headers;
};

const requestBody = async (
  input: ClientFetchInput,
  init: ClientFetchInit,
): Promise<SafeOutboundFetchBody | undefined> => {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (
      typeof body === "string" ||
      body instanceof URLSearchParams ||
      body instanceof Uint8Array ||
      body instanceof ArrayBuffer
    ) {
      return body;
    }
    // The OpenAI client serializes every JSON request to a string.
    return panic("Unsupported OpenAI-compatible request body type");
  }
  if (input instanceof Request && input.method !== "GET") {
    return await input.arrayBuffer();
  }
  return undefined;
};
