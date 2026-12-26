import * as v from "valibot";

import { routeSearchSchema } from "@/route-search-params";

/** `comment`: the comment on one of the chat's messages a link opens it at. */
export const chatThreadSearchSchema = routeSearchSchema({
  comment: v.optional(v.pipe(v.string(), v.uuid())),
});
