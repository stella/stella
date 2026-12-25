import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";

import type { ToolsCatalogueKind } from "@/features/knowledge/views/tools/tools-catalogue-view";

type SearchableTool = {
  author: string;
  description: string;
  displayName: string;
  isRecommendedForOrg?: boolean | undefined;
  jurisdictions: readonly string[];
  kind: string;
  slug: string;
  tags: readonly string[];
};

type FilterToolsCatalogueOptions<T extends SearchableTool> = {
  compareName: (left: string, right: string) => number;
  entries: readonly T[];
  filter: ToolsCatalogueKind;
  jurisdictionFilter: ReadonlySet<string>;
  localizedDescription: (entry: T) => string;
  localizedName: (entry: T) => string;
  practiceAreaFilter: ReadonlySet<string>;
  query: string;
};

/** One matcher per word, so a query may name a tool by its author, area and
 *  country at once; a blank query has none and keeps everything. */
const createWordMatchers = (query: string) =>
  query
    .split(/\s+/u)
    .filter((word) => word !== "")
    .map((word) => createSearchQueryMatcher(word));

export const filterToolsCatalogueEntries = <T extends SearchableTool>({
  compareName,
  entries,
  filter,
  jurisdictionFilter,
  localizedDescription,
  localizedName,
  practiceAreaFilter,
  query,
}: FilterToolsCatalogueOptions<T>): T[] => {
  const wordMatchers = createWordMatchers(query);
  const subset = entries.filter((entry) => {
    if (filter !== "all" && entry.kind !== filter) {
      return false;
    }
    if (
      jurisdictionFilter.size > 0 &&
      entry.jurisdictions.length > 0 &&
      !entry.jurisdictions.some((code) => jurisdictionFilter.has(code))
    ) {
      return false;
    }
    if (
      practiceAreaFilter.size > 0 &&
      !entry.tags.some((area) => practiceAreaFilter.has(area))
    ) {
      return false;
    }
    const fields = [
      entry.displayName,
      localizedName(entry),
      entry.description,
      localizedDescription(entry),
      entry.author,
      entry.slug,
      ...entry.tags,
      ...entry.jurisdictions,
    ];
    return wordMatchers.every((matches) => fields.some(matches));
  });
  return [...subset].toSorted((left, right) => {
    if (left.isRecommendedForOrg !== right.isRecommendedForOrg) {
      return left.isRecommendedForOrg ? -1 : 1;
    }
    return compareName(localizedName(left), localizedName(right));
  });
};
