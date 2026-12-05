import { panic, Result } from "better-result";

import { publisherHosts } from "@stll/case-law-adapters/publisher-policy";
import { readPublisher } from "@stll/case-law-adapters/publisher-read";
import { PublisherRateLimitRefusalError } from "@stll/case-law-adapters/retry";
import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { ReadRefusalScope } from "@stll/case-law-ingestion-core/read-outcome";

import {
  readAbsent,
  type ReadOutcome,
  readOutcomeForHttpStatus,
  readPresent,
  readUnavailable,
} from "@/api/lib/errors/read-outcome";

import { withTestFetch } from "./test-fetch";
import { asFetchMock } from "./test-tool-set";

/** A stubbed response as `readPublisher` types it, by its status alone. */
export const readOfResponse = (response: Response): ReadOutcome<Response> => {
  const outcome = readOutcomeForHttpStatus(
    response.status,
    "document",
    response.headers.get("Retry-After"),
  );
  switch (outcome.type) {
    case "present":
      return readPresent(response);
    case "absent":
      return readAbsent(outcome.evidence);
    case "refused":
      return outcome;
    case "unavailable":
      return readUnavailable(outcome.cause);
    default:
      outcome satisfies never;
      return panic(`Unhandled read outcome: ${String(outcome)}`);
  }
};

/** Exercise the real transport with a local fetch response. */
export const readPublisherFixture = async ({
  status,
  adapterKey,
  scope = "source",
  retryAfter,
  policy,
  signal,
}: {
  status: number;
  adapterKey: AdapterKey;
  scope?: ReadRefusalScope;
  retryAfter?: string | undefined;
  policy?: "publisher-backoff";
  signal?: AbortSignal | undefined;
}): Promise<ReadOutcome<Response>> => {
  const host =
    publisherHosts(adapterKey)[0] ?? panic("Expected a publisher host");
  return await withTestFetch(
    asFetchMock(
      async () =>
        new Response(null, {
          status,
          ...(retryAfter === undefined
            ? {}
            : { headers: { "Retry-After": retryAfter } }),
        }),
    ),
    async () =>
      await readPublisher(`https://${host}/`, {
        adapterKey,
        fetchStage: "listing",
        refusalScope: scope,
        timeoutMs: 1000,
        ...(policy === undefined ? {} : { retryPolicy: policy }),
        signal,
      }),
  );
};

export const publisherRefusalFixture = async (options: {
  adapterKey: AdapterKey;
  retryAfter?: string;
}): Promise<PublisherRateLimitRefusalError> => {
  const response = await Result.tryPromise({
    try: async () =>
      await readPublisherFixture({
        ...options,
        status: 429,
        policy: "publisher-backoff",
      }),
    catch: (error) => error,
  });
  if (
    response.isErr() &&
    response.error instanceof PublisherRateLimitRefusalError
  ) {
    return response.error;
  }
  return panic("Expected the publisher transport to report the HTTP 429");
};
