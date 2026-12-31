// parser-output-unchanged: NALUS checks refusal evidence before interpreting status and counts only document reads.
// parser-output-unchanged: Consecutive refused documents pause reconciliation without changing parsed content.
// parser-output-unchanged: registers the host publisher request gate before throttling requests; parsed output is unchanged.
// parser-output-unchanged: The rate-limit relay retains transport evidence and leaves successful responses unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: responses within the publisher byte ceiling stream through unchanged; a larger body fails the read as too-large.
// parser-output-unchanged: Refusal results carry typed read outcomes; successful responses are parsed unchanged.
import { panic, Result, TaggedError } from "better-result";

import { fetchWithTimeout } from "@stll/fetch";
import {
  DOCUMENT_FETCH_EVENT,
  DOCUMENT_FETCH_OUTCOME,
  documentFetchResponseOutcome,
} from "@stll/legal-atlas/document-fetch-diagnostics";
import type { DocumentFetchStage } from "@stll/legal-atlas/document-fetch-diagnostics";

import type { AdapterFetchError } from "./adapter-fetch-error";
import { ADAPTER_TIMEOUT } from "./case-law-consts";
import { observePublisherDocumentFetch } from "./document-stage-observation";
import { ADAPTER_KEYS } from "./ingestion-constants";
import { getIngestionUserAgent } from "./ingestion-user-agent-hook";
import {
  checkDocumentResponse,
  checkPublisherResponse,
  publisherReadRefusal,
} from "./publisher-page";
import {
  ADAPTER_PUBLISHER_GATES,
  createPublisherSlot,
  NALUS_DAILY_REQUEST_LIMIT,
  publisherRequestIntervalMs,
} from "./publisher-policy";
import type { PublisherRequestGateDependencies } from "./publisher-request-gate-hook";
import { unreadPublisherError } from "./publisher-response";
import { limitPublisherResponse } from "./publisher-response-limit";
import {
  publisherTransportRefusalOf,
  readOutcomeOfStatus,
} from "./publisher-transport-internal";
import type { ReadRefusalScope } from "./read-outcome";
import { restrictOutboundUrl } from "./restrict-outbound-url";

/**
 * What one NALUS request costs the crawl in waiting, read off the policy map
 * so the page budget this adapter sizes itself against cannot drift from the
 * gate that enforces it.
 */
export const NALUS_REQUEST_INTERVAL_MS = publisherRequestIntervalMs(
  ADAPTER_KEYS.CZ_US,
);

const NALUS_ORIGIN = "https://nalus.usoud.cz";
const NALUS_HOST_POLICY = {
  type: "exact-origin",
  origins: [NALUS_ORIGIN],
} as const;
/** Every NALUS endpoint this adapter reads lives under the search app. */
const NALUS_SEARCH_PATH = "/Search/";
const NALUS_PATH_PREFIXES = [NALUS_SEARCH_PATH] as const;

/**
 * Where the court sends a client that has spent its budget. The page states
 * the limit; the redirect to it is what the crawl sees first.
 */
const LIMIT_EXCEEDED_PAGE = "limit-exceeded.html";

/**
 * NALUS refused the request because the publisher's own rate limit is spent.
 *
 * Distinct from a transport failure on purpose: no retry clears it, and the
 * budget the halt protects is the same budget a retry would spend.
 */
export class NalusRateLimitedError extends TaggedError(
  "NalusRateLimitedError",
)<{
  message: string;
  httpStatus: number;
  cause: AdapterFetchError;
}> {}

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/**
 * Whether the response is the court's rate-limit refusal.
 *
 * A 302 alone is not: the search form answers a valid submit with one. Only
 * the redirect target names the refusal, and 429 states it outright.
 */
const isRateLimitRefusal = (response: Response): boolean => {
  if (response.status === 429) {
    return true;
  }
  if (!isRedirect(response.status)) {
    return false;
  }
  const location = response.headers.get("Location") ?? "";
  const path = location.split("?").at(0)?.split("#").at(0) ?? "";
  return path.toLowerCase().endsWith(LIMIT_EXCEEDED_PAGE);
};

export type NalusRequestInit = {
  fetchStage: DocumentFetchStage;
  refusalScope?: ReadRefusalScope | undefined;
  body?: string | undefined;
  headers?: Record<string, string> | undefined;
  method?: "POST" | undefined;
  signal?: AbortSignal | undefined;
};

