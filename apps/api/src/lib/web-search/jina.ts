import { fetchWithTimeout } from "@stll/fetch";

import {
  discardResponseBody,
  readResponseTextPrefix,
} from "@/api/lib/web-search/response-text-prefix";
import type {
  FetchUrlOutput,
  UrlFetcher,
  UrlFetcherArgs,
} from "@/api/lib/web-search/types";
import {
  FETCH_URL_STATUS,
  WebSearchProviderError,
} from "@/api/lib/web-search/types";

const JINA_READER_BASE = "https://r.jina.ai";
const VALIDATE_TIMEOUT_MS = 15_000;
const VALIDATE_PROBE_URL = "https://example.com";
// The caller (createFetchUrlTool in web-search-tools.ts) already composes
// its own AbortSignal.timeout into `signal` before calling fetch(); this
// is a backstop matching that caller's FETCH_URL_TIMEOUT_MS budget.
const READER_TIMEOUT_MS = 20_000;

type CreateJinaFetcherArgs = {
  apiKey: string | undefined;
};

/**
 * Probe a Jina key by reading a trivial page before persisting it.
 * Jina works keyless, so a key only ever raises the rate limit; this
 * just confirms the key is accepted. Throws `WebSearchProviderError`
 * (carrying the HTTP status) on rejection.
 */
export const validateJinaKey = async (apiKey: string): Promise<void> => {
  const response = await fetchWithTimeout(
    `${JINA_READER_BASE}/${VALIDATE_PROBE_URL}`,
    {
      headers: {
        accept: "text/plain",
        authorization: `Bearer ${apiKey}`,
      },
      timeoutMs: VALIDATE_TIMEOUT_MS,
    },
  );
  discardResponseBody(response);
  if (!response.ok) {
    throw new WebSearchProviderError({
      provider: "jina",
      status: response.status,
      message: `Jina rejected the API key (${response.status})`,
    });
  }
};

const parseJinaHeader = (response: Response, name: string): string | null => {
  const value = response.headers.get(name);
  return value && value.length > 0 ? value : null;
};

export const createJinaFetcher = ({
  apiKey,
}: CreateJinaFetcherArgs): UrlFetcher => ({
  name: "jina",
  fetch: async ({
    url,
    maxChars,
    signal,
  }: UrlFetcherArgs): Promise<FetchUrlOutput> => {
    // Jina Reader accepts the raw URL appended to its base; returns
    // clean markdown plus structured metadata in headers. The
    // x-respond-with header switches to JSON when we need structured
    // data, but markdown body + headers is simpler and one fewer
    // parse step. Keyless usage is rate-limited; an API key
    // bumps the budget.
    const readerUrl = `${JINA_READER_BASE}/${url}`;
    const response = await fetchWithTimeout(readerUrl, {
      headers: {
        accept: "text/plain",
        "x-with-generated-alt": "false",
        "x-no-cache": "false",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal,
      timeoutMs: READER_TIMEOUT_MS,
    });
    if (!response.ok) {
      discardResponseBody(response);
      return {
        status: FETCH_URL_STATUS.httpError,
        url,
        provider: "jina",
        httpStatus: response.status,
        hint: `The page reader answered HTTP ${response.status} for this page. Use another result, or tell the user it could not be read.`,
      };
    }
    const { content, truncated } = await readResponseTextPrefix(response, {
      maxChars,
      idleMs: READER_TIMEOUT_MS,
      signal,
    });
    const title = parseJinaHeader(response, "x-title");
    const publishedAt = parseJinaHeader(response, "x-published-time");
    const canonicalUrl = parseJinaHeader(response, "x-url") ?? url;
    return {
      status: FETCH_URL_STATUS.ok,
      url: canonicalUrl,
      content,
      truncated,
      provider: "jina",
      ...(title ? { title } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  },
});
