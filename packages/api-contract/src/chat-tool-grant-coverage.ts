import * as v from "valibot";

import { resourceIdSchema } from "./resource-id";

export const chatToolGrantCoverage = {
  method: "GET",
  path: "/v1/chat/tool-grants/coverage",
  query: v.object({
    threadId: resourceIdSchema("chatThread"),
    toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  }),
  response: {
    200: v.object({ covered: v.boolean() }),
  },
} as const;
