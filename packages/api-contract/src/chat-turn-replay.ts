import * as v from "valibot";

import { jsonObjectAnswer } from "./browser-response";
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

type ReplayBindings = { probe: v.GenericSchema };
const streamMedia = "text/event-stream";

export const chatTurnProbe = {
  ...request,
  reader: {
    type: "probe",
    bind: ({ probe }: ReplayBindings) => ({ 200: jsonObjectAnswer(probe) }),
  },
  path: "/v1/chat/threads/:threadId/turns/:turnId/resume",
} as const;

export const chatTurnJoin = {
  responseMediaType: streamMedia,
  reader: {
    type: "probe",
    bind: ({ probe }: ReplayBindings) => {
      const json = jsonObjectAnswer(probe);
      return {
        200: {
          type: "allowed",
          mediaTypes: [...json.mediaTypes, streamMedia],
          validate: (value: unknown, media: string) =>
            media === streamMedia || json.validate(value),
          accepts: (value: unknown, media: string) =>
            media === streamMedia
              ? value instanceof ReadableStream
              : json.accepts(value),
        },
      } as const;
    },
  },
  ...request,
  path: "/v1/chat/threads/:threadId/turns/:turnId/join",
} as const;
