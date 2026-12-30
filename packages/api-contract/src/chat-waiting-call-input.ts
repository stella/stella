import * as v from "valibot";

/**
 * What a call to a connected service will send once its member allows it:
 * `GET /chat/threads/:threadId/waiting-calls/:toolCallId/input`.
 *
 * - `none`: no such call waits in a thread of the caller's own, or it goes
 *   out as the conversation shows it.
 * - `kept`: `input` goes out exactly as it is. `placeholders` says whether
 *   some stand in it for details the service did not give itself.
 */
export const chatWaitingCallInputSchema = v.variant("type", [
  v.object({ type: v.literal("none") }),
  v.object({
    type: v.literal("kept"),
    input: v.unknown(),
    placeholders: v.picklist(["none", "some"]),
  }),
]);
export type ChatWaitingCallInput = v.InferOutput<
  typeof chatWaitingCallInputSchema
>;
