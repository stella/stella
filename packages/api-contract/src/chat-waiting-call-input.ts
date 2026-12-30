import * as v from "valibot";

import { CONNECTOR_GRANT_COVERAGES } from "./chat-tool-grants";

/** Answered only to a request that names the call's tool, about the caller's
 *  own connection. Without it no standing approval may be offered. */
const grantCovers = v.optional(v.picklist(CONNECTOR_GRANT_COVERAGES));

/** The tool of the call, for `grantCovers`. */
export const chatWaitingCallInputQuerySchema = v.object({
  toolName: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
});

/**
 * What a call to a connected service will send once its member allows it:
 * `GET /chat/threads/:threadId/waiting-calls/:toolCallId/input`.
 *
 * - `none`: no such call waits in a thread of the caller's own, or it goes
 *   out as the conversation shows it.
 * - `kept`: `input` goes out exactly as it is. `placeholders` says whether
 *   some stand in it for details the service did not give itself.
 *
 * `grantCovers` is what a standing approval given on the call would cover of
 * the service, as the server decides it for a stored one.
 */
export const chatWaitingCallInputSchema = v.variant("type", [
  v.object({ type: v.literal("none"), grantCovers }),
  v.object({
    type: v.literal("kept"),
    input: v.unknown(),
    placeholders: v.picklist(["none", "some"]),
    grantCovers,
  }),
]);
export type ChatWaitingCallInput = v.InferOutput<
  typeof chatWaitingCallInputSchema
>;
