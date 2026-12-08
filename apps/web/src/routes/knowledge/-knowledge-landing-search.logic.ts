import * as v from "valibot";

import {
  LIBRARY_KINDS,
  LIBRARY_SORT_KEYS,
  librarySortFromSearch,
} from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibrarySort,
  LibraryTab,
} from "@/lib/knowledge/intelligence-library.logic";
import {
  optionalFlagSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";

/** The Knowledge landing's address: the route and its loading view read it
 *  through this one schema. */
export const knowledgeLandingSearchSchema = routeSearchSchema({
  /** An organization-only Knowledge page a visitor asked for. */
  from: v.fallback(v.optional(v.string()), undefined),
  /** The library tab a member has open; All when absent. */
  type: v.fallback(v.optional(v.picklist(LIBRARY_KINDS)), undefined),
  /** The library's order (`by`, as `sort` and `order` already name other
   *  pages' orders); most used when absent. */
  by: v.fallback(v.optional(v.picklist(LIBRARY_SORT_KEYS)), undefined),
  /** The order's direction; the order's natural one when absent. */
  desc: optionalFlagSearchSchema,
});

/** The tab and order an address names, read the way the route reads them. */
export const libraryAddress = (
  search: unknown,
): { tab: LibraryTab; sort: LibrarySort } => {
  const parsed = v.safeParse(knowledgeLandingSearchSchema, search);
  const output = parsed.success ? parsed.output : {};
  return {
    tab: output.type ?? "all",
    sort: librarySortFromSearch({
      type: output.type,
      by: output.by,
      desc: output.desc,
    }),
  };
};