type NalusFetch = (
  url: string,
  init: NalusRequestInit,
) => Promise<Result<Response, NalusRateLimitedError | AdapterFetchError>>;

/**
 * Every NALUS request the adapter makes, behind one publisher gate.
 *
 * The gate is the budget: a call site that reached the court another way
 * would spend requests nothing counts, so the origin and path are pinned
 * here too and a URL outside them is a programming error rather than a
 * fetch. `dependencies` is the gate's own seam, for exercising the
 * reservation without Redis or a clock.
 */
export const createNalusFetch =
  (dependencies?: PublisherRequestGateDependencies): NalusFetch =>
  async (url, init) => {
    const reserveSlot = createPublisherSlot(ADAPTER_KEYS.CZ_US, dependencies);
    const target = restrictOutboundUrl({
      hostPolicy: NALUS_HOST_POLICY,
      pathPrefixes: NALUS_PATH_PREFIXES,
      rawUrl: url,
    });
    if (target === null) {
      return panic(
        `NALUS request escaped the publisher origin or path: ${url}`,
      );
    }
    // Rebuilt from the fixed origin and search path rather than sent as
    // parsed: a `sourceUrl` replayed from storage reaches this function, and
    // nothing it carries may decide where the request goes.
    const endpoint = new URL(
      `/Search/${target.pathname.slice(NALUS_SEARCH_PATH.length)}${target.search}`,
      NALUS_ORIGIN,
    );
    const gate = ADAPTER_PUBLISHER_GATES[ADAPTER_KEYS.CZ_US];
    const stopped = publisherReadRefusal(gate);
    if (stopped !== undefined) {
      return Result.err(stopped);
    }
    await reserveSlot(init.signal);
    const held = publisherReadRefusal(gate);
    if (held !== undefined) {
      return Result.err(held);
    }
    const request = async () => {
      const answer = await fetchWithTimeout(endpoint, {
        ...(init.body === undefined ? {} : { body: init.body }),
        headers: { "User-Agent": getIngestionUserAgent(), ...init.headers },
        ...(init.method === undefined ? {} : { method: init.method }),
        // Manual: the court states its refusal as a redirect, and a followed
        // one would be parsed as a search answer.
        redirect: "manual",
        signal: init.signal,
        timeout: { type: "total", ms: ADAPTER_TIMEOUT.REQUEST },
      });
      return await checkPublisherResponse(ADAPTER_KEYS.CZ_US, answer);
    };
    const read = async () =>
      init.fetchStage === "listing"
        ? await request()
        : await observePublisherDocumentFetch({
            source: ADAPTER_KEYS.CZ_US,
            fetch: request,
            responseOutcome: (candidate) =>
              isRateLimitRefusal(candidate)
                ? {
                    event: DOCUMENT_FETCH_EVENT.fetchOutcome,
                    source: ADAPTER_KEYS.CZ_US,
                    outcome: DOCUMENT_FETCH_OUTCOME.rateLimited,
                    http_status: candidate.status,
                  }
                : documentFetchResponseOutcome(ADAPTER_KEYS.CZ_US, candidate),
          });
    const response =
      init.fetchStage === "document"
        ? await checkDocumentResponse(read, {
            gate,
            target: endpoint,
            request: init,
            scope: init.refusalScope,
          })
        : await read();
    const outcome = readOutcomeOfStatus(
      response,
      init.refusalScope ?? "source",
    );
    const refusal = publisherTransportRefusalOf(response, {
      adapterKey: ADAPTER_KEYS.CZ_US,
      refusalMode: "stop-rate-limit",
      isRateLimitRedirect: isRateLimitRefusal,
    });
    if (outcome.type === "refused") {
      return Result.err(
        unreadPublisherError({
          outcome,
          message: "Publisher request refused",
          adapterKey: ADAPTER_KEYS.CZ_US,
          cursor: null,
        }),
      );
    }
    if (refusal !== undefined) {
      return Result.err(
        new NalusRateLimitedError({
          message: `NALUS rate limit reached: the court allows automated clients ${NALUS_DAILY_REQUEST_LIMIT} requests per day`,
          httpStatus: response.status,
          cause: refusal,
        }),
      );
    }
    return Result.ok(limitPublisherResponse(response));
  };

export const fetchNalus = createNalusFetch();
