import * as v from "valibot";

import { TOOLS_CATALOGUE_KINDS } from "@/features/knowledge/views/tools/tools-catalogue-kinds.logic";
import { routeSearchSchema } from "@/route-search-params";

export const toolsSearchSchema = routeSearchSchema({
  kind: v.optional(v.picklist(TOOLS_CATALOGUE_KINDS)),
  /** Catalogue slug to open on load, e.g. `?slug=krs` from an API refusal that
   *  names where the tool is enabled. */
  slug: v.optional(v.string()),
});
