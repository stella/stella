import type { Result } from "better-result";

import type { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexIngestOutcome } from "@/api/lib/legal-search/corpus-index-ingest-refusal";

/** An ingest the engine committed on its first send. */
export const committedIngest = (): CorpusIndexIngestOutcome => ({
  type: "committed",
  refusals: 0,
});

/** A fake engine's committed-or-failed answer as one ingest outcome. */
export const ingestOutcomeOf = (
  result: Result<void, CorpusIndexError>,
): CorpusIndexIngestOutcome =>
  result.match({
    ok: committedIngest,
    err: (error) => ({ type: "failed", error, refusals: 0 }),
  });
