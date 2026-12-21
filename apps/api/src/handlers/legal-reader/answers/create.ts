import { Result } from "better-result";

import { prepareReaderAnswer } from "@/api/handlers/legal-reader/answers/operation";
import { readerAnswerRequest } from "@/api/handlers/legal-reader/answers/request";
import { createAnswerBodySchema } from "@/api/handlers/legal-reader/answers/schema";
import { SSE_MEDIA_TYPE } from "@/api/http/cache";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { legalReaderAnnotation: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Explain or ask about a decision passage in a private reader answer thread.",
  responseMediaType: SSE_MEDIA_TYPE,
  mcp: { type: "internal", reason: "realtime_stream" },
  requiresUsage: { actionType: "chat", laneRouting: true },
  body: createAnswerBodySchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["readerAnswer"],
  },
} satisfies HandlerConfig;

const createReaderAnswer = createSafeRootHandler(config, async function* (ctx) {
  const request = yield* readerAnswerRequest({
    ...ctx,
    ...(await ctx.getOrgAISettings()),
  });
  const prepared = yield* Result.await(
    prepareReaderAnswer({
      ...request.scope,
      command: { type: "create", body: ctx.body },
    }),
  );
  return Result.ok(request.stream(prepared));
});
export default createReaderAnswer;
