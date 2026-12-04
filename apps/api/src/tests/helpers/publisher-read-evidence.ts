import { Result } from "better-result";

import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";

import { fetchPageFromPublisher } from "@/api/handlers/case-law/ingestion/pipeline/publisher-read-evidence";

/**
 * Publisher read evidence for a test whose input stands for a document read
 * from the publisher. It is minted by the real owner around a stub page read,
 * the way a crawl mints it around the adapter's page fetch; a test of stored
 * or recovered input uses those entry points instead.
 */
export const TEST_PUBLISHER_READ = (
  await fetchPageFromPublisher(
    {
      fetchPage: async () =>
        await Promise.resolve(
          Result.ok({
            decisions: [],
            nextCursor: null,
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
          }),
        ),
    },
    null,
    {},
  )
).publisherRead;
