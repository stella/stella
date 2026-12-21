import * as v from "valibot";

import { resourceIdSchema } from "./resource-id";

const request = {
  method: "GET",
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    turnId: resourceIdSchema("chatTurn"),
  }),
  query: v.object({
    workspaceId: v.optional(resourceIdSchema("workspace")),
    runId: v.optional(v.pipe(v.string(), v.maxLength(128))),
    lastEventId: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(19),
        v.regex(/^(-1|now|[1-9][0-9]{0,18})$/u),
      ),
    ),
  }),
} as const;

export const chatTurnProbe = {
  ...request,
  path: "/v1/chat/threads/:threadId/turns/:turnId/resume",
} as const;

export const chatTurnJoin = {
  responseMediaType: "text/event-stream",
  ...request,
  path: "/v1/chat/threads/:threadId/turns/:turnId/join",
} as const;
