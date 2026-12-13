import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";

import { filterToolEntries } from "@/lib/tools-catalogue";
import type {
  PublicToolBrowseEntry,
  PublicToolBrowseFilters,
  PublicToolTask,
} from "@/routes/tools/-components/public-tools-index.logic";

const TASK_SLUGS = {
  "prepare-documents": ["create-docx"],
  "protect-client-data": ["anonymize"],
  "research-precedents": [
    "jurisrank",
    "infosoud",
    "boe",
    "normattiva",
    "web-search",
  ],
  "review-agreements": ["contract-review-anthropic"],
  "verify-organizations": [
    "ares",
    "brreg",
    "companies-house",
    "denue",
    "edgar",
    "eru",
    "gcis",
    "krs",
    "orsr",
    "prh",
    "recherche-entreprises",
    "rpo",
    "vies",
  ],
} as const satisfies Record<PublicToolTask, readonly string[]>;

const matchesSearchQuery = (
  entry: PublicToolBrowseEntry,
  query: string,
): boolean => {
  const haystack = [
    entry.displayName,
    entry.description,
    entry.sourceCopy ?? "",
    entry.author ?? "",
    entry.slug,
    ...entry.tags,
    ...entry.jurisdictions,
  ].join(" ");
  return query
    .split(/\s+/u)
    .every((term) => createSearchQueryMatcher(term)(haystack));
};

export const filterPublicToolEntries = <T extends PublicToolBrowseEntry>(
  entries: readonly T[],
  { query, task, ...facets }: PublicToolBrowseFilters,
): readonly T[] =>
  filterToolEntries(entries, facets).filter(
    (entry) =>
      (task === null || TASK_SLUGS[task].some((slug) => slug === entry.slug)) &&
      matchesSearchQuery(entry, query),
  );
