import * as v from "valibot";

import { jsonObjectAnswer } from "./browser-response";
import { resourceIdSchema } from "./resource-id";

const coverage = v.object({ covered: v.boolean() });

export const chatToolGrantCoverage = {
  method: "GET",
  path: "/v1/chat/tool-grants/coverage",
  query: v.object({
    threadId: resourceIdSchema("chatThread"),
    toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  }),
  response: { 200: coverage },
  wire: { 200: jsonObjectAnswer(coverage) },
} as const;
