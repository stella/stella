import { Result } from "better-result";
import * as v from "valibot";

import { DAY_IN_MS, Temporal } from "@stll/time";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { assertThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  isOutboundTimeout,
  parseSafeOutboundUrl,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";
import type { ExaRegion } from "@/api/lib/web-search/tool-services/ids";

import { JURISDICTION_ALLOWLIST_DOMAINS } from "./allowlists";
import {
  FETCH_URL_BLOCKED_REASON,
  FETCH_URL_STATUS,
  WebSearchProviderError,
} from "./types";
import type { UrlFetcher, WebSearchProvider, WebSearchResult } from "./types";

export type ExaCredential = { apiKey: string; region: ExaRegion };
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SNIPPET = 1200;
const DAYS = { day: 1, week: 7, month: 30, year: 365 } as const;
const resultSchema = v.object({
  url: v.string(),
  title: v.nullish(v.string()),
  publishedDate: v.nullish(v.string()),
  highlights: v.nullish(v.array(v.string())),
  text: v.nullish(v.string()),
});
const responseSchema = v.object({
  results: v.array(resultSchema),
  statuses: v.optional(v.array(v.object({ status: v.string() }))),
});

const failure = (status: number) =>
  new WebSearchProviderError({
    provider: "exa",
    status,
    message: `Exa request failed (${status})`,
  });

// https://exa.ai/eu-data-residency documents the EU processing receipt.
// Never redirect an authenticated request or retry it in another region.
const request = async (
  credential: ExaCredential,
  path: "search" | "contents",
  body: Record<string, unknown>,
  {
    signal,
    permit,
    fetchBytes,
  }: {
    signal: AbortSignal;
    permit: ThirdPartyOutboundPermit;
    fetchBytes: typeof safeOutboundFetchBytes;
  },
) => {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetchBytes({
    permit,
    url:
      credential.region === "eu"
        ? `https://api.eu.exa.ai/${path}`
        : `https://api.exa.ai/${path}`,
    method: "POST",
    redirect: "error",
    maxBytes: MAX_RESPONSE_BYTES,
    headers: {
      "x-api-key": credential.apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: deadline,
    timeout: { type: "headers", ms: TIMEOUT_MS },
  });
  signal.throwIfAborted();
  if (response.isErr()) {
    return Result.err(
      failure(
        deadline.aborted || isOutboundTimeout(response.error) ? 504 : 502,
      ),
    );
  }
  const { headers, body: bytes, ok, status } = response.value;
  if (
    !ok ||
    (credential.region === "eu" &&
      headers.get("x-exa-processing-region") !== "eu") ||
    bytes.byteLength > MAX_RESPONSE_BYTES
  ) {
    return Result.err(failure(ok ? 502 : status));
  }
  return Result.try({
    try: () =>
      v.parse(
        responseSchema,
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      ),
    catch: () => failure(502),
  });
};

export const createExaSearch = (
  credential: ExaCredential,
  fetchBytes = safeOutboundFetchBytes,
): WebSearchProvider => ({
  name: "exa",
  search: async ({
    query,
    jurisdiction,
    freshness,
    maxResults,
    signal,
    permit,
  }) => {
    const domains = JURISDICTION_ALLOWLIST_DOMAINS[jurisdiction];
    const limit = Math.min(maxResults, 10);
    const data = await request(
      credential,
      "search",
      {
        query,
        type: "auto",
        numResults: limit,
        contents: { highlights: true },
        ...(domains.length ? { includeDomains: domains } : {}),
        ...(freshness === "any"
          ? {}
          : {
              startPublishedDate: Temporal.Now.instant()
                .subtract({ milliseconds: DAYS[freshness] * DAY_IN_MS })
                .toString(),
            }),
      },
      { signal, permit, fetchBytes },
    );
    if (data.isErr()) {
      return await Promise.reject(data.error);
    }
    const results: WebSearchResult[] = [];
    for (const entry of data.value.results.slice(0, limit)) {
      const parsed = parseSafeOutboundUrl(entry.url);
      if (parsed.isErr()) {
        continue;
      }
      const source = parsed.value.hostname.replace(/^www\./u, "");
      results.push({
        id: `exa-${results.length}`,
        url: parsed.value.href,
        title: entry.title || source,
        source,
        snippet: (entry.highlights?.join(" ") || entry.text || "").slice(
          0,
          MAX_SNIPPET,
        ),
        ...(entry.publishedDate ? { publishedAt: entry.publishedDate } : {}),
      });
    }
    return { results };
  },
});

export const createExaReader = (
  credential: ExaCredential,
  fetchBytes = safeOutboundFetchBytes,
): UrlFetcher => ({
  name: "exa",
  fetch: async ({ url, maxChars, signal, permit }) => {
    assertThirdPartyOutboundPermit(permit);
    const base = { url, provider: "exa" } as const;
    const addressDeadline = AbortSignal.timeout(TIMEOUT_MS);
    const target = await validateOutboundFetchTarget(url, {
      signal: AbortSignal.any([signal, addressDeadline]),
    });
    signal.throwIfAborted();
    if (
      addressDeadline.aborted ||
      (target.isErr() && isOutboundTimeout(target.error))
    ) {
      return {
        ...base,
        status: FETCH_URL_STATUS.timeout,
        hint: "The page address took too long to resolve.",
      };
    }
    if (target.isErr() || target.value.url.href.length > 2048) {
      return {
        ...base,
        status: FETCH_URL_STATUS.blocked,
        reason: FETCH_URL_BLOCKED_REASON.unsafeDestination,
        hint: "Use a public HTTPS page address.",
      };
    }
    const page = await request(
      credential,
      "contents",
      { urls: [target.value.url.href], text: true },
      { signal, permit, fetchBytes },
    );
    if (page.isErr()) {
      const status = page.error.status;
      if (status === 504) {
        return {
          ...base,
          status: FETCH_URL_STATUS.timeout,
          hint: "The page reader timed out.",
        };
      }
      return {
        ...base,
        status: FETCH_URL_STATUS.httpError,
        httpStatus: status,
        hint: "Exa could not read this page.",
      };
    }
    const entry = page.value.results[0];
    const statuses = page.value.statuses;
    if (
      !entry?.text?.trim() ||
      parseSafeOutboundUrl(entry.url).unwrapOr(null)?.href !==
        target.value.url.href ||
      page.value.results.length !== 1 ||
      (statuses && (statuses.length !== 1 || statuses[0]?.status !== "success"))
    ) {
      return {
        ...base,
        status: FETCH_URL_STATUS.unreadable,
        hint: "Exa returned no readable page text.",
      };
    }
    return {
      ...base,
      status: FETCH_URL_STATUS.ok,
      content: entry.text.slice(0, maxChars),
      truncated: entry.text.length > maxChars,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.publishedDate ? { publishedAt: entry.publishedDate } : {}),
    };
  },
});
