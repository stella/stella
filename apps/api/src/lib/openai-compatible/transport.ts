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
export const OPENAI_COMPATIBLE_HEADERS_TIMEOUT_MS = 120_000;

/** The largest response body a model request may stream. */
const OPENAI_COMPATIBLE_RESPONSE_MAX_BYTES = 32_000_000;

/**
 * Headers the OpenAI client adds from the process environment or for
 * OpenAI's own platform. None of them is the organization's to send to its
 * server.
 */
const PLATFORM_HEADERS = ["openai-organization", "openai-project"] as const;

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
 * address to `network`. The client always sets a bearer header, so one is
 * removed when the organization configured no key.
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
    const headers = requestHeaders(input, init);
    for (const name of PLATFORM_HEADERS) {
      headers.delete(name);
    }
    if (apiKey === undefined) {
      headers.delete(AUTHORIZATION_HEADER);
    }
    const response = await safeOutboundFetchStream({
      body: await requestBody(input, init),
      headers,
      maxBytes: OPENAI_COMPATIBLE_RESPONSE_MAX_BYTES,
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      network,
      permit,
      redirect: "error",
      signal: signal ?? undefined,
      timeoutMs: OPENAI_COMPATIBLE_HEADERS_TIMEOUT_MS,
      url: requestUrl(input),
    });
    if (Result.isError(response)) {
      throw response.error;
    }
    return new Response(response.value.body, {
      headers: response.value.headers,
      status: response.value.status,
    });
  };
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
