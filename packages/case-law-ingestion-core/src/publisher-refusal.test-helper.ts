import { panic } from "better-result";

import type { AdapterKey } from "./ingestion-constants";
import { readGatedResponse, unreadPublisherError } from "./publisher-response";

/**
 * A source refusal (HTTP 403) as the transport classifies a live response,
 * carried as the typed read error an adapter returns. Only transport evidence
 * classifies an error as a publisher refusal, so the response goes through
 * the gated read instead of being described.
 */
export const publisherSourceRefusalError = async ({
  adapterKey,
  message,
  retryAfter,
}: {
  adapterKey: AdapterKey;
  message: string;
  retryAfter?: string;
}) => {
  const outcome = await readGatedResponse({
    request: async () =>
      await Promise.resolve(
        new Response(null, {
          status: 403,
          ...(retryAfter === undefined
            ? {}
            : { headers: { "Retry-After": retryAfter } }),
        }),
      ),
    signal: undefined,
    refusalScope: "source",
  });
  return outcome.type === "refused"
    ? unreadPublisherError({ outcome, adapterKey, cursor: null, message })
    : panic(`Expected a refused read, got ${outcome.type}`);
};
