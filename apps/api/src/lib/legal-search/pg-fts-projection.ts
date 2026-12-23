import { panic } from "better-result";

import { envBase } from "@/api/env-base";
import type { LegalSearchEngine } from "@/api/lib/legal-search/types";

/**
 * Whether this installation maintains the Postgres search projections of the
 * legal corpus (`case_law_search_documents`, `legislation_search_documents`).
 * Only the pg-fts provider searches them. Each writer asks here itself, so a
 * caller cannot write a projection nothing reads.
 *
 * After a switch to pg-fts the ingestion worker's backfills fill the tables in
 * the background, taking every document whose row is missing or older than the
 * document. Until they are done, a search answers from the rows written so far
 * and misses the rest; `scripts/adapter-health.ts` shows the gap.
 */
export const maintainsPgFtsProjection = (
  provider: LegalSearchEngine = envBase.LEGAL_SEARCH_PROVIDER,
): boolean => {
  switch (provider) {
    case "pg-fts":
      return true;
    case "corpus-index":
      return false;
    default:
      provider satisfies never;
      return panic(`Unhandled provider: ${String(provider)}`);
  }
};
