import { TaggedError } from "better-result";
import * as v from "valibot";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

export const WEB_SEARCH_JURISDICTIONS = [
  "cz",
  "sk",
  "de",
  "at",
  "eu",
  "global",
] as const;

export type WebSearchJurisdiction = (typeof WEB_SEARCH_JURISDICTIONS)[number];

export const WEB_SEARCH_FRESHNESS = [
  "day",
  "week",
  "month",
  "year",
  "any",
] as const;

type WebSearchFreshness = (typeof WEB_SEARCH_FRESHNESS)[number];

const WEB_SEARCH_PROVIDER_NAMES = ["tavily"] as const;
const URL_FETCHER_NAMES = ["native", "jina"] as const;

export type WebSearchProviderName = (typeof WEB_SEARCH_PROVIDER_NAMES)[number];
export type UrlFetcherName = (typeof URL_FETCHER_NAMES)[number];

const webSearchResultSchema = v.strictObject({
  id: v.string(),
  url: v.pipe(v.string(), v.url()),
  title: v.string(),
  snippet: v.string(),
  publishedAt: v.optional(v.string()),
  source: v.string(),
  score: v.optional(v.number()),
});

export type WebSearchResult = v.InferOutput<typeof webSearchResultSchema>;

export const webSearchOutputSchema = v.strictObject({
  query: v.string(),
  jurisdiction: v.picklist(WEB_SEARCH_JURISDICTIONS),
  results: v.array(webSearchResultSchema),
  provider: v.picklist(WEB_SEARCH_PROVIDER_NAMES),
  answer: v.optional(v.string()),
});

export type WebSearchOutput = v.InferOutput<typeof webSearchOutputSchema>;

/**
 * How one page read ended. Every outcome but `ok` carries a `hint` that tells
 * the model what to do next, so a page that cannot be read is turn data the
 * model explains or works around, not an error.
 */
export const FETCH_URL_STATUS = {
  ok: "ok",
  requiresBrowser: "requires_browser",
  unsupportedType: "unsupported_type",
  tooLarge: "too_large",
  blocked: "blocked",
  httpError: "http_error",
  timeout: "timeout",
  unreachable: "unreachable",
  unreadable: "unreadable",
  busy: "busy",
} as const;

export const FETCH_URL_BLOCKED_REASON = {
  /** The URL came from neither a search result nor the user's message. */
  notOffered: "not_offered",
  /** The destination is private, local, not HTTPS, or otherwise refused. */
  unsafeDestination: "unsafe_destination",
} as const;

const fetchUrlFailureFields = {
  url: v.string(),
  provider: v.picklist(URL_FETCHER_NAMES),
  hint: v.string(),
};

export const fetchUrlOutputSchema = v.variant("status", [
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.ok),
    url: v.string(),
    canonicalUrl: v.optional(v.string()),
    title: v.optional(v.string()),
    publishedAt: v.optional(v.string()),
    language: v.optional(v.string()),
    content: v.string(),
    truncated: v.boolean(),
    provider: v.picklist(URL_FETCHER_NAMES),
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.requiresBrowser),
    title: v.optional(v.string()),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.unsupportedType),
    contentType: v.string(),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.tooLarge),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.blocked),
    reason: v.picklist(Object.values(FETCH_URL_BLOCKED_REASON)),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.httpError),
    httpStatus: v.number(),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.timeout),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.unreachable),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.unreadable),
    ...fetchUrlFailureFields,
  }),
  v.strictObject({
    status: v.literal(FETCH_URL_STATUS.busy),
    retryAfterMs: v.number(),
    ...fetchUrlFailureFields,
  }),
]);

export type FetchUrlOutput = v.InferOutput<typeof fetchUrlOutputSchema>;

export type WebSearchProviderArgs = {
  query: string;
  jurisdiction: WebSearchJurisdiction;
  freshness: WebSearchFreshness;
  maxResults: number;
  signal: AbortSignal;
};

export type WebSearchProviderResponse = {
  results: WebSearchResult[];
  answer?: string;
};

export type WebSearchProvider = {
  readonly name: WebSearchProviderName;
  search: (args: WebSearchProviderArgs) => Promise<WebSearchProviderResponse>;
};

export type UrlFetcherArgs = {
  url: string;
  maxChars: number;
  signal: AbortSignal;
  /** Issued by the tool boundary that asked for this page. */
  permit: ThirdPartyOutboundPermit;
};

export type UrlFetcher = {
  readonly name: UrlFetcherName;
  fetch: (args: UrlFetcherArgs) => Promise<FetchUrlOutput>;
};

export class WebSearchProviderError extends TaggedError(
  "WebSearchProviderError",
)<{
  message: string;
  provider: WebSearchProviderName | UrlFetcherName;
  status: number;
}> {}
